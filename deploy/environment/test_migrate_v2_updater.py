"""Unit tests for one-shot v2 updater migration."""
from __future__ import annotations

import json
import sqlite3
import tempfile
import unittest
from pathlib import Path

import migrate_v2_updater as mig


class MigrateV2UpdaterTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.prefix = self.root / 'opt/outpost-native'
        self.data = self.root / 'var/lib/outpost-native'
        self.config = self.root / 'etc/outpost-native'
        self.units = self.root / 'etc/systemd/system'
        self.ctl_bin = self.root / 'usr/local/bin/outpost-ctl'
        self.run_dir = self.root / 'run/outpost-updater'
        self.chrome_policy_dir = self.root / 'etc/opt/chrome/policies/managed'
        self.legacy_sudoers = self.root / 'etc/sudoers.d/outpost-update'
        self.legacy_helper = self.root / 'usr/local/libexec/outpost-update'
        self.legacy_lib = self.root / 'usr/local/lib/outpost-updater'

        self.release_id = 'host-' + 'a' * 20
        self.release_dir = self.prefix / 'releases' / self.release_id
        (self.release_dir / 'node/bin').mkdir(parents=True)
        (self.release_dir / 'node/bin/node').write_text('#!/bin/sh\n')
        (self.release_dir / 'deploy/environment').mkdir(parents=True)
        (self.release_dir / 'deploy/environment/runtime-pins.json').write_text(json.dumps({'nodeVersion': '24.22.1'}))
        (self.release_dir / 'server/browser-engine/.venv/bin').mkdir(parents=True)
        (self.release_dir / 'server/browser-engine/.venv/bin/python').write_text('#!/bin/sh\n')
        (self.release_dir / 'server/browser-engine/uv.lock').write_text('lock-v1\n')
        (self.release_dir / 'python/bin').mkdir(parents=True)
        (self.release_dir / 'server/browser-engine/.venv/pyvenv.cfg').write_text(f'home = {self.release_dir}/python/bin\n')
        (self.prefix / 'current').symlink_to(self.release_dir)

        (self.data / 'coordinator/chrome-profiles/primary').mkdir(parents=True)
        (self.data / 'coordinator/chrome-profiles/primary/Cookies').write_text('keep-cookies')
        (self.data / 'worker/profile').mkdir(parents=True)
        (self.data / 'worker/profile/auth.json').write_text('keep-creds')

        # Seed ledger with a user task + stuck maintenance hold.
        db_path = self.data / 'coordinator/ledger.sqlite'
        con = sqlite3.connect(str(db_path))
        con.execute('CREATE TABLE records(kind TEXT, id TEXT, revision INTEGER, data TEXT, updated_at TEXT, PRIMARY KEY(kind, id))')
        con.execute("INSERT INTO records VALUES('task','t1',1,'{\"state\":\"paused\",\"goal\":\"keep me\"}','2026-01-01T00:00:00Z')")
        con.execute("INSERT INTO records VALUES('runtime_update','server',2,'{\"state\":\"draining\"}','2026-01-01T00:00:00Z')")
        con.execute("INSERT INTO records VALUES('maintenance_checkpoint','server',1,'{\"state\":\"prepared\",\"previousRecovery\":{\"dispatchEnabled\":true}}','2026-01-01T00:00:00Z')")
        con.execute("INSERT INTO records VALUES('recovery','server',3,'{\"dispatchEnabled\":false}','2026-01-01T00:00:00Z')")
        con.commit()
        con.close()

        self.config.mkdir(parents=True)
        (self.config / 'installation.json').write_text(json.dumps({
            'schema': 1, 'layoutVersion': 1, 'environmentId': '11111111-1111-4111-8111-111111111111',
            'release': self.release_id, 'fullControl': True,
        }))
        (self.config / 'worker.env').write_text(
            f'OUTPOST_PI_RELEASE_FILE="{self.release_dir}/pi-release.json"\nOUTPOST_PI_WORKER_PORT="4520"\n'
        )
        (self.config / 'coordinator.env').write_text(
            f'PORT="4518"\nOUTPOST_RUNTIME_RELEASE="{self.release_id}"\nOUTPOST_BROWSER_ENABLED="true"\n'
            f'OUTPOST_BROWSER_PYTHON="{self.release_dir}/server/browser-engine/.venv/bin/python"\n'
        )
        (self.config / 'auto-update.json').write_text(json.dumps({'publisherPublicKey': 'QUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUE='}))
        self.legacy_sudoers.parent.mkdir(parents=True)
        self.legacy_sudoers.write_text('user ALL=(root) NOPASSWD: /usr/local/libexec/outpost-update ""\n')
        self.legacy_helper.parent.mkdir(parents=True)
        self.legacy_helper.write_text('#!/usr/bin/python3\n')
        self.legacy_lib.mkdir(parents=True)
        (self.legacy_lib / 'auto_update.py').write_text('# old\n')

        self.ctl_src = self.root / 'outpost-ctl.mjs'
        self.ctl_src.write_text('#!/usr/bin/env node\nconsole.log("ctl");\n')
        self.units.mkdir(parents=True)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_migration_is_idempotent_preserves_user_data_and_removes_legacy_updater(self) -> None:
        legacy = (self.legacy_sudoers, self.legacy_helper, self.legacy_lib, self.config / 'auto-update.json')
        res1 = mig.migrate(
            ctl_source=self.ctl_src,
            prefix=self.prefix,
            data_dir=self.data,
            config_dir=self.config,
            unit_dir=self.units,
            ctl_bin=self.ctl_bin,
            run_dir=self.run_dir,
            chrome_policy_dir=self.chrome_policy_dir,
            legacy_paths=legacy,
            skip_systemctl=True,
            chown_coord=False,
        )
        self.assertTrue(res1['migrated'])
        self.assertTrue(res1['clearedLegacyHold'])
        self.assertTrue(res1['publisherKeyConfigured'])
        self.assertEqual((self.config / 'publisher.pub').read_text().strip(), 'QUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUE=')
        self.assertTrue(self.ctl_bin.is_file())
        self.assertEqual(json.loads((self.chrome_policy_dir / 'outpost.json').read_text()), mig.CHROME_MANAGED_POLICY)

        # Legacy updater files gone.
        for p in legacy:
            self.assertFalse(p.exists())

        # User data completely untouched; stuck holds cleared.
        self.assertEqual((self.data / 'coordinator/chrome-profiles/primary/Cookies').read_text(), 'keep-cookies')
        self.assertEqual((self.data / 'worker/profile/auth.json').read_text(), 'keep-creds')
        con = sqlite3.connect(str(self.data / 'coordinator/ledger.sqlite'))
        task = json.loads(con.execute("SELECT data FROM records WHERE kind='task' AND id='t1'").fetchone()[0])
        self.assertEqual(task['goal'], 'keep me')
        rec = json.loads(con.execute("SELECT data FROM records WHERE kind='recovery' AND id='server'").fetchone()[0])
        self.assertTrue(rec['dispatchEnabled'])
        ru = json.loads(con.execute("SELECT data FROM records WHERE kind='runtime_update' AND id='server'").fetchone()[0])
        self.assertEqual(ru['state'], 'cancelled')
        con.close()

        # Config and systemd units now point exclusively at static current / runtimes paths.
        worker_env = (self.config / 'worker.env').read_text()
        coord_env = (self.config / 'coordinator.env').read_text()
        self.assertIn(f'{self.prefix}/current/pi-release.json', worker_env)
        self.assertNotIn(self.release_id, worker_env)
        # Pre-v2 .ts release keeps OUTPOST_RUNTIME_RELEASE until a compiled v2 release activates.
        self.assertIn(f'OUTPOST_RUNTIME_RELEASE="{self.release_id}"', coord_env)
        self.assertIn(f'{self.prefix}/runtimes/browser-venv/bin/python', coord_env)

        coord_unit = (self.units / 'outpost-native-coordinator.service').read_text()
        self.assertIn(f'WorkingDirectory={self.prefix}/current', coord_unit)
        self.assertIn(f'{self.data}/update/incoming {self.run_dir}', coord_unit)
        self.assertNotIn(self.release_id, coord_unit)
        self.assertTrue((self.units / 'outpost-updater.socket').is_file())
        self.assertTrue((self.units / 'outpost-update.service').is_file())
        self.assertTrue((self.units / 'outpost-rollback.service').is_file())

        # Re-running is idempotent.
        res2 = mig.migrate(
            ctl_source=self.ctl_src,
            prefix=self.prefix,
            data_dir=self.data,
            config_dir=self.config,
            unit_dir=self.units,
            ctl_bin=self.ctl_bin,
            run_dir=self.run_dir,
            chrome_policy_dir=self.chrome_policy_dir,
            legacy_paths=legacy,
            skip_systemctl=True,
            chown_coord=False,
        )
        self.assertTrue(res2['migrated'])
        self.assertFalse(res2['clearedLegacyHold'])
        self.assertEqual(res2['removedLegacyPaths'], [])

    def test_migrate_from_stdin_stages_incoming_release_and_checks_sha(self) -> None:
        import hashlib
        import io
        legacy = (self.legacy_sudoers, self.legacy_helper, self.legacy_lib, self.config / 'auto-update.json')
        tarball = b'fake-tarball-bytes-for-migration-test'
        sha = hashlib.sha256(tarball).hexdigest()
        manifest = {'schema': 1, 'id': 'host-' + 'b' * 20, 'sha256': sha, 'size': len(tarball)}
        header = json.dumps({
            'ctlSource': '#!/usr/bin/env node\nconsole.log("from-stdin");\n',
            'publisherKey': 'QkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkI=',
            'manifest': manifest,
            'tarballSize': len(tarball),
            'tarballSha256': sha,
        }).encode('utf-8') + b'\n'
        res = mig.migrate_from_stdin(
            io.BytesIO(header + tarball),
            prefix=self.prefix,
            data_dir=self.data,
            config_dir=self.config,
            unit_dir=self.units,
            ctl_bin=self.ctl_bin,
            run_dir=self.run_dir,
            chrome_policy_dir=self.chrome_policy_dir,
            legacy_paths=legacy,
            skip_systemctl=True,
            chown_coord=False,
        )
        self.assertTrue(res['migrated'])
        self.assertEqual((self.data / 'update/incoming/incoming.tar.gz').read_bytes(), tarball)
        self.assertEqual(json.loads((self.data / 'update/incoming/incoming.json').read_text()), manifest)
        self.assertIn('from-stdin', self.ctl_bin.read_text())
        self.assertEqual((self.config / 'publisher.pub').read_text().strip(), 'QkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkI=')

        # Checksum mismatch rejects cleanly and leaves no temp file.
        bad_header = json.dumps({
            'ctlSource': '#!/usr/bin/env node\n',
            'manifest': manifest,
            'tarballSize': len(tarball),
            'tarballSha256': '0' * 64,
        }).encode('utf-8') + b'\n'
        with self.assertRaisesRegex(RuntimeError, 'checksum mismatch'):
            mig.migrate_from_stdin(
                io.BytesIO(bad_header + tarball),
                prefix=self.prefix,
                data_dir=self.data,
                config_dir=self.config,
                unit_dir=self.units,
                ctl_bin=self.ctl_bin,
                run_dir=self.run_dir,
                chrome_policy_dir=self.chrome_policy_dir,
                legacy_paths=legacy,
                skip_systemctl=True,
                chown_coord=False,
            )


if __name__ == '__main__':
    unittest.main()

#!/usr/bin/env python3
"""One-shot idempotent migration of an existing native Outpost server to the v2 updater.

Preserves 100% of tasks, chats, sessions, credentials, paired devices, and Chrome profiles
under /var/lib/outpost-native and /etc/outpost-native.

What this migrates:
1. Clears any stuck legacy maintenance holds in coordinator ledger.sqlite.
2. Shares the pinned Node runtime under /opt/outpost-native/runtimes/node.
3. Moves/copies any existing browser Python venv into /opt/outpost-native/runtimes/browser-venv.
4. Rewrites /etc/outpost-native/*.env and systemd service units to point exclusively at
   /opt/outpost-native/current and /opt/outpost-native/runtimes/node (never hardcoded release hashes).
5. Creates /var/lib/outpost-native/update (owned by outpost-coord) and writes /etc/outpost-native/publisher.pub.
6. Installs /usr/local/bin/outpost-ctl and systemd units:
   outpost-updater.socket, outpost-updater@.service, outpost-update.service, outpost-rollback.service.
7. Removes legacy updater artifacts (/etc/sudoers.d/outpost-update, /usr/local/libexec/outpost-update,
   /usr/local/lib/outpost-updater, /etc/outpost-native/auto-update*.json).
"""
from __future__ import annotations

import argparse
import datetime
import hashlib
import json
import os
import pwd
import re
import secrets
import shutil
import sqlite3
import stat
import subprocess
import sys
import tempfile
from pathlib import Path

PREFIX = Path('/opt/outpost-native')
DATA = Path('/var/lib/outpost-native')
CONFIG = Path('/etc/outpost-native')
UNIT_DIR = Path('/etc/systemd/system')
CTL_BIN = Path('/usr/local/bin/outpost-ctl')
RUN_DIR = Path('/run/outpost-updater')
CHROME_POLICY_DIR = Path('/etc/opt/chrome/policies/managed')
CHROME_MANAGED_POLICY = {
    'URLBlocklist': [
        'file://*',
        'chrome://*',
        'chrome-extension://*',
        'devtools://*',
        'view-source:*',
        'javascript:*',
    ],
    'URLAllowlist': [
        'chrome://new-tab-page',
        'chrome://newtab',
        'chrome://new-tab-page-third-party',
        'chrome://theme',
        'chrome://favicon2',
        'chrome://image',
    ],
    'BrowserSignin': 0,
    'PasswordManagerEnabled': False,
}

LEGACY_PATHS = (
    Path('/etc/sudoers.d/outpost-update'),
    Path('/usr/local/libexec/outpost-update'),
    Path('/usr/local/lib/outpost-updater'),
    Path('/etc/outpost-native/auto-update.json'),
    Path('/etc/outpost-native/auto-update-native-renewal.json'),
)


def atomic_write(path: Path, content: bytes | str, mode: int = 0o644) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f'.{path.name}.{os.getpid()}.{secrets.token_hex(6)}.tmp')
    data = content.encode('utf-8') if isinstance(content, str) else content
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
    fd = os.open(tmp, flags, mode)
    try:
        os.fchmod(fd, mode)
        with os.fdopen(fd, 'wb') as out:
            fd = -1
            out.write(data)
            out.flush()
            os.fsync(out.fileno())
        os.replace(tmp, path)
    except Exception:
        if fd >= 0:
            try:
                os.close(fd)
            except OSError:
                pass
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def atomic_symlink(link: Path, target: Path) -> None:
    tmp = link.with_name(f'.{link.name}.{os.getpid()}.tmp')
    if tmp.exists() or tmp.is_symlink():
        tmp.unlink()
    tmp.symlink_to(target)
    os.replace(tmp, link)


def clear_legacy_maintenance_holds(db_path: Path) -> dict[str, bool]:
    """Clear only stuck legacy runtime_update / maintenance_checkpoint holds without touching user data."""
    if not db_path.is_file():
        return {'cleared': False}
    st = db_path.stat()
    now_iso = datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.%f')[:-3] + 'Z'
    cleared = False
    con = None
    try:
        con = sqlite3.connect(str(db_path), timeout=5)
        con.execute('BEGIN IMMEDIATE')
        row = con.execute("SELECT revision, data FROM records WHERE kind='runtime_update' AND id='server'").fetchone()
        if row:
            rev, raw = row
            data = json.loads(raw)
            if data.get('state') not in ('finished', 'cancelled'):
                data['state'] = 'cancelled'
                con.execute(
                    "UPDATE records SET revision=?, data=?, updated_at=? WHERE kind='runtime_update' AND id='server'",
                    (rev + 1, json.dumps(data, separators=(',', ':')), now_iso),
                )
                cleared = True
        cp = con.execute("SELECT revision, data FROM records WHERE kind='maintenance_checkpoint' AND id='server'").fetchone()
        if cp:
            cp_rev, cp_raw = cp
            cp_data = json.loads(cp_raw)
            if cp_data.get('state') in ('prepared', 'restored'):
                rec = con.execute("SELECT revision, data FROM records WHERE kind='recovery' AND id='server'").fetchone()
                if rec:
                    rec_rev, rec_raw = rec
                    rec_data = json.loads(rec_raw)
                    if rec_data.get('dispatchEnabled') is False:
                        prev = cp_data.get('previousRecovery')
                        restored = prev if isinstance(prev, dict) else {'dispatchEnabled': True}
                        con.execute(
                            "UPDATE records SET revision=?, data=?, updated_at=? WHERE kind='recovery' AND id='server'",
                            (rec_rev + 1, json.dumps(restored, separators=(',', ':')), now_iso),
                        )
                cp_data['state'] = 'completed'
                con.execute(
                    "UPDATE records SET revision=?, data=?, updated_at=? WHERE kind='maintenance_checkpoint' AND id='server'",
                    (cp_rev + 1, json.dumps(cp_data, separators=(',', ':')), now_iso),
                )
                cleared = True
        con.execute('COMMIT')
        con.execute('PRAGMA wal_checkpoint(TRUNCATE)')
    finally:
        if con is not None:
            try:
                con.close()
            except Exception:
                pass
        for suffix in ('', '-wal', '-shm'):
            target = Path(str(db_path) + suffix)
            if target.exists():
                os.chown(target, st.st_uid, st.st_gid)
    return {'cleared': cleared}


def ensure_shared_node(prefix: Path, current_dir: Path) -> Path:
    """Ensure /opt/outpost-native/runtimes/node points to a root-owned shared Node runtime."""
    runtimes = prefix / 'runtimes'
    runtimes.mkdir(mode=0o755, exist_ok=True)
    node_link = runtimes / 'node'
    pins_path = current_dir / 'deploy/environment/runtime-pins.json'
    version = None
    if pins_path.is_file():
        try:
            version = json.loads(pins_path.read_text()).get('nodeVersion')
        except (OSError, ValueError):
            version = None
    shared = runtimes / (f'node-{version}' if isinstance(version, str) and re.fullmatch(r'\d+\.\d+\.\d+', version) else 'node-current')
    if not (shared / 'bin/node').is_file():
        cur_node = current_dir / 'node'
        if cur_node.is_symlink():
            resolved = cur_node.resolve(strict=True)
            if (resolved / 'bin/node').is_file():
                shared = resolved
        elif (cur_node / 'bin/node').is_file():
            staging = runtimes / f'.node-migrate-{os.getpid()}'
            if staging.exists():
                shutil.rmtree(staging)
            shutil.copytree(cur_node, staging, symlinks=True)
            os.replace(staging, shared)
    if not (shared / 'bin/node').is_file():
        raise RuntimeError(f'Could not locate pinned Node binary under {current_dir / "node"} or {runtimes}')
    atomic_symlink(node_link, shared)
    return node_link


def ensure_shared_browser_venv(prefix: Path, current_dir: Path) -> Path | None:
    """Migrate an existing release-local browser venv into /opt/outpost-native/runtimes/browser-venv."""
    runtimes = prefix / 'runtimes'
    shared_venv = runtimes / 'browser-venv'
    if (shared_venv / 'bin/python').exists():
        return shared_venv
    src_venv = current_dir / 'server/browser-engine/.venv'
    if not (src_venv / 'bin/python').exists():
        return None
    shared_python = runtimes / 'python'
    src_python = current_dir / 'python'
    if src_python.is_dir() and not shared_python.exists():
        staging_py = runtimes / f'.python-migrate-{os.getpid()}'
        if staging_py.exists():
            shutil.rmtree(staging_py)
        shutil.copytree(src_python, staging_py, symlinks=True)
        os.replace(staging_py, shared_python)
    staging_venv = runtimes / f'.browser-venv-migrate-{os.getpid()}'
    if staging_venv.exists():
        shutil.rmtree(staging_venv)
    shutil.copytree(src_venv, staging_venv, symlinks=True)
    if src_python.exists() and shared_python.exists():
        cfg = staging_venv / 'pyvenv.cfg'
        if cfg.is_file():
            cfg.write_text(cfg.read_text().replace(str(src_python), str(shared_python)))
        venv_bin = staging_venv / 'bin'
        if venv_bin.is_dir():
            for item in venv_bin.iterdir():
                if item.is_symlink():
                    link_target = os.readlink(item)
                    if str(src_python) in link_target:
                        item.unlink()
                        item.symlink_to(link_target.replace(str(src_python), str(shared_python)))
    lock_file = current_dir / 'server/browser-engine/uv.lock'
    if lock_file.is_file():
        lock_sha = hashlib.sha256(lock_file.read_bytes()).hexdigest()
        (staging_venv / '.lock-sha256').write_text(lock_sha + '\n')
    os.replace(staging_venv, shared_venv)
    return shared_venv


def rewrite_env_files(
    config_dir: Path,
    prefix: Path,
    shared_browser_venv: Path | None,
    *,
    use_compiled: bool = False,
    drain_token_path: Path | None = None,
) -> bool:
    """Point worker.env and coordinator.env at static current/runtimes paths, preserving all user settings.

    Returns whether OUTPOST_BROWSER_ENABLED="true" is set in coordinator.env.
    """
    current = prefix / 'current'
    worker_env = config_dir / 'worker.env'
    if worker_env.is_file():
        lines = []
        for line in worker_env.read_text().splitlines():
            if line.startswith('OUTPOST_PI_RELEASE_FILE='):
                lines.append(f'OUTPOST_PI_RELEASE_FILE={json.dumps(str(current / "pi-release.json"))}')
            else:
                lines.append(line)
        atomic_write(worker_env, '\n'.join(lines) + '\n', 0o600)

    browser_enabled = False
    coord_env = config_dir / 'coordinator.env'
    if coord_env.is_file():
        lines = []
        has_drain_token = False
        for line in coord_env.read_text().splitlines():
            if line.startswith('OUTPOST_BROWSER_ENABLED='):
                val = line.split('=', 1)[1].strip().strip('"\'')
                browser_enabled = val == 'true'
            if line.startswith('OUTPOST_DRAIN_TOKEN_FILE='):
                has_drain_token = True
            if line.startswith('OUTPOST_RUNTIME_RELEASE=') and use_compiled:
                continue
            if line.startswith('OUTPOST_BROWSER_PYTHON=') and shared_browser_venv is not None:
                lines.append(f'OUTPOST_BROWSER_PYTHON={json.dumps(str(shared_browser_venv / "bin/python"))}')
                continue
            lines.append(line)
        if drain_token_path is not None and not has_drain_token:
            lines.append(f'OUTPOST_DRAIN_TOKEN_FILE={json.dumps(str(drain_token_path))}')
        atomic_write(coord_env, '\n'.join(lines) + '\n', 0o600)
    return browser_enabled


def write_units(
    prefix: Path,
    config_dir: Path,
    data_dir: Path,
    unit_dir: Path,
    ctl_bin: Path,
    run_dir: Path,
    *,
    full_control: bool,
    use_compiled: bool,
    browser_enabled: bool = False,
) -> None:
    current = prefix / 'current'
    node_dir = prefix / 'runtimes/node'
    node_bin = node_dir / 'bin/node'
    node_path = node_dir / 'bin'
    entry = lambda rel: f'{node_bin} {current}/{rel}.js' if use_compiled else f'{node_bin} --import tsx {current}/{rel}.ts'

    worker_unit = (
        '[Unit]\nDescription=Outpost native worker\nAfter=network-online.target\nWants=network-online.target\n'
        'StartLimitIntervalSec=120\nStartLimitBurst=5\n'
        '[Service]\nType=simple\nUser=outpost-pi\nGroup=outpost-pi\nSupplementaryGroups=outpost-workspaces\nUMask=0007\n'
        f'WorkingDirectory={current}\nEnvironmentFile={config_dir}/worker.env\n'
        f'Environment="PATH={node_path}:/usr/bin:/bin" "HOME={data_dir}/worker"\n'
        f'ExecStart={entry("server/pi-worker/main")}\n'
        'Restart=on-failure\nRestartSec=3\nTimeoutStopSec=30\nNoNewPrivileges=yes\nPrivateTmp=yes\n'
        'ProtectSystem=strict\nProtectHome=yes\n'
        f'ReadWritePaths={data_dir}/worker {data_dir}/workspaces\n'
        'TasksMax=512\nLimitNOFILE=8192\nMemoryHigh=30%\nMemoryMax=40%\nCPUQuota=200%\n'
        '[Install]\nWantedBy=multi-user.target\n'
    )
    atomic_write(unit_dir / 'outpost-native-worker.service', worker_unit, 0o644)

    deps = 'outpost-native-worker.service' + (' outpost-native-host.service' if full_control else '')
    no_new_privs = 'NoNewPrivileges=no' if browser_enabled else 'NoNewPrivileges=yes'
    coord_unit = (
        '[Unit]\nDescription=Outpost native coordinator\nAfter=network-online.target\nWants=network-online.target\n'
        f'After={deps}\nRequires={deps}\n'
        'StartLimitIntervalSec=120\nStartLimitBurst=5\n'
        '[Service]\nType=simple\nUser=outpost-coord\nGroup=outpost-coord\nSupplementaryGroups=outpost-workspaces\nUMask=0007\n'
        f'WorkingDirectory={current}\nEnvironmentFile={config_dir}/coordinator.env\n'
        f'Environment="PATH={node_path}:/usr/bin:/bin" "HOME={data_dir}/coordinator"\n'
        f'ExecStart={entry("server/main")}\n'
        f'Restart=on-failure\nRestartSec=3\nTimeoutStopSec=30\n{no_new_privs}\nPrivateTmp=yes\n'
        'ProtectSystem=strict\nProtectHome=yes\n'
        f'ReadWritePaths={data_dir}/coordinator {data_dir}/workspaces {data_dir}/update/incoming {run_dir}\n'
        'TasksMax=512\nLimitNOFILE=8192\nMemoryHigh=30%\nMemoryMax=40%\nCPUQuota=200%\n'
        '[Install]\nWantedBy=multi-user.target\n'
    )
    atomic_write(unit_dir / 'outpost-native-coordinator.service', coord_unit, 0o644)

    if full_control:
        host_unit = (
            '[Unit]\nDescription=Outpost full server control\nAfter=network-online.target\nWants=network-online.target\n'
            'StartLimitIntervalSec=120\nStartLimitBurst=5\n'
            '[Service]\nType=simple\nUser=root\nGroup=root\nUMask=0077\nWorkingDirectory=/\n'
            f'EnvironmentFile={config_dir}/host.env\n'
            f'ExecStart={node_bin} {current}/deploy/agent/host-executor.mjs\n'
            'Restart=on-failure\nRestartSec=3\nTimeoutStopSec=30\nKillMode=control-group\n'
            '[Install]\nWantedBy=multi-user.target\n'
        )
        atomic_write(unit_dir / 'outpost-native-host.service', host_unit, 0o644)

    updater_units = {
        'outpost-updater.socket': (
            '[Unit]\nDescription=Outpost server updater control socket\n[Socket]\n'
            f'ListenStream={run_dir}/control.sock\nSocketUser=root\nSocketGroup=outpost-coord\n'
            'SocketMode=0660\nDirectoryMode=0755\nAccept=yes\n[Install]\nWantedBy=sockets.target\n'
        ),
        'outpost-updater@.service': (
            '[Unit]\nDescription=Outpost server updater trigger handler\n[Service]\nType=oneshot\n'
            f'User=root\nGroup=root\nStandardInput=socket\nStandardOutput=socket\nExecStart={ctl_bin} trigger\nTimeoutStartSec=15\n'
        ),
        'outpost-update.service': (
            '[Unit]\nDescription=Outpost server release update\nAfter=network-online.target\n[Service]\nType=oneshot\n'
            f'User=root\nGroup=root\nExecStart={ctl_bin} apply --from-incoming\nTimeoutStartSec=900\nKillMode=control-group\n'
        ),
        'outpost-rollback.service': (
            '[Unit]\nDescription=Outpost server release rollback\n[Service]\nType=oneshot\n'
            f'User=root\nGroup=root\nExecStart={ctl_bin} rollback\nTimeoutStartSec=300\nKillMode=control-group\n'
        ),
        'outpost-reconcile.service': (
            '[Unit]\nDescription=Outpost server dependency verification and repair\nAfter=network-online.target\n[Service]\nType=oneshot\n'
            f'User=root\nGroup=root\nExecStart={ctl_bin} reconcile\nTimeoutStartSec=900\nKillMode=control-group\n'
        ),
    }
    for name, text in updater_units.items():
        atomic_write(unit_dir / name, text, 0o644)


def remove_legacy_updater(paths: tuple[Path, ...] = LEGACY_PATHS) -> list[str]:
    removed: list[str] = []
    for path in paths:
        if not path.exists() and not path.is_symlink():
            continue
        if path.is_dir() and not path.is_symlink():
            shutil.rmtree(path)
        else:
            path.unlink()
        removed.append(str(path))
    return removed


def migrate(
    *,
    ctl_source: Path | None = None,
    ctl_bytes: bytes | None = None,
    publisher_key: str | None = None,
    prefix: Path = PREFIX,
    data_dir: Path = DATA,
    config_dir: Path = CONFIG,
    unit_dir: Path = UNIT_DIR,
    ctl_bin: Path = CTL_BIN,
    run_dir: Path = RUN_DIR,
    chrome_policy_dir: Path | None = CHROME_POLICY_DIR,
    legacy_paths: tuple[Path, ...] = LEGACY_PATHS,
    skip_systemctl: bool = False,
    skip_restart: bool = False,
    chown_coord: bool = True,
) -> dict[str, object]:
    installation_path = config_dir / 'installation.json'
    if not installation_path.is_file():
        raise RuntimeError(f'No Outpost native installation found at {installation_path}')
    installation = json.loads(installation_path.read_text())
    current_link = prefix / 'current'
    if current_link.is_symlink() or current_link.exists():
        current_dir = current_link.resolve(strict=True)
    else:
        current_dir = prefix / 'releases' / installation['release']
        if not current_dir.is_dir():
            raise RuntimeError(f'Current release directory missing: {current_dir}')
        atomic_symlink(current_link, current_dir)

    # Preserve publisher key from legacy auto-update.json if caller did not pass one explicitly.
    if not publisher_key:
        legacy_auto = config_dir / 'auto-update.json'
        if legacy_auto.is_file():
            try:
                publisher_key = json.loads(legacy_auto.read_text()).get('publisherPublicKey')
            except (OSError, ValueError):
                publisher_key = None
        if not publisher_key and (config_dir / 'publisher.pub').is_file():
            publisher_key = (config_dir / 'publisher.pub').read_text().strip()

    if ctl_bytes is None:
        if ctl_source is None or not ctl_source.is_file():
            raise RuntimeError(f'outpost-ctl source file not found: {ctl_source}')
        ctl_bytes = ctl_source.read_bytes()

    # Stop coordinator before touching ledger.sqlite as root so WAL/SHM ownership never races.
    if not skip_systemctl:
        subprocess.run(['/usr/bin/systemctl', 'stop', 'outpost-native-coordinator.service'], check=False, timeout=45)

    # 1. Clear stuck legacy SQLite maintenance holds (never touches tasks/chats/credentials).
    ledger_result = clear_legacy_maintenance_holds(data_dir / 'coordinator/ledger.sqlite')

    # 2. Ensure shared Node runtime, shared uv, & shared browser venv.
    node_link = ensure_shared_node(prefix, current_dir)
    shared_browser = ensure_shared_browser_venv(prefix, current_dir)
    runtimes_uv = prefix / 'runtimes/bin/uv'
    legacy_uv = current_dir / 'node/bin/uv'
    if not runtimes_uv.is_file() and legacy_uv.is_file():
        atomic_write(runtimes_uv, legacy_uv.read_bytes(), 0o755)

    # 3. Privilege-separated update layout:
    #    /var/lib/outpost-native/update          -> 0750 root:outpost-coord
    #    /var/lib/outpost-native/update/incoming -> 0750 outpost-coord:outpost-coord
    update_dir = data_dir / 'update'
    if update_dir.is_symlink():
        raise RuntimeError('Unsafe symlink at update directory')
    update_dir.mkdir(parents=True, exist_ok=True, mode=0o750)
    os.chmod(update_dir, 0o750)
    incoming_dir = update_dir / 'incoming'
    if incoming_dir.is_symlink():
        raise RuntimeError('Unsafe symlink at update/incoming directory')
    incoming_dir.mkdir(parents=True, exist_ok=True, mode=0o750)
    os.chmod(incoming_dir, 0o750)
    coord_pw = None
    if chown_coord:
        try:
            coord_pw = pwd.getpwnam('outpost-coord')
            os.chown(update_dir, 0, coord_pw.pw_gid)
            os.chown(incoming_dir, coord_pw.pw_uid, coord_pw.pw_gid)
        except KeyError:
            coord_pw = None

    # Ensure dedicated drain-token exists for coordinator /internal/drain.
    coord_cfg_dir = config_dir / 'coordinator'
    drain_token_path = coord_cfg_dir / 'drain-token'
    if not drain_token_path.is_file():
        coord_cfg_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        atomic_write(drain_token_path, secrets.token_hex(32), 0o600)
        if coord_pw is not None:
            os.chown(drain_token_path, coord_pw.pw_uid, coord_pw.pw_gid)

    # 4. Install /usr/local/bin/outpost-ctl and /etc/outpost-native/publisher.pub.
    atomic_write(ctl_bin, ctl_bytes, 0o755)
    if publisher_key:
        atomic_write(config_dir / 'publisher.pub', publisher_key.strip() + '\n', 0o644)

    # 5. Rewrite .env and systemd units to static current-symlink paths.
    full_control = bool(installation.get('fullControl') or (unit_dir / 'outpost-native-host.service').exists())
    use_compiled = (current_dir / 'server/main.js').is_file()
    browser_enabled = rewrite_env_files(
        config_dir, prefix, shared_browser,
        use_compiled=use_compiled, drain_token_path=drain_token_path,
    )
    if browser_enabled and chrome_policy_dir is not None:
        atomic_write(chrome_policy_dir / 'outpost.json', json.dumps(CHROME_MANAGED_POLICY, indent=2) + '\n', 0o644)
    write_units(
        prefix, config_dir, data_dir, unit_dir, ctl_bin, run_dir,
        full_control=full_control, use_compiled=use_compiled, browser_enabled=browser_enabled,
    )

    # 6. Remove legacy updater clutter.
    removed = remove_legacy_updater(legacy_paths)

    # 7. Reload systemd, enable updater socket, and optionally restart services.
    if not skip_systemctl:
        subprocess.run(['/usr/bin/systemctl', 'daemon-reload'], check=True, timeout=30)
        subprocess.run(['/usr/bin/systemctl', 'enable', '--now', 'outpost-updater.socket'], check=True, timeout=30)
        if not skip_restart:
            units = ['outpost-native-worker.service', 'outpost-native-coordinator.service']
            if full_control:
                units.append('outpost-native-host.service')
            subprocess.run(['/usr/bin/systemctl', 'restart', *units], check=True, timeout=90)

    return {
        'migrated': True,
        'currentRelease': current_dir.name,
        'sharedNode': str(node_link.resolve()),
        'sharedBrowserVenv': str(shared_browser) if shared_browser else None,
        'publisherKeyConfigured': bool(publisher_key),
        'clearedLegacyHold': ledger_result['cleared'],
        'removedLegacyPaths': removed,
    }


MAX_STDIN_HEADER_BYTES = 2 * 1024 * 1024
MAX_STDIN_TARBALL_BYTES = 256 * 1024 * 1024


def migrate_from_stdin(
    stream,
    *,
    prefix: Path = PREFIX,
    data_dir: Path = DATA,
    config_dir: Path = CONFIG,
    unit_dir: Path = UNIT_DIR,
    ctl_bin: Path = CTL_BIN,
    run_dir: Path = RUN_DIR,
    chrome_policy_dir: Path | None = CHROME_POLICY_DIR,
    legacy_paths: tuple[Path, ...] = LEGACY_PATHS,
    skip_systemctl: bool = False,
    chown_coord: bool = True,
) -> dict[str, object]:
    """Read framed JSON header + optional release tarball from stdin, migrate, and apply."""
    header_raw = stream.readline(MAX_STDIN_HEADER_BYTES + 1)
    if not header_raw or len(header_raw) > MAX_STDIN_HEADER_BYTES or not header_raw.endswith(b'\n'):
        raise RuntimeError('Invalid or oversized migration packet header')
    header = json.loads(header_raw.decode('utf-8'))
    if not isinstance(header, dict):
        raise RuntimeError('Migration packet header must be a JSON object')

    ctl_source_text = header.get('ctlSource')
    if not isinstance(ctl_source_text, str) or not ctl_source_text.strip():
        raise RuntimeError('Migration packet missing outpost-ctl source')
    ctl_bytes = ctl_source_text.encode('utf-8')

    publisher_key = header.get('publisherKey')
    if publisher_key is not None and (not isinstance(publisher_key, str) or not publisher_key.strip()):
        raise RuntimeError('Invalid publisherKey in migration packet')

    tarball_size = int(header.get('tarballSize') or 0)
    if tarball_size < 0 or tarball_size > MAX_STDIN_TARBALL_BYTES:
        raise RuntimeError('Invalid release archive size in migration packet')
    tarball_sha = header.get('tarballSha256')
    manifest = header.get('manifest')
    has_tarball = tarball_size > 0
    if has_tarball:
        if not isinstance(tarball_sha, str) or not re.fullmatch(r'[0-9a-f]{64}', tarball_sha):
            raise RuntimeError('Invalid release archive SHA-256 in migration packet')
        if not isinstance(manifest, dict):
            raise RuntimeError('Migration packet missing release manifest')

    # Stage incoming release archive in a root-owned 0700 temp dir (never inside outpost-coord-owned dirs).
    private_stage_dir: Path | None = None
    staged_tar: Path | None = None
    try:
        if has_tarball:
            releases_dir = prefix / 'releases'
            stage_parent = releases_dir if releases_dir.is_dir() else None
            private_stage_dir = Path(tempfile.mkdtemp(prefix='.migrate-in-', dir=str(stage_parent) if stage_parent else None))
            os.chmod(private_stage_dir, 0o700)
            staged_tar = private_stage_dir / 'incoming.tar.gz'
            digest = hashlib.sha256()
            remaining = tarball_size
            fd = os.open(staged_tar, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
            with os.fdopen(fd, 'wb') as out:
                while remaining > 0:
                    chunk = stream.read(min(65536, remaining))
                    if not chunk:
                        raise RuntimeError('Truncated release archive in migration stream')
                    digest.update(chunk)
                    out.write(chunk)
                    remaining -= len(chunk)
            if digest.hexdigest() != tarball_sha:
                raise RuntimeError('Release archive checksum mismatch during migration upload')

        result = migrate(
            ctl_bytes=ctl_bytes,
            publisher_key=publisher_key,
            prefix=prefix,
            data_dir=data_dir,
            config_dir=config_dir,
            unit_dir=unit_dir,
            ctl_bin=ctl_bin,
            run_dir=run_dir,
            chrome_policy_dir=chrome_policy_dir,
            legacy_paths=legacy_paths,
            skip_systemctl=skip_systemctl,
            skip_restart=has_tarball,
            chown_coord=chown_coord,
        )

        update_dir = data_dir / 'update'
        incoming_dir = update_dir / 'incoming'
        if has_tarball and staged_tar is not None:
            if update_dir.is_symlink() or incoming_dir.is_symlink():
                raise RuntimeError('Unsafe symlink in update staging path')
            dest_tar = incoming_dir / 'incoming.tar.gz'
            dest_json = incoming_dir / 'incoming.json'
            for dest in (dest_tar, dest_json):
                try:
                    dest.unlink()
                except FileNotFoundError:
                    pass
            # Copy safely into incoming/ using O_NOFOLLOW + O_EXCL so no symlink in incoming/ can be followed.
            tar_fd = os.open(dest_tar, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
            with os.fdopen(tar_fd, 'wb') as out, staged_tar.open('rb') as src:
                shutil.copyfileobj(src, out, length=65536)
                out.flush()
                os.fsync(out.fileno())
            json_fd = os.open(dest_json, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
            with os.fdopen(json_fd, 'wb') as out:
                out.write((json.dumps(manifest, separators=(',', ':')) + '\n').encode('utf-8'))
                out.flush()
                os.fsync(out.fileno())
            if chown_coord:
                try:
                    coord_pw = pwd.getpwnam('outpost-coord')
                    os.chown(dest_tar, coord_pw.pw_uid, coord_pw.pw_gid)
                    os.chown(dest_json, coord_pw.pw_uid, coord_pw.pw_gid)
                except KeyError:
                    pass
    finally:
        if private_stage_dir is not None and private_stage_dir.exists():
            shutil.rmtree(private_stage_dir, ignore_errors=True)

    if has_tarball and not skip_systemctl:
        proc = subprocess.run(
            ['/usr/bin/systemctl', 'start', 'outpost-update.service'],
            check=False,
            timeout=900,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
        )
        status_path = data_dir / 'update/status.json'
        status_obj = None
        if status_path.is_file() and not status_path.is_symlink():
            try:
                status_obj = json.loads(status_path.read_text(encoding='utf-8'))
            except (OSError, ValueError):
                status_obj = None
        applied = proc.returncode == 0 and (status_obj is None or status_obj.get('state') == 'succeeded')
        result['applied'] = applied
        result['status'] = status_obj
        if not applied:
            err_msg = (
                (status_obj.get('error') if isinstance(status_obj, dict) else None)
                or (status_obj.get('stage') if isinstance(status_obj, dict) else None)
                or (proc.stderr.decode('utf-8', 'replace').strip() if proc.stderr else '')
                or 'Initial v2 release apply failed after migration'
            )
            result['error'] = err_msg
    else:
        result['applied'] = False

    return result


def main() -> int:
    parser = argparse.ArgumentParser(description='Migrate an existing Outpost server to the v2 updater.')
    parser.add_argument('--ctl-source', type=Path, default=None, help='Path to outpost-ctl.mjs')
    parser.add_argument('--publisher-key', type=str, default=None, help='Base64 Ed25519 publisher public key')
    parser.add_argument('--skip-restart', action='store_true', help='Skip restarting services (e.g. when applying a v2 release immediately)')
    parser.add_argument('--from-stdin', action='store_true', help='Read framed migration + release payload from stdin')
    args = parser.parse_args()
    if os.geteuid() != 0:
        if args.from_stdin:
            print(json.dumps({'migrated': False, 'applied': False, 'error': 'Migration must run as root (sudo)'}))
        else:
            print('migrate_v2_updater.py must run as root (use sudo)', file=sys.stderr)
        return 1
    if args.from_stdin:
        try:
            result = migrate_from_stdin(sys.stdin.buffer)
            print(json.dumps(result, separators=(',', ':')))
            return 0 if result.get('migrated') and not result.get('error') else 1
        except Exception as exc:
            print(json.dumps({'migrated': False, 'applied': False, 'error': str(exc)}, separators=(',', ':')))
            return 1
    if args.ctl_source is None:
        print('--ctl-source is required unless --from-stdin is specified', file=sys.stderr)
        return 2
    result = migrate(
        ctl_source=args.ctl_source,
        publisher_key=args.publisher_key,
        skip_restart=args.skip_restart,
    )
    print(json.dumps(result, indent=2))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())

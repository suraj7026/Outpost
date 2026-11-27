import assert from 'node:assert/strict';
import test from 'node:test';
import { activitySummary } from '../src/activity-model';
import {
  formatBrowserAddress,
  friendlyBlocker,
  friendlyErrorCopy,
  friendlyRunStatusLabel,
  isBrowserControlBlocker,
  isRawActionJson,
  plainGroupHeadline,
  plainStepLabel,
} from '../src/layman-copy';
import type { ServerRecord } from '../src/types';

const row = (kind: string, id: string, data: ServerRecord['data'] = {}): ServerRecord => ({
  kind,
  id,
  revision: 1,
  updatedAt: '2026-11-25T14:00:00Z',
  data: { taskId: 'task', ...data },
});

test('formatBrowserAddress trims long Maps URLs to clean host and top segment', () => {
  assert.equal(
    formatBrowserAddress('https://www.google.com/maps/dir/Chennai,+Tamil+Nadu/Vellore,+Tamil+Nadu/Salem,+Tamil+Nadu/'),
    'google.com/maps',
  );
  assert.equal(formatBrowserAddress('https://www.irctc.co.in/nget/train-search'), 'irctc.co.in/nget');
  assert.equal(formatBrowserAddress(''), 'Remote Chrome');
});

test('plainStepLabel translates noisy diagnostic shell commands and browser tools into plain English', () => {
  assert.equal(
    plainStepLabel(row('action', 'a1', { tool: 'host.execute', arguments: { command: 'PID=2087777; ls -l /proc/$PID/fd 2>/dev/null | head -3' } })),
    'Checked browser connection',
  );
  assert.equal(
    plainStepLabel(row('action', 'a2', { tool: 'command.run', arguments: { argv: ['bash', '-lc', 'timeout 6 curl -s -m 5 http://127.0.0.1:37635/json/list'] } })),
    'Checked browser connection',
  );
  assert.equal(
    plainStepLabel(row('action', 'a3', { tool: 'command.run', arguments: { argv: ['bash', '-c', 'sleep 25; echo done'] } })),
    'Waited for page or process to respond',
  );
  assert.equal(
    plainStepLabel(row('action', 'a4', { tool: 'browser.open', arguments: { url: 'https://www.google.com/maps/dir/Hyderabad/Salem' } })),
    'Opened Google Maps',
  );
  assert.equal(
    plainStepLabel(row('action', 'a5', { tool: 'file.read', arguments: { path: 'docs/README.md' } })),
    'Read README.md',
  );
});

test('plainGroupHeadline produces calm summaries for completed, active, and timed-out groups', () => {
  const records = [
    row('action', 'b1', { tool: 'browser.open', state: 'succeeded', arguments: { url: 'https://www.google.com/maps' } }),
    row('action', 'b2', { tool: 'command.run', state: 'unknown', arguments: { argv: ['sleep', '25'] }, result: { error: 'timed out in 10.0s' } }),
  ];
  const summary = activitySummary(records);
  assert.deepEqual(plainGroupHeadline(records, summary), {
    title: 'Tried opening Google Maps',
    meta: '1 of 2 actions complete',
  });
});

test('isRawActionJson detects leaked JSON action envelopes and friendlyErrorCopy/friendlyBlocker translate jargon', () => {
  assert.equal(isRawActionJson('{"kind":"action","id":"54c6c1c8-b795-4a30"}'), true);
  assert.equal(isRawActionJson('Here is the route from Hyderabad to Salem.'), false);

  const err = friendlyErrorCopy('provider_request_failed');
  assert.equal(err.kind, 'issue');
  assert.equal(err.badge, 'Paused');
  assert.equal(err.technical, 'provider_request_failed');
  assert.ok(!err.title.includes('provider_request_failed'));

  const takeover = friendlyBlocker('Browser takeover requested. Return control, then explicitly resume Pi.');
  assert.ok(takeover);
  assert.equal(takeover.kind, 'takeover');
  assert.equal(takeover.badge, 'Live');
  assert.ok(!takeover.body.includes('Pi'));
  assert.equal(isBrowserControlBlocker('Browser takeover requested. Return control, then explicitly resume Pi.'), true);
  assert.equal(isBrowserControlBlocker('Browser control returned. Resume Outpost or send a follow-up message to continue.'), true);
  assert.equal(friendlyBlocker('Browser control returned. Resume Outpost or send a follow-up message to continue.'), null);

  assert.equal(
    friendlyRunStatusLabel({ label: 'Action outcome unknown', kind: 'review', active: false, transient: false }),
    'Needs a quick check',
  );
  assert.equal(
    friendlyRunStatusLabel({ label: 'Action outcome unknown', kind: 'review', active: false, transient: false }, 'running'),
    'Running · check earlier step',
  );
  assert.equal(
    friendlyRunStatusLabel({ label: 'Response failed', kind: 'error', active: false, transient: false }, 'running'),
    'Retrying after issue…',
  );
  assert.equal(
    friendlyRunStatusLabel({ label: 'Response failed', kind: 'error', active: false, transient: false }, 'paused'),
    'Paused · Issue found',
  );

  const alreadyRunning = friendlyErrorCopy('Pi run failed: Error: pi_already_running');
  assert.equal(alreadyRunning.kind, 'active');
  assert.equal(alreadyRunning.badge, 'Running');
  assert.ok(!alreadyRunning.title.toLowerCase().includes('paused'));
});

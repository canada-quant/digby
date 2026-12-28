/**
 * v0.9.29 — Digby.app native EventKit Calendar Unix socket bridge tests.
 *
 * Proves end-to-end over a real local Unix domain socket (no macOS EventKit
 * required, runs on Linux CI too):
 *   1. queryAppCalendarStatus returns { granted, tier, client } from the socket.
 *   2. listEventsViaAppBridge returns events from Digby.app when authorized.
 *   3. requestAccessViaAppBridge triggers the native request action and reads
 *      back the observed tier.
 *   4. Returns null cleanly when the socket does not exist (headless Mac).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dist = new URL('../dist', import.meta.url).pathname;

test('calendar-bridge: returns null cleanly when socket does not exist', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'digby-cal-bridge-missing-'));
  process.env.DIGBY_CALENDAR_SOCK_PATH = join(scratch, 'missing.sock');
  try {
    const { queryAppCalendarStatus, listEventsViaAppBridge, requestAccessViaAppBridge } =
      await import(join(dist, 'calendar-bridge.js'));
    assert.equal(await queryAppCalendarStatus(), null);
    assert.equal(await listEventsViaAppBridge(7), null);
    assert.equal(await requestAccessViaAppBridge(), null);
  } finally {
    delete process.env.DIGBY_CALENDAR_SOCK_PATH;
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('calendar-bridge: round-trips status, list, and request over a real Unix socket', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'digby-cal-bridge-live-'));
  const sockPath = join(scratch, 'calendar.sock');
  const seen = [];

  const server = createServer((conn) => {
    let buf = '';
    conn.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      const req = JSON.parse(buf.slice(0, nl));
      seen.push(req);
      if (req.action === 'status') {
        conn.end(JSON.stringify({ ok: true, granted: true, tier: 3, client: '/Applications/Digby.app' }) + '\n');
      } else if (req.action === 'list') {
        conn.end(JSON.stringify({
          ok: true,
          tier: 3,
          client: '/Applications/Digby.app',
          events: [{
            id: 'evt-1',
            calendar: 'Work',
            title: 'Standup',
            startDate: '2026-12-01T16:00:00.000Z',
            endDate: '2026-12-01T16:30:00.000Z',
            location: null,
            allDay: false,
            notes: null,
          }],
        }) + '\n');
      } else if (req.action === 'request') {
        conn.end(JSON.stringify({ ok: true, granted: true, tier: 3, timedOut: false, client: '/Applications/Digby.app' }) + '\n');
      }
    });
  });

  await new Promise((resolve) => server.listen(sockPath, resolve));
  process.env.DIGBY_CALENDAR_SOCK_PATH = sockPath;

  try {
    const { queryAppCalendarStatus, listEventsViaAppBridge, requestAccessViaAppBridge } =
      await import(join(dist, 'calendar-bridge.js'));

    const st = await queryAppCalendarStatus();
    assert.deepEqual(st, { granted: true, tier: 3, client: '/Applications/Digby.app' });

    const list = await listEventsViaAppBridge(14);
    assert.equal(list.ok, true);
    assert.equal(list.events.length, 1);
    assert.equal(list.events[0].title, 'Standup');

    const reqRes = await requestAccessViaAppBridge();
    assert.deepEqual(reqRes, { granted: true, tier: 3, timedOut: false, client: '/Applications/Digby.app' });

    assert.deepEqual(seen, [
      { action: 'status' },
      { action: 'list', days: 14 },
      { action: 'request' },
    ]);
  } finally {
    delete process.env.DIGBY_CALENDAR_SOCK_PATH;
    await new Promise((resolve) => server.close(resolve));
    rmSync(scratch, { recursive: true, force: true });
  }
});

/**
 * 6f19803c — the Calendars TCC consent request must actually reach macOS.
 *
 * THE DEFECT (measured live 2026-12-01, agent 0.9.29, four Macs): the agent
 * is a bare command-line binary with no bundle identity, and macOS only
 * presents the Calendars consent prompt to a properly-launched, signed .app
 * bundle — Privacy & Security → Calendars has NO "+" button, so a CLI binary
 * can never be granted by hand either. The 0.9.29 headless fallbacks were
 * structurally dead: the Swift-REPL request "completed" with the tier
 * unchanged at 0 (mac-host's "issued — no decision" episode) and the
 * osascript ASOC idiom failed -1723 (mbp-2/3). No TCC row was ever minted,
 * no row could ever appear, and the tool's own remedy text was unfollowable.
 *
 * THE FIX (agent 0.9.30), replayed end-to-end here on Linux CI with a fake
 * `open` + a real Unix-domain bridge server:
 *   1. ensureAppBridgeReady() classifies app-not-installed / launch-failed /
 *      launch-timeout / was-running honestly.
 *   2. requestCalendarAccessOnce(), with the socket ABSENT and a (fake)
 *      installed Digby.app: launches it via Launch Services (`open -g`),
 *      waits for calendar.sock, routes the request through the app bridge,
 *      and records the OBSERVED episode (granted at tier 3) — never an
 *      invented "issued, no decision" state.
 *   3. The read path (listEvents) retries the bridge after the launch, so
 *      a granted app actually serves events on the SAME read that brought
 *      it up.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';

const dist = new URL('../dist', import.meta.url).pathname;
const nodeBin = process.execPath;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitUntil = async (predicate, ms = 8000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(50);
  }
  return predicate();
};

/** The fake Digby.app "bridge server" the fake `open` spawns detached —
 *  stands in for the real app's CalendarBridge (answers status/list/request
 *  over the real socket path, writes its pid so the test can clean up). */
const FAKE_APP_SERVER = `
import { createServer } from 'node:net';
import { writeFileSync } from 'node:fs';
const server = createServer((conn) => {
  let buf = '';
  conn.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    const nl = buf.indexOf('\\n');
    if (nl === -1) return;
    const req = JSON.parse(buf.slice(0, nl));
    let res;
    if (req.action === 'status') res = { ok: true, granted: true, tier: 3, client: '/fake-apps/Digby.app' };
    else if (req.action === 'list') res = { ok: true, tier: 3, client: '/fake-apps/Digby.app', events: [] };
    else if (req.action === 'request') res = { ok: true, granted: true, tier: 3, timedOut: false, client: '/fake-apps/Digby.app' };
    else res = { ok: false };
    conn.end(JSON.stringify(res) + '\\n');
  });
});
server.listen(process.env.DIGBY_CALENDAR_SOCK_PATH, () => {
  writeFileSync(process.env.FAKE_APP_PID, String(process.pid));
  writeFileSync(process.env.FAKE_OPEN_SEEN, 'server-up');
});
`;

/** The fake `open`: hands off to Launch Services (spawns the app server
 *  detached, like the real `open` hands off to the app) and exits 0. */
const FAKE_OPEN = `#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
const argv = process.argv.slice(2);
appendFileSync(process.env.FAKE_OPEN_LOG, JSON.stringify(argv) + '\\n');
const child = spawn(process.execPath, [process.env.FAKE_APP_SERVER_PATH], { detached: true, stdio: 'ignore' });
child.unref();
process.exit(0);
`;

async function makeFakeEnv() {
  const scratch = mkdtempSync(join(tmpdir(), 'digby-cal-launch-6f19803c-'));
  const appPath = join(scratch, 'Applications', 'Digby.app');
  mkdirSync(join(appPath, 'Contents'), { recursive: true });
  writeFileSync(join(appPath, 'Contents', 'Info.plist'), '<?xml version="1.0"?><plist version="1.0"><dict/></plist>');
  const serverPath = join(scratch, 'fake-app-server.mjs');
  const openPath = join(scratch, 'fake-open.mjs');
  writeFileSync(serverPath, FAKE_APP_SERVER);
  writeFileSync(openPath, FAKE_OPEN);
  chmodSync(openPath, 0o755);
  const env = {
    scratch,
    appPath,
    sockPath: join(scratch, 'calendar.sock'),
    openLog: join(scratch, 'open.log'),
    openSeen: join(scratch, 'server-up'),
    appPid: join(scratch, 'app.pid'),
    episodePath: join(scratch, 'calendar-consent.json'),
    openPath,
    serverPath,
  };
  return env;
}

function setEnv(env) {
  process.env.DIGBY_APP_PATH = env.appPath;
  process.env.DIGBY_CALENDAR_SOCK_PATH = env.sockPath;
  process.env.DIGBY_APP_LAUNCH_BIN = env.openPath;
  process.env.FAKE_APP_SERVER_PATH = env.serverPath;
  process.env.FAKE_OPEN_LOG = env.openLog;
  process.env.FAKE_OPEN_SEEN = env.openSeen;
  process.env.FAKE_APP_PID = env.appPid;
  process.env.DIGBY_APP_LAUNCH_MIN_INTERVAL_MS = '0';
  process.env.DIGBY_APP_LAUNCH_WAIT_MS = '4000';
  process.env.DIGBY_CALENDAR_CONSENT_PATH = env.episodePath;
}

async function cleanupEnv(env) {
  try {
    if (existsSync(env.appPid)) {
      const pid = Number(readFileSync(env.appPid, 'utf8'));
      if (Number.isFinite(pid)) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
      }
    }
  } finally {
    for (const k of [
      'DIGBY_APP_PATH', 'DIGBY_CALENDAR_SOCK_PATH', 'DIGBY_APP_LAUNCH_BIN', 'FAKE_APP_SERVER_PATH',
      'FAKE_OPEN_LOG', 'FAKE_OPEN_SEEN', 'FAKE_APP_PID', 'DIGBY_APP_LAUNCH_MIN_INTERVAL_MS',
      'DIGBY_APP_LAUNCH_WAIT_MS', 'DIGBY_CALENDAR_CONSENT_PATH',
    ]) {
      delete process.env[k];
    }
    rmSync(env.scratch, { recursive: true, force: true });
  }
}

// ── 1. ensureAppBridgeReady: honest classification ──────────────────────────

test('6f19803c: app-not-installed when no Digby.app exists on the Mac', async () => {
  const env = await makeFakeEnv();
  const prevApp = process.env.DIGBY_APP_PATH;
  try {
    // Point at a path with no bundle: the honest terminal classification.
    process.env.DIGBY_APP_PATH = join(env.scratch, 'no-such-app');
    process.env.DIGBY_CALENDAR_SOCK_PATH = join(env.scratch, 'no.sock');
    const { ensureAppBridgeReady } = await import(join(dist, 'calendar-bridge.js'));
    const ready = await ensureAppBridgeReady();
    assert.equal(ready.ok, false);
    assert.equal(ready.reason, 'app-not-installed');
    assert.equal(ready.appPath, null);
    assert.equal(ready.wasRunning, false);
  } finally {
    if (prevApp === undefined) delete process.env.DIGBY_APP_PATH;
    else process.env.DIGBY_APP_PATH = prevApp;
    delete process.env.DIGBY_CALENDAR_SOCK_PATH;
    rmSync(env.scratch, { recursive: true, force: true });
  }
});

test('6f19803c: a stray directory is not a bundle — Contents/Info.plist is required', async () => {
  const env = await makeFakeEnv();
  try {
    mkdirSync(join(env.scratch, 'Digby.app'), { recursive: true }); // no Contents/Info.plist
    process.env.DIGBY_APP_PATH = join(env.scratch, 'Digby.app');
    process.env.DIGBY_CALENDAR_SOCK_PATH = join(env.scratch, 'no.sock');
    const { ensureAppBridgeReady } = await import(join(dist, 'calendar-bridge.js'));
    const ready = await ensureAppBridgeReady();
    assert.equal(ready.ok, false);
    assert.equal(ready.reason, 'app-not-installed', 'a bare directory must never count as the app');
  } finally {
    delete process.env.DIGBY_APP_PATH;
    delete process.env.DIGBY_CALENDAR_SOCK_PATH;
    rmSync(env.scratch, { recursive: true, force: true });
  }
});

test('6f19803c: a live socket reports wasRunning without launching anything', async () => {
  const env = await makeFakeEnv();
  setEnv(env);
  try {
    // Bring the bridge up DIRECTLY (the app is already running in this shape).
    await new Promise((resolve) => {
      const server = createServer((conn) => {
        conn.resume();
        conn.end(JSON.stringify({ ok: true, granted: true, tier: 3 }) + '\n');
      });
      server.listen(env.sockPath, resolve);
      env.server = server;
    });
    const { ensureAppBridgeReady } = await import(join(dist, 'calendar-bridge.js'));
    const ready = await ensureAppBridgeReady();
    assert.equal(ready.ok, true);
    assert.equal(ready.wasRunning, true, 'no launch happened');
    assert.ok(!existsSync(env.openLog), 'the launcher was never invoked');
    await new Promise((resolve) => env.server.close(resolve));
  } finally {
    await cleanupEnv(env);
  }
});

test('6f19803c: launch failure (open errors) classifies app-launch-failed', async () => {
  const env = await makeFakeEnv();
  setEnv(env);
  // A launcher that always fails, like `open` with no GUI session.
  writeFileSync(env.openPath, '#!/bin/sh\nexit 1\n');
  try {
    const { ensureAppBridgeReady } = await import(join(dist, 'calendar-bridge.js'));
    const ready = await ensureAppBridgeReady();
    assert.equal(ready.ok, false);
    assert.equal(ready.reason, 'app-launch-failed');
    assert.equal(ready.appPath, env.appPath, 'the failure names the app it tried');
  } finally {
    await cleanupEnv(env);
  }
});

test('6f19803c: the app launches but the socket never appears → app-launch-timeout', async () => {
  const env = await makeFakeEnv();
  setEnv(env);
  // A launcher that "succeeds" but never brings the bridge up (crashed app).
  writeFileSync(env.openPath, '#!/bin/sh\nexit 0\n');
  process.env.DIGBY_APP_LAUNCH_WAIT_MS = '300';
  try {
    const { ensureAppBridgeReady } = await import(join(dist, 'calendar-bridge.js'));
    const ready = await ensureAppBridgeReady();
    assert.equal(ready.ok, false);
    assert.equal(ready.reason, 'app-launch-timeout');
  } finally {
    await cleanupEnv(env);
  }
});

// ── 2. requestCalendarAccessOnce: launch → bridge → OBSERVED episode ───────

test('6f19803c replay: socket absent + app installed → launch → request rides the bridge → granted episode', async () => {
  const env = await makeFakeEnv();
  setEnv(env);
  try {
    // The socket does NOT exist yet: the agent must launch the app and the
    // fake app server creates it (the exact headless-Mac flow of the ticket).
    assert.ok(!existsSync(env.sockPath), 'the bridge socket starts absent (Digby.app not running)');

    const { requestCalendarAccessOnce } = await import(join(dist, 'calendar-request.js'));
    requestCalendarAccessOnce(); // fire-and-forget

    assert.ok(await waitUntil(() => existsSync(env.episodePath)), 'the episode was recorded');
    const episode = JSON.parse(readFileSync(env.episodePath, 'utf8'));
    assert.equal(episode.state, 'granted', 'the episode reports the OBSERVED tier-3 grant');
    assert.equal(episode.idiom, 'digby-app-eventkit', 'the request rode the app bridge');
    assert.equal(episode.requestExit, 'ok');
    assert.equal(episode.observedTier, 3);
    assert.equal(episode.version, '0.9.47');

    // The launch itself: `open -g <app>` — the Launch Services handoff that
    // gives the request the signed-bundle context macOS requires.
    assert.ok(await waitUntil(() => existsSync(env.openLog)), 'the launcher ran');
    const launchArgv = JSON.parse(readFileSync(env.openLog, 'utf8').trim());
    assert.deepEqual(launchArgv, ['-g', env.appPath], 'Digby.app was launched background via Launch Services');
    assert.ok(existsSync(env.sockPath), 'the bridge socket came up');
  } finally {
    await cleanupEnv(env);
  }
});

// ── 3. The read path retries the bridge after the launch ────────────────────

test('6f19803c replay: a tier-0 read launches the app and serves events from the bridge', async () => {
  const env = await makeFakeEnv();
  setEnv(env);
  // The fake app server serves a real event on 'list' (the read must ride it).
  writeFileSync(
    env.serverPath,
    FAKE_APP_SERVER.replace(
      "else if (req.action === 'list') res = { ok: true, tier: 3, client: '/fake-apps/Digby.app', events: [] };",
      "else if (req.action === 'list') res = { ok: true, tier: 3, client: '/fake-apps/Digby.app', events: [{ id: 'e1', calendar: 'Work', title: 'Ship 6f19803c', startDate: '2026-12-01T17:00:00.000Z', endDate: '2026-12-01T17:30:00.000Z', location: null, allDay: false, notes: null }] };",
    ),
  );
  try {
    // A fake osascript on PATH plays the agent binary's own (denied) read.
    const binDir = join(env.scratch, 'bin');
    mkdirSync(binDir, { recursive: true });
    writeFileSync(
      join(binDir, 'osascript'),
      ['#!/bin/bash', 'echo "not requested: EventKit calendar auth status 0" >&2', 'exit 1', ''].join('\n'),
      { mode: 0o755 },
    );
    process.env.PATH = `${binDir}:${process.env.PATH}`;
    const prevPath = process.env.PATH.slice(binDir.length + 1);

    const { listEvents } = await import(join(dist, 'calendar.js'));
    const read = await listEvents(7);
    assert.equal(read.events?.length, 1, 'the read served events through the launched app');
    assert.equal(read.events[0].title, 'Ship 6f19803c');
    assert.ok(existsSync(env.sockPath), 'the app was launched for the read');
    const launchArgv = JSON.parse(readFileSync(env.openLog, 'utf8').trim());
    assert.deepEqual(launchArgv, ['-g', env.appPath]);
    process.env.PATH = prevPath; // restore (review nit 5: never delete PATH)
  } finally {
    await cleanupEnv(env);
  }
});

test('stale calendar.sock left by a crashed Digby.app does not fool ensureAppBridgeReady — launches app to rebind', async () => {
  const env = await makeFakeEnv();
  setEnv(env);
  // Real Digby.app unlinks any stale calendar.sock before bind(); mirror that in the fake app server.
  writeFileSync(
    env.serverPath,
    FAKE_APP_SERVER.replace(
      "import { writeFileSync } from 'node:fs';",
      "import { writeFileSync, unlinkSync } from 'node:fs';\ntry { unlinkSync(process.env.DIGBY_CALENDAR_SOCK_PATH); } catch {}",
    ),
  );
  // Plant a dead/stale socket file on disk (no process listening).
  writeFileSync(env.sockPath, '');
  try {
    const { ensureAppBridgeReady } = await import(join(dist, 'calendar-bridge.js'));
    const ready = await ensureAppBridgeReady();
    assert.equal(ready.ok, true);
    assert.equal(ready.wasRunning, false, 'stale socket must NOT report wasRunning');
    assert.ok(existsSync(env.openLog), 'launcher MUST be invoked when socket is stale');
  } finally {
    await cleanupEnv(env);
  }
});

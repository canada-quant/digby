/**
 * 79eb19de — Apple Calendar consent-request honesty, agent side.
 *
 * THE INCIDENT (live probe 2026-12-02T21:40–21:41Z, all 4 online paired Macs
 * on digby-agent 0.9.33): Apple Calendar read 0/5 after 6f19803c (upstream change)
 * closed done. Three defects:
 *   1. Digby.app's calendar.sock `action:"request"` handler wedged its
 *      in-flight latch after ONE 60 s timeout and then answered every later
 *      request immediately with {ok:true, granted:false, tier:0,
 *      timedOut:false} — classified `dispatched`, no prompt ever shown.
 *   2. mac-host still surfaced Dec-1 v0.9.29 episodes
 *      (swift-full-access / bridge-failed idiom none) and the backend told
 *      the owner to install a fixed agent ON AN ALREADY-UPGRADED Mac.
 *   3. apple-calendar.ts never-requested copy contradicted itself
 *      (DigbyAgent-is-the-grant-target vs Digby.app-is-the-client) — the
 *      backend replay tests cover that half.
 *
 * These tests pin the AGENT half:
 *   A. requestAccessViaAppBridge surfaces `alreadyInFlight` + `appVersion`.
 *   B. an `alreadyInFlight` response classifies dialog-open (a request is
 *      already open), never `dispatched` — via a real child-process request
 *      against a fake socket, because the requester's module state is
 *      once-per-process by design.
 *   C. an old-app response (no appVersion, tier 0, no decision) records a
 *      `dispatched` episode WITHOUT appVersion — the old-app signature the
 *      backend copy keys on.
 *   D. isStaleConsentEpisode: deleted pre-0.9.30 idioms and pre-0.9.30 agent
 *      versions are stale; live idioms on a current agent are not.
 *   E. readConsentEpisode round-trips appVersion + stale.
 *   F. pendingCalendarRequest() exposes the in-flight request and settles.
 *   G. SOURCE PINS: the Swift handler actually activates + unlatches (no
 *      Swift test harness exists on Linux CI — the repo's source-pin
 *      convention is the regression net), and the read path bound-waits +
 *      flags stale episodes.
 *
 * Runs on Linux CI: nothing here executes AppleScript or EventKit.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { execFile } from 'child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dist = new URL('../dist', import.meta.url).pathname;
const root = new URL('..', import.meta.url).pathname;
const repoRoot = new URL('../../../', import.meta.url).pathname;
const read = (rel) => readFileSync(join(root, rel), 'utf8');

/** A fake Digby.app calendar.sock answering canned JSON per action. */
function fakeAppServer(sockPath, responses) {
  const seen = [];
  const server = createServer((conn) => {
    let buf = '';
    conn.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      const req = JSON.parse(buf.slice(0, nl));
      seen.push(req);
      const res = typeof responses === 'function' ? responses(req) : responses[req.action];
      conn.end(JSON.stringify(res) + '\n');
    });
  });
  return new Promise((resolve) => {
    server.listen(sockPath, () => resolve({ server, seen }));
  });
}

/** Run ONE isolated request scenario in a child process (the requester is
 *  once-per-process by contract — a child gives every scenario a fresh
 *  module). Prints the recorded episode as JSON. */
function runRequestScenario(sockPath, consentPath) {
  return new Promise((resolve, reject) => {
    const script = `
      const { requestCalendarAccessOnce, pendingCalendarRequest } =
        require(${JSON.stringify(join(dist, 'calendar-request.js'))});
      requestCalendarAccessOnce();
      const pending = pendingCalendarRequest();
      Promise.resolve(pending || Promise.resolve()).then(() => {
        const { readConsentEpisode } = require(${JSON.stringify(join(dist, 'calendar-consent.js'))});
        const e = readConsentEpisode();
        process.stdout.write('@@EPISODE@@' + JSON.stringify({
          episode: e,
          pendingWasExposed: pending !== null && typeof pending.then === 'function',
        }));
      });
    `;
    execFile(
      process.execPath,
      ['-e', script],
      {
        env: {
          ...process.env,
          DIGBY_CALENDAR_SOCK_PATH: sockPath,
          DIGBY_CALENDAR_CONSENT_PATH: consentPath,
          DIGBY_APP_LAUNCH_MIN_INTERVAL_MS: '0',
          DIGBY_APP_LAUNCH_WAIT_MS: '0',
        },
        timeout: 20_000,
      },
      (err, stdout, stderr) => {
        if (err) return reject(new Error(`${err.message}\n${stderr}`));
        try {
          // The child's stdout also carries runRequest's consent log line —
          // extract only the marker-prefixed JSON payload.
          const m = String(stdout).match(/@@EPISODE@@(.*)/s);
          if (!m) return reject(new Error(`no episode payload in child output: ${stdout}\n${stderr}`));
          resolve(JSON.parse(m[1]));
        } catch (e) {
          reject(new Error(`unparseable child output: ${stdout}\n${stderr}`));
        }
      },
    );
  });
}

// ── A. calendar-bridge parses the 79eb19de response fields ──────────────────

test('79eb19de: requestAccessViaAppBridge surfaces alreadyInFlight + appVersion', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'digby-79eb19de-bridge-'));
  const sockPath = join(scratch, 'calendar.sock');
  process.env.DIGBY_CALENDAR_SOCK_PATH = sockPath;
  try {
    const { server } = await fakeAppServer(sockPath, {
      request: {
        ok: true, granted: false, tier: 0, timedOut: false,
        alreadyInFlight: true, appVersion: '0.2.5', client: '/Applications/Digby.app',
      },
    });
    const { requestAccessViaAppBridge } = await import(join(dist, 'calendar-bridge.js'));
    const res = await requestAccessViaAppBridge();
    assert.equal(res.granted, false);
    assert.equal(res.tier, 0);
    assert.equal(res.timedOut, false);
    assert.equal(res.alreadyInFlight, true, 'alreadyInFlight rides the response');
    assert.equal(res.appVersion, '0.2.5', 'appVersion rides the response');
    server.close();
  } finally {
    delete process.env.DIGBY_CALENDAR_SOCK_PATH;
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('79eb19de: an old-app response (no appVersion) yields no appVersion field', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'digby-79eb19de-oldapp-'));
  const sockPath = join(scratch, 'calendar.sock');
  process.env.DIGBY_CALENDAR_SOCK_PATH = sockPath;
  try {
    const { server } = await fakeAppServer(sockPath, {
      // The exact shape the 2026-12-02 probe caught: 0.2.4's wedged latch.
      request: { ok: true, granted: false, tier: 0, timedOut: false, client: '/Applications/Digby.app' },
    });
    const { requestAccessViaAppBridge } = await import(join(dist, 'calendar-bridge.js'));
    const res = await requestAccessViaAppBridge();
    assert.equal(res.appVersion, undefined, 'no appVersion from a pre-0.2.5 app');
    assert.equal(res.alreadyInFlight, undefined, 'no alreadyInFlight from a pre-0.2.5 app');
    server.close();
  } finally {
    delete process.env.DIGBY_CALENDAR_SOCK_PATH;
    rmSync(scratch, { recursive: true, force: true });
  }
});

// ── B+C. request scenarios in isolated children (fresh module state) ───────

test('79eb19de replay: alreadyInFlight ⇒ dialog-open (NOT dispatched), appVersion recorded', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'digby-79eb19de-pending-'));
  const sockPath = join(scratch, 'calendar.sock');
  const consentPath = join(scratch, 'calendar-consent.json');
  const { server, seen } = await fakeAppServer(sockPath, {
    request: {
      ok: true, granted: false, tier: 0, timedOut: false,
      alreadyInFlight: true, appVersion: '0.2.5', client: '/Applications/Digby.app',
    },
  });
  try {
    const out = await runRequestScenario(sockPath, consentPath);
    assert.equal(seen[0]?.action, 'request', 'the request rode the app bridge');
    assert.equal(out.episode.state, 'dialog-open', 'an already-open request is dialog-open, never dispatched');
    assert.equal(out.episode.requestExit, 'timeout');
    assert.equal(out.episode.idiom, 'digby-app-eventkit');
    assert.equal(out.episode.appVersion, '0.2.5', 'the answering app version is persisted');
    assert.equal(out.episode.version, '0.9.47');
    assert.equal(out.pendingWasExposed, true, 'pendingCalendarRequest() exposed the in-flight request');
  } finally {
    server.close();
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('79eb19de replay: the 0.2.4 wedged shape (tier 0, no decision, no appVersion) ⇒ dispatched with NO appVersion', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'digby-79eb19de-wedged-'));
  const sockPath = join(scratch, 'calendar.sock');
  const consentPath = join(scratch, 'calendar-consent.json');
  const { server } = await fakeAppServer(sockPath, {
    request: { ok: true, granted: false, tier: 0, timedOut: false, client: '/Applications/Digby.app' },
  });
  try {
    const out = await runRequestScenario(sockPath, consentPath);
    // The state itself is unchanged (dispatched = asked, no decision — still
    // honest); what changes is the ABSENCE of appVersion, which is the
    // old-app signature the backend copy keys on.
    assert.equal(out.episode.state, 'dispatched');
    assert.equal(out.episode.idiom, 'digby-app-eventkit');
    assert.equal(out.episode.appVersion, undefined, 'a pre-0.2.5 app leaves appVersion absent');
  } finally {
    server.close();
    rmSync(scratch, { recursive: true, force: true });
  }
});

// ── D. stale pre-0.9.30 episodes ────────────────────────────────────────────

const { isStaleConsentEpisode, classifyConsentEpisode, readConsentEpisode, recordConsentEpisode } =
  await import(join(dist, 'calendar-consent.js'));

test('79eb19de replay: deleted pre-0.9.30 idioms are stale (mbp-2 swift-full-access, mbp-3 none)', () => {
  const swiftFullAccess = classifyConsentEpisode({ tierAfter: 0, requestExit: 'ok', idiom: 'swift-full-access' });
  const bridgeFailed = classifyConsentEpisode({ tierAfter: null, requestExit: 'error', idiom: 'none' });
  // The Dec-1 episodes were recorded by 0.9.29 — force the version to replay
  // the exact stored shape.
  swiftFullAccess.version = '0.9.29';
  bridgeFailed.version = '0.9.29';
  assert.equal(isStaleConsentEpisode(swiftFullAccess), true, 'swift-full-access (mbp-2) is stale');
  assert.equal(isStaleConsentEpisode(bridgeFailed), true, 'idiom none (mbp-3) is stale');
});

test('79eb19de: live idioms on a current agent are NOT stale; a pre-0.9.30 agent version IS', () => {
  const live = classifyConsentEpisode({ tierAfter: 0, requestExit: 'ok', idiom: 'digby-app-eventkit' });
  assert.equal(isStaleConsentEpisode(live), false);
  const oldAgent = classifyConsentEpisode({ tierAfter: 0, requestExit: 'ok', idiom: 'digby-app-eventkit' });
  oldAgent.version = '0.9.29';
  assert.equal(isStaleConsentEpisode(oldAgent), true, 'a live idiom recorded by 0.9.29 predates the rework');
  assert.equal(isStaleConsentEpisode(null), false);
});

// ── E. readConsentEpisode round-trips the new fields ───────────────────────

test('79eb19de: the episode store round-trips appVersion + stale and drops junk', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'digby-79eb19de-store-'));
  const statePath = join(scratch, 'calendar-consent.json');
  process.env.DIGBY_CALENDAR_CONSENT_PATH = statePath;
  try {
    const e = classifyConsentEpisode({
      tierAfter: 0, requestExit: 'timeout', idiom: 'digby-app-eventkit', appVersion: '0.2.5',
    });
    recordConsentEpisode(e);
    const back = readConsentEpisode();
    assert.equal(back.appVersion, '0.2.5');
    assert.equal(back.stale, undefined, 'stale is absent when false (additive wire)');

    // A foreign file carrying stale:true keeps it.
    writeFileSync(statePath, JSON.stringify({
      state: 'dispatched', at: '2026-12-01T16:04:52.561Z', observedTier: 0,
      idiom: 'swift-full-access', requestExit: 'ok', version: '0.9.29', stale: true,
    }), 'utf8');
    const relic = readConsentEpisode();
    assert.equal(relic.stale, true, 'a stored stale flag survives the read');
    assert.equal(isStaleConsentEpisode(relic), true);

    // Junk fields never reach the wire.
    writeFileSync(statePath, JSON.stringify({
      state: 'dispatched', at: '2026-12-01T16:04:52.561Z', observedTier: 0,
      idiom: 'digby-app-eventkit', requestExit: 'ok', version: '0.9.37',
      appVersion: 42, stale: 'yes',
    }), 'utf8');
    const junk = readConsentEpisode();
    assert.equal(junk.appVersion, undefined, 'a non-string appVersion is dropped');
    assert.equal(junk.stale, undefined, 'a non-boolean stale is dropped');
  } finally {
    delete process.env.DIGBY_CALENDAR_CONSENT_PATH;
    rmSync(scratch, { recursive: true, force: true });
  }
});

// ── G. source pins (the Swift side has no test harness on Linux CI) ────────

const swiftPath = join(repoRoot, 'apps/macos/Sources/Digby/CalendarBridge.swift');
const swiftSrc = existsSync(swiftPath) ? readFileSync(swiftPath, 'utf8') : null;
const calendarSrc = read('src/calendar.ts');
const requestSrc = read('src/calendar-request.ts');

test('79eb19de source pin: the Swift request handler activates the app and releases the latch on timeout', (t) => {
  if (!swiftSrc) { t.skip('CalendarBridge.swift not yet landed in apps/macos'); return; }
  // The two defects the live probe pinned, in their fixed form:
  assert.match(swiftSrc, /NSApp\.activate\(ignoringOtherApps: true\)/, 'the app is activated before the native request');
  const activateIdx = swiftSrc.indexOf('NSApp.activate(ignoringOtherApps: true)');
  const requestIdx = swiftSrc.indexOf('store.requestFullAccessToEvents');
  assert.ok(activateIdx > -1 && requestIdx > activateIdx, 'activation precedes requestFullAccessToEvents');
  assert.match(swiftSrc, /if timedOut \{\s*\n\s*\/\/ The waiting socket client is gone[\s\S]*?releaseInFlightLatch\(\)/,
    'a timed-out wait releases the in-flight latch');
  assert.match(swiftSrc, /func releaseInFlightLatch\(\)/, 'the latch reset exists');
  // The honest response fields:
  assert.match(swiftSrc, /"alreadyInFlight": alreadyInFlight/, 'the response reports alreadyInFlight');
  assert.match(swiftSrc, /"appVersion": Self\.appVersion\(\)/, 'the response reports the app version');
});

test('79eb19de source pin: the read path bound-waits the fresh request and flags stale episodes', () => {
  assert.match(calendarSrc, /await awaitFreshConsentRequest\(\);/, 'the tier-0 read bound-waits the just-fired request');
  assert.match(calendarSrc, /isStaleConsentEpisode\(episode\)\) return \{ \.\.\.result, consent: \{ \.\.\.episode, stale: true \} \}/,
    'a stale episode rides the payload flagged');
  assert.match(requestSrc, /requestExit: appRes\.alreadyInFlight \|\| appRes\.timedOut \? 'timeout' : 'ok'/,
    'alreadyInFlight classifies as a bounded-wait expiry (dialog-open)');
  assert.match(requestSrc, /if \(isStaleConsentEpisode\(prev\)\) return false;/, 'a stale episode never suppresses a re-fire');
});

test('79eb19de review MINOR-1: the settle wait is PINNED bounded (default 8 s, hard cap 15 s, raced against a timer)', () => {
  // The old fire-and-forget pin only excluded `await`; a regression that
  // awaits the request unbounded (65 s socket bound) would pass every
  // behavioral test while blowing the 30 s read dispatch budget. Pin the
  // three bounds of awaitFreshConsentRequest.
  assert.match(calendarSrc, /const TIER0_SETTLE_WAIT_DEFAULT_MS = 8_000;/, 'default settle wait is 8 s');
  assert.match(calendarSrc, /return Math\.max\(0, Math\.min\(raw, 15_000\)\);/, 'the env override is hard-capped at 15 s');
  assert.match(calendarSrc, /await Promise\.race\(\[\s*\n\s*pending,\s*\n\s*new Promise<void>\(\(resolve\) => setTimeout\(resolve, wait\)\),\s*\n\s*\]\);/,
    'the wait races the request promise against a timer — never awaits the request alone');
});

test('macOS Calendar Hardened Runtime entitlement + EventKit retention + bridge verdict & re-arm pins', () => {
  if (swiftSrc) {
    const entSrc = readFileSync(join(repoRoot, 'apps/macos/Digby.entitlements'), 'utf8');
    const buildSrc = readFileSync(join(repoRoot, 'apps/macos/build-app.sh'), 'utf8');
    assert.match(entSrc, /<key>com\.apple\.security\.personal-information\.calendars<\/key>\s*<true\/>/,
      'Digby.entitlements must declare com.apple.security.personal-information.calendars for Hardened Runtime');
    assert.match(buildSrc, /com\.apple\.security\.personal-information\.calendars/,
      'build-app.sh must verify the calendars entitlement in the signed bundle');
    assert.match(swiftSrc, /private var pendingRequestStore: EKEventStore\?/,
      'CalendarBridge.swift must retain EKEventStore across the async TCC prompt');
    assert.match(swiftSrc, /Calendar\.current\.startOfDay\(for: now\)/,
      'CalendarBridge.swift must query from start-of-day so earlier-today events appear');
  }
  assert.match(calendarSrc, /res\.reason === 'calendar-never-requested'/,
    'calendar.ts must honor Digby.app calendar-never-requested verdict instead of discarding it');
  assert.match(calendarSrc, /res\.reason === 'calendar-denied'/,
    'calendar.ts must honor Digby.app calendar-denied verdict instead of discarding it');
  assert.match(requestSrc, /function shouldRearmTier0Request\(/,
    'calendar-request.ts must re-arm when Digby.app is newly installed or upgraded past <=0.2.6');
});

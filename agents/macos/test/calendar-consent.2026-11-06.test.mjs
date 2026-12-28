/**
 * Calendar consent EPISODE truthfulness — the 2026-11-06 repair
 * (ticket: "still no calendar sync on new chats/context").
 *
 * THE INCIDENT. On 0.9.23 the agent's tier-0 consent request was
 * fire-and-forget with its outcome DELIBERATELY DISCARDED, while the backend
 * copy told the owner "a one-time consent dialog was just triggered". Three
 * Macs were online, none of them ever acquired a Calendars TCC row, and the
 * dialog that was announced never appeared — because the script returned from
 * `on run` immediately, so osascript exited before macOS could present an
 * asynchronous consent prompt.
 *
 * These tests pin the REPAIR, not the prose:
 *   1. the requesting script holds its run loop until the completion fires or a
 *      bounded wait expires (a sub-second run is the 0.9.23 bug);
 *   2. the observation line is parsed defensively and the exit kind is derived
 *      from what actually happened (timeout with a live child = dialog-open,
 *      no readable line = error/bridge-failed — never "success");
 *   3. the classifier puts the STATUS API first: asked-but-tier-0 is
 *      `dispatched`, never `granted`;
 *   4. the episode persists atomically with 0600 and is read back (corrupt ⇒
 *      null, never an invented state);
 *   5. a recent undecided episode suppresses a re-fire across a relaunch;
 *   6. `calendar_consent_status` is NON-REQUESTING (no EventKit request, no
 *      osascript request script) so it is safe on a poll.
 *
 * Runs on Linux CI: nothing here executes AppleScript.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync, mkdtempSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = new URL('..', import.meta.url).pathname;
const read = (rel) => readFileSync(join(root, rel), 'utf8');
const pkg = JSON.parse(read('package.json'));

// The consent module reads its state path from the env at call time, so the
// suite points it at a scratch dir BEFORE importing the compiled module.
const scratch = mkdtempSync(join(tmpdir(), 'digby-consent-test-'));
const STATE_PATH = join(scratch, 'calendar-consent.json');
process.env.DIGBY_CALENDAR_CONSENT_PATH = STATE_PATH;

const { classifyConsentEpisode, readConsentEpisode, recordConsentEpisode, consentLogLine } =
  await import(join(root, 'dist/calendar-consent.js'));
const { EPISODE_REPROMPT_SUPPRESS_MS } =
  await import(join(root, 'dist/calendar-request.js'));
const { ensureAppBridgeReady, findDigbyApp, digbyAppSearchPaths } =
  await import(join(root, 'dist/calendar-bridge.js'));

const requestSrc = read('src/calendar-request.ts');
const bridgeSrc = read('src/calendar-bridge.ts');
const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

// ── 1. The ONE requesting path is Digby.app's signed bundle (6f19803c) ─────

test('the requester routes ONLY through Digby.app\'s bridge — no request script is staged at all', () => {
  // The 0.9.29 defect this pins: the Swift-REPL / osascript request idioms
  // ran the real requesting API from bare CLI clients (no bundle identity,
  // no usage description), so macOS never presented the prompt — and the
  // Swift path still recorded "issued, no decision" (mac-host).
  // 0.9.30 deleted both idioms: the request must ride the app bridge.
  assert.match(
    requestSrc,
    /import \{ ensureAppBridgeReady, requestAccessViaAppBridge \} from '\.\/calendar-bridge';/,
    'the requester imports the app-bridge launch + request functions',
  );
  assert.match(requestSrc, /await ensureAppBridgeReady\(\)/, 'the socket-absent path launches Digby.app');
  assert.match(requestSrc, /idiom: 'digby-app-eventkit'/, 'the request idiom is the app\'s native EventKit');
  // Injection safety is now structural: NO script is staged, so no user text
  // can ever be interpolated into one, and no osascript/swift child is
  // spawned by the requester at all.
  assert.doesNotMatch(strip(requestSrc), /osascript|swift-frontend|mkdtemp|writeFileSync/, 'no staged request script (the 6f19803c deletion)');
  assert.doesNotMatch(strip(requestSrc), /requestAccessToEntityType|requestFullAccessToEventsWithCompletion|SWIFT_REQUEST_ACCESS_SCRIPT|REQUEST_ACCESS_SCRIPT/, 'the dead request idioms are gone');
});

test('a missing Digby.app records the honest app-missing state — never a phantom "issued" episode', () => {
  assert.match(requestSrc, /requestExit: appMissing \? 'app-missing' : 'staging-failed'/, 'app-not-installed maps to the app-missing exit');
  assert.match(bridgeSrc, /reason: 'app-not-installed'/, 'the bridge classifies the missing app');
  // The app-missing log line tells the operator the actual remedy in one read.
  assert.match(requestSrc, /install it \(digby\.ai → Download for Mac\)/, 'the log names the install remedy');
});

test('a Mac without the app finds nothing, and the search honors the override seam', () => {
  const prevApp = process.env.DIGBY_APP_PATH;
  try {
    process.env.DIGBY_APP_PATH = '/nonexistent/digby-app-launch-6f19803c';
    assert.equal(findDigbyApp(), null, 'no app at the override path');
    assert.deepEqual(digbyAppSearchPaths(), ['/nonexistent/digby-app-launch-6f19803c']);
  } finally {
    if (prevApp === undefined) delete process.env.DIGBY_APP_PATH;
    else process.env.DIGBY_APP_PATH = prevApp;
  }
});

// ── 2. Exit classification: the missing-app state is its own exit kind ─────

test('classifyConsentEpisode: a missing app is app-missing, never bridge-failed or dispatched', () => {
  const e = classifyConsentEpisode({ tierAfter: null, requestExit: 'app-missing', idiom: 'app-bundle' });
  assert.equal(e.state, 'app-missing');
  assert.equal(e.idiom, 'app-bundle');
  // The 0.9.29 sin: this exact situation (no promptable client on the Mac)
  // was recorded as `dispatched` ("issued — no decision") from the Swift
  // REPL path. It must never read as an issued request again.
  assert.notEqual(e.state, 'dispatched');
  assert.notEqual(e.state, 'bridge-failed');
});

// ── 3. The classifier: the STATUS API wins ─────────────────────────────────

test('classifyConsentEpisode: granted/denied come only from an observed tier', () => {
  assert.equal(classifyConsentEpisode({ tierAfter: 3, requestExit: 'ok', idiom: 'full-access' }).state, 'granted');
  assert.equal(classifyConsentEpisode({ tierAfter: 5, requestExit: 'timeout', idiom: 'entity-type' }).state, 'granted');
  assert.equal(classifyConsentEpisode({ tierAfter: 1, requestExit: 'ok', idiom: 'entity-type' }).state, 'denied');
  assert.equal(classifyConsentEpisode({ tierAfter: 2, requestExit: 'ok', idiom: 'entity-type' }).state, 'denied');
});

test('classifyConsentEpisode: a clean request that changed nothing is `dispatched`, NEVER granted', () => {
  const e = classifyConsentEpisode({ tierAfter: 0, requestExit: 'ok', idiom: 'full-access' });
  assert.equal(e.state, 'dispatched');
  assert.equal(e.observedTier, 0);
});

test('classifyConsentEpisode: timeout ⇒ dialog-open, error ⇒ bridge-failed, staging ⇒ request-failed', () => {
  assert.equal(classifyConsentEpisode({ tierAfter: 0, requestExit: 'timeout', idiom: 'entity-type' }).state, 'dialog-open');
  assert.equal(classifyConsentEpisode({ tierAfter: null, requestExit: 'error', idiom: 'none' }).state, 'bridge-failed');
  assert.equal(classifyConsentEpisode({ tierAfter: null, requestExit: 'staging-failed', idiom: 'none' }).state, 'request-failed');
});

test('the episode records the idiom, exit, version and an ISO instant (so a later fix is visible)', () => {
  const e = classifyConsentEpisode({ tierAfter: 0, requestExit: 'error', idiom: 'entity-type', at: '2026-11-06T10:00:00.000Z' });
  assert.equal(e.idiom, 'entity-type');
  assert.equal(e.requestExit, 'error');
  assert.equal(e.at, '2026-11-06T10:00:00.000Z');
  assert.equal(e.version, JSON.parse(read('package.json')).version);
  assert.match(consentLogLine(e), /state=bridge-failed idiom=entity-type exit=error tier=0/);
});

// ── 4. Persistence ─────────────────────────────────────────────────────────

test('an episode round-trips through the store with 0600 permissions', () => {
  rmSync(STATE_PATH, { force: true });
  const e = classifyConsentEpisode({ tierAfter: 0, requestExit: 'timeout', idiom: 'entity-type' });
  recordConsentEpisode(e);
  assert.ok(existsSync(STATE_PATH));
  assert.equal(statSync(STATE_PATH).mode & 0o777, 0o600, 'the record must not be world-readable');
  const back = readConsentEpisode();
  assert.equal(back.state, 'dialog-open');
  assert.equal(back.idiom, 'entity-type');
});

test('6f19803c: an app-missing episode round-trips EXACTLY — the exit is not coerced to error (review major 1)', () => {
  // The reviewer's executed proof: the EXITS allowlist lacked 'app-missing',
  // so readConsentEpisode coerced the persisted exit to 'error' on read-back,
  // corrupting the diagnostic triple the wire contract mirrors. The state
  // survived; the exit must too.
  rmSync(STATE_PATH, { force: true });
  const e = classifyConsentEpisode({ tierAfter: null, requestExit: 'app-missing', idiom: 'app-bundle' });
  assert.equal(e.state, 'app-missing');
  recordConsentEpisode(e);
  const back = readConsentEpisode();
  assert.equal(back.state, 'app-missing');
  assert.equal(back.requestExit, 'app-missing', 'the exit survives the store round-trip');
  assert.equal(back.idiom, 'app-bundle');
  assert.equal(back.observedTier, null);
});

test('a corrupt or foreign record reads as null, never as an invented state', () => {
  writeFileSync(STATE_PATH, '{ not json');
  assert.equal(readConsentEpisode(), null);
  writeFileSync(STATE_PATH, JSON.stringify({ state: 'super-granted', at: '2026-11-06T00:00:00Z' }));
  assert.equal(readConsentEpisode(), null, 'unknown states are not trusted');
  writeFileSync(STATE_PATH, JSON.stringify({ at: '2026-11-06T00:00:00Z' }));
  assert.equal(readConsentEpisode(), null);
  rmSync(STATE_PATH, { force: true });
  assert.equal(readConsentEpisode(), null, 'no record = no episode (not "never requested")');
});

test('the record holds no secret', () => {
  rmSync(STATE_PATH, { force: true });
  recordConsentEpisode(classifyConsentEpisode({ tierAfter: 0, requestExit: 'ok', idiom: 'full-access' }));
  const raw = readFileSync(STATE_PATH, 'utf8');
  for (const forbidden of ['token', 'secret', 'password', 'Bearer']) {
    assert.ok(!raw.toLowerCase().includes(forbidden.toLowerCase()), `the episode must not carry ${forbidden}`);
  }
});

// ── 5. Prompt discipline ───────────────────────────────────────────────────

test('the module fires once per process and suppresses a re-fire for a recent undecided episode', () => {
  // Once per process: a module-scope latch flipped before any work.
  assert.match(requestSrc, /let tier0RequestFired = false;/);
  assert.match(requestSrc, /if \(tier0RequestFired\) return;\s*\n\s*tier0RequestFired = true;/);
  // Across a relaunch: an undecided episode younger than the window wins.
  assert.match(requestSrc, /prev\.state !== 'dialog-open' && prev\.state !== 'dispatched'/);
  assert.ok(EPISODE_REPROMPT_SUPPRESS_MS >= 60_000, 'the suppression window must be long enough to stop a relaunch storm');

  rmSync(STATE_PATH, { force: true });
  // A GRANTED/DENIED episode is decided — it must not suppress a later attempt
  // (the user may have re-granted after a denial).
  recordConsentEpisode(classifyConsentEpisode({ tierAfter: 0, requestExit: 'error', idiom: 'none' }));
  assert.match(strip(requestSrc), /if \(episodeSuppressesRefire\(Date\.now\(\)\)\)/, 'the gate is consulted at fire time');
});

// ── 6. The status surface is NON-REQUESTING ────────────────────────────────

test('calendar_consent_status never requests access (safe on a poll)', () => {
  const index = read('src/index.ts');
  // 2f775bfa (0.9.32) + c3c85c5b (0.9.35, merged): BOTH surfaces — the
  // bridge request case AND the CLI subcommand case — are pinned to the
  // shared non-requesting body. The adversarial review's mutation proof
  // showed that anchoring only the FIRST occurrence left the CLI case free
  // to re-inline requesting code unnoticed. The c3c85c5b merge keeps
  // 2f775bfa's index.ts helper (calendarConsentStatusReport) and adds
  // doctor.ts's calendarConsentSnapshot (the daemon-side body behind the
  // control-socket op) — the two bodies carry the identical
  // read-episode + status-probe shape and are pinned non-requesting from
  // both sides below, so neither can drift.
  const occurrences = [...index.matchAll(/case 'calendar_consent_status':/g)].map((m) => m.index);
  assert.equal(occurrences.length, 2, `expected exactly 2 surfaces (bridge request + CLI subcommand), found ${occurrences.length}`);
  for (const start of occurrences) {
    const block = index.slice(start, start + 1200);
    assert.doesNotMatch(block, /requestAccessToEntityType|requestFullAccessToEvents/, 'no requesting API on the status path');
    assert.doesNotMatch(block, /requestCalendarAccessOnce/, 'the status path must not fire the requester');
    assert.match(block, /calendarConsentStatusReport\(\)/, 'this surface delegates to the shared report body');
  }
  const helperStart = index.indexOf('async function calendarConsentStatusReport');
  const helperEnd = index.indexOf('/** Execute a single command from the backend');
  assert.ok(helperStart > 0 && helperEnd > helperStart, 'the shared report body exists');
  const helper = index.slice(helperStart, helperEnd);
  assert.match(helper, /readConsentEpisode\(\)/, 'it reports the persisted observation');
  assert.match(helper, /calendarAuthStatus\(\)/, 'and the non-requesting authorization-status probe');
  assert.doesNotMatch(helper, /requestAccessToEntityType|requestFullAccessToEvents|requestCalendarAccessOnce/, 'the shared body is non-requesting');
  // c3c85c5b: the daemon-side half of the shared shape (the control-socket
  // op's body) is pinned to the same non-requesting contract.
  const doctorSrc = read('src/doctor.ts');
  const fnStart = doctorSrc.indexOf('export async function calendarConsentSnapshot');
  assert.ok(fnStart > 0, 'doctor.ts owns the daemon-side calendarConsentSnapshot');
  const fnBody = doctorSrc.slice(fnStart, fnStart + 900);
  assert.match(fnBody, /readConsentEpisode\(\)/, 'it reports the persisted observation');
  assert.match(fnBody, /calendarAuthStatus\(\)/, 'and the non-requesting authorization-status probe');
  assert.doesNotMatch(fnBody, /requestAccessToEntityType|requestFullAccessToEvents|requestCalendarAccessOnce/, 'the shared snapshot is non-requesting');

  // The requester lives in exactly ONE module, and only the READ path imports it.
  for (const f of ['src/index.ts', 'src/permissions.ts', 'src/tcc-regrant.ts', 'src/api.ts', 'src/config.ts', 'src/doctor.ts']) {
    assert.doesNotMatch(strip(read(f)), /requestCalendarAccessOnce/, `${f} must not import the requester`);
  }
  assert.match(read('src/calendar.ts'), /import \{ requestCalendarAccessOnce, pendingCalendarRequest \} from '\.\/calendar-request';/);
});

test('the consent module never claims a dialog appeared, in code or copy', () => {
  // The exact sentence the old backend printed unconditionally.
  assert.doesNotMatch(requestSrc, /dialog was (just )?triggered/i);
  assert.doesNotMatch(read('src/calendar-consent.ts'), /dialog was (just )?triggered/i);
});
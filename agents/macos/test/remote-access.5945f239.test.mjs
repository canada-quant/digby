/**
 * BROKERED REMOTE ACCESS — the 5945f239 mishap replay (2026-11-25 18:09Z).
 *
 * THE MISHAP BEING REPLAYED. The owner enabled brokered remote access while
 * REMOTELY SCREEN-SHARING their Mac. `planMacRemoteEnable` loads its PF anchor
 * as step 2 — `block drop … port 5900` on every interface except the tunnel —
 * so their live session (arriving on a non-tunnel interface) died the moment
 * the anchor loaded, every reconnect was refused with macOS's "Make sure
 * Screen Sharing or Remote Management … is enabled" error, and the CLI
 * printed "The channel is up." while `prelogin_input` stayed unavailable.
 * Recovery was an SSH kickstart or a physical walk.
 *
 * WHAT THIS REPLAY PINS (each is one leg of the hardening):
 *   1. THE MISHAP SHAPE IS DETECTABLE: `netstat` with NO LISTEN on 5900 after
 *      the restart reads as "the service is refusing connections" — never as
 *      success. The 18:14Z probe state (Mac up, session dead, reconnects
 *      refused) is exactly this fixture.
 *   2. The pre-enable state is CAPTURED before the plan runs, so the rollback
 *      has something to roll back TO (the owner was USING Screen Sharing).
 *   3. The rollback RESTORES the prior state — unblock-first ordering (the
 *      mirror of the enable's firewall-first), NO blind `-deactivate` on a
 *      Mac whose Screen Sharing was on.
 *   4. The CLI warns about the live-session drop BEFORE asking for the
 *      password, prints the recovery recipe when it rolls back, and reports
 *      prelogin_input honestly at completion.
 *
 * All pure — runs on Linux CI, no Mac, no sudo. The IO seam is injected,
 * exactly like the sibling `remote-access.c468f922.test.mjs`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(here, '..');
const SRC = (rel) => readFileSync(join(pkgRoot, rel), 'utf8');

const mod = await import('../dist/remote-access.js');
const {
  parseVncPortState,
  captureMacRemotePreEnableState,
  verifyMacRemoteEnableLanded,
  verifyMacRemoteRestore,
  planMacRemoteRestore,
  planMacRemoteEnable,
  REMOTE_ACCESS_RECOVERY_RECIPE,
  VNC_SETTINGS_FILE,
  KICKSTART,
} = mod;

// A macOS `netstat -an -p tcp` body, shaped like the mishap machine:
// screensharingd LISTENING on 5900 with ONE live inbound session (the owner's
// screen-share) — the 18:09Z pre-enable state.
const NETSTAT_HEALTHY_WITH_SESSION = [
  'Proto Recv-Q Send-Q  Local Address          Foreign Address        (state)',
  'tcp4       0      0  *.5900                 *.*                    LISTEN',
  'tcp4       0      0  192.168.1.12.5900      192.168.1.4.52744      ESTABLISHED',
  'tcp4       0      0  192.168.1.12.52341     93.184.216.34.443      ESTABLISHED',
  'tcp6       0      0  *.5900                 *.*                    LISTEN',
].join('\n');

// The 18:14Z post-enable state: netstat ANSWERS (exit 0) but nothing is
// listening on 5900 — the service is refusing connections. This is the exact
// shape the old CLI printed "The channel is up." over.
const NETSTAT_DEAD = [
  'Proto Recv-Q Send-Q  Local Address          Foreign Address        (state)',
  'tcp4       0      0  192.168.1.12.52341     93.184.216.34.443      ESTABLISHED',
].join('\n');

const NETSTAT_LISTENING_NO_SESSIONS = [
  'Proto Recv-Q Send-Q  Local Address          Foreign Address        (state)',
  'tcp4       0      0  *.5900                 *.*                    LISTEN',
].join('\n');

// ── A fake Mac: every probe answers from a table, nothing touches the host ──
function fakeIo(overrides = {}) {
  const calls = [];
  const table = {
    'defaults read /Library/Preferences/com.apple.RemoteManagement ALLOW_SCREENSHARING': { stdout: '1', code: 0 },
    'netstat -an -p tcp': { stdout: NETSTAT_HEALTHY_WITH_SESSION, code: 0 },
    ...overrides,
  };
  return {
    calls,
    async run(cmd, args) {
      const key = [cmd, ...args].join(' ');
      calls.push(key);
      return table[key] ?? { stdout: '', code: 1 };
    },
    async exists() {
      return false;
    },
  };
}

// ── 1. The mishap shape is DETECTABLE (the fact the old CLI never read) ─────
test('parseVncPortState: reads the 5900 LISTEN and counts live inbound sessions', () => {
  const s = parseVncPortState(NETSTAT_HEALTHY_WITH_SESSION);
  assert.equal(s.listening, true);
  assert.equal(s.established, 1, 'the owner live screen-share session is counted');
});

test('parseVncPortState: netstat ANSWERED with no 5900 listener ⇒ the service is refusing (the 18:14Z shape)', () => {
  // THE MISHAP: the read succeeded, so this is a MEASUREMENT, not an unknown.
  const s = parseVncPortState(NETSTAT_DEAD, 0);
  assert.equal(s.listening, false, 'positively NOT accepting connections');
  assert.equal(s.established, 0, 'the session the enable dropped is gone');
});

test('parseVncPortState: a failed read is unknown, never "refusing"', () => {
  const s = parseVncPortState('', 1);
  assert.equal(s.listening, null);
  assert.equal(s.established, 0);
});

test('verifyMacRemoteEnableLanded: the mishap shape refuses to read as up', () => {
  // THE REPLAY. Post-enable read-backs exactly as the mishap machine produced
  // them: netstat answered (exit 0) with NO LISTEN on 5900, while the flag and
  // the credential look fine. The old success criteria (exit codes + a PF
  // read-back) saw a healthy channel; the listener fact is the one that says
  // otherwise — and it must WIN.
  const v = verifyMacRemoteEnableLanded({
    netstatStdout: NETSTAT_DEAD,
    netstatCode: 0,
    allowScreenSharing: '1',
    vncCredentialPresent: true,
  });
  assert.equal(v.accepting, false, 'the service is NOT accepting connections — never "up"');
  assert.ok(v.failures.some((f) => /NOT listening on 5900/.test(f)), 'the failure names the refusing state');
});

test('verifyMacRemoteEnableLanded: a healthy landing reads as accepting, secondary read-backs only warn', () => {
  const v = verifyMacRemoteEnableLanded({
    netstatStdout: NETSTAT_LISTENING_NO_SESSIONS,
    netstatCode: 0,
    allowScreenSharing: '1',
    vncCredentialPresent: true,
  });
  assert.equal(v.accepting, true);
  assert.equal(v.failures.length, 0);
  // A flaky SECONDARY read must not roll back a healthy listener — that would
  // re-inflict the session drop this fix exists to prevent.
  const flaky = verifyMacRemoteEnableLanded({
    netstatStdout: NETSTAT_LISTENING_NO_SESSIONS,
    netstatCode: 0,
    allowScreenSharing: '',
    allowScreenSharingCode: 1,
    vncCredentialPresent: true,
  });
  assert.equal(flaky.accepting, true, 'the listener is the gate, not the flag');
  assert.ok(flaky.failures.some((f) => /ALLOW_SCREENSHARING/.test(f)));
});

test('verifyMacRemoteEnableLanded: an unreadable listener is UNVERIFIED, never success', () => {
  const v = verifyMacRemoteEnableLanded({
    netstatStdout: '',
    netstatCode: 1,
    allowScreenSharing: '1',
    vncCredentialPresent: true,
  });
  assert.equal(v.accepting, null);
  assert.ok(v.failures.some((f) => /UNVERIFIED/.test(f)));
});

// ── 2. The pre-enable state is CAPTURED before anything mutates ─────────────
test('captureMacRemotePreEnableState: reads the mishap machine’s pre-enable state (owner was USING Screen Sharing)', async () => {
  const io = fakeIo();
  const prior = await captureMacRemotePreEnableState(io);
  assert.equal(prior.screenSharingWasEnabled, true, 'the owner had Screen Sharing on');
  assert.equal(prior.listenerWasListening, true, 'screensharingd was accepting connections');
  assert.equal(prior.liveVncSessions, 1, 'the live session the enable was about to sever');
  assert.ok(prior.capturedAt, 'the capture is timestamped');
  assert.ok(io.calls.every((c) => !/(kickstart|pfctl|rm )/.test(c)), 'capture is READ-ONLY — no mutating command ran');
});

test('captureMacRemotePreEnableState: an unreadable machine degrades to nulls, never to guesses', async () => {
  const io = fakeIo({
    'defaults read /Library/Preferences/com.apple.RemoteManagement ALLOW_SCREENSHARING': { stdout: '', code: 1 },
    'netstat -an -p tcp': { stdout: '', code: 1 },
  });
  const prior = await captureMacRemotePreEnableState(io);
  assert.equal(prior.screenSharingWasEnabled, null);
  assert.equal(prior.listenerWasListening, null);
});

// ── 3. The rollback RESTORES the prior state — unblock first, no blind off ──
test('planMacRemoteRestore: prior-ON rolls back to the OWNER’S service, unblocking the port FIRST', () => {
  const prior = {
    screenSharingWasEnabled: true,
    vncCredentialWasPresent: false,
    listenerWasListening: true,
    liveVncSessions: 1,
    capturedAt: '2026-11-25T18:09:00.000Z',
  };
  const steps = planMacRemoteRestore(prior, 'utun');
  assert.ok(steps.length > 0);
  // UNBLOCK FIRST — the mirror of the enable's firewall-first ordering. The
  // block rule is what severs live sessions; flushing it before touching the
  // service is what ends the lockout.
  assert.match(steps[0].cmd, /^pfctl$/);
  assert.deepEqual(steps[0].args, ['-a', 'com.digby.brokered', '-F', 'rules']);
  // NEVER the blind deactivation the mishap's fail-closed path performed on a
  // Mac whose owner was USING Screen Sharing.
  assert.ok(!steps.some((s) => s.args.includes('-deactivate')), 'no -deactivate when Screen Sharing was the owner’s');
  assert.ok(!steps.some((s) => s.args.includes('-stop')));
  // The legacy-VNC auth switch is undone, the service is re-activated.
  assert.ok(steps.some((s) => s.cmd === KICKSTART && s.args.includes('-setvnclegacy') && s.args.includes('no')));
  assert.ok(steps.some((s) => s.cmd === KICKSTART && s.args.includes('-activate')));
  assert.ok(steps.some((s) => s.cmd === KICKSTART && s.args.includes('-restart')));
  // The dedicated credential file is removed (account auth returns).
  assert.ok(steps.some((s) => s.cmd === 'rm' && s.args.includes(VNC_SETTINGS_FILE)));
});

test('planMacRemoteRestore: prior-OFF (or unknown) keeps the historical full revoke', () => {
  for (const prior of [
    null,
    { screenSharingWasEnabled: false, vncCredentialWasPresent: false, listenerWasListening: false, liveVncSessions: 0, capturedAt: 'x' },
    { screenSharingWasEnabled: null, vncCredentialWasPresent: null, listenerWasListening: null, liveVncSessions: 0, capturedAt: 'x' },
  ]) {
    const steps = planMacRemoteRestore(prior, 'utun');
    assert.ok(steps.some((s) => s.args.includes('-deactivate')), `prior=${JSON.stringify(prior?.screenSharingWasEnabled)} deactivates`);
  }
});

test('planMacRemoteRestore: still unblocks the port FIRST in the prior-OFF branch', () => {
  const steps = planMacRemoteRestore(null, 'utun');
  assert.deepEqual(steps[0].args, ['-a', 'com.digby.brokered', '-F', 'rules']);
});

test('the enable plan itself is unchanged where the mishap was NOT (firewall still first, order intact)', () => {
  const steps = planMacRemoteEnable({ vncPassword: 'vncpw-test', account: 'owner', tunnelInterface: 'utun' });
  // Firewall BEFORE the service can listen — the ordering pinned by
  // c468f922, restated here so the 5945f239 hardening provably did not
  // reorder the safety property it sits beside.
  const firstPfctl = steps.findIndex((s) => s.cmd === 'pfctl');
  const firstKickstart = steps.findIndex((s) => s.cmd === KICKSTART);
  assert.ok(firstPfctl < firstKickstart, 'the anchor still loads before any kickstart step');
  assert.ok(steps.some((s) => s.args.includes('-restart')), 'the restart step the mishap rode on is still the live-now step');
});

// ── 4. The recovery recipe exists and is printable ──────────────────────────
test('REMOTE_ACCESS_RECOVERY_RECIPE carries the SSH escape hatch (kickstart + unblock)', () => {
  assert.match(REMOTE_ACCESS_RECOVERY_RECIPE, /Recovery/);
  assert.match(REMOTE_ACCESS_RECOVERY_RECIPE, /pfctl -a com\.digby\.brokered -F rules/);
  assert.match(REMOTE_ACCESS_RECOVERY_RECIPE, new RegExp(KICKSTART.replace(/\//g, '\\/')));
  assert.match(REMOTE_ACCESS_RECOVERY_RECIPE, /remote-access disable/);
  assert.match(REMOTE_ACCESS_RECOVERY_RECIPE, /physical access/, 'the no-SSH fallback is stated too');
});

// ── verifyMacRemoteRestore: the disable-side check ──────────────────────────
test('verifyMacRemoteRestore: prior-ON restore is clean only when unblocked, cred gone, service LISTENING', () => {
  const anchorEmpty = '';
  const ok = verifyMacRemoteRestore({
    netstatStdout: NETSTAT_LISTENING_NO_SESSIONS,
    netstatCode: 0,
    allowScreenSharing: '1',
    vncFileExists: false,
    anchorRules: anchorEmpty,
    expectScreenSharingOn: true,
  });
  assert.equal(ok.clean, true);
  assert.deepEqual(ok.remaining, []);
});

test('verifyMacRemoteRestore: a still-blocked port or a dead listener is named, not glossed', () => {
  const stillBlocked = 'pass in quick on utun proto tcp from any to any port 5900\nblock drop in quick proto tcp from any to any port 5900';
  const v = verifyMacRemoteRestore({
    netstatStdout: NETSTAT_DEAD, // no listener — the owner cannot reconnect
    netstatCode: 0,
    allowScreenSharing: '1',
    vncFileExists: true,
    anchorRules: stillBlocked,
    expectScreenSharingOn: true,
  });
  assert.equal(v.clean, false);
  assert.ok(v.remaining.some((r) => /anchor still carries 5900 rules/.test(r)));
  assert.ok(v.remaining.some((r) => /VNCSettings\.txt still exists/.test(r)));
  assert.ok(v.remaining.some((r) => /not LISTENING on 5900/.test(r)));
});

test('verifyMacRemoteRestore: prior-OFF expects the service off', () => {
  const v = verifyMacRemoteRestore({
    netstatStdout: NETSTAT_DEAD,
    netstatCode: 0,
    allowScreenSharing: '0',
    vncFileExists: false,
    anchorRules: '',
    expectScreenSharingOn: false,
  });
  assert.equal(v.clean, true);
  const wrongOn = verifyMacRemoteRestore({
    netstatStdout: NETSTAT_LISTENING_NO_SESSIONS,
    netstatCode: 0,
    allowScreenSharing: '1',
    vncFileExists: false,
    anchorRules: '',
    expectScreenSharingOn: false,
  });
  assert.equal(wrongOn.clean, false);
  assert.ok(wrongOn.remaining.some((r) => /read back ON/.test(r)));
});

// ── 5. CLI behavior pins (source-level, the suite’s convention) ─────────────
test('the enable warns about the live-session drop BEFORE asking for the password', () => {
  const idx = SRC('src/index.ts');
  const warningAt = idx.indexOf('RUNNING THIS WILL DISCONNECT LIVE SCREEN-SHARING SESSIONS');
  const promptAt = idx.indexOf("readSecret('New VNC password");
  assert.ok(warningAt > 0, 'the drop warning exists');
  assert.ok(promptAt > warningAt, 'the warning precedes the password prompt — the owner sees it before committing');
  const liveCountAt = idx.indexOf('liveVncSessions > 0');
  assert.ok(liveCountAt > 0 && liveCountAt < promptAt, 'live sessions are counted and reported pre-prompt');
});

test('the enable captures the pre-enable state and persists it BEFORE the plan runs', () => {
  const idx = SRC('src/index.ts');
  const captureAt = idx.indexOf('captureMacRemotePreEnableState(realMacRemoteIo)');
  const planAt = idx.indexOf('planMacRemoteEnable({ vncPassword');
  const backupAt = idx.indexOf('preEnable: prior');
  assert.ok(captureAt > 0);
  assert.ok(planAt > captureAt, 'capture precedes the plan');
  assert.ok(backupAt > 0 && backupAt < planAt, 'the backup is persisted before the first privileged step');
});

test('both enable failure paths roll back to the PRIOR STATE, not a blind revert, and print the recipe', () => {
  const idx = SRC('src/index.ts');
  // The failed-steps path and the self-check path.
  const restores = idx.match(/planMacRemoteRestore\(prior, tunnelInterface\)/g) || [];
  assert.equal(restores.length, 2, 'exactly the two enable rollback paths restore the prior state');
  assert.ok(!/planMacRemoteRevert\(tunnelInterface\)/.test(idx), 'the enable never blind-reverts on a failure (5945f239: the owner may be USING Screen Sharing)');
  const recipeUses = idx.match(/REMOTE_ACCESS_RECOVERY_RECIPE\)/g) || [];
  assert.ok(recipeUses.length >= 3, 'the recipe prints on every failure path (2 enable + disable)');
});

test('the enable self-verifies the 5900 listener before ever printing that the channel is up', () => {
  const idx = SRC('src/index.ts');
  const verifyAt = idx.indexOf('verifyMacRemoteEnableLanded({');
  const upAt = idx.indexOf('The channel is up and firewalled to the tunnel.');
  const selfCheckPassedAt = idx.indexOf('SELF-CHECK PASSED');
  assert.ok(verifyAt > 0, 'the self-check call exists');
  assert.ok(upAt > verifyAt, '“up” is only printed after the self-check');
  assert.ok(selfCheckPassedAt > 0 && selfCheckPassedAt < upAt);
  assert.match(idx, /SELF-CHECK FAILED: the service is NOT accepting connections/, 'the mishap shape is named in the failure path');
});

test('completion reports prelogin_input honestly (the channel never gives the agent login-window input)', () => {
  const idx = SRC('src/index.ts');
  const honestAt = idx.indexOf('Honest limits, stated at completion:');
  // The OUTPUT line (not the comment above it) is the pin: the preamble is
  // easy to write and forget at the end; the completion print is the honest
  // report the owner actually reads.
  const preloginAt = idx.indexOf('STILL cannot type at the login window — prelogin_input stays');
  assert.ok(honestAt > 0, 'the completion block exists');
  assert.ok(preloginAt > honestAt, 'prelogin_input is restated AT completion, not only in the preamble');
  assert.match(idx, /an OPERATOR through the tunnel, not the agent/);
});

test('disable restores the recorded prior state when one exists', () => {
  const idx = SRC('src/index.ts');
  assert.match(idx, /planMacRemoteRestore\(prior, iface\)/, 'disable uses the restore plan');
  assert.match(idx, /verifyMacRemoteRestore\(\{/, 'disable verifies the restore branch');
  assert.match(idx, /YOUR Screen Sharing is ON again/, 'the prior-ON outcome is stated to the owner');
});

test('a RE-ENABLE must not clobber the original pre-enable record (adversarial-review finding 2)', () => {
  const idx = SRC('src/index.ts');
  const guardAt = idx.indexOf('const reEnable = config.remoteAccess?.enabled === true && !!config.remoteAccess?.preEnable;');
  const priorAt = idx.indexOf('const prior = reEnable ? config.remoteAccess!.preEnable! : freshCapture;');
  const backupAt = idx.indexOf('preEnable: prior');
  assert.ok(guardAt > 0, 'the re-enable guard exists');
  assert.ok(priorAt > guardAt, 'the guard decides what `prior` means');
  assert.ok(backupAt > priorAt, 'the persisted record follows the guard — the ORIGINAL pre-enable state survives a re-enable');
  // The LIVE warning still keys off the FRESH capture, not the stale record.
  assert.ok(idx.indexOf('freshCapture.liveVncSessions > 0') > 0);
});

test('failure paths leave the config honestly not-enabled (finding 2b) and print rollback outcomes (finding 3)', () => {
  const idx = SRC('src/index.ts');
  const honestFailures = idx.match(/\.\.\.config\.remoteAccess, enabled: false, preEnable: prior/g) || [];
  assert.equal(honestFailures.length, 2, 'both enable failure paths clear `enabled`');
  assert.match(idx, /ROLLBACK STEP FAILED/, 'a failed rollback step is VISIBLE, not silently discarded');
});

test('the unattended devices runbook is present at repo root', () => {
  const doc = readFileSync(join(pkgRoot, '..', '..', 'docs', 'UNATTENDED_DEVICES.md'), 'utf8');
  assert.ok(doc.length > 500, 'docs/UNATTENDED_DEVICES.md exists and is populated');
});

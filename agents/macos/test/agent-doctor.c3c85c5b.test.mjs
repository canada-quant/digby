/**
 * digby-agent doctor + daemon control socket (ticket c3c85c5b) — the CLI
 * surface manifest, the doctor report, the pane-title version table, the
 * never-silent pane opener, the fda-check exit-code contract, and the
 * control-socket round-trip.
 *
 * THE WHY (the ticket's core defect): TCC attributes a permission probe to
 * the RESPONSIBLE process — the launching shell's Terminal, not the
 * launchd-run DigbyAgent daemon that holds the grant — so `fda-check`/
 * `status` typed in a terminal printed FDA_MISSING on a granted Mac. The
 * doctor path therefore asks the daemon over a local control socket, and
 * the CLI-context fallback LABELS itself as the shell's context.
 *
 * Linux-pure by contract (CI runs ubuntu-latest): no osascript/open/
 * sw_vers/sqlite3 is executed — subprocess executors are injected fakes,
 * the control socket runs on a real tmpdir Unix socket (that IS portable),
 * and macOS-only wiring is pinned by source-bytes assertions.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile as realExecFile } from 'node:child_process';
import { mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as netCreateServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(here, '..');
const repoRoot = join(pkgRoot, '..', '..');
const SRC = (rel) => readFileSync(join(pkgRoot, rel), 'utf8');

const indexSrc = SRC('src/index.ts');
const installSh = SRC('install.sh');
const readmeMd = SRC('README.md');
const helpInstallMd = readFileSync(
  join(repoRoot, 'frontend', 'content', 'help', 'imessage-agent-install.md'),
  'utf8',
);

// Pure pieces from the BUILT tree (npm test runs `npm run build` first).
const { CLI_COMMANDS, usageBanner } = await import(join(pkgRoot, 'dist', 'cli-commands.js'));
const {
  paneTitleFor,
  openPaneWithFallback,
  PANE_URLS,
} = await import(join(pkgRoot, 'dist', 'permissions.js'));
const {
  parseMacOSProductVersion,
  buildDoctorReport,
  renderDoctorReport,
  fdaCheckVerdict,
  isDoctorReportShape,
  daemonStartHint,
  DAEMON_DOWN_WARNING,
  DOCTOR_PANES,
  resolveDoctorPane,
} = await import(join(pkgRoot, 'dist', 'doctor.js'));
const {
  startAgentControlServer,
  askAgentControl,
  agentControlSocketPath,
} = await import(join(pkgRoot, 'dist', 'agent-control.js'));

// ── 1. The CLI manifest: banner ↔ dispatch ↔ docs can never drift ───────────

/** main()'s switch only (execute()'s RPC cases like 'calendar_consent_status'
 *  are the BACKEND vocabulary, not CLI subcommands — slice from the main()
 *  definition, which is the last function in the file). */
function mainSwitchCases() {
  const at = indexSrc.indexOf('async function main(): Promise<void> {');
  assert.ok(at > 0, 'main() exists in index.ts');
  const body = indexSrc.slice(at);
  const names = [];
  for (const m of body.matchAll(/case '([a-zA-Z_-]+)':/g)) names.push(m[1]);
  return names;
}

test('c3c85c5b: every case in main() is a documented CLI_COMMANDS row', () => {
  const manifest = new Set(CLI_COMMANDS.map((c) => c.name));
  const cases = mainSwitchCases();
  assert.ok(cases.length >= 10, `expected the full CLI surface, found ${cases.length}`);
  for (const name of cases) {
    assert.ok(manifest.has(name), `case '${name}' in main() has no CLI_COMMANDS row (dead dispatch)`);
  }
});

test('c3c85c5b: every CLI_COMMANDS row has a case in main() (no dead manifest rows)', () => {
  const cases = new Set(mainSwitchCases());
  for (const c of CLI_COMMANDS) {
    assert.ok(cases.has(c.name), `CLI_COMMANDS row '${c.name}' has no case in main() (documented but not dispatchable)`);
  }
});

test('c3c85c5b: the usage banner names every command on its first line', () => {
  const banner = usageBanner();
  const firstLine = banner.split('\n')[0];
  assert.match(firstLine, /^Usage: digby-agent </, 'first line is the Usage line');
  for (const c of CLI_COMMANDS) {
    assert.ok(firstLine.includes(c.name), `banner first line must name '${c.name}'`);
  }
  // The previously-missing commands are present (the observation-2 defect).
  for (const must of ['unattended', 'remote-access', 'calendar_consent_status', 'doctor']) {
    assert.ok(CLI_COMMANDS.some((c) => c.name === must), `CLI_COMMANDS must contain '${must}'`);
  }
  // One line per command — commands with a `usage` carry the sub-parser's
  // EXACT syntax on the command line plus a 10-space summary continuation
  // (2f775bfa's verified-surface rule, merged); plain commands render
  // `  <name>  <summary>` aligned.
  for (const c of CLI_COMMANDS) {
    if (c.usage) {
      assert.match(banner, new RegExp(`^  ${c.name} ${escapeRe(c.usage)}$`, 'm'),
        `the Commands block carries the exact syntax for '${c.name}'`);
      assert.match(banner, new RegExp(`^ {10}${escapeRe(c.summary)}$`, 'm'),
        `the Commands block has the summary line for '${c.name}'`);
    } else {
      assert.match(banner, new RegExp(`^  ${c.name} {2,}${escapeRe(c.summary)}$`, 'm'),
        `the Commands block has an aligned line for '${c.name}'`);
    }
  }
  // The dispatched surface and the banner are the same list.
  assert.match(indexSrc, /console\.log\(usageBanner\(\)\);/, 'main() default prints usageBanner()');
  assert.doesNotMatch(indexSrc, /Usage: digby-agent <pair\|run\|status/, 'the old hand-written banner line is gone');
});

test('c3c85c5b: docs drift — every documented `digby-agent <word>` / `dist/index.js <word>` is a real command', () => {
  const manifest = new Set(CLI_COMMANDS.map((c) => c.name));
  manifest.add('help'); // allowlist: the word "help" reads naturally in copy
  for (const [label, doc] of [['README.md', readmeMd], ['help/imessage-agent-install.md', helpInstallMd]]) {
    const seen = [];
    for (const m of doc.matchAll(/(?:digby-agent|dist\/index\.js)\s+([a-z_-]+)/g)) {
      seen.push(m[1]);
    }
    assert.ok(seen.length > 0, `${label} mentions the CLI at all`);
    for (const word of seen) {
      assert.ok(manifest.has(word),
        `${label} documents 'digby-agent ${word}' but '${word}' is not a CLI command (docs drift)`);
    }
  }
});

test('c3c85c5b: daemonStartHint names the REAL launchd label from install.sh', () => {
  const m = /LABEL="([a-z.]+)"/.exec(installSh);
  assert.ok(m, 'install.sh defines LABEL=');
  const label = m[1];
  assert.ok(daemonStartHint().includes(label), 'the hint quotes the real label (never a guess)');
  assert.match(daemonStartHint(), /launchctl kickstart -k gui\/\$\(id -u\)\//, 'the kickstart line shape');
});

// ── 2. paneTitleFor — the version-aware pane title layer ─────────────────────

test('c3c85c5b: paneTitleFor is version-aware for screen-recording only', () => {
  assert.equal(paneTitleFor('screen-recording', 14), 'Screen Recording', 'macOS 14 keeps the old title');
  assert.equal(paneTitleFor('screen-recording', 15), 'Screen & System Audio Recording', 'macOS 15 renamed the pane');
  assert.equal(paneTitleFor('screen-recording', 26), 'Screen & System Audio Recording', 'macOS 26 (the 15→26 jump) keeps the new title');
  assert.equal(paneTitleFor('screen-recording', null), 'Screen & System Audio Recording',
    'unknown macOS gets the NEW title — current macOS is ≥15 and the old title misdirects');
  // Every other pane is unchanged on 15 (and on 26).
  for (const pane of ['accessibility', 'full-disk-access', 'calendars', 'input-monitoring', 'automation']) {
    assert.equal(paneTitleFor(pane, 15), paneTitleFor(pane, 14), `${pane} title is not version-keyed`);
  }
});

// ── 3. parseMacOSProductVersion ──────────────────────────────────────────────

test('c3c85c5b: parseMacOSProductVersion reads the leading integer, tolerates whitespace', () => {
  assert.equal(parseMacOSProductVersion('14.7.2'), 14);
  assert.equal(parseMacOSProductVersion('26.0'), 26);
  // raw `sw_vers -productVersion` stdout carries the trailing newline
  assert.equal(parseMacOSProductVersion('26\n'), 26);
  assert.equal(parseMacOSProductVersion('  14.7.2\n'), 14, 'leading whitespace tolerated');
  assert.equal(parseMacOSProductVersion('garbage'), null);
  assert.equal(parseMacOSProductVersion(''), null);
});

// ── 4. openPaneWithFallback — the never-silent opener (injected execFile) ────

/** Build a fake execFile that answers per (command,args) with scripted outcomes.
 *  Outcomes: {code, stdout, stderr} — an Error is raised when code !== 0
 *  (child_process semantics: non-zero exit surfaces as err). */
function fakeExecFile(script) {
  const calls = [];
  const fn = (cmd, args, opts, cb) => {
    calls.push([cmd, args]);
    const key = args[0];
    const out = script(key) ?? { code: 0, stdout: '', stderr: '' };
    setImmediate(() => {
      if (out.code === 0) cb(null, out.stdout, out.stderr);
      else cb(Object.assign(new Error(`exited ${out.code}`), { code: out.code }), out.stdout, out.stderr);
    });
  };
  fn.calls = calls;
  return fn;
}

test('c3c85c5b: openPaneWithFallback — pane URL succeeds on the first rung', async () => {
  const fx = fakeExecFile(() => ({ code: 0, stdout: '', stderr: '' }));
  const r = await openPaneWithFallback('full-disk-access', { execFile: fx });
  assert.equal(r.opened, true);
  assert.equal(r.method, 'pane-url');
  assert.deepEqual(r.attempts, ['pane-url → exit 0'], 'one attempt, recorded as exit 0');
  assert.deepEqual(fx.calls, [['open', [PANE_URLS['full-disk-access']]]], 'rung 1 uses the centralized PANE_URLS entry');
});

test('c3c85c5b: openPaneWithFallback — pane URL fails, security pane wins, both recorded', async () => {
  const fx = fakeExecFile((key) =>
    key === PANE_URLS['accessibility']
      ? { code: 1, stdout: '', stderr: 'open: could not open the pane' }
      : { code: 0, stdout: '', stderr: '' },
  );
  const r = await openPaneWithFallback('accessibility', { execFile: fx });
  assert.equal(r.opened, true);
  assert.equal(r.method, 'security-pane');
  assert.equal(r.attempts.length, 2, 'both attempts recorded — never silent');
  assert.match(r.attempts[0], /^pane-url → failed: /, 'the failed rung says why');
  assert.equal(r.attempts[1], 'security-pane → exit 0');
});

test('c3c85c5b: openPaneWithFallback — a zero exit with stderr still fails that rung', async () => {
  // "open exits 0 while nothing appeared" is the silent-failure shape the
  // chain exists to kill: non-empty stderr = failure of the attempt.
  const fx = fakeExecFile((key) =>
    key === PANE_URLS['calendars']
      ? { code: 0, stdout: '', stderr: 'warning: deprecated URL scheme' }
      : { code: 0, stdout: '', stderr: '' },
  );
  const r = await openPaneWithFallback('calendars', { execFile: fx });
  assert.equal(r.method, 'security-pane', 'the stderr-noisy rung did not win');
  assert.match(r.attempts[0], /^calendars-pane|^pane-url → failed: /, 'recorded as a failure');
});

test('c3c85c5b: openPaneWithFallback — all three rungs fail, honestly', async () => {
  const fx = fakeExecFile(() => ({ code: 1, stdout: '', stderr: 'nope' }));
  const r = await openPaneWithFallback('automation', { execFile: fx });
  assert.equal(r.opened, false);
  assert.equal(r.method, 'failed');
  assert.equal(r.attempts.length, 3, 'all three rungs recorded');
  assert.deepEqual(fx.calls.map((c) => c[1][1] ?? c[1][0]), [
    PANE_URLS['automation'],
    'x-apple.systempreferences:com.apple.preference.security',
    'System Settings',
  ], 'the chain is: pane URL → generic security pane → System Settings app');
});

// ── 5. fdaCheckVerdict — the exit-code contract install.sh depends on ────────

test('c3c85c5b: fdaCheckVerdict pins the 0/3/4 exit-code contract', () => {
  // daemon answered granted → FDA_OK, 0
  assert.deepEqual(fdaCheckVerdict({ daemon: { ok: true }, shell: { ok: false } }), { label: 'FDA_OK', exitCode: 0 });
  // daemon answered denied → FDA_MISSING, 3 (authoritative, pid named)
  const denied = fdaCheckVerdict({ daemon: { ok: false, error: 'Full Disk Access is not granted', pid: 4242 }, shell: { ok: false } });
  assert.equal(denied.exitCode, 3);
  assert.match(denied.label, /^FDA_MISSING: Full Disk Access is not granted \(daemon pid 4242 — authoritative\)$/);
  // daemon unreachable + shell reads OK → FDA_OK, 0 (pre-c3c85c5b semantics kept)
  assert.deepEqual(fdaCheckVerdict({ daemon: null, shell: { ok: true } }), { label: 'FDA_OK', exitCode: 0 });
  // daemon unreachable + shell reads denied → FDA_UNVERIFIED, 4 — a shell
  // denial does NOT prove the daemon's grant missing (TCC responsible-process)
  const unverified = fdaCheckVerdict({ daemon: null, shell: { ok: false, error: 'denied' }, sockPath: '/tmp/x.sock' });
  assert.equal(unverified.exitCode, 4);
  assert.match(unverified.label, /^FDA_UNVERIFIED: agent daemon not reachable at \/tmp\/x\.sock; this shell's TCC context reads denied, which does NOT prove the daemon's grant is missing$/);
});

test('c3c85c5b review round 2 (m2): a reachable-but-ERRORED daemon probe is FDA_UNVERIFIED, never authoritative MISSING', () => {
  // The daemon ANSWERED but its chat.db op errored (the control-socket
  // envelope's ok:false). The old code reported that as authoritative
  // FDA_MISSING (exit 3) — a failed probe is not a verified denial, and
  // install.sh must never walk the add-the-file dance over one.
  const v = fdaCheckVerdict({
    daemon: { ok: false, probeFailed: true, error: 'agent control op failed: boom' },
    shell: { ok: false, error: 'denied' },
    sockPath: '/tmp/x.sock',
  });
  assert.equal(v.exitCode, 4, 'an errored probe is UNVERIFIED, not MISSING');
  assert.match(v.label, /^FDA_UNVERIFIED: the daemon is reachable at \/tmp\/x\.sock but its chat\.db probe failed: agent control op failed: boom \(not authoritative — a failed probe is not a verified denial\)$/);
  // The clean-denial arm is UNCHANGED: the daemon's own denied answer stays
  // authoritative exit 3 (pid named).
  const denied = fdaCheckVerdict({ daemon: { ok: false, error: 'not granted', pid: 4242 }, shell: { ok: false } });
  assert.equal(denied.exitCode, 3);
  assert.match(denied.label, /\(daemon pid 4242 — authoritative\)$/);
});

test('c3c85c5b: install.sh distinguishes exit 4 (unverified) from exit 3 (missing)', () => {
  assert.match(installSh, /FDA_RC=\$[?]/, 'the probe exit code is captured');
  assert.match(installSh, /elif \[\[ "\$FDA_RC" = "4" \]\]/, 'exit 4 has its own branch');
  assert.match(installSh, /Could not verify Full Disk Access \(agent daemon not reachable yet\)/, 'the unverified branch says so');
  assert.match(installSh, /fda-check/, 'the probe still runs (51d8dbe0)');
  assert.match(installSh, /if \[\[ "\$FDA_OK" != "1" \]\]/, 'the 933e6ca4 restart gate is unchanged');
});

// ── 6. buildDoctorReport — the stable output shape ───────────────────────────

const reportInput = {
  source: 'daemon',
  agentVersion: '0.9.32',
  daemon: { pid: 4242, entry: '/agent/dist/index.js' },
  macosVersion: 26,
  permissions: {
    'full-disk-access': true,
    accessibility: true,
    'screen-recording': false,
    'input-monitoring': null,
  },
  automationDeniedObserved: false,
  consentEpisode: null,
  tccRows: null,
  execPath: '/agent/bin/DigbyAgent',
};

test('c3c85c5b: buildDoctorReport — 6 permission entries, stable fields, honest unknowns', () => {
  const r = buildDoctorReport(reportInput);
  assert.equal(r.agentVersion, '0.9.32');
  assert.equal(r.source, 'daemon');
  assert.equal(r.daemon.pid, 4242);
  assert.equal(r.binary.tccName, 'DigbyAgent');
  assert.equal(r.macosVersion, 26);
  assert.ok(/^\d{4}-\d{2}-\d{2}T/.test(r.generatedAt), 'generatedAt is ISO');
  const panes = Object.keys(r.permissions);
  assert.equal(panes.length, 6, '5 TCC panes + automation');
  for (const pane of DOCTOR_PANES) {
    const e = r.permissions[pane];
    assert.ok(e, `entry for ${pane}`);
    assert.equal(e.fixableByHumanOnly, true, `${pane} is fixable by a human only`);
    assert.ok(typeof e.probe === 'string' && e.probe.length > 0, `${pane} names its probe`);
    assert.ok(e.paneTitle && e.paneUrl, `${pane} carries pane title + URL`);
  }
  assert.equal(r.permissions['full-disk-access'].granted, true);
  assert.equal(r.permissions['full-disk-access'].probe, 'chat.db open inside the daemon process');
  assert.equal(r.permissions['screen-recording'].granted, false);
  assert.equal(r.permissions['screen-recording'].paneTitle, 'Screen & System Audio Recording', 'macOS 26 title');
  assert.equal(r.permissions['input-monitoring'].granted, null, 'input-monitoring unknown reads null, never a guess');
  assert.equal(r.permissions.calendars.granted, null, 'calendar latch absent → null');
  assert.equal(r.permissions.automation.granted, null, 'never-observed automation reads null');
  assert.equal(
    r.permissions.automation.probe,
    'observed automation attempts (never freshly probed — a probe would fire a TCC prompt)',
  );
  assert.deepEqual(r.warnings, [], 'a daemon report carries no daemon-down warning');
});

test('c3c85c5b: buildDoctorReport — cli-context warns loudly; a denial observation reads false', () => {
  const r = buildDoctorReport({
    ...reportInput,
    source: 'cli-context',
    daemon: null,
    automationDeniedObserved: true,
    macosVersion: null,
  });
  assert.equal(r.source, 'cli-context');
  assert.equal(r.daemon, null);
  assert.equal(r.warnings.length, 1);
  assert.equal(r.warnings[0], DAEMON_DOWN_WARNING, 'the loud warning is the pinned text');
  assert.match(DAEMON_DOWN_WARNING, /launchctl kickstart -k gui\/\$\(id -u\)\/com\.digby\.agent/, 'it carries the launchctl hint');
  assert.equal(r.permissions.automation.granted, false, 'an OBSERVED automation denial reads false');
  assert.equal(r.permissions['screen-recording'].paneTitle, 'Screen & System Audio Recording', 'unknown macOS → new title');
  assert.equal(r.permissions['full-disk-access'].probe.includes('CLI process'), true, 'the shell probe is labelled as the CLI context');
});

test('c3c85c5b: renderDoctorReport — human output with pane titles, marks, and the warning', () => {
  const daemonText = renderDoctorReport(buildDoctorReport(reportInput));
  assert.match(daemonText, /source: daemon \(pid 4242, v0\.9\.32\)/, 'header names the daemon');
  assert.match(daemonText, /✓ granted\s+Accessibility/);
  assert.match(daemonText, /✗ MISSING\s+Screen & System Audio Recording/);
  assert.match(daemonText, /\? unknown\s+Input Monitoring/);
  assert.match(daemonText, /digby-agent doctor --open full-disk-access/, 'the fix hint names the subcommand');
  const cliText = renderDoctorReport(buildDoctorReport({ ...reportInput, source: 'cli-context', daemon: null }));
  assert.match(cliText, /source: cli-context/);
  assert.match(cliText, /⚠ daemon not reachable/, 'the loud warning renders');
  assert.match(cliText, /launchctl kickstart -k gui\/\$\(id -u\)\/com\.digby\.agent/, 'the launchctl hint renders');
});

test('c3c85c5b: resolveDoctorPane resolves ids and labels case-insensitively', () => {
  assert.equal(resolveDoctorPane('full-disk-access'), 'full-disk-access');
  assert.equal(resolveDoctorPane('Full Disk Access'), 'full-disk-access');
  assert.equal(resolveDoctorPane('FULL-DISK-ACCESS'), 'full-disk-access');
  assert.equal(resolveDoctorPane('screen & system audio recording'), 'screen-recording', 'the macOS 15+ title resolves');
  assert.equal(resolveDoctorPane('nope'), null);
  assert.equal(resolveDoctorPane(''), null);
});

// ── 7. The control socket round-trip (real Unix socket in tmpdir) ────────────

const SOCK_DIR = mkdtempSync(join(tmpdir(), 'digby-c3c85c5b-'));
const SOCK_PATH = join(SOCK_DIR, 'agent-control.sock');
const savedSockEnv = process.env.DIGBY_AGENT_CONTROL_SOCK_PATH;

const fakeOps = {
  doctor: async () => ({ pid: 4242, permissions: { fda: true }, fake: 'doctor-result' }),
  calendarConsentStatus: async () => ({ consent: { state: 'granted' }, readable: true, client: 'test' }),
  chatdb: () => ({ ok: true, pid: 4242, version: '0.9.32' }),
};

test('c3c85c5b: askAgentControl round-trips one op through a live server', async () => {
  process.env.DIGBY_AGENT_CONTROL_SOCK_PATH = SOCK_PATH;
  try {
    assert.equal(agentControlSocketPath(), SOCK_PATH, 'the env override is the test seam');
    const server = await startAgentControlServer(fakeOps);
    assert.ok(server, 'the server binds on a fresh path');
    assert.equal(server.path, SOCK_PATH);
    const res = await askAgentControl('doctor');
    assert.ok(res, 'the client got a response');
    assert.equal(res.ok, true);
    assert.equal(res.op, 'doctor');
    assert.deepEqual(res.result, { pid: 4242, permissions: { fda: true }, fake: 'doctor-result' });
    const cal = await askAgentControl('calendar_consent_status');
    assert.equal(cal.ok, true);
    assert.deepEqual(cal.result, { consent: { state: 'granted' }, readable: true, client: 'test' });
    const chat = await askAgentControl('chatdb');
    assert.deepEqual(chat.result, { ok: true, pid: 4242, version: '0.9.32' });
    await server.close();
  } finally {
    process.env.DIGBY_AGENT_CONTROL_SOCK_PATH = savedSockEnv;
  }
});

test('c3c85c5b: a closed server → askAgentControl returns null fast (never hangs)', async () => {
  process.env.DIGBY_AGENT_CONTROL_SOCK_PATH = SOCK_PATH;
  try {
    const server = await startAgentControlServer(fakeOps);
    await server.close();
    const t0 = Date.now();
    const res = await askAgentControl('doctor');
    const elapsed = Date.now() - t0;
    assert.equal(res, null, 'no server → null');
    assert.ok(elapsed < 4000, `3 fast-failing retries must stay fast (took ${elapsed}ms)`);
  } finally {
    process.env.DIGBY_AGENT_CONTROL_SOCK_PATH = savedSockEnv;
  }
});

test('c3c85c5b: rebind on the SAME path after close (stale-file reclaim path)', async () => {
  process.env.DIGBY_AGENT_CONTROL_SOCK_PATH = SOCK_PATH;
  try {
    // A crash-leftover: the file exists but nothing answers.
    writeFileSync(SOCK_PATH, 'not a socket', { mode: 0o600 });
    const server = await startAgentControlServer(fakeOps);
    assert.ok(server, 'a stale file is unlinked and the socket rebinds');
    const res = await askAgentControl('doctor');
    assert.equal(res?.ok, true, 'the rebound server answers');
    await server.close();
    // And a clean restart on the now-clean path answers too.
    const server2 = await startAgentControlServer(fakeOps);
    assert.ok(server2, 'rebind after a clean close');
    const res2 = await askAgentControl('chatdb');
    assert.equal(res2?.result?.ok, true);
    await server2.close();
  } finally {
    process.env.DIGBY_AGENT_CONTROL_SOCK_PATH = savedSockEnv;
  }
});

test('c3c85c5b: a second server while one is live yields WITHOUT unlinking', async () => {
  process.env.DIGBY_AGENT_CONTROL_SOCK_PATH = SOCK_PATH;
  try {
    const first = await startAgentControlServer(fakeOps);
    assert.ok(first);
    const second = await startAgentControlServer(fakeOps);
    assert.equal(second, null, 'the live socket is never stolen');
    // Review round 2 (M1): the OLD assert ran before the deferred unlink
    // could land — the reviewer measured the unlink ~10 ms AFTER the yield
    // (a race-masked green). Give the event loop real time to run any
    // deferred cleanup, THEN assert the live socket survived it.
    await new Promise((r) => setTimeout(r, 250));
    assert.ok(existsSync(SOCK_PATH), "the live daemon's socket file still exists after the yield settles");
    const res = await askAgentControl('doctor');
    assert.equal(res?.ok, true, 'the first daemon still answers after another server yielded');
    assert.equal(res?.result?.pid, 4242);
    await first.close();
    assert.ok(!existsSync(SOCK_PATH), "the OWNER's own close still unlinks its socket");
  } finally {
    process.env.DIGBY_AGENT_CONTROL_SOCK_PATH = savedSockEnv;
  }
});

test('c3c85c5b: the server refuses unknown ops in the envelope (never routes by caller key)', async () => {
  process.env.DIGBY_AGENT_CONTROL_SOCK_PATH = SOCK_PATH;
  try {
    const server = await startAgentControlServer(fakeOps);
    const res = await askAgentControl('reboot'); // not in the vocabulary
    assert.ok(res, 'the envelope answers');
    assert.equal(res.ok, false);
    assert.match(String(res.error), /unknown op/);
    await server.close();
  } finally {
    process.env.DIGBY_AGENT_CONTROL_SOCK_PATH = savedSockEnv;
  }
});

test('c3c85c5b review round 2 (m1): prototype-key ops are refused exactly like unknown ops', async () => {
  process.env.DIGBY_AGENT_CONTROL_SOCK_PATH = SOCK_PATH;
  try {
    const server = await startAgentControlServer(fakeOps);
    // A bare table[op] lookup routed these to Object.prototype members
    // ('constructor' answered ok:true result:{}, 'toString' returned a
    // string). Own keys only now — "unknown op refused" is literally true.
    for (const op of ['constructor', 'toString', 'isPrototypeOf', 'hasOwnProperty', '__proto__']) {
      const res = await askAgentControl(op);
      assert.ok(res, `the envelope answers for '${op}'`);
      assert.equal(res.ok, false, `prototype key '${op}' must NOT route`);
      assert.match(String(res.error), new RegExp(`^unknown op: ${op.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`),
        `'${op}' is refused as an unknown op`);
    }
    await server.close();
  } finally {
    process.env.DIGBY_AGENT_CONTROL_SOCK_PATH = savedSockEnv;
  }
});

// ── 0562fdf3: close()'s 500 ms fallback timer must never unlink a REBOUND socket ──
// The publish-agent-tarball.sh shape: consecutive servers on ONE path, closed and
// rebound back-to-back. The old close() left its 500 ms fallback armed after the
// normal server.close() settle, so its second cleanupSync() unlinked whatever
// server had re-bound the path within 500 ms of close() resolving.

test('0562fdf3: close() settles once — the 500 ms fallback never unlinks the next server on the same path', async () => {
  process.env.DIGBY_AGENT_CONTROL_SOCK_PATH = SOCK_PATH;
  try {
    const server1 = await startAgentControlServer(fakeOps);
    assert.ok(server1, 'server 1 binds on a fresh path');
    await server1.close();
    // Immediately rebind — inside the (former) 500 ms timer window.
    const server2 = await startAgentControlServer(fakeOps);
    try {
      assert.ok(server2, 'server 2 rebinds the same path immediately after close');
      // Wait PAST the fallback deadline (>600 ms) so any un-cleared timer would
      // have fired by now and unlinked server 2's live socket.
      await new Promise((r) => setTimeout(r, 650));
      assert.ok(existsSync(SOCK_PATH), 'the rebound server still owns its socket file >600 ms after close 1');
      const res = await askAgentControl('doctor');
      assert.equal(res?.ok, true, 'the rebound server still answers doctor past the old 500 ms deadline');
      assert.equal(res?.result?.pid, 4242, "the answer is server 2's, not a stale file");
    } finally {
      // On the failing path too: a live server left open would hold this
      // test process open long after the regression fires (the suite runs
      // with no per-test timeout).
      await server2?.close();
    }
    assert.ok(!existsSync(SOCK_PATH), "server 2's own close still unlinks its socket");
  } finally {
    process.env.DIGBY_AGENT_CONTROL_SOCK_PATH = savedSockEnv;
  }
});

// ── 8. The calendar_consent_status CLI surface, driven as a real child ───────

function runCli(args, env) {
  return new Promise((resolve) => {
    const child = realExecFile(
      process.execPath,
      [join(pkgRoot, 'dist', 'index.js'), ...args],
      { env: { ...process.env, ...env }, timeout: 30_000 },
      (err, stdout, stderr) => resolve({ code: err ? (err.code ?? 1) : 0, stdout, stderr }),
    );
    child.on('error', (e) => resolve({ code: 99, stdout: '', stderr: String(e) }));
  });
}

test('c3c85c5b: calendar_consent_status — CLI works through a live daemon and fails honestly without one', async () => {
  const deadPath = join(SOCK_DIR, 'no-server.sock');
  process.env.DIGBY_AGENT_CONTROL_SOCK_PATH = SOCK_PATH;
  const server = await startAgentControlServer(fakeOps);
  try {
    // Daemon answers → JSON + exit 0.
    const okRun = await runCli(['calendar_consent_status'], { DIGBY_AGENT_CONTROL_SOCK_PATH: SOCK_PATH });
    assert.equal(okRun.code, 0, `exit 0 with the daemon (stderr: ${okRun.stderr.slice(0, 300)})`);
    const parsed = JSON.parse(okRun.stdout);
    assert.equal(parsed.consent.state, 'granted');
    assert.equal(parsed.readable, true);
    // No daemon → the 2f775bfa in-process fallback (merged behavior: the
    // daemon is preferred, not required): same JSON shape, exit 0, with the
    // c3c85c5b context label + start hint on stderr.
    const failRun = await runCli(['calendar_consent_status'], { DIGBY_AGENT_CONTROL_SOCK_PATH: deadPath });
    assert.equal(failRun.code, 0, `exit 0 via the in-process fallback (stderr: ${failRun.stderr.slice(0, 200)})`);
    const fallback = JSON.parse(failRun.stdout);
    assert.deepEqual(Object.keys(fallback).sort(), ['client', 'consent', 'readable'], 'same shape as the daemon answer');
    assert.match(failRun.stderr, /the daemon is not reachable/);
    assert.match(failRun.stderr, /launchctl kickstart -k gui\/\$\(id -u\)\/com\.digby\.agent/, 'the warning teaches the fix');
  } finally {
    await server.close();
    process.env.DIGBY_AGENT_CONTROL_SOCK_PATH = savedSockEnv;
  }
});

test('c3c85c5b: doctor on a daemon-less box degrades to the labelled cli-context report', async () => {
  const deadPath = join(SOCK_DIR, 'no-server-2.sock');
  const run = await runCli(['doctor'], { DIGBY_AGENT_CONTROL_SOCK_PATH: deadPath });
  assert.equal(run.code, 0, 'doctor never crashes when the daemon is down');
  assert.match(run.stdout, /source: cli-context/, 'the report labels its context');
  assert.match(run.stdout, /⚠ daemon not reachable/, 'the loud warning prints');
  assert.match(run.stdout, /digby-agent doctor --open/, 'the fix hint prints');
  assert.match(run.stdout, /✗ MISSING|✓ granted|\? unknown/, 'verdict marks render');
});

test('c3c85c5b: a bogus subcommand prints the banner and exits 1', async () => {
  const run = await runCli(['bogus-subcommand'], {});
  assert.equal(run.code, 1);
  assert.match(run.stdout, /^Usage: digby-agent </);
  for (const c of CLI_COMMANDS) {
    assert.ok(run.stdout.includes(c.name), `banner names '${c.name}'`);
  }
});

// ── 9. Review round 2 (M2/m2): a daemon that ANSWERS garbage never crashes the CLI ──

test('c3c85c5b review round 2 (M2): isDoctorReportShape accepts a real report, rejects malformed ones', () => {
  const real = buildDoctorReport({
    source: 'daemon',
    agentVersion: '0.9.32',
    daemon: { pid: 4242, entry: '/agent/dist/index.js' },
    macosVersion: 26,
    permissions: { 'full-disk-access': true, accessibility: true, 'screen-recording': false, 'input-monitoring': null },
    automationDeniedObserved: false,
    consentEpisode: null,
    tccRows: null,
    execPath: '/agent/dist/index.js',
  });
  assert.equal(isDoctorReportShape(real), true, 'a built report passes');
  for (const bad of [
    {},
    null,
    'a string',
    { source: 'daemon', agentVersion: 'x' }, // missing binary/permissions/warnings
    { source: 'weird', agentVersion: 'x', binary: { path: 'p', tccName: 'n' }, permissions: {}, warnings: [] }, // bad source
    { source: 'daemon', agentVersion: 7, binary: { path: 'p', tccName: 'n' }, permissions: {}, warnings: [] }, // version not a string
    { source: 'daemon', agentVersion: 'x', binary: { path: 'p' }, permissions: {}, warnings: [] }, // tccName missing
    { source: 'daemon', agentVersion: 'x', binary: { path: 'p', tccName: 'n' }, permissions: {}, warnings: 'nope' }, // warnings not an array
  ]) {
    assert.equal(isDoctorReportShape(bad), false, `malformed report rejected: ${JSON.stringify(bad)?.slice(0, 60)}`);
  }
});

test('c3c85c5b review round 2 (M2): doctor vs a garbage-answering daemon — no crash, labelled fallback', async () => {
  // A raw net server that ANSWERS the doctor op with a non-report object —
  // the version-skew / spoofed-socket case the reviewer crashed on: the
  // old CLI trusted any object and renderDoctorReport threw a raw TypeError.
  const garbageSock = join(SOCK_DIR, 'garbage-daemon.sock');
  const garbage = netCreateServer((s) => {
    s.on('data', () => {
      s.write(JSON.stringify({ ok: true, op: 'doctor', result: { some: 'garbage' } }) + '\n');
      s.end();
    });
  });
  await new Promise((r) => garbage.listen(garbageSock, r));
  try {
    const run = await runCli(['doctor'], { DIGBY_AGENT_CONTROL_SOCK_PATH: garbageSock });
    assert.equal(run.code, 0, `exit 0, never a crash (stderr: ${run.stderr.slice(0, 300)})`);
    assert.doesNotMatch(run.stderr, /TypeError/, 'no raw TypeError reaches the user');
    assert.match(run.stdout, /source: cli-context/, "falls back to the CLI process's own context");
    assert.match(run.stdout, /MALFORMED doctor report/, 'and says the daemon answered garbage');
  } finally {
    garbage.close();
  }
});

test('c3c85c5b review round 2 (m2): fda-check vs an error-answering daemon — exit 4, honest label', async () => {
  // The daemon ANSWERS, but with an op-error envelope (ok:false). The old
  // CLI labeled that authoritative FDA_MISSING (exit 3) and install.sh
  // walked the add-the-file dance over a failed probe.
  const errSock = join(SOCK_DIR, 'error-daemon.sock');
  const errDaemon = netCreateServer((s) => {
    s.on('data', () => {
      s.write(JSON.stringify({ ok: false, op: 'chatdb', error: 'fake probe explosion' }) + '\n');
      s.end();
    });
  });
  await new Promise((r) => errDaemon.listen(errSock, r));
  try {
    const run = await runCli(['fda-check'], { DIGBY_AGENT_CONTROL_SOCK_PATH: errSock });
    assert.equal(run.code, 4, `exit 4 — unverified, not a fake MISSING (stdout: ${run.stdout.slice(0, 200)})`);
    assert.match(run.stdout, /^FDA_UNVERIFIED: the daemon is reachable .* but its chat\.db probe failed: agent control op failed: fake probe explosion/);
    assert.doesNotMatch(run.stdout, /^FDA_MISSING/m, 'never reported as a verified missing grant');
  } finally {
    errDaemon.close();
  }
});

// Cleanup the scratch dir (tests above all run sequentially in this file).
test('c3c85c5b: scratch cleanup', () => {
  rmSync(SOCK_DIR, { recursive: true, force: true });
});

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

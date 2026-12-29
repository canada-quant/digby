/**
 * Ticket a52f7c08 replay (2026-12-02, agent 0.9.31 on mac-host) —
 * `digby-agent fda-check` run from a Terminal shell printed
 * "FDA_MISSING: Full Disk Access is not granted to this helper yet" while
 * the launchd-started DigbyAgent daemon was reading chat.db fine minutes
 * later (the platform's imessage tools returned live chats through the
 * bridge at 17:17Z; the System Settings pane showed DigbyAgent ON, Terminal
 * OFF). A wrong instruction to change a security setting that was already
 * correct — the exact failure mode this suite pins.
 *
 * ROOT CAUSE: macOS charges a TCC file-read to the chain's "responsible
 * process" — the app that LAUNCHED the process (Terminal.app), not the
 * executable's own entry — so the CLI's chat.db probe denied and the
 * diagnostic blamed the HELPER's grant for the LAUNCHING TERMINAL's
 * context.
 *
 * WHAT PROVES IT (layers, the 4e75cdea house idiom):
 *   1. REAL unit tests of the pure detector in dist/tcc-context.js — the
 *      TERM_PROGRAM/SSH taxonomy decides which verdict wording applies.
 *   2. REAL end-to-end replays of the CLI: spawn `node dist/index.js
 *      fda-check` with a Terminal-like env (the ticket's exact scenario) and
 *      with a launchd-like env. Linux CI has no ~/Library/Messages/chat.db,
 *      so the probe DENIES deterministically — exactly the branch both
 *      verdicts turn on; the env alone decides the attribution context.
 *      Terminal-like → FDA_UNVERIFIED (exit 4), never FDA_MISSING;
 *      launchd-like → FDA_MISSING (exit 3), where the claim is valid.
 *   3. SOURCE-BYTES pins on the wiring/semantics that cannot execute here:
 *      the daemon stamp line, install.sh's exit-0-only consumer, the
 *      version-log entry.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(here, '..');
const SRC = (rel) => readFileSync(join(pkgRoot, rel), 'utf8');
const indexSrc = SRC('src/index.ts');
const chatdbSrc = SRC('src/chatdb.ts');
const configSrc = SRC('src/config.ts');
const installSh = SRC('install.sh');

// Pure pieces from the BUILT tree (npm test runs `npm run build` first).
const { cliTccAttribution } = await import(join(pkgRoot, 'dist', 'tcc-context.js'));
const chatdb = await import(join(pkgRoot, 'dist', 'chatdb.js'));

// ── 1. The pure attribution detector (real units against dist/) ──────────

test('a52f7c08: known TERM_PROGRAM values are detected as inherited (terminal-attributed)', () => {
  for (const [tp, expected] of [
    ['Apple_Terminal', 'Terminal.app'],
    ['iTerm.app', 'iTerm2'],
    ['vscode', 'the VS Code integrated terminal'],
    ['ghostty', 'Ghostty'],
    ['WezTerm', 'WezTerm'],
  ]) {
    const ctx = cliTccAttribution({ TERM_PROGRAM: tp });
    assert.equal(ctx.inherited, true, `${tp} must read as terminal-attributed`);
    assert.match(ctx.label, new RegExp(expected), `${tp} label`);
  }
});

test('a52f7c08: an UNKNOWN TERM_PROGRAM still reads as inherited (labeled with the raw value)', () => {
  const ctx = cliTccAttribution({ TERM_PROGRAM: 'MyCoolTerm' });
  assert.equal(ctx.inherited, true, 'an unrecognized terminal is still a terminal');
  assert.match(ctx.label, /TERM_PROGRAM=MyCoolTerm/);
});

test('a52f7c08: SSH sessions are detected — sshd is the responsible process', () => {
  for (const env of [{ SSH_CONNECTION: '10.0.0.4 5555 22' }, { SSH_TTY: '/dev/ttys000' }, { SSH_CLIENT: '10.0.0.4 5555 22' }]) {
    const ctx = cliTccAttribution(env);
    assert.equal(ctx.inherited, true, JSON.stringify(env));
    assert.match(ctx.label, /SSH session \(sshd\)/, JSON.stringify(env));
  }
});

test("a52f7c08: a launchd-like env (no TERM_PROGRAM, no SSH vars) is NOT inherited — attribution is the executable's own", () => {
  const ctx = cliTccAttribution({ PATH: '/usr/bin:/bin', HOME: '/Users/test' });
  assert.equal(ctx.inherited, false, 'the daemon context must not be labeled inherited');
  assert.equal(ctx.label, null);
});

// ── 2. End-to-end CLI replays (the ticket's scenario, runnable anywhere) ──
// Linux CI has no ~/Library/Messages/chat.db → checkAccess() denies with
// "unable to open database file" — the observed-result branch. Only the env
// differs between the two replays.

const nodeBin = process.execPath;
const cli = (args, envExtra) =>
  new Promise((resolve) => {
    const env = { PATH: process.env.PATH, HOME: process.env.HOME, ...envExtra };
    execFile(
      nodeBin,
      [join(pkgRoot, 'dist', 'index.js'), ...args],
      { env, timeout: 60_000 },
      (err, stdout, stderr) => {
        resolve({ code: err ? err.code : 0, stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });

test('a52f7c08 REPLAY: fda-check from a Terminal-like context answers FDA_UNVERIFIED (exit 4), never FDA_MISSING', async () => {
  const r = await cli(['fda-check'], { TERM_PROGRAM: 'Apple_Terminal' });
  assert.equal(
    r.code,
    4,
    `exit 4 expected for the terminal-context denial, got ${r.code}\nstdout: ${r.stdout}\nstderr: ${r.stderr}`,
  );
  assert.match(r.stdout, /^FDA_UNVERIFIED: /m, 'machine-readable verdict prefix');
  assert.match(r.stdout, /Terminal\.app/, 'names the likely responsible process');
  assert.match(r.stdout, /Daemon: /, 'reports the daemon state line');
  assert.doesNotMatch(r.stdout, /FDA_MISSING/, 'must not claim the grant is missing');
  assert.doesNotMatch(
    r.stdout,
    /is not granted to this helper/,
    'must not relay the grant instruction for the launching terminal’s context',
  );
});

test('a52f7c08: fda-check from an SSH-like context also answers FDA_UNVERIFIED (exit 4)', async () => {
  const r = await cli(['fda-check'], { SSH_CONNECTION: '10.0.0.4 5555 22' });
  assert.equal(r.code, 4, `stdout: ${r.stdout}`);
  assert.match(r.stdout, /FDA_UNVERIFIED/);
  assert.match(r.stdout, /SSH session \(sshd\)/);
  assert.doesNotMatch(r.stdout, /FDA_MISSING/);
});

test('a52f7c08 × c3c85c5b (merged): fda-check with no daemon answers FDA_UNVERIFIED even in a launchd-like context', async () => {
  // a52f7c08 split verdicts by the CLI's own attribution context (a
  // launchd-like shell → FDA_MISSING, a valid claim there). c3c85c5b (the
  // deeper fix, folded onto it) routes the verdict through the DAEMON first:
  // a non-daemon read — even a launchd-like one — is never evidence about the
  // daemon's grant, so with no daemon reachable the honest answer is
  // FDA_UNVERIFIED (exit 4). FDA_MISSING (exit 3) is reserved for the
  // DAEMON's own denied answer — the only context where the claim is
  // authoritative — and that arm is pinned by the c3c85c5b suite.
  const r = await cli(['fda-check'], {});
  assert.equal(r.code, 4, `stdout: ${r.stdout}`);
  assert.match(r.stdout, /^FDA_UNVERIFIED: /m);
  assert.doesNotMatch(r.stdout, /FDA_MISSING/);
});

test('a52f7c08 REPLAY: status from a Terminal-like context labels the attribution instead of the grant instruction', async () => {
  const r = await cli(['status'], { TERM_PROGRAM: 'Apple_Terminal' });
  assert.match(r.stdout, /chat\.db access: DENIED from this shell/);
  assert.match(r.stdout, /Terminal\.app/);
  assert.match(r.stdout, /Daemon: /);
  assert.doesNotMatch(r.stdout, /is not granted to this helper/);
});

test('a52f7c08: status in a launchd-like context keeps the helper-context denial wording', async () => {
  const r = await cli(['status'], {});
  assert.match(r.stdout, /chat\.db access: DENIED — /);
  assert.doesNotMatch(r.stdout, /Attribution: macOS charges/);
});

test('a52f7c08: checkAccess reports the OBSERVED raw error alongside the instruction', () => {
  // Linux CI has no ~/Library/Messages/chat.db → a deterministic denial, but
  // the sqlite text differs by failure mode ("unable to open database file"
  // for a TCC denial on macOS, "Cannot open database because the directory
  // does not exist" for a missing path) — only the latter takes the raw
  // passthrough branch. What is pinned is the CONTRACT: `raw` carries the
  // observed text verbatim and `error` is always user-facing non-empty.
  const access = chatdb.checkAccess();
  assert.equal(access.ok, false, 'the probe result is the observed result');
  assert.ok(typeof access.raw === 'string' && access.raw.length > 0, 'the raw observed error is present');
  assert.ok(typeof access.error === 'string' && access.error.length > 0, 'the user-facing error is present');
});

// ── 3. Source-bytes pins (consumer semantics + wiring) ────────────────────

test('a52f7c08 × c3c85c5b (merged): install.sh consumes the exit contract honestly — exit 4 never walks the add-the-file dance', () => {
  // a52f7c08 kept install.sh's exit-0-only consumer. c3c85c5b gave exit 4 its
  // OWN branch: FDA_UNVERIFIED (daemon unreachable, or reachable with an
  // errored probe) skips the add-the-file guidance — "unverified ≠ missing",
  // the same principle that made a52f7c08 stop calling a Terminal denial a
  // verified MISSING — and says to re-run doctor once the daemon is up;
  // exit 3 (the daemon's own denial) still walks it exactly as before.
  assert.match(installSh, /fda-check >\/dev\/null 2>&1 \|\| FDA_RC=\$\?/, 'the probe exit code is captured');
  assert.match(installSh, /elif \[\[ "\$FDA_RC" = "4" \]\]/, 'exit 4 has its own honest branch');
  assert.match(installSh, /Could not verify Full Disk Access/, 'the unverified branch says so');
  assert.match(indexSrc, /process\.exit\(verdict\.exitCode\)/, 'the CLI exits through the pinned fdaCheckVerdict contract (0/3/4)');
});

test('a52f7c08: the daemon state line reads the running-agent stamp — no TCC guessing', () => {
  assert.match(indexSrc, /readRunningAgentStamp\(\)/, 'daemon state comes from the stamp');
  assert.match(indexSrc, /authoritative FDA verdict/i, 'the daemon’s own reads are named as the authoritative verdict');
});

test('a52f7c08: checkAccess carries the raw observed error in its return type', () => {
  assert.match(chatdbSrc, /raw\?: string/);
});

test('a52f7c08: release bump — the log keeps a52f7c08, d81d129b and 79eb19de history; the tree releases 0.9.39 (55fbb889) on top', () => {
  assert.match(configSrc, /AGENT_VERSION = '0\.9\.47'/);
  // 0.9.37 (79eb19de) and 0.9.38 (0bbd8a39, upstream) are landed — 55fbb889
  // releases as the coordinated next slot 0.9.39 on top of both.
  assert.match(configSrc, /0\.9\.34 \(2026-12-02, ticket d81d129b\)/);
  assert.match(configSrc, /0\.9\.37 \(2026-12-02, ticket 79eb19de\)/);
  assert.match(configSrc, /0\.9\.39 \(2026-12-03, ticket 55fbb889\)/);
  // history entries stay in the log (it is append-only).
  assert.match(configSrc, /0\.9\.33 \(2026-12-02, ticket a52f7c08\)/, 'the a52f7c08 entry is preserved in the log');
  assert.match(configSrc, /0\.9\.35 \(2026-12-02, ticket c3c85c5b, folded onto the 0\.9\.34 tunnel-producer release/, 'the c3c85c5b release sits on top of it');
});

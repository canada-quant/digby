/**
 * Ticket 2f775bfa — "Agent CLI drift: calendar_consent_status absent from
 * 0.9.31; remote-access omitted from usage banner".
 *
 * THE MISHAP, REPLAYED (owner's mbp-1 Terminal, 2026-12-02, digby-agent 0.9.31):
 *
 *   $ "$AG" calendar_consent_status
 *   Usage: digby-agent <pair|run|status|selftest|fda-check|update-watchdog>
 *   (exit 1)
 *
 * Chat guidance had told the owner to run that subcommand and interpret a
 * `bridge-failed` value — an output shape the binary could not produce,
 * because `calendar_consent_status` existed ONLY as a bridge REQUEST method
 * (backend → agent over the long-poll link), never as a CLI subcommand. There
 * was no supported way to read Apple Calendar consent state from a terminal.
 * Meanwhile `"$AG" remote-access status` DID execute and print a structured
 * verdict — yet `remote-access` (like `unattended`) was missing from the usage
 * banner: a real subcommand, undiscoverable.
 *
 * WHAT THIS FILE PINS (each assertion fails on the pre-fix tree):
 *   1. THE MISHAP REPLAY (ask a): `digby-agent calendar_consent_status`
 *      prints the SAME JSON the bridge request returns — {consent, readable,
 *      client} — with the persisted episode read back faithfully, and exits 0.
 *      On 0.9.31 it printed the usage banner and exited 1.
 *   2. A Mac with NO consent episode on file is a VALID report (tier 0 /
 *      never asked), not an error: exit 0, consent:null. (Guidance reading
 *      `bridge-failed` out of this shape was part of the mishap.)
 *   3. ASK (b): an unknown command prints a banner that lists EVERY real
 *      subcommand — including `remote-access` and `unattended`, which 0.9.31
 *      handled but never listed — with each sub-parser's EXACT verb/flag
 *      syntax (cross-checked against the sub-parsers' own usage strings).
 *   4. THE DRIFT GUARD (the durable half): the banner is checked against the
 *      `case` labels of main()'s command switch IN SOURCE — every case must
 *      appear in the banner, and every banner command must have a case — so
 *      the NEXT subcommand cannot be shipped undiscoverable (or advertised
 *      without existing) without this suite failing.
 *
 * Runs on Linux CI: nothing here executes AppleScript or touches the
 * long-poll loop; the consent state path is redirected via
 * DIGBY_CALENDAR_CONSENT_PATH (the calendar-consent suite's seam) and the
 * Digby.app bridge socket is absent, so `readable` resolves null.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const distIndex = join(root, 'dist', 'index.js');
const srcIndex = join(root, 'src', 'index.ts');

const runCli = (args, env = {}) =>
  spawnSync(process.execPath, [distIndex, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: 60_000,
  });

// ── 1. THE MISHAP REPLAY: calendar_consent_status is a real subcommand ──────
test('2f775bfa: calendar_consent_status prints the consent report JSON and exits 0', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'digby-cli-surface-'));
  try {
    const statePath = join(scratch, 'calendar-consent.json');
    // A recorded episode exactly as recordConsentEpisode persists it.
    writeFileSync(
      statePath,
      JSON.stringify({
        state: 'granted',
        at: '2026-12-02T00:00:00.000Z',
        observedTier: 3,
        idiom: 'handler-bridge',
        requestExit: 'ok',
        version: '0.9.32',
      }),
      'utf8',
    );
    const res = runCli(['calendar_consent_status'], { DIGBY_CALENDAR_CONSENT_PATH: statePath });
    assert.equal(res.status, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    // On 0.9.31 this was the usage banner + exit 1 — non-JSON by construction.
    const report = JSON.parse(res.stdout);
    assert.deepEqual(Object.keys(report).sort(), ['client', 'consent', 'readable']);
    assert.equal(report.consent.state, 'granted');
    assert.equal(report.consent.observedTier, 3);
    assert.equal(report.consent.idiom, 'handler-bridge');
    assert.equal(report.consent.requestExit, 'ok');
    assert.ok(typeof report.client === 'string' && report.client.length > 0);
    // The documented contract: true | false | null — never a denial guess.
    assert.ok(report.readable === null || typeof report.readable === 'boolean');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

// ── 2. No episode on file is a valid "never asked" report, not an error ────
test('2f775bfa: calendar_consent_status with no episode file reports {consent:null} and exits 0', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'digby-cli-surface-'));
  try {
    const res = runCli(['calendar_consent_status'], {
      DIGBY_CALENDAR_CONSENT_PATH: join(scratch, 'absent.json'),
    });
    assert.equal(res.status, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    const report = JSON.parse(res.stdout);
    assert.equal(report.consent, null);
    assert.ok(report.readable === null || typeof report.readable === 'boolean');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

// ── 3. ASK (b): the banner lists every real subcommand, with exact syntax ──
function bannerOutput() {
  const res = runCli(['definitely-not-a-command-2f775bfa']);
  assert.equal(res.status, 1, 'an unknown command must exit 1');
  return res.stdout;
}

function bannerCommands(banner) {
  const idx = banner.indexOf('Commands:');
  assert.ok(idx >= 0, `banner must have a Commands: section:\n${banner}`);
  const names = [];
  for (const line of banner.slice(idx).split('\n').slice(1)) {
    // Command lines start with exactly two spaces then a word; continuation
    // lines are indented deeper (10 spaces).
    const m = /^  (\S+)(\s|$)/.exec(line);
    if (m) names.push(m[1]);
    if (!line.trim() && names.length > 0) break;
  }
  return names;
}

test('2f775bfa: usage banner lists remote-access, unattended and calendar_consent_status', () => {
  const banner = bannerOutput();
  for (const cmd of ['remote-access', 'unattended', 'calendar_consent_status', 'pair', 'run', 'status', 'selftest', 'fda-check', 'update-watchdog']) {
    assert.ok(banner.includes(cmd), `banner must list "${cmd}"\n${banner}`);
  }
  // 0.9.31's stale one-line banner is the exact string that was printed
  // instead of an answer — it must be gone.
  assert.ok(!banner.includes('<pair|run|status|selftest|fda-check|update-watchdog>'), `stale 0.9.31 banner leaked:\n${banner}`);
});

test('2f775bfa: banner verb/flag syntax matches each sub-parser exactly', () => {
  const banner = bannerOutput();
  const src = readFileSync(srcIndex, 'utf8');
  // Each sub-parser states its own exact usage; the banner must agree with it
  // (the ticket: guidance generated `remote-access enable <user> <iface>`,
  // unverified against the build — the banner is now the verified surface).
  for (const usage of [
    'Usage: digby-agent unattended <status|enable <loginUser>|disable>',
    'Usage: digby-agent remote-access <status|enable <account> [tunnelInterface]|disable>',
    'Usage: digby-agent update-watchdog <agentRoot> <backupDir> <deadlineMs>',
  ]) {
    assert.ok(src.includes(usage), `source lost its sub-parser usage line: ${usage}`);
    assert.ok(banner.includes(usage.replace('Usage: digby-agent ', '')), `banner must carry the exact syntax: ${usage}\n${banner}`);
  }
});

// ── 4. THE DRIFT GUARD: banner ⇄ main()'s command switch, from source ──────
test('2f775bfa: every case in main()\'s switch appears in the banner, and vice versa', () => {
  const src = readFileSync(srcIndex, 'utf8');
  const mainStart = src.indexOf('async function main()');
  assert.ok(mainStart >= 0, 'main() not found in src/index.ts');
  const mainRegion = src.slice(mainStart, src.indexOf('main().catch'));
  const cases = [...mainRegion.matchAll(/case '([^']+)':/g)].map((m) => m[1]);
  assert.ok(cases.length >= 9, `expected ≥9 subcommands in main(), found ${cases.length}`);

  const banner = bannerOutput();
  const advertised = bannerCommands(banner);
  assert.ok(advertised.length >= 9, `banner advertises ${advertised.length} commands:\n${banner}`);

  const missingFromBanner = cases.filter((c) => !advertised.includes(c));
  assert.deepEqual(missingFromBanner, [], `subcommands handled but not advertised in the banner (the 2f775bfa drift): ${missingFromBanner}`);
  const phantoms = advertised.filter((c) => !cases.includes(c));
  assert.deepEqual(phantoms, [], `banner advertises commands that do not exist (guidance bait): ${phantoms}`);
});

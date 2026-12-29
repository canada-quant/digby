/**
 * 0bbd8a39 — the macOS UNATTENDED paths must not silently source the login
 * user from process.env.USER (2026-12-02, filed from the b9e45021 adversarial
 * review, finding 3; the remote-access CLI's own env default is the sibling
 * fix in upstream change / ticket b9e45021 — deliberately a separate concern).
 *
 * THE TRAP: `digby-agent unattended enable` with no argument defaulted the
 * login user to process.env.USER. Under `sudo` that is "root" — the account
 * the docs table (§10.4, first row) already warns "configures auto-login for
 * root and strands the device at the login window". Under a launchd/agent
 * shell USER can be unset or name the service account. Same class as the
 * b9e45021 sudo→root remote-access trap: an omitted argument silently
 * selected the PRINCIPAL the preset scopes to.
 *
 * WHAT THE FIX LOOKS LIKE (mirrors b9e45021): a missing <loginUser> REFUSES
 * with the usage text BEFORE the admin-rights escalation and the password
 * prompt; no principal is ever sourced from process.env.USER; the status and
 * poll read paths take their expected principal from the config the enable
 * RECORDED (the drift detector's baseline), with '' (unknown) as the honest
 * fallback the probe already handles fail-open.
 *
 * Scope note: pins are scoped to the unattendedCli function and the poll's
 * unattended probe call. `remoteAccessCli` still carried its own
 * process.env.USER default on main at the time of this suite — that one is
 * upstream change's to remove (b9e45021); when it lands, these pins may be widened
 * to the whole file.
 *
 * All pins are on the EXECUTABLE forms of src/index.ts — comments may quote
 * history, code may not regress it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(here, '..');
const SRC = (rel) => readFileSync(join(pkgRoot, rel), 'utf8');

// The unattended CLI's own source slice (status / enable / disable).
const CLI = () => {
  const idx = SRC('src/index.ts');
  const start = idx.indexOf('async function unattendedCli');
  const end = idx.indexOf('async function remoteAccessCli');
  assert.ok(start > 0 && end > start, 'the unattended CLI slice is well-formed');
  return idx.slice(start, end);
};

test('unattended enable never defaults the login user from the environment', () => {
  const cli = CLI();
  // Pins on the EXECUTABLE defaulting forms (both `||` and `??` spellings),
  // not raw mentions: the refusal text deliberately TEACHES the env-var name
  // (b9e45021's message does the same).
  assert.ok(
    !/\(argv\[1\] (?:\|\||\?\?) process\.env\.USER/.test(cli),
    'the env principal default is gone (both spellings)',
  );
  assert.ok(!/\(argv\[1\] (?:\|\||\?\?) user\b/.test(cli), 'no local-var principal default remains');
  assert.ok(!/const user = process\.env\.USER/.test(cli), 'the env principal binding is gone entirely');
  assert.ok(
    !/unattended\?\.backup\?\.user (?:\|\||\?\?) process\.env\.USER/.test(cli),
    'the read-path env chain is gone (both spellings)',
  );
  assert.match(cli, /const loginUser = \(argv\[1\] \|\| ''\)\.trim\(\)/);
});

test('a missing loginUser REFUSES with usage before the admin escalation and the password prompt', () => {
  const idx = SRC('src/index.ts');
  const refuseAt = idx.indexOf('enable requires the login user');
  // The confirmation gates: the bcdf5d2f admin-rights escalation comes first,
  // then the account-password prompt. The refusal must precede BOTH.
  const adminAt = idx.indexOf('ensureAdminRights(realMacIo)');
  const promptAt = idx.indexOf("readSecret('macOS account password");
  assert.ok(refuseAt > 0, 'the principal refusal exists');
  assert.ok(adminAt > refuseAt, 'the refusal precedes the admin-rights escalation');
  assert.ok(promptAt > refuseAt, 'the refusal precedes the password prompt (the confirmation gate)');
  assert.match(idx, /Usage: digby-agent unattended enable <loginUser>/);
  assert.ok(!idx.includes('[loginUser]'), 'no usage string may mark the principal optional');
});

test('the refusal names WHY the env default is unsafe (the sudo→root trap)', () => {
  // An operator who hits this refusal must learn the trap, not just the
  // syntax — the same teaching shape as the b9e45021 account refusal.
  const idx = SRC('src/index.ts');
  assert.match(idx, /process\.env\.USER is NOT a safe default/);
  assert.match(idx, /under sudo it becomes "root"/);
});

test('status reads the principal the enable RECORDED — never the environment', () => {
  const cli = CLI();
  // Executable-form pins (the refusal text teaches the env-var name on
  // purpose); the recorded-value read is pinned positively below.
  assert.ok(
    !/config\?\.unattended\?\.backup\?\.user (?:\|\||\?\?) process\.env\.USER/.test(cli),
    'the status env chain is gone (both spellings)',
  );
  assert.ok(!/const user = process\.env\.USER/.test(cli), 'no env principal binding remains in the CLI');
  assert.match(cli, /config\?\.unattended\?\.backup\?\.user \|\| ''/);
});

test('the poll advert takes its expected principal from the RECORDED config, never process.env.USER', () => {
  const idx = SRC('src/index.ts');
  // The poll's drift-detector baseline: the probe call sits between the
  // prevEnabled read and the advert evaluation.
  const start = idx.indexOf('const prevEnabled = !!config.unattended?.enabled');
  const end = idx.indexOf('unattendedAdvertValue(snap)');
  assert.ok(start > 0 && end > start, 'the poll probe slice is well-formed');
  const poll = idx.slice(start, end);
  // Executable-form pin: the defaulting chain is gone in both spellings
  // (the explanatory comment may name the env var — code may not use it).
  assert.ok(
    !/unattended\?\.backup\?\.user (?:\|\||\?\?) process\.env\.USER/.test(poll),
    'the poll never defaults its principal from the env (both spellings)',
  );
  assert.match(poll, /config\.unattended\?\.backup\?\.user \|\| ''/);
});

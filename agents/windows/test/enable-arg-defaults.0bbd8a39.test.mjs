/**
 * 0bbd8a39 — the Windows enable commands must not silently default a security
 * boundary or a principal (2026-12-02, filed from the b9e45021 adversarial
 * review, finding 3, deliberately not folded into upstream change — one concern per
 * PR).
 *
 * THE TRAP BEING REPLAYED, and why each pin is load-bearing:
 *   1. `remote-access enable` defaulted an omitted tunnel CIDR to
 *      DEFAULT_TUNNEL_CIDR (100.64.0.0/10): a REAL CIDR that matches real
 *      traffic, so the channel worked — but an omitted argument had silently
 *      selected the exposure boundary, and 100.64.0.0/10 is shared CGNAT
 *      space, not tailnet-exclusive. (Semantically weaker than the macOS
 *      literal-"utun" mishap, same trap class: an operator who never named a
 *      boundary got one anyway.)
 *   2. `unattended enable` defaulted the login user to
 *      process.env.USERNAME: under an elevated shell (runas, an
 *      administrator PowerShell) that is a DIFFERENT principal than the
 *      intended account, silently scoping the auto-logon preset to the wrong
 *      user — the exact wrong-principal trap class b9e45021 removed on
 *      macOS (where sudo defaults USER to "root").
 *   3. The status/poll read paths also guessed the expected principal from
 *      the environment; the drift detector's baseline must come from the
 *      config the enable RECORDED, never a shell guess.
 *
 * WHAT THE FIX LOOKS LIKE (mirrors b9e45021's macOS shape): a missing
 * argument REFUSES with the usage text BEFORE any privileged step or prompt;
 * no principal is ever sourced from process.env.USERNAME; the usage strings
 * show both arguments as REQUIRED (`<tunnelCidr>`, `<loginUser>` — no
 * optional brackets); the read paths take the recorded config value with an
 * honest '' (unknown) fallback.
 *
 * All pins are on the EXECUTABLE forms of src/index.ts (comments may quote
 * history; code may not regress it), exactly like the sibling
 * remote-access.c468f922 / b9e45021 suites.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(here, '..');
const SRC = (rel) => readFileSync(join(pkgRoot, rel), 'utf8');

// ── remote-access enable: the boundary is REQUIRED ──────────────────────────

test('remote-access enable never defaults the tunnel CIDR (the 0bbd8a39 class)', () => {
  const idx = SRC('src/index.ts');
  // Both default spellings are pinned gone: the fix removed `||`, and a
  // regression could come back as either `||` or `??`.
  assert.ok(
    !/\(argv\[2\] (?:\|\||\?\?) DEFAULT_TUNNEL_CIDR/.test(idx),
    'the silent boundary default is gone (both || and ?? spellings)',
  );
  assert.match(idx, /const tunnelCidr = \(argv\[2\] \|\| ''\)\.trim\(\)/);
});

test('a missing tunnelCidr REFUSES with usage before any privileged step', () => {
  const idx = SRC('src/index.ts');
  const refuseAt = idx.indexOf('enable requires the tunnel CIDR');
  const planAt = idx.indexOf('runWinRemotePlan(realWinRemoteIo, planWinRemoteEnable({');
  assert.ok(refuseAt > 0, 'the boundary refusal exists');
  assert.ok(planAt > refuseAt, 'the refusal precedes the privileged plan');
  assert.match(idx, /Usage: digby-win-agent remote-access enable <dedicatedAccount> <tunnelCidr>/);
  // The boundary must not be shown as optional anywhere — the CLI print, the
  // doc comment and the usage tails all carry the required spelling.
  assert.ok(!idx.includes('[tunnelCidr]'), 'no usage string may mark the boundary optional');
});

test('the account refusal usage line also names the now-required boundary', () => {
  // The pre-existing dedicated-account refusal is the FIRST gate an operator
  // hits; its usage line must teach the full required form, not the old
  // optional-bracket form.
  const idx = SRC('src/index.ts');
  const accountRefusal = idx.indexOf('The account MUST be a dedicated account for brokered access');
  const usage = idx.indexOf('Usage: digby-win-agent remote-access enable <dedicatedAccount> <tunnelCidr>');
  assert.ok(accountRefusal > 0 && usage > 0);
  assert.ok(usage < accountRefusal, 'the usage line precedes the account guidance');
});

// ── unattended enable: the principal is REQUIRED, never the env ──────────────

test('unattended enable never defaults the login user from the environment', () => {
  const idx = SRC('src/index.ts');
  assert.ok(
    !/\(argv\[1\] (?:\|\||\?\?) process\.env\.USERNAME/.test(idx),
    'the env principal default is gone (both spellings)',
  );
  assert.ok(!/\(argv\[1\] (?:\|\||\?\?) user\b/.test(idx), 'no local-var principal default remains');
  assert.match(idx, /const loginUser = \(argv\[1\] \|\| ''\)\.trim\(\)/);
});

test('a missing loginUser REFUSES with usage before the password prompt', () => {
  const idx = SRC('src/index.ts');
  const refuseAt = idx.indexOf('enable requires the login user');
  const promptAt = idx.indexOf("readSecretConsole('Windows account password");
  assert.ok(refuseAt > 0, 'the principal refusal exists');
  assert.ok(promptAt > refuseAt, 'the refusal precedes the confirmation gate (the password prompt)');
  assert.match(idx, /Usage: digby-win-agent unattended enable <loginUser>/);
  assert.ok(!idx.includes('[loginUser]'), 'no usage string may mark the principal optional');
});

test('NO env-var principal binding or defaulting chain survives anywhere in the CLI', () => {
  // Pins on the EXECUTABLE defaulting forms (both `||` and `??` spellings),
  // not raw mentions: the refusal text deliberately TEACHES the env-var name
  // (b9e45021's message does the same), and comments may quote history.
  const idx = SRC('src/index.ts');
  assert.ok(!/const user = process\.env\.USERNAME/.test(idx), 'the env principal binding is gone');
  assert.ok(
    !/\(argv\[1\] (?:\|\||\?\?) process\.env\.USERNAME/.test(idx),
    'the enable default is gone (both spellings)',
  );
  assert.ok(
    !/unattended\?\.backup\?\.user (?:\|\||\?\?) process\.env\.USERNAME/.test(idx),
    'the read-path env chain is gone (both spellings)',
  );
});

test('read paths take the expected principal from the RECORDED config, never the env', () => {
  const idx = SRC('src/index.ts');
  // The poll (config.unattended?.backup?.user) and status
  // (config?.unattended?.backup?.user) both end in the honest '' fallback.
  assert.equal(
    (idx.match(/unattended\?\.backup\?\.user \|\| ''/g) || []).length,
    2,
    'both read paths (poll + status) must use the recorded principal with an honest unknown fallback',
  );
});

/**
 * Ticket 564d0494 — the unattended 'credguard' gate fired on memory
 * integrity (HVCI), not on Credential Guard.
 *
 * THE INCIDENT (2026-11-22, a paired Windows PC win-host):
 * `digby-win-agent unattended enable` refused with the 'credguard' blocker
 * and told the owner to "Turn Credential Guard off" — on a box whose
 * read-only diagnostic showed memory integrity running and Credential Guard
 * NOT configured:
 *   Get-CimInstance Win32_DeviceGuard → SecurityServicesConfigured={2},
 *   SecurityServicesRunning={2}, VirtualizationBasedSecurityStatus=2;
 *   LsaCfgFlags absent under both the Lsa and DeviceGuard policy keys.
 *
 * THE ROOT CAUSE: parseCredentialGuard keyed the service list on 2.
 * Microsoft's documented Win32_DeviceGuard enum (learn.microsoft.com,
 * "Enable virtualization-based protection of code integrity"):
 *   SecurityServicesRunning 1 = Credential Guard is running,
 *                             2 = memory integrity is running,
 *                             3 = System Guard Secure Launch,
 *                             4 = SMM Firmware Measurement.
 * The parser's doc comment — and the sibling suite
 * (win-unattended.2026-10-28.test.mjs) — had 1 and 2 swapped.
 *
 * THIS FILE REPLAYS the incident at three layers: the parser (the owner's
 * verbatim probe output), the verdict (no credguard blocker on an HVCI box),
 * and the live gate (applyWinPreset reaches the LSA write on an HVCI box and
 * still refuses on a real Credential Guard box).
 *
 * Run: `npm test` in windows-agent/ (builds dist/ first).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(here, '..');

const {
  parseCredentialGuard,
  evaluateWinUnattended,
  applyWinPreset,
  UnattendedRefusal,
} = await import(join(pkgRoot, 'dist', 'unattended.js'));

function snap(over = {}) {
  return {
    user: 'paul',
    bitlockerPin: false,
    credentialGuard: false,
    autoAdminLogon: true,
    defaultUserName: 'paul',
    lsaSecretPresent: true,
    noLockScreen: true,
    inactivityTimeoutSecs: 0,
    screensaverSecure: false,
    acStandbyMinutes: 0,
    helloOnly: false,
    domainPolicy: false,
    atLockScreen: false,
    passwordNeverExpires: true,
    elevated: true,
    enabled: true,
    ...over,
  };
}

function fakeIo(handler) {
  const calls = [];
  return {
    calls,
    async run(cmd, args, opts) {
      const line = [cmd, ...(args || [])].join(' ');
      calls.push({ line, stdin: opts?.stdin });
      const out = await handler(cmd, args || [], opts);
      return out ?? { stdout: '', code: 1 };
    },
  };
}

test('564d0494: the enum — SecurityServicesRunning 1 = Credential Guard, 2 = memory integrity', () => {
  assert.equal(parseCredentialGuard('1'), true, 'service 1 = Credential Guard running');
  assert.equal(parseCredentialGuard('2'), false, 'service 2 = memory integrity/HVCI — NOT Credential Guard');
  assert.equal(parseCredentialGuard('1,2'), true, 'Credential Guard running alongside HVCI still counts');
  assert.equal(parseCredentialGuard('2,3'), false, 'HVCI + Secure Launch without Credential Guard — not a blocker');
  assert.equal(parseCredentialGuard(''), null, 'no services reported = unknown, never a blocker');
});

test('564d0494: the reported box (SecurityServicesRunning={2}) is NOT refused', () => {
  const cg = parseCredentialGuard('2');
  assert.equal(cg, false);
  const v = evaluateWinUnattended(snap({ credentialGuard: cg }));
  assert.deepEqual(v.blockers, [], 'an HVCI-on / Credential-Guard-off box has no credguard blocker');
});

test('564d0494: applyWinPreset reaches the LSA write on the reported box and still refuses real Credential Guard', async () => {
  // The owner's box: memory integrity on, Credential Guard off.
  const hvciIo = fakeIo((cmd, args) => {
    const line = [cmd, ...args].join(' ');
    if (line.startsWith('whoami')) return { stdout: 'High Mandatory Level', code: 0 };
    if (line.startsWith('manage-bde -protectors')) return { stdout: 'TPM Only', code: 0 };
    if (line.includes('DeviceGuard')) return { stdout: '2', code: 0 };
    if (line.includes('LsaStorePrivateData')) return { stdout: 'LSA_OK', code: 0 };
    return { stdout: '', code: 0 };
  });
  const r = await applyWinPreset(hvciIo, { user: 'paul', password: 'hunter2' });
  assert.ok(
    r.applied.some((a) => a.includes('LSA secret')),
    'the reported HVCI box must get past the credguard gate and reach the LSA secret write',
  );
  for (const c of hvciIo.calls) {
    assert.ok(!c.stdin || c.line.includes('LsaStorePrivateData'), 'the password only ever rides the LSA store STDIN');
  }

  // A real Credential Guard box (service 1) still refuses — fixing the false
  // positive must not turn the gate into a no-op.
  const cgIo = fakeIo((cmd, args) => {
    const line = [cmd, ...args].join(' ');
    if (line.startsWith('whoami')) return { stdout: 'High Mandatory Level', code: 0 };
    if (line.startsWith('manage-bde -protectors')) return { stdout: 'TPM Only', code: 0 };
    if (line.includes('DeviceGuard')) return { stdout: '1', code: 0 };
    return { stdout: '', code: 0 };
  });
  await assert.rejects(
    () => applyWinPreset(cgIo, { user: 'paul', password: 'hunter2' }),
    (e) => e instanceof UnattendedRefusal && e.blocker === 'credguard',
  );
});

test('564d0494: the refusal text names Credential Guard and its service value, and separates memory integrity', async () => {
  const cgIo = fakeIo((cmd, args) => {
    const line = [cmd, ...args].join(' ');
    if (line.startsWith('whoami')) return { stdout: 'High Mandatory Level', code: 0 };
    if (line.startsWith('manage-bde -protectors')) return { stdout: 'TPM Only', code: 0 };
    if (line.includes('DeviceGuard')) return { stdout: '1', code: 0 };
    return { stdout: '', code: 0 };
  });
  let message = '';
  await assert.rejects(
    () => applyWinPreset(cgIo, { user: 'paul', password: 'hunter2' }),
    (e) => {
      message = e instanceof UnattendedRefusal ? e.message : String(e);
      return e instanceof UnattendedRefusal && e.blocker === 'credguard';
    },
  );
  assert.match(message, /Credential Guard is running/);
  assert.match(message, /SecurityServicesRunning contains 1/);
  assert.match(message, /memory integrity\/HVCI, service 2, does NOT trigger this refusal/);
  assert.match(message, /Turn Credential Guard off for this PC/);
});

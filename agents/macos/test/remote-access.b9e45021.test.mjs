/**
 * BROKERED REMOTE ACCESS — the b9e45021 mishap replay (2026-12-02 ~18:00Z).
 *
 * THE MISHAP BEING REPLAYED. On examplelabnodembp1 the owner ran
 *   sudo digby-agent remote-access enable
 * with NO arguments. The enable path defaulted the account to
 * process.env.USER — which under sudo is "root", an account macOS ships
 * DISABLED — and the tunnel interface to the literal string "utun", which is
 * not an interface name at all (macOS tunnels are utun0, utun3, utunN). The
 * run wrote the ARD + PF configuration anyway, warned
 * "landed with a warning: ALLOW_SCREENSHARING did not read back as 1", and
 * still printed "SELF-CHECK PASSED". Net effect: a dead channel scoped to
 * the wrong principal with no error — a PF rule bound to a nonexistent
 * interface matches nothing, so port 5900 was dropped on every real path
 * including the tunnel the channel exists to serve, while both the local
 * self-check and the fleet advert read green.
 *
 * WHAT THIS REPLAY PINS (each is one leg of the fix):
 *   1. NO ARGUMENT DEFAULTS: the account is REQUIRED (usage refusal, never
 *      process.env.USER), and the interface is resolved from the LIVE table —
 *      auto-detected only when unambiguous, else refused.
 *   2. THE AUTO-DETECT DECISION never guesses: exactly one utun carrying a
 *      tailnet-range address wins; two, zero, or only non-tailnet tunnels
 *      refuse and require the explicit argument. Link-local fe80:: addresses
 *      never count (every utun has one the moment it exists).
 *   3. AN EXPLICIT INTERFACE IS VALIDATED to exist before any privileged
 *      step runs — the literal "utun" is refused up front.
 *   4. ALLOW_SCREENSHARING is a HARD gate: a definite negative (0 / never
 *      set) fails the self-check and rolls back — never a warning followed
 *      by "SELF-CHECK PASSED". An UNREADABLE flag still only warns, so a
 *      flaky read cannot roll back a healthy listener.
 *   5. THE PROBE STOPS FALSE-GREENING a rule bound to a nonexistent
 *      interface: rules that name an interface absent from the live table
 *      read as NOT scoped (the fleet advert heals without a re-enable).
 *
 * All pure — runs on Linux CI, no Mac, no sudo. The IO seam is injected,
 * exactly like the sibling remote-access.c468f922 / 5945f239 suites.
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
  parseInterfaceList,
  parseIfconfigAddresses,
  isTailnetAddress,
  pickTunnelInterface,
  detectTunnelInterfaces,
  probeMacRemoteAccess,
  verifyMacRemoteEnableLanded,
} = mod;

// ── Fixtures: the shapes macOS actually prints ─────────────────────────────

// `ifconfig -l` on a Mac with a tailnet up (utun1) and a second tunnel (utun3).
const IFCONFIG_L = 'lo0 gif0 stf0 anyst6 utun0 utun1 utun3 awdl0 llw0 en0 en1';

// A tailnet utun: link-local fe80:: PLUS the routed tailnet ULA + CGNAT IPv4.
const IFCONFIG_UTUN_TAILNET = [
  'utun1: flags=8051<UP,POINTOPOINT,RUNNING,IPv4,IPv6> mtu 1380',
  '\tinet6 fe80::1c2d:3eff:fe4a:5b6c%utun1 prefixlen 64 scopeid 0x14',
  '\tinet6 fd7a:115c:a1e0:1::2 prefixlen 128',
  '\tinet 100.64.1.9 --> 100.64.1.9 netmask 0xffffffc0',
].join('\n');

// A dead utun: link-local only — "exists" but routes nothing.
const IFCONFIG_UTUN_LINKLOCAL_ONLY = [
  'utun0: flags=8051<UP,POINTOPOINT,RUNNING,IPv4,IPv6> mtu 1380',
  '\tinet6 fe80::1c2d:3eff:fe4a:5b6d%utun0 prefixlen 64 scopeid 0x13',
].join('\n');

// A non-tailnet tunnel (e.g. a corporate VPN) — addressed, but not ours.
const IFCONFIG_UTUN_VPN = [
  'utun3: flags=8051<UP,POINTOPOINT,RUNNING,IPv4,IPv6> mtu 1500',
  '\tinet6 fe80::9d8e:7cff:fe61:2aa0%utun3 prefixlen 64 scopeid 0x16',
  '\tinet 10.0.0.5 --> 10.0.0.6 netmask 0xfffffffc',
].join('\n');

// netstat with a healthy 5900 LISTEN — the mishap machine HAD this: the
// listener was up; only the ARD grant was wrong.
const NETSTAT_LISTENING = [
  'Proto Recv-Q Send-Q  Local Address          Foreign Address        (state)',
  'tcp4       0      0  *.5900                 *.*                    LISTEN',
  'tcp6       0      0  *.5900                 *.*                    LISTEN',
].join('\n');

// ── 1. Interface-table parsing ──────────────────────────────────────────────

test('parseInterfaceList: reads the full token list, utun* filtered by the caller', () => {
  const list = parseInterfaceList(IFCONFIG_L);
  assert.ok(Array.isArray(list));
  assert.ok(list.includes('utun1'));
  assert.ok(list.includes('en0'));
  assert.ok(!list.includes('utun'), '"utun" alone is never an interface name');
});

test('parseInterfaceList: a failed read is null (never an empty guess)', () => {
  assert.equal(parseInterfaceList('', 1), null);
  assert.equal(parseInterfaceList('   ', 0), null);
});

test('parseIfconfigAddresses: link-local fe80:: never counts as a routed address', () => {
  const tailnet = parseIfconfigAddresses(IFCONFIG_UTUN_TAILNET);
  assert.deepEqual(tailnet.inet, ['100.64.1.9']);
  assert.deepEqual(tailnet.inet6, ['fd7a:115c:a1e0:1::2'], 'fe80:: is excluded');
  const dead = parseIfconfigAddresses(IFCONFIG_UTUN_LINKLOCAL_ONLY);
  assert.equal(dead.inet.length, 0);
  assert.equal(dead.inet6.length, 0, 'a link-local-only utun has NO routable address');
});

test('isTailnetAddress: the documented tailnet ranges only', () => {
  assert.equal(isTailnetAddress('100.64.0.1'), true);
  assert.equal(isTailnetAddress('100.127.255.255'), true, 'last address of 100.64.0.0/10');
  assert.equal(isTailnetAddress('100.128.0.1'), false, 'first address OUTSIDE 100.64.0.0/10');
  assert.equal(isTailnetAddress('100.63.255.254'), false);
  assert.equal(isTailnetAddress('192.168.1.5'), false);
  assert.equal(isTailnetAddress('fd7a:115c:a1e0:1::2'), true);
  assert.equal(isTailnetAddress('fd7a:115c:a1e0::1'), true);
  assert.equal(isTailnetAddress('fe80::1'), false);
  assert.equal(isTailnetAddress('2001:db8::1'), false);
});

// ── 2. The auto-detect decision never guesses ───────────────────────────────

test('pickTunnelInterface: exactly one tailnet-range utun wins', () => {
  const candidates = [
    { name: 'utun0', addresses: [] },
    { name: 'utun1', addresses: ['fd7a:115c:a1e0:1::2', '100.64.1.9'] },
    { name: 'utun3', addresses: ['10.0.0.5'] },
  ];
  const d = pickTunnelInterface(candidates);
  assert.equal(d.picked, 'utun1');
  assert.deepEqual(d.tailnet, ['utun1']);
  assert.deepEqual(d.addressed, ['utun1', 'utun3']);
});

test('pickTunnelInterface: TWO tailnet utuns are ambiguous — refuse, never guess', () => {
  const d = pickTunnelInterface([
    { name: 'utun1', addresses: ['fd7a:115c:a1e0:1::2'] },
    { name: 'utun4', addresses: ['100.64.0.9'] },
  ]);
  assert.equal(d.picked, null, 'a missing arg selects a security boundary: ambiguity refuses');
});

test('pickTunnelInterface: only non-tailnet tunnels — refuse (never guess a VPN)', () => {
  const d = pickTunnelInterface([{ name: 'utun3', addresses: ['10.0.0.5'] }]);
  assert.equal(d.picked, null);
});

test('pickTunnelInterface: no candidates at all — refuse', () => {
  assert.equal(pickTunnelInterface([]).picked, null);
});

test('detectTunnelInterfaces: assembles the live table (link-local excluded, failed reads skip)', async () => {
  const io = fakeIo({
    'ifconfig -l': { stdout: IFCONFIG_L, code: 0 },
    'ifconfig utun0': { stdout: IFCONFIG_UTUN_LINKLOCAL_ONLY, code: 0 },
    'ifconfig utun1': { stdout: IFCONFIG_UTUN_TAILNET, code: 0 },
    'ifconfig utun3': { stdout: IFCONFIG_UTUN_VPN, code: 0 },
  });
  const candidates = await detectTunnelInterfaces(io);
  assert.deepEqual(
    candidates,
    [
      { name: 'utun0', addresses: [] },
      { name: 'utun1', addresses: ['100.64.1.9', 'fd7a:115c:a1e0:1::2'] },
      { name: 'utun3', addresses: ['10.0.0.5'] },
    ],
  );
  assert.equal(pickTunnelInterface(candidates).picked, 'utun1');
});

test('detectTunnelInterfaces: an unreadable interface list yields NO candidates (the CLI then refuses)', async () => {
  const io = fakeIo({ 'ifconfig -l': { stdout: '', code: 1 } });
  assert.deepEqual(await detectTunnelInterfaces(io), []);
});

// ── 3/4. The self-check hard gate ───────────────────────────────────────────

test('verifyMacRemoteEnableLanded: THE MISHAP — listener up, flag definitively 0 — is a hard failure, not a warning', () => {
  // kickstart bound to the sudo-defaulted "root" exits 0 while the grant
  // cannot land; screensharingd still LISTENs. The old CLI printed
  // "landed with a warning" and then SELF-CHECK PASSED over this exact state.
  const v = verifyMacRemoteEnableLanded({
    netstatStdout: NETSTAT_LISTENING,
    netstatCode: 0,
    allowScreenSharing: '0',
    vncCredentialPresent: true,
  });
  assert.equal(v.accepting, true, 'the listener IS up — that is what made the old check lie');
  assert.equal(v.screenSharingLanded, false, 'a DEFINITE negative is a hard gate (b9e45021)');
  assert.ok(v.failures.some((f) => /ALLOW_SCREENSHARING/.test(f)));
});

test('verifyMacRemoteEnableLanded: flag NEVER SET (defaults "does not exist") is also a definite negative', () => {
  const v = verifyMacRemoteEnableLanded({
    netstatStdout: NETSTAT_LISTENING,
    netstatCode: 0,
    allowScreenSharing: '',
    allowScreenSharingCode: 1,
    allowScreenSharingStderr:
      'The domain/default pair of (/Library/Preferences/com.apple.RemoteManagement, ALLOW_SCREENSHARING) does not exist',
    vncCredentialPresent: true,
  });
  assert.equal(v.accepting, true);
  assert.equal(v.screenSharingLanded, false, 'e530220e: "never set" is a POSITIVE fact, not unknown');
});

test('verifyMacRemoteEnableLanded: an UNREADABLE flag stays a warning — a flaky read never rolls back a healthy listener', () => {
  const v = verifyMacRemoteEnableLanded({
    netstatStdout: NETSTAT_LISTENING,
    netstatCode: 0,
    allowScreenSharing: '',
    allowScreenSharingCode: 1,
    vncCredentialPresent: true,
  });
  assert.equal(v.accepting, true);
  assert.equal(v.screenSharingLanded, null, 'unknown is NOT the b9e45021 hard-fail state');
  assert.ok(v.failures.some((f) => /ALLOW_SCREENSHARING/.test(f)), 'still visible as a warning');
});

test('verifyMacRemoteEnableLanded: a healthy landing reads landed on every axis', () => {
  const v = verifyMacRemoteEnableLanded({
    netstatStdout: NETSTAT_LISTENING,
    netstatCode: 0,
    allowScreenSharing: '1',
    vncCredentialPresent: true,
  });
  assert.equal(v.accepting, true);
  assert.equal(v.screenSharingLanded, true);
  assert.equal(v.failures.length, 0);
});

// ── 5. The probe stops false-greening a rule on a nonexistent interface ─────

test('probeMacRemoteAccess: a rule bound to an interface ABSENT from the live table is NOT scoped', async () => {
  // The mishap machine's exact state: the anchor says `on utun`, the probe
  // was asked about `utun` (the config's recorded value) — and `utun` is not
  // an interface. Before b9e45021 this read scoped=true and the fleet
  // advertised a hardened channel over a rule that matches no traffic.
  const io = fakeIo({
    'ifconfig -l': { stdout: IFCONFIG_L, code: 0 },
  });
  const snap = await probeMacRemoteAccess(io, { tunnelBound: true, tunnelInterface: 'utun' });
  assert.equal(snap.firewallScopedToTunnel, false, 'a rule on a nonexistent interface scopes nothing');
});

test('probeMacRemoteAccess: the same rules with the interface PRESENT stay scoped (no over-broad regression)', async () => {
  const io = fakeIo({
    'ifconfig -l': { stdout: 'lo0 gif0 utun en0', code: 0 }, // hypothetical name "utun" that DOES exist
  });
  const snap = await probeMacRemoteAccess(io, { tunnelBound: true, tunnelInterface: 'utun' });
  assert.equal(snap.firewallScopedToTunnel, true, 'existence check only bites when the table proves absence');
});

test('probeMacRemoteAccess: an UNREADABLE interface table leaves the rule-text verdict standing (fail-open on the read)', async () => {
  const io = fakeIo(); // no 'ifconfig -l' entry → {stdout:'', code:1} → null list
  const snap = await probeMacRemoteAccess(io, { tunnelBound: true, tunnelInterface: 'utun' });
  assert.equal(snap.firewallScopedToTunnel, true, 'never fabricate absence from a failed read');
});

// ── 6. The CLI source: no defaults, refusal first, validation before the plan ─

test('the enable path has NO argument defaults: no process.env.USER, no literal "utun"', () => {
  const idx = SRC('src/index.ts');
  const src = SRC('src/remote-access.ts');
  // The two mishap defaults are gone in EXECUTABLE code (enable, status,
  // poll, probe) — comments may quote history, code may not regress it.
  // Both default spellings are pinned: the fix migrated to `??`, so a
  // regression could come back as either `||` or `??`.
  assert.ok(!/\(argv\[1\] (?:\|\||\?\?) process\.env\.USER/.test(idx), 'the sudo→"root" account default is gone');
  assert.ok(!/(?:\|\||\?\?)\s*'utun'/.test(idx), 'no literal interface default remains in the CLI');
  assert.ok(!/(?:\|\||\?\?)\s*'utun'/.test(src), 'no literal interface default remains in the probe');
});

test('a missing account REFUSES with the usage text before anything runs (the bare-sudo mishap)', () => {
  const idx = SRC('src/index.ts');
  const refusalAt = idx.indexOf('enable requires the account to scope Screen Sharing to');
  const planAt = idx.indexOf('planMacRemoteEnable({');
  assert.ok(refusalAt > 0, 'the account refusal exists');
  assert.ok(planAt > refusalAt, 'the refusal precedes the privileged plan');
  assert.match(idx, /Usage: digby-agent remote-access enable <account> \[tunnelInterface\]/);
});

test('the account "root" is warned about BEFORE the password prompt (macOS ships root disabled)', () => {
  const idx = SRC('src/index.ts');
  const warnAt = idx.indexOf('account "root" is disabled by default on macOS');
  const promptAt = idx.indexOf("readSecret('New VNC password");
  assert.ok(warnAt > 0, 'the root warning exists');
  assert.ok(promptAt > warnAt, 'the warning precedes the confirmation prompt');
});

test('a missing interface auto-detects, and an AMBIGUOUS or EMPTY table refuses instead of guessing', () => {
  const idx = SRC('src/index.ts');
  assert.match(idx, /could not auto-detect the tunnel interface — name it explicitly/);
  assert.ok(idx.includes('pickTunnelInterface('), 'the decision goes through the pure picker');
  assert.ok(idx.includes('detectTunnelInterfaces('), 'detection reads the live interface table');
});

test('an EXPLICIT interface is validated to exist BEFORE any privileged step (the literal "utun" is refused)', () => {
  const idx = SRC('src/index.ts');
  const validateAt = idx.indexOf('does not exist on this Mac — refusing BEFORE any');
  const planAt = idx.indexOf('planMacRemoteEnable({');
  assert.ok(validateAt > 0, 'the existence refusal exists');
  assert.ok(planAt > validateAt, 'validation precedes the privileged plan');
});

test('SELF-CHECK PASSED is unreachable when the ARD flag definitively did not land', () => {
  const idx = SRC('src/index.ts');
  assert.match(idx, /landed\.screenSharingLanded === false/, 'the hard gate keys off the definite negative');
  assert.match(idx, /SELF-CHECK FAILED: ALLOW_SCREENSHARING did not read back as 1/, 'the mishap shape is named');
  const flagFailAt = idx.indexOf('SELF-CHECK FAILED: ALLOW_SCREENSHARING');
  const passedAt = idx.indexOf('✓ SELF-CHECK PASSED'); // the success PRINT, not a comment quoting it
  const gateAt = idx.indexOf('if (!landed || landed.accepting !== true || flagDidNotLand) {');
  assert.ok(gateAt > 0 && passedAt > gateAt, 'the gate guards the success print');
  assert.ok(flagFailAt > 0 && flagFailAt < passedAt, 'the flag failure path precedes any success print');
  // Rollback still restores the PRIOR state and keeps the honest config (2b).
  assert.match(idx, /planMacRemoteRestore\(prior, tunnelInterface\)/, 'the hard-gate path reuses the prior-state rollback');
});

test('the resolved pair is echoed, and an AUTO-DETECTED interface says so at the confirmation gate', () => {
  const idx = SRC('src/index.ts');
  assert.match(idx, /was AUTO-DETECTED/);
  assert.match(idx, /the password prompt below is the/);
  assert.match(idx, /'confirmation gate\.'/);
});

// ── A fake Mac: every probe answers from a table, nothing touches the host ──
function fakeIo(overrides = {}) {
  const table = {
    'defaults read /Library/Preferences/com.apple.RemoteManagement ALLOW_SCREENSHARING': { stdout: '1', code: 0 },
    '/usr/libexec/ApplicationFirewall/socketfilterfw --getglobalstate': { stdout: 'Firewall is enabled. (State = 1)', code: 0 },
    'pfctl -a com.digby.brokered -sr': {
      stdout: 'pass in quick on utun proto tcp from any to any port 5900\nblock drop in quick proto tcp from any to any port 5900',
      code: 0,
    },
    'pfctl -s info': { stdout: 'Status: Enabled for 1 days 02:03:04', code: 0 },
    'pfctl -sr': { stdout: 'anchor "com.apple/*" all\nanchor "com.digby.brokered" all', code: 0 },
    ...overrides,
  };
  return {
    async run(cmd, args) {
      const key = [cmd, ...args].join(' ');
      return table[key] ?? { stdout: '', code: 1 };
    },
    async exists() {
      return true;
    },
  };
}

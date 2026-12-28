/**
 * THE TUNNEL PRODUCER — Windows device-side replay (ticket d81d129b).
 *
 * THE DEFECT REPLAYED HERE (same as the macOS sibling): the backend verdict
 * grants `ready:true` only to an advert carrying the `tunnel` token, but no
 * agent could ever emit it — `remote-access enable` saved a hard-coded
 * `tunnelOnly: false` ("a local probe cannot attest the OUTBOUND broker
 * binding") and the poll copied that flag, so a healthy device read
 * not-ready FOREVER while the CLI told the operator to wait for a
 * "confirmation" no code would ever perform.
 *
 * THE FIX PINNED HERE (Windows side):
 *   1. `probeWinRemoteAccess` derives `tunnelBound` LIVE: this PC must hold
 *      an IPv4 address inside the tunnel CIDR (read from `ipconfig` — the
 *      device's OWN addresses only; gateway/DNS lines never match the IPv4
 *      label, so a foreign tailnet address cannot smuggle a green in).
 *   2. `tunnelAdvertProven()` — the `tunnel` token requires the binding AND
 *      `firewallScopedToTunnel === true` (rule scoped + every profile ON).
 *      `null` scoping withholds the token: an unread boundary is not a
 *      proven boundary.
 *   3. `enable` no longer saves any `tunnelOnly` flag and prints what the
 *      fleet will ACTUALLY show, probed right there.
 *   4. The chain composes: healthy PC → probe → evaluate →
 *      `remoteAccessAdvertValue` emits exactly `on,tunnel`, the string the
 *      backend normalizes into the ready verdict (cross-checked from the
 *      backend side by remote-access-verdict.d81d129b.test.ts).
 *
 * All pure — runs on Linux CI, no Windows box. IO seam injected.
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
  probeWinRemoteAccess,
  evaluateWinRemoteAccess,
  remoteAccessAdvertValue,
  tunnelAdvertProven,
  parseIpconfigIpv4,
  addressInCidr,
  FIREWALL_RULE_NAME,
  TS_KEY,
  RDP_TCP_KEY,
} = mod;

const RULE_SCOPED = [
  'Rule Name:                            ' + FIREWALL_RULE_NAME,
  '----------------------------------------------------------------------',
  'Enabled:                              Yes',
  'Direction:                            In',
  'LocalPort:                            3389',
  'RemoteIP:                             100.64.0.0/10',
].join('\n');

const PROFILES_ALL_ON = [
  'Domain Profile Settings:',
  '----------------------------------------------------------------------',
  'State                                 ON',
  '',
  'Private Profile Settings:',
  '----------------------------------------------------------------------',
  'State                                 ON',
  '',
  'Public Profile Settings:',
  '----------------------------------------------------------------------',
  'State                                 ON',
].join('\n');

/** A device whose tunnel is UP: it holds 100.64.1.2 (inside 100.64.0.0/10). */
const IPCONFIG_TUNNEL_UP = [
  'Windows IP Configuration',
  '',
  'Ethernet adapter Ethernet:',
  '',
  '   Connection-specific DNS Suffix  . : ts.net',
  '   IPv4 Address. . . . . . . . . . . : 192.168.1.50',
  '   Subnet Mask . . . . . . . . . . . : 255.255.255.0',
  '   Default Gateway . . . . . . . . . : 192.168.1.1',
  '',
  'Tailscale Adapter Tailscale:',
  '',
  '   Connection-specific DNS Suffix  . : ts.net',
  '   IPv4 Address. . . . . . . . . . . : 100.64.1.2',
  '   Subnet Mask . . . . . . . . . . . : 255.255.255.0',
].join('\n');

/** The DOWN-tunnel shape: LAN address only, nothing inside the CIDR. */
const IPCONFIG_NO_TUNNEL = [
  'Windows IP Configuration',
  '',
  'Ethernet adapter Ethernet:',
  '',
  '   Connection-specific DNS Suffix  . : lan',
  '   IPv4 Address. . . . . . . . . . . : 192.168.1.50',
  '   Subnet Mask . . . . . . . . . . . : 255.255.255.0',
  '   Default Gateway . . . . . . . . . : 192.168.1.1',
].join('\n');

function fakeIo(overrides = {}) {
  const table = {
    [`reg query ${TS_KEY} /v fDenyTSConnections`]: {
      stdout: 'HKEY_LOCAL_MACHINE\\...\\Terminal Server\n    fDenyTSConnections    REG_DWORD    0x0',
      code: 0,
    },
    [`reg query ${RDP_TCP_KEY} /v UserAuthentication`]: { stdout: '    UserAuthentication    REG_DWORD    0x1', code: 0 },
    [`netsh advfirewall firewall show rule name=${FIREWALL_RULE_NAME} verbose`]: { stdout: RULE_SCOPED, code: 0 },
    'netsh advfirewall show allprofiles state': { stdout: PROFILES_ALL_ON, code: 0 },
    'reg query HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon /v DefaultUserName': {
      stdout: '    DefaultUserName    REG_SZ    paul',
      code: 0,
    },
    ipconfig: { stdout: IPCONFIG_TUNNEL_UP, code: 0 },
    ...overrides,
  };
  return {
    async run(cmd, args) {
      const key = [cmd, ...args].join(' ');
      return table[key] ?? { stdout: '', code: 1 };
    },
  };
}

// ── 1. The parsers: the device's OWN addresses, real CIDR math ─────────────

test('d81d129b: parseIpconfigIpv4 takes the device OWN IPv4 addresses (gateway/DNS never match the label)', () => {
  const addrs = parseIpconfigIpv4(IPCONFIG_TUNNEL_UP, 0);
  assert.deepEqual(addrs, ['192.168.1.50', '100.64.1.2'], 'both interface addresses, no gateway');
  assert.equal(parseIpconfigIpv4(IPCONFIG_NO_TUNNEL, 0).length, 1);
  assert.deepEqual(parseIpconfigIpv4('irrelevant', 1), [], 'a failed read yields nothing');
  // The leak shape the parser must refuse: a GATEWAY inside the tailnet block
  // with no interface address there — the gateway line has no IPv4 label.
  const gatewayOnly = IPCONFIG_NO_TUNNEL.replace('192.168.1.1', '100.64.0.1');
  assert.equal(
    parseIpconfigIpv4(gatewayOnly, 0).some((a) => addressInCidr(a, '100.64.0.0/10')),
    false,
    'a tailnet GATEWAY is not a tailnet INTERFACE address',
  );
});

test('d81d129b: addressInCidr does real mask math', () => {
  assert.equal(addressInCidr('100.64.1.2', '100.64.0.0/10'), true);
  assert.equal(addressInCidr('100.63.255.254', '100.64.0.0/10'), false, 'below the block');
  assert.equal(addressInCidr('100.128.0.1', '100.64.0.0/10'), false, 'above the block');
  assert.equal(addressInCidr('192.168.1.50', '100.64.0.0/10'), false);
  assert.equal(addressInCidr('10.8.0.5', '10.8.0.0/24'), true);
  assert.equal(addressInCidr('10.8.1.5', '10.8.0.0/24'), false, '/24 boundary');
  assert.equal(addressInCidr('fd7a:115c:a1e0::2', 'fd7a:115c:a1e0::/48'), true, 'non-IPv4 falls back to the prefix test');
  assert.equal(addressInCidr('fd7b::2', 'fd7a:115c:a1e0::/48'), false);
});

// ── 2. THE PRODUCER: the binding is derived from the LIVE address table ────

test('d81d129b: probe derives tunnelBound=TRUE when this PC holds an address inside the CIDR', async () => {
  const snap = await probeWinRemoteAccess(fakeIo(), { channelAccount: 'digby-brokered', tunnelCidr: '100.64.0.0/10' });
  assert.equal(snap.tunnelBound, true);
  assert.equal(snap.firewallScopedToTunnel, true);
  assert.equal(snap.tunnelRuleExactCidr, true, 'the healthy fixture scopes the EXACT configured CIDR (review MINOR-3)');
});

test('d81d129b: no address inside the CIDR → NOT bound (the honest not-ready cause)', async () => {
  const snap = await probeWinRemoteAccess(fakeIo({ ipconfig: { stdout: IPCONFIG_NO_TUNNEL, code: 0 } }), {
    channelAccount: 'digby-brokered',
    tunnelCidr: '100.64.0.0/10',
  });
  assert.equal(snap.tunnelBound, false);
  assert.ok(evaluateWinRemoteAccess(snap).blockers.includes('no-tunnel'));
});

test('d81d129b: an unreadable ipconfig fails CLOSED (not bound, never a guess)', async () => {
  const snap = await probeWinRemoteAccess(fakeIo({ ipconfig: { stdout: '', code: 1 } }), {
    channelAccount: 'digby-brokered',
    tunnelCidr: '100.64.0.0/10',
  });
  assert.equal(snap.tunnelBound, false);
});

// ── 3. THE FALSE-GREEN GUARD: `tunnel` needs the binding AND the scope ──────

test('d81d129b: tunnelAdvertProven requires bound AND enforced scoping AND the exact CIDR', () => {
  assert.equal(tunnelAdvertProven({ tunnelBound: true, firewallScopedToTunnel: true, tunnelRuleExactCidr: true }), true);
  assert.equal(tunnelAdvertProven({ tunnelBound: true, firewallScopedToTunnel: false, tunnelRuleExactCidr: true }), false, 'an inert rule never carries the token');
  assert.equal(tunnelAdvertProven({ tunnelBound: true, firewallScopedToTunnel: null, tunnelRuleExactCidr: null }), false, 'an UNREAD boundary is not a proven one');
  assert.equal(tunnelAdvertProven({ tunnelBound: false, firewallScopedToTunnel: true, tunnelRuleExactCidr: true }), false);
  // d81d129b review MINOR-3: prefix-approximate scoping must not mint the
  // token — a rule scoped 100.64.0.0/24 against the configured /10 stays
  // "scoped" for STATUS, but the token's claim is exact.
  assert.equal(
    tunnelAdvertProven({ tunnelBound: true, firewallScopedToTunnel: true, tunnelRuleExactCidr: false }),
    false,
    'a subset-scoped rule is not the configured CIDR',
  );
});

test('d81d129b (review MINOR-3): a subset-scoped rule stays "scoped" for status but withholds the token', async () => {
  // The operator misconfiguration shape: the rule allows a /24 INSIDE the
  // configured /10 (or the reverse). Status keeps reading it scoped (it is
  // stricter than configured, never an exposure); the advert token does not.
  const ruleScopedSubset = RULE_SCOPED.replace('100.64.0.0/10', '100.64.0.0/24');
  const snap = await probeWinRemoteAccess(
    fakeIo({ [`netsh advfirewall firewall show rule name=${FIREWALL_RULE_NAME} verbose`]: { stdout: ruleScopedSubset, code: 0 } }),
    { channelAccount: 'digby-brokered', tunnelCidr: '100.64.0.0/10' },
  );
  assert.equal(snap.firewallScopedToTunnel, true, 'status keeps the prefix-approximate verdict (stricter than configured)');
  assert.equal(snap.tunnelRuleExactCidr, false, 'the rule does not contain the configured CIDR exactly');
  const verdict = evaluateWinRemoteAccess(snap);
  assert.deepEqual(verdict.blockers, [], 'no status blocker: the subset rule is not an exposure');
  const advert = remoteAccessAdvertValue({
    enabled: verdict.enabled,
    tunnelOnly: tunnelAdvertProven(snap),
    blockers: verdict.blockers,
    off: !verdict.enabled,
  });
  assert.equal(advert, 'on', 'the token stays withheld: the exact-CIDR claim is not proven');
});

test('d81d129b: an unreadable rule read yields the withheld-token shape (probe-level)', async () => {
  const io = fakeIo({
    [`netsh advfirewall firewall show rule name=${FIREWALL_RULE_NAME} verbose`]: { stdout: '', code: 1 },
    'netsh advfirewall show allprofiles state': { stdout: '', code: 1 },
  });
  const snap = await probeWinRemoteAccess(io, { channelAccount: 'digby-brokered', tunnelCidr: '100.64.0.0/10' });
  assert.equal(snap.tunnelBound, true);
  assert.equal(snap.firewallScopedToTunnel, null);
  const verdict = evaluateWinRemoteAccess(snap);
  const advert = remoteAccessAdvertValue({
    enabled: verdict.enabled,
    tunnelOnly: tunnelAdvertProven(snap),
    blockers: verdict.blockers,
    off: !verdict.enabled,
  });
  assert.equal(advert, 'on,no-firewall', 'no tunnel token over an unread boundary; the no-firewall blocker still names it');
  assert.equal(advert.includes(',tunnel'), false);
});

// ── 4. THE REPLAY: the previously-unreachable chain now completes ──────────

test('d81d129b REPLAY: healthy PC → probe → evaluate → advert emits exactly on,tunnel', async () => {
  const snap = await probeWinRemoteAccess(fakeIo(), { channelAccount: 'digby-brokered', tunnelCidr: '100.64.0.0/10' });
  const verdict = evaluateWinRemoteAccess(snap);
  assert.deepEqual(verdict.blockers, [], 'no-tunnel no longer fires on a bound device (it fired on EVERY enabled device before)');
  const advert = remoteAccessAdvertValue({
    enabled: verdict.enabled,
    tunnelOnly: tunnelAdvertProven(snap),
    blockers: verdict.blockers,
    off: !verdict.enabled,
  });
  assert.equal(advert, 'on,tunnel', 'the token the backend turns into remote-ready: YES');
});

// ── 5. Source pins: the flag is GONE, the producer is wired, copy is honest ─

test('d81d129b: enable no longer saves a tunnelOnly flag (source pin)', () => {
  const src = SRC('src/index.ts');
  assert.ok(!src.includes('cannot attest the OUTBOUND broker binding'), 'the no-producer premise comment is gone');
  assert.ok(!src.includes('until the brokered tunnel binding is confirmed'), 'the permanent-not-ready copy is gone');
  assert.ok(src.includes('tunnelAdvertProven(snap)'), 'the poll emits the token via the producer helper');
  assert.ok(src.includes('tunnelAdvertProven(postSnap)'), 'enable probes the binding before stating what the fleet will show');
});

test('d81d129b: the config schema no longer declares tunnelOnly; version bumped (source pin)', () => {
  assert.ok(!SRC('src/config.ts').includes('tunnelOnly?: boolean'), 'the saved flag is gone from the config schema');
  assert.equal(JSON.parse(SRC('package.json')).version, '0.9.5', 'the release carrying the producer');
});

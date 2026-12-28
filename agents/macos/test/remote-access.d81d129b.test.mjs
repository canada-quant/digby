/**
 * THE TUNNEL PRODUCER — macOS device-side replay (ticket d81d129b).
 *
 * THE DEFECT REPLAYED HERE. `remoteAccessVerdict()` (backend) grants
 * `ready:true` ONLY to an enabled, blocker-free device whose advert carries
 * the `tunnel` token — but NO code path on any agent could ever emit it:
 * `remote-access enable` saved a hard-coded `tunnelOnly: false` ("the device
 * cannot attest its own OUTBOUND broker binding"), and the poll copied that
 * config flag into every advert. So the documented post-enable behaviour
 * ("the fleet will show remote-ready: NO until the brokered tunnel binding
 * is confirmed") was not a pending attestation — it was PERMANENT, on every
 * platform, in every release. An operator could follow
 * docs/UNATTENDED_DEVICES.md §10.4 exactly and still chase a green that
 * could not exist.
 *
 * THE FIX PINNED HERE (agent side — the backend verdict needed no change):
 *   1. `probeMacRemoteAccess` derives `tunnelBound` LIVE: the recorded
 *      interface must read back with a unicast tailnet-range address
 *      (100.64.0.0/10 / fd7a:115c:a1e0::/48; link-local never counts).
 *   2. `tunnelAdvertProven()` — the `tunnel` token requires the binding AND
 *      `firewallScopedToTunnel === true`. `null` scoping (an unprivileged
 *      poll cannot read pfctl) withholds the token: an unread boundary is
 *      not a proven boundary. This is the false-green guard.
 *   3. `enable` no longer saves any `tunnelOnly` flag and no longer prints
 *      the permanent-not-ready copy — the completion line now states what
 *      the fleet will ACTUALLY show (probed right there).
 *   4. The whole chain composes: healthy machine → probe → evaluate →
 *      `remoteAccessAdvertValue` emits exactly `on,tunnel`, the string the
 *      backend normalizes into the ready verdict (cross-checked from the
 *      backend side by remote-access-verdict.d81d129b.test.ts).
 *
 * All pure — runs on Linux CI, no Mac, no sudo. IO seam injected.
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
  probeMacRemoteAccess,
  evaluateMacRemoteAccess,
  remoteAccessAdvertValue,
  tunnelAdvertProven,
  isTailnetAddress,
} = mod;

// ── A fake Mac: every probe answers from a table, nothing touches the host ──
function fakeIo(overrides = {}) {
  const table = {
    'defaults read /Library/Preferences/com.apple.RemoteManagement ALLOW_SCREENSHARING': { stdout: '1', code: 0 },
    '/usr/libexec/ApplicationFirewall/socketfilterfw --getglobalstate': { stdout: 'Firewall is enabled. (State = 1)', code: 0 },
    'pfctl -a com.digby.brokered -sr': {
      stdout: 'pass in quick on utun4 proto tcp from any to any port 5900\nblock drop in quick proto tcp from any to any port 5900',
      code: 0,
    },
    'pfctl -s info': { stdout: 'Status: Enabled for 1 days 02:03:04', code: 0 },
    'pfctl -sr': { stdout: 'anchor "com.apple/*" all\nanchor "com.digby.brokered" all', code: 0 },
    'ifconfig utun4': {
      stdout: [
        'utun4: flags=8051<UP,POINTOPOINT,RUNNING,IPv4,IPv6> mtu 1380',
        '\tinet6 fe80::1c2d:3eff:fe4a:5b6c%utun4 prefixlen 64 scopeid 0x14',
        '\tinet 100.64.1.2 --> 100.64.1.2 netmask 0xffffffc0',
      ].join('\n'),
      code: 0,
    },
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

// A utun whose ONLY address is link-local: "exists", routes nothing — the
// shape a DOWN tunnel leaves behind.
const IFCONFIG_LINKLOCAL_ONLY = [
  'utun4: flags=8051<UP,POINTOPOINT,RUNNING,IPv4,IPv6> mtu 1380',
  '\tinet6 fe80::1c2d:3eff:fe4a:5b6d%utun4 prefixlen 64 scopeid 0x13',
].join('\n');

// A utun carrying a NON-tailnet routed address (someone's VPN): exists and
// routes, but is not the brokered tunnel network.
const IFCONFIG_OTHER_VPN = [
  'utun4: flags=8051<UP,POINTOPOINT,RUNNING,IPv4,IPv6> mtu 1380',
  '\tinet 10.66.0.5 --> 10.66.0.5 netmask 0xffffffc0',
].join('\n');

// ── 1. THE PRODUCER: the binding is derived from the LIVE interface read ────

test('d81d129b: probe derives tunnelBound=TRUE from a live tailnet address on the recorded interface', async () => {
  const snap = await probeMacRemoteAccess(fakeIo(), { tunnelInterface: 'utun4' });
  assert.equal(snap.tunnelBound, true, 'a routed 100.64/10 address on the scoped interface proves the binding');
  assert.equal(snap.firewallScopedToTunnel, true);
  assert.equal(snap.tunnelInterface, 'utun4');
});

test('d81d129b: a link-local-only utun is NOT bound (a dead tunnel reads not-bound)', async () => {
  const snap = await probeMacRemoteAccess(fakeIo({ 'ifconfig utun4': { stdout: IFCONFIG_LINKLOCAL_ONLY, code: 0 } }), {
    tunnelInterface: 'utun4',
  });
  assert.equal(snap.tunnelBound, false, 'fe80:: alone never proves a routed tunnel');
});

test('d81d129b: a routed but NON-tailnet address is NOT bound (never guess a VPN)', async () => {
  const snap = await probeMacRemoteAccess(fakeIo({ 'ifconfig utun4': { stdout: IFCONFIG_OTHER_VPN, code: 0 } }), {
    tunnelInterface: 'utun4',
  });
  assert.equal(snap.tunnelBound, false, '10.x is the RFC1918/VPN world, not the tailnet');
});

// d81d129b review MINOR-2: interface KIND is part of the proof. An `en0`
// carrying a CGNAT-range address is a misconfigured LAN (or a router handing
// out CGNAT space), never the brokered tunnel — the address would pass the
// range check alone, so the KIND check is what keeps the token honest.
const IFCONFIG_EN0_CGNAT = [
  'en0: flags=8863<UP,BROADCAST,SMART,RUNNING,SIMPLEX,MULTICAST> mtu 1500',
  '\tinet 192.168.1.20 netmask 0xffffff00 broadcast 192.168.1.255',
  '\tinet 100.127.255.255 netmask 0xfffffc00',
].join('\n');

test('d81d129b (review MINOR-2): a non-utun interface with a tailnet-range address is NOT bound', async () => {
  const snap = await probeMacRemoteAccess(fakeIo({ 'ifconfig en0': { stdout: IFCONFIG_EN0_CGNAT, code: 0 } }), {
    tunnelInterface: 'en0',
  });
  assert.equal(snap.tunnelBound, false, 'an en0 with a CGNAT-range address is a LAN misconfiguration, not a brokered tunnel');
  assert.equal(tunnelAdvertProven({ ...snap, firewallScopedToTunnel: true }), false, 'no tunnel token from a non-utun binding');
});

test('d81d129b: an unreadable interface read fails CLOSED (not bound, never a guess)', async () => {
  const snap = await probeMacRemoteAccess(fakeIo({ 'ifconfig utun4': { stdout: '', code: 1 } }), {
    tunnelInterface: 'utun4',
  });
  assert.equal(snap.tunnelBound, false);
});

test('d81d129b: no recorded interface (empty string) is NOT bound', async () => {
  const snap = await probeMacRemoteAccess(fakeIo(), { tunnelInterface: '' });
  assert.equal(snap.tunnelBound, false);
});

test('d81d129b: an IPv6 tailnet address also proves the binding (fd7a:115c:a1e0::/48)', async () => {
  const stdout = [
    'utun4: flags=8051<UP,POINTOPOINT,RUNNING,IPv4,IPv6> mtu 1380',
    '\tinet6 fe80::1c2d:3eff:fe4a:5b6c%utun4 prefixlen 64 scopeid 0x14',
    '\tinet6 fd7a:115c:a1e0:4::2 prefixlen 128',
  ].join('\n');
  const snap = await probeMacRemoteAccess(fakeIo({ 'ifconfig utun4': { stdout, code: 0 } }), {
    tunnelInterface: 'utun4',
  });
  assert.equal(snap.tunnelBound, true);
});

// ── 2. THE FALSE-GREEN GUARD: `tunnel` needs the binding AND the scope ──────

test('d81d129b: tunnelAdvertProven requires bound AND enforced scoping', () => {
  assert.equal(tunnelAdvertProven({ tunnelBound: true, firewallScopedToTunnel: true }), true);
  assert.equal(tunnelAdvertProven({ tunnelBound: true, firewallScopedToTunnel: false }), false, 'an inert rule never carries the token');
  // THE guard: an UNREADABLE scoping (unprivileged poll cannot run pfctl)
  // must NOT emit `tunnel` — the token asserts an enforced boundary.
  assert.equal(tunnelAdvertProven({ tunnelBound: true, firewallScopedToTunnel: null }), false);
  assert.equal(tunnelAdvertProven({ tunnelBound: false, firewallScopedToTunnel: true }), false);
});

test('d81d129b: unprivileged pfctl reads yield the withheld-token shape (probe-level)', async () => {
  const io = fakeIo({
    'pfctl -s info': { stdout: '', code: 1 },
    'pfctl -sr': { stdout: '', code: 1 },
    'pfctl -a com.digby.brokered -sr': { stdout: '', code: 1 },
  });
  const snap = await probeMacRemoteAccess(io, { tunnelInterface: 'utun4' });
  assert.equal(snap.tunnelBound, true, 'ifconfig reads fine unprivileged');
  assert.equal(snap.firewallScopedToTunnel, null, 'pfctl does not');
  const verdict = evaluateMacRemoteAccess(snap);
  const advert = remoteAccessAdvertValue({
    enabled: verdict.enabled,
    tunnelOnly: tunnelAdvertProven(snap),
    blockers: verdict.blockers,
    off: !verdict.enabled,
  });
  assert.equal(advert, 'on', 'NO tunnel token over an unread boundary');
  assert.equal(advert.includes('tunnel'), false);
});

// ── 3. THE REPLAY: the previously-unreachable chain now completes ──────────

test('d81d129b REPLAY: healthy machine → probe → evaluate → advert emits exactly on,tunnel', async () => {
  const snap = await probeMacRemoteAccess(fakeIo(), { tunnelInterface: 'utun4' });
  const verdict = evaluateMacRemoteAccess(snap);
  // The exact failure the ticket reported: `no-tunnel` used to fire on EVERY
  // enabled device (the flag was hard-coded false). Now it only fires when
  // the live binding is actually absent.
  assert.deepEqual(verdict.blockers, []);
  const advert = remoteAccessAdvertValue({
    enabled: verdict.enabled,
    tunnelOnly: tunnelAdvertProven(snap),
    blockers: verdict.blockers,
    off: !verdict.enabled,
  });
  assert.equal(advert, 'on,tunnel', 'the token the backend turns into remote-ready: YES');
});

test('d81d129b REPLAY: no tailnet address → the honest blocker, not a silent permanent NO', async () => {
  const io = fakeIo({ 'ifconfig utun4': { stdout: IFCONFIG_LINKLOCAL_ONLY, code: 0 } });
  const snap = await probeMacRemoteAccess(io, { tunnelInterface: 'utun4' });
  const verdict = evaluateMacRemoteAccess(snap);
  assert.ok(verdict.blockers.includes('no-tunnel'), 'a named cause, reachable by bringing the tunnel up');
  const advert = remoteAccessAdvertValue({
    enabled: verdict.enabled,
    tunnelOnly: tunnelAdvertProven(snap),
    blockers: verdict.blockers,
    off: !verdict.enabled,
  });
  assert.equal(advert, 'on,no-tunnel');
});

// ── 4. Source pins: the flag is GONE, the producer is wired, copy is honest ─

test('d81d129b: enable no longer saves a tunnelOnly flag (source pin)', () => {
  const src = SRC('src/index.ts');
  assert.ok(!src.includes('cannot attest its own OUTBOUND'), 'the no-producer premise comment is gone');
  assert.ok(!src.includes('until the brokered tunnel binding is confirmed'), 'the permanent-not-ready copy is gone');
  assert.ok(
    src.includes('tunnelOnly: snap.tunnelBound === true && scoping.scoped === true'),
    'the poll emits the token from the LIVE binding + the measured composite (d81d129b + 55fbb889)',
  );
  assert.ok(src.includes('tunnelAdvertProven(postSnap)'), 'enable probes the binding before stating what the fleet will show');
});

test('d81d129b: the config schema no longer declares tunnelOnly (source pin)', () => {
  const src = SRC('src/config.ts');
  assert.ok(!src.includes('tunnelOnly?: boolean'), 'the saved flag is gone from AgentConfig');
  // 55fbb889 re-release: the tree now releases 0.9.47 (281b2cbf, on top of the 0.9.45 handle release, 9b5d318e, on top of the
  // 0.9.41 f6278c92 local-files release) on TOP of the landed
  // 0.9.38 (0bbd8a39 enable-args refusal), the 0.9.37 calendar re-release
  // and the producer release — the producer fix itself stays stamped in the
  // version log at the 0.9.34 entry it actually shipped.
  assert.ok(src.includes("AGENT_VERSION = '0.9.47'"), 'the tree releases 0.9.47 (281b2cbf) on top of the producer release');
  assert.ok(src.includes('0.9.34 (2026-12-02, ticket d81d129b)'), 'the release carrying the producer stays in the version log');
});

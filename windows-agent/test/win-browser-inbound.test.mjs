/**
 * Inbound-free browser launch pins: a LOCAL browser_task on Windows must not
 * make chrome-headless-shell open inbound-capable sockets. A page touching
 * WebRTC (bot-detection / fingerprinting scripts do this on perfectly
 * ordinary pages) made the binary bind the mDNS responder's multicast socket
 * (UDP 224.0.0.251:5353 — receives LAN mDNS traffic) plus ICE wildcard UDP
 * sockets; Windows Defender Firewall then raised its blocking "Windows
 * Security" prompt on the user's desktop, which also produced
 * UIA_E_SECURE_DESKTOP on the next computer_task until someone clicked it
 * away.
 *
 * These pins cover the PURE layer (the arg list + the single launch site
 * carrying it), which is what Linux CI can hold forever. The live bind
 * measurement is scripts/bind-probe.mjs, run by hand after a
 * Playwright/Chromium bump: without the args a WebRTC page binds
 * 224.0.0.251:5353 plus wildcard UDP; with them the :5353 bind is gone and no
 * ICE candidate surfaces (one ephemeral wildcard UDP socket can remain).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(here, '..');
const srcRoot = join(pkgRoot, 'src');

test('inboundFreeChromiumArgs: ONE comma-merged --disable-features carrying Playwright\'s defaults + WebRtcHideLocalIpsWithMdns', async () => {
  const { inboundFreeChromiumArgs } = await import(join(pkgRoot, 'dist', 'browser.js'));
  const args = inboundFreeChromiumArgs();
  assert.ok(Array.isArray(args) && args.length > 0, 'returns a non-empty arg list');
  const df = args.filter((a) => a.startsWith('--disable-features='));
  assert.equal(
    df.length, 1,
    'exactly ONE --disable-features switch: Chromium keeps only the LAST value of a repeated switch (base/command_line.h — "If a switch is specified multiple times, only the last value is used"), and Playwright appends user args AFTER its own defaults, so anything short of the full union silently replaces Playwright\'s 15-entry disable list',
  );
  const features = df[0].slice('--disable-features='.length).split(',');
  assert.ok(
    features.includes('WebRtcHideLocalIpsWithMdns'),
    'the WebRTC mDNS responder must be disabled — its UDP 224.0.0.251:5353 multicast bind is what trips Windows Defender Firewall',
  );
  for (const mustStayDisabled of [
    'MediaRouter', // cast/discovery surface — another network surface
    'DialMediaRouteProvider',
    'DestroyProfileOnBrowserClose', // profile lifecycle for the persistent context (pop-out/login flow)
    'HttpsUpgrades', // auto-upgrade can break plain-http LAN navigation
    'BlockOriginHeaderModificationOnRedirect', // Chromium 149 + request interception ⇒ ERR_INVALID_ARGUMENT on redirects
  ]) {
    assert.ok(
      features.includes(mustStayDisabled),
      `Playwright default "${mustStayDisabled}" must stay disabled — our merged switch REPLACES Playwright\'s own on the command line (last-wins)`,
    );
  }
  assert.ok(
    args.some((a) => a.startsWith('--force-webrtc-ip-handling-policy=disable_non_proxied_udp')),
    'WebRTC must not gather non-proxied UDP candidates — no local-IP leak, no inbound ICE sockets',
  );
});

test('drift tripwire: the merged switch covers the INSTALLED playwright-core\'s default disabled list', async () => {
  const { inboundFreeChromiumArgs } = await import(join(pkgRoot, 'dist', 'browser.js'));
  const df = inboundFreeChromiumArgs().find((a) => a.startsWith('--disable-features='));
  assert.ok(df, 'no --disable-features switch found');
  const ours = df.slice('--disable-features='.length).split(',');
  let bundle;
  try {
    bundle = readFileSync(join(pkgRoot, 'node_modules', 'playwright-core', 'lib', 'coreBundle.js'), 'utf8');
  } catch (e) {
    assert.fail(`cannot read playwright-core's coreBundle.js (${e.message}) — the drift tripwire needs the installed bundle; run npm ci first`);
  }
  const start = bundle.indexOf('disabledFeatures = [');
  const end = bundle.indexOf('].filter(Boolean', start);
  assert.ok(start !== -1 && end !== -1, 'playwright-core no longer exposes a `disabledFeatures = [` array in its bundle — bundling changed; re-derive the union in src/browser.ts PLAYWRIGHT_DEFAULT_DISABLED_FEATURES by hand');
  const theirs = [...bundle.slice(start, end).matchAll(/"([A-Za-z0-9]+)"/g)].map((m) => m[1]);
  assert.ok(theirs.length > 0, 'extracted an empty Playwright default list — pattern matched but found no string literals; re-derive by hand');
  const missing = theirs.filter((f) => !ours.includes(f));
  assert.deepEqual(missing, [], `playwright-core now disables ${JSON.stringify(missing)} which our merged switch does not carry — refresh PLAYWRIGHT_DEFAULT_DISABLED_FEATURES in src/browser.ts (last-wins means our switch REPLACES Playwright's list)`);
});

test('inboundFreeChromiumArgs: never OPENS an inbound surface itself', async () => {
  const { inboundFreeChromiumArgs } = await import(join(pkgRoot, 'dist', 'browser.js'));
  for (const a of inboundFreeChromiumArgs()) {
    assert.ok(!a.startsWith('--remote-debugging-port'), 'must not open a DevTools TCP port (Playwright transports over --remote-debugging-pipe)');
    assert.ok(!a.startsWith('--remote-debugging-address='), 'must not bind the DevTools server to a non-loopback address');
    assert.ok(!a.startsWith('--remote-allow-origins'), 'must not widen DevTools origins');
    assert.ok(!a.includes('127.0.0.1:0.0.0.0') && !a.includes('0.0.0.0'), 'no arg may name a wildcard address');
  }
});

test('browser.ts: the ONE persistent-context launch site passes the inbound-free args', () => {
  const src = readFileSync(join(srcRoot, 'browser.ts'), 'utf8');
  const launches = src.match(/launchPersistentContext\(/g) || [];
  assert.equal(launches.length, 1, 'exactly one launch site (ensurePage) — every Digby-profile session must carry the inbound-free args');
  const at = src.indexOf('launchPersistentContext(');
  const options = src.slice(at, at + 900);
  assert.ok(
    options.includes('args: inboundFreeChromiumArgs()'),
    'the launch options must pass args: inboundFreeChromiumArgs()',
  );
});

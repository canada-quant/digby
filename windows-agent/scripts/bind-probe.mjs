#!/usr/bin/env node
/**
 * bind-probe.mjs — inbound-free launch measurement for the Windows agent's
 * browser. NOT run by CI (needs Playwright browsers
 * installed); run it by hand after any Playwright/Chromium bump to re-verify
 * the property the inbound-free args guarantee.
 *
 *   cd windows-agent && npm run build
 *   node scripts/bind-probe.mjs
 *
 * What it does: launches chrome-headless-shell with the agent's EXACT launch
 * options (via the real dist/browser.js inboundFreeChromiumArgs()) against a
 * WebRTC page — the thing bot-detection/fingerprinting scripts do on ordinary
 * pages — then walks /proc/net/udp{,6} and attributes every UDP bind to the
 * chrome-headless-shell processes.
 *
 * Exit 0 + "inbound-free": no mDNS :5353 multicast bind (the bind that makes
 * Windows Defender Firewall raise its blocking prompt). Exit 1 + the
 * FIREWALL-PROMPT banner: the :5353 bind came back — the flags (or Chromium)
 * regressed; update inboundFreeChromiumArgs() and re-measure.
 *
 * Linux note: the probe falls back to chromiumSandbox off when the box has no
 * userns or runs as root (the sandbox does not affect bind behavior). Needs the shared libs Chromium
 * wants (libnspr4/libnss3/…) — extract them locally if the box lacks them.
 */
import { mkdtempSync, readFileSync, readdirSync, readlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { chromium } from 'playwright';
import { inboundFreeChromiumArgs } from '../dist/browser.js';

const WEBRTC_PAGE = `
<script>
window.__cands = [];
(async () => {
  const pc = new RTCPeerConnection();
  pc.createDataChannel('probe');
  pc.onicecandidate = e => { if (e.candidate) window.__cands.push(e.candidate.candidate); };
  await pc.setLocalDescription(await pc.createOffer());
  await new Promise(r => setTimeout(r, 1500));
})();
</script>
<p>webrtc bind probe</p>`;

function parseProcNet(file) {
  const out = [];
  let text;
  try { text = readFileSync(file, 'utf8'); } catch { return out; }
  for (const line of text.split('\n').slice(1)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 10) continue;
    const [addrHex, portHex] = cols[1].split(':');
    out.push({ addr: addrHex, port: parseInt(portHex, 16), inode: cols[9] });
  }
  return out;
}

function chromeInodes() {
  const inodes = new Set();
  for (const pid of readdirSync('/proc').filter(p => /^\d+$/.test(p))) {
    try {
      const cmd = readFileSync(`/proc/${pid}/cmdline`, 'utf8');
      if (!cmd.includes('chrome-headless-shell') && !cmd.includes('headless_shell')) continue;
      for (const fd of readdirSync(`/proc/${pid}/fd`)) {
        try {
          const link = readlinkSync(`/proc/${pid}/fd/${fd}`);
          const m = link && link.match(/^socket:\[(\d+)\]$/);
          if (m) inodes.add(m[1]);
        } catch { /* gone */ }
      }
    } catch { /* gone */ }
  }
  return inodes;
}

function hexToIp(hex) {
  if (hex.length === 8) return [0, 1, 2, 3].map(i => parseInt(hex.slice(i * 2, i * 2 + 2), 16)).reverse().join('.');
  const groups = [];
  for (let i = 0; i < 32; i += 8) {
    const w1 = hex.slice(i, i + 4), w2 = hex.slice(i + 4, i + 8);
    groups.push(
      parseInt(w1.slice(0, 2), 16).toString(16).padStart(2, '0') + parseInt(w1.slice(2, 4), 16).toString(16).padStart(2, '0') +
      parseInt(w2.slice(0, 2), 16).toString(16).padStart(2, '0') + parseInt(w2.slice(2, 4), 16).toString(16).padStart(2, '0'),
    );
  }
  return groups.join(':');
}

function mainArgvFor(profile) {
  for (const pid of readdirSync('/proc').filter(p => /^\d+$/.test(p))) {
    try {
      const argv = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
      if (argv.includes(`--user-data-dir=${profile}`) && !argv.some(a => a.startsWith('--type='))) return argv;
    } catch { /* gone */ }
  }
  return null;
}

const args = inboundFreeChromiumArgs();
console.log('launch args from dist/browser.js inboundFreeChromiumArgs():', JSON.stringify(args));
const profile = mkdtempSync(join(tmpdir(), 'digby-bind-probe-'));
// The agent ships chromiumSandbox: true — probe the same way first. Hosts
// without unprivileged userns (AppArmor-restricted containers, Ubuntu 23.10+)
// and root shells (Chromium refuses a sandboxed launch as root) cannot start
// the sandboxed browser at all, so fall back to false there: the sandbox does
// not change which sockets the browser binds.
let ctx;
try {
  ctx = await chromium.launchPersistentContext(profile, {
    headless: true,
    chromiumSandbox: true,
    viewport: { width: 1280, height: 900 },
    args,
  });
} catch (e) {
  const text = `${e && e.message}\n${JSON.stringify((e && e.log) || [])}`;
  if (!text.includes('No usable sandbox') && !text.includes('Running as root without --no-sandbox')) throw e;
  console.log('host cannot run the sandboxed browser (userns/AppArmor, or root) — relaunching with chromiumSandbox: false (does not change which sockets are bound)');
  ctx = await chromium.launchPersistentContext(profile, {
    headless: true,
    chromiumSandbox: false,
    viewport: { width: 1280, height: 900 },
    args,
  });
}
// Union guard: Chromium keeps only the LAST --disable-features value
// (base/command_line.h — "If a switch is specified multiple times, only the
// last value is used") and user args are appended after Playwright's own
// switch — assert the WINNING switch is our full union, not a lone
// single-feature entry that silently re-enables Playwright's disabled set.
const argv = mainArgvFor(profile);
const dfSwitches = (argv || []).filter(a => a.startsWith('--disable-features='));
const winner = dfSwitches[dfSwitches.length - 1] || '';
console.log(`argv --disable-features switches: ${dfSwitches.length} (winner: ${winner.length} chars)`);
const winnerFeatures = winner.startsWith('--disable-features=') ? winner.slice('--disable-features='.length).split(',') : [];
for (const need of ['WebRtcHideLocalIpsWithMdns', 'MediaRouter', 'DialMediaRouteProvider', 'DestroyProfileOnBrowserClose']) {
  if (!winnerFeatures.includes(need)) {
    console.log(`  *** ${need} is NOT in the winning --disable-features — inboundFreeChromiumArgs() no longer carries the union (last-wins clobber) ***`);
    await ctx.close();
    process.exit(1);
  }
}
const page = ctx.pages()[0] || (await ctx.newPage());
await page.setContent(WEBRTC_PAGE, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(2500);
const inodes = chromeInodes();
const owned = [...parseProcNet('/proc/net/udp'), ...parseProcNet('/proc/net/udp6')].filter(r => inodes.has(r.inode));
console.log(`chrome-headless-shell UDP binds: ${owned.length}`);
for (const r of owned) console.log(`  ${hexToIp(r.addr)}:${r.port}`);
const mdns = owned.filter(r => r.port === 5353);
if (mdns.length) {
  console.log(`mDNS :5353 binds: ${mdns.length}  *** FIREWALL-PROMPT TRIGGER PRESENT — inboundFreeChromiumArgs() regressed ***`);
  await ctx.close();
  process.exit(1);
}
console.log('mDNS :5353 binds: 0 (none — inbound-free)');
const cands = await page.evaluate('window.__cands || []');
console.log(`ICE candidates surfaced to the page: ${cands.length}`);
await ctx.close();
process.exit(0);

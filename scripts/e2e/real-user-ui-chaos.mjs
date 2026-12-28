#!/usr/bin/env node
/**
 * Real-User Live UI Chaos & Congestion E2E Suite
 *
 * Zero external dependencies (Node 22+ built-in fetch + WebSocket + CDP over Chromium).
 * Drives a live Digby instance (default http://localhost:3000) in real headless Chromium:
 *
 *   S1 (s1_burst_cancel_promote):
 *     Multi-photo mid-stream queueing (red+blue) + empty-text image-only Q2 + Q3 +
 *     UI Remove (X) on Q2 + UI Run-Now (play) promotion on Q3 + continuous drain check.
 *   S2 (s2_chat_switch_isolation):
 *     Rapid chat switching (Chat A -> Chat B -> Chat A) with staged attachment
 *     (verifies 0 cross-chat attachment leak, excluding Sonner toasts).
 *   S3 (s3_midstream_reload):
 *     Hard page reload (F5) right in the middle of Turn 1 streaming with queued orange photo.
 *   S4 (s4_dual_tab_multidevice):
 *     Dual simultaneous browser tabs open on the SAME chat (multi-device sync + remote cancel).
 *   S5 (s5_mobile_390):
 *     Mobile viewport (390x844) unified project folder + new chat flow (0px overflow,
 *     0 legacy "Start coding" copy).
 *   S6 (s6_parked_ask_user_photos):
 *     Live parked `ask_user` + multi-photo reply (red + blue swatches via main composer):
 *     verifies ClarifyingQaCard clears promptly, swatch thumbnails stay visible, resumed
 *     turn identifies both red and blue, and persisted user answer carries 2 resolved fileIds.
 *   S7 (s7_stop_and_next_run):
 *     Long Turn 1 + real composer UI Stop click while streaming + immediate Turn 2:
 *     verifies run-scoped stop never leaks into or kills Turn 2 (`CLEAN_AFTER_STOP` + 0 spinner).
 *
 * Usage:
 *   node scripts/e2e/real-user-ui-chaos.mjs [--base-url http://localhost:3000] [--only=s1,s6,s7] [--screenshots-dir /var/tmp/shots]
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const DEFAULT_BASE_URL = 'http://localhost:3000';
const DEFAULT_API_PREFIX = '/api/digby';
const DEFAULT_CREDS_FILE = path.join(os.homedir(), '.config', 'digby-qa', 'digby-user.env');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function printHelp() {
  console.log(`Usage: node scripts/e2e/real-user-ui-chaos.mjs [options]

Options:
  --base-url <url>          Target instance base URL (env: DIGBY_E2E_BASE_URL, default: ${DEFAULT_BASE_URL})
  --api-prefix <prefix>     API prefix: auto, /api/digby, or /api/crossmodel (env: DIGBY_E2E_API_PREFIX, default: auto)
  --screenshots-dir <dir>   Directory for PNG screenshots (env: DIGBY_E2E_SHOTS_DIR, default: /var/tmp/digby-e2e-shots-<ts>)
  --only <list>             Comma-separated scenario IDs, e.g. s1,s6,s7 (env: ONLY_SCENARIO)
  --creds-file <path>       Fallback credentials env file (env: DIGBY_QA_CREDS_FILE, default: ~/.config/digby-qa/digby-user.env)
  --chrome <path>           Explicit Chromium/Chrome binary path (env: CHROME_BIN)
  -h, --help                Show this help message

Scenarios:
  s1  s1_burst_cancel_promote      Multi-photo burst queue + empty-text photo + UI cancel + UI Run-Now
  s2  s2_chat_switch_isolation     Chat A -> Chat B -> Chat A staged attachment isolation
  s3  s3_midstream_reload          Hard reload mid-stream with queued orange photo
  s4  s4_dual_tab_multidevice      Dual-tab multi-device sync + remote cancel
  s5  s5_mobile_390                390x844 mobile unified project folder check
  s6  s6_parked_ask_user_photos    Parked ask_user + multi-photo reply via composer
  s7  s7_stop_and_next_run         Mid-stream UI Stop + immediate next turn (CLEAN_AFTER_STOP)
`);
}

function parseArgs(argv) {
  const opts = {
    baseUrl: process.env.DIGBY_E2E_BASE_URL || DEFAULT_BASE_URL,
    apiPrefix: process.env.DIGBY_E2E_API_PREFIX || 'auto',
    screenshotsDir: process.env.DIGBY_E2E_SHOTS_DIR || '',
    only: process.env.ONLY_SCENARIO || '',
    credsFile: process.env.DIGBY_QA_CREDS_FILE || DEFAULT_CREDS_FILE,
    chromeBin: process.env.CHROME_BIN || '',
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg.startsWith('--base-url=')) {
      opts.baseUrl = arg.slice('--base-url='.length);
    } else if (arg === '--base-url' && argv[i + 1]) {
      opts.baseUrl = argv[++i];
    } else if (arg.startsWith('--api-prefix=')) {
      opts.apiPrefix = arg.slice('--api-prefix='.length);
    } else if (arg === '--api-prefix' && argv[i + 1]) {
      opts.apiPrefix = argv[++i];
    } else if (arg.startsWith('--screenshots-dir=')) {
      opts.screenshotsDir = arg.slice('--screenshots-dir='.length);
    } else if (arg === '--screenshots-dir' && argv[i + 1]) {
      opts.screenshotsDir = argv[++i];
    } else if (arg.startsWith('--only=')) {
      opts.only = arg.slice('--only='.length);
    } else if (arg === '--only' && argv[i + 1]) {
      opts.only = argv[++i];
    } else if (arg.startsWith('--creds-file=')) {
      opts.credsFile = arg.slice('--creds-file='.length);
    } else if (arg === '--creds-file' && argv[i + 1]) {
      opts.credsFile = argv[++i];
    } else if (arg.startsWith('--chrome=')) {
      opts.chromeBin = arg.slice('--chrome='.length);
    } else if (arg === '--chrome' && argv[i + 1]) {
      opts.chromeBin = argv[++i];
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  opts.baseUrl = opts.baseUrl.replace(/\/+$/, '');
  return opts;
}

function makeSolidPng(width, height, rgb) {
  const [r, g, b] = rgb;
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    const off = y * (width * 3 + 1);
    raw[off] = 0;
    for (let x = 0; x < width; x++) {
      raw[off + 1 + x * 3] = r;
      raw[off + 2 + x * 3] = g;
      raw[off + 3 + x * 3] = b;
    }
  }
  const crcTable = (() => {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      t[i] = c >>> 0;
    }
    return t;
  })();
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (tag, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(tag, 'ascii');
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function findChrome(explicitPath) {
  if (explicitPath) {
    if (fs.existsSync(explicitPath)) return explicitPath;
    throw new Error(`Specified Chrome binary not found: ${explicitPath}`);
  }
  const base = path.join(os.homedir(), '.cache', 'ms-playwright');
  if (fs.existsSync(base)) {
    const dirs = fs.readdirSync(base).filter((d) => d.startsWith('chromium-')).sort().reverse();
    for (const d of dirs) {
      for (const rel of [
        path.join('chrome-linux64', 'chrome'),
        path.join('chrome-linux', 'chrome'),
        path.join('chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
        path.join('chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
      ]) {
        const p = path.join(base, d, rel);
        if (fs.existsSync(p)) return p;
      }
    }
  }
  for (const candidate of [
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error('Chromium binary not found (install Playwright Chromium or pass --chrome / CHROME_BIN)');
}

function loadQaCreds(credsFile) {
  let email = process.env.DIGBY_TEST_EMAIL || process.env.DIGBY_E2E_EMAIL || '';
  let password = process.env.DIGBY_TEST_PASSWORD || process.env.DIGBY_E2E_PASSWORD || '';
  if (email && password) return { email, password };

  const expanded = credsFile.startsWith('~/') ? path.join(os.homedir(), credsFile.slice(2)) : credsFile;
  const parsed = {};
  if (fs.existsSync(expanded)) {
    for (const rawLine of fs.readFileSync(expanded, 'utf8').split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const cleaned = line.startsWith('export ') ? line.slice(7).trim() : line;
      const m = cleaned.match(/^([A-Z0-9_]+)\s*=\s*(.*)$/);
      if (m) parsed[m[1]] = m[2].trim().replace(/^(['"])(.*)\1$/, '$2');
    }
  }
  email = email || parsed.DIGBY_TEST_EMAIL || parsed.DIGBY_E2E_EMAIL || '';
  password = password || parsed.DIGBY_TEST_PASSWORD || parsed.DIGBY_E2E_PASSWORD || '';
  if (!email || !password) {
    throw new Error(
      `Missing QA credentials. Set DIGBY_TEST_EMAIL/DIGBY_TEST_PASSWORD (or DIGBY_E2E_EMAIL/DIGBY_E2E_PASSWORD) or populate ${expanded}.`,
    );
  }
  return { email, password };
}

function normalizeApiPrefix(prefix) {
  let p = String(prefix || DEFAULT_API_PREFIX).trim().replace(/\/+$/, '');
  if (!p.startsWith('/')) p = '/' + p;
  if (p === '/digby' || p === '/crossmodel') p = '/api' + p;
  return p;
}

class CDP {
  constructor(ws, shotsDir) {
    this.ws = ws;
    this.shotsDir = shotsDir;
    this.id = 0;
    this.pending = new Map();
    this.exceptions = [];
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data.toString());
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        this.exceptions.push(msg.params?.exceptionDetails?.text || JSON.stringify(msg.params));
      }
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error('Eval error: ' + JSON.stringify(r.exceptionDetails));
    return r.result?.value;
  }
  async screenshot(name) {
    const shot = await this.send('Page.captureScreenshot', { format: 'png' });
    const outPath = path.join(this.shotsDir, name);
    fs.writeFileSync(outPath, Buffer.from(shot.data, 'base64'));
    return outPath;
  }
  async close() {
    try { this.ws.close(); } catch {}
  }
}

async function openTab(port, shotsDir, url = 'about:blank', width = 1440, height = 960, mobile = false) {
  const created = await (await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' })).json();
  const ws = new WebSocket(created.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.addEventListener('open', res);
    ws.addEventListener('error', rej);
  });
  const cdp = new CDP(ws, shotsDir);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('DOM.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
  return { cdp, targetId: created.id };
}

async function waitForTextarea(cdp, maxMs = 15000) {
  const end = Date.now() + maxMs;
  while (Date.now() < end) {
    if (await cdp.eval(`Boolean(document.querySelector('[data-composer-box] textarea') || document.querySelector('textarea'))`)) {
      return true;
    }
    await sleep(250);
  }
  throw new Error('Timed out waiting for composer textarea');
}

async function waitForChatHydrated(cdp, titleSubstr, maxMs = 12000) {
  const end = Date.now() + maxMs;
  while (Date.now() < end) {
    const hydrated = await cdp.eval(`(() => {
      const hasComposer = Boolean(document.querySelector('[data-composer-box] textarea') || document.querySelector('textarea'));
      const txt = document.body.innerText || '';
      return hasComposer && txt.includes(${JSON.stringify(titleSubstr)});
    })()`);
    if (hydrated) return true;
    await sleep(250);
  }
  return false;
}

async function typeAndSubmit(cdp, text) {
  // Always target the main ChatComposer textarea so an open ClarifyingQaCard textarea never hijacks submission.
  await cdp.eval(`(() => {
    const ta = document.querySelector('[data-composer-box] textarea') || document.querySelector('textarea');
    if (!ta) throw new Error('No composer textarea');
    const setVal = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setVal.call(ta, ${JSON.stringify(text)});
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    ta.focus();
  })()`);
  await sleep(150);
  await cdp.eval(`(() => {
    const ta = document.querySelector('[data-composer-box] textarea') || document.querySelector('textarea');
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
  })()`);
}

async function clickSidebarChat(cdp, titleSubstr) {
  const clicked = await cdp.eval(`(() => {
    const candidates = [...document.querySelectorAll('aside div, aside li, aside button, aside a, nav div, nav button, [role="button"]')]
      .filter((el) => {
        const txt = (el.textContent || '').trim();
        if (!txt.includes(${JSON.stringify(titleSubstr)})) return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 40 && rect.height > 16 && rect.left < 320;
      })
      .sort((a, b) => (a.textContent || '').length - (b.textContent || '').length);
    if (candidates[0]) {
      candidates[0].click();
      return (candidates[0].textContent || '').trim().slice(0, 60);
    }
    return null;
  })()`);
  await sleep(800);
  return clicked;
}

async function attachFiles(cdp, files) {
  const doc = await cdp.send('DOM.getDocument', { depth: -1 });
  const fileInput = await cdp.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: 'input[type="file"]' });
  if (!fileInput.nodeId) throw new Error('No file input found');
  await cdp.send('DOM.setFileInputFiles', { nodeId: fileInput.nodeId, files });
  const basenames = files.map((f) => path.basename(f));
  for (let i = 0; i < 40; i++) {
    await sleep(300);
    const ready = await cdp.eval(`(() => {
      const txt = document.body.innerText || '';
      if (/Uploading/i.test(txt)) return false;
      const content = document.querySelector('form')?.textContent || document.body.textContent || '';
      const names = ${JSON.stringify(basenames)};
      return names.every((n) => content.includes(n));
    })()`);
    if (ready && i >= 1) break;
  }
}

async function readVisibleToasts(cdp) {
  return cdp.eval(`(() => {
    const nodes = [...document.querySelectorAll('[data-sonner-toast], [role="alert"], li[data-sonner-toast]')];
    return [...new Set(nodes.map((n) => (n.innerText || '').trim()).filter(Boolean))];
  })()`).catch(() => []);
}

async function apiJson(baseUrl, token, method, fullPath, body) {
  const res = await fetch(`${baseUrl}${fullPath}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok, data };
}

async function detectApiPrefix(baseUrl, token, requested) {
  if (requested && requested.toLowerCase() !== 'auto') {
    return normalizeApiPrefix(requested);
  }
  for (const candidate of [DEFAULT_API_PREFIX, '/api/crossmodel']) {
    const r = await apiJson(baseUrl, token, 'GET', `${candidate}/chats?limit=1`).catch(() => null);
    if (r && r.status === 200) return candidate;
    if (r && r.status === 404) continue;
    return candidate;
  }
  return DEFAULT_API_PREFIX;
}

const opts = parseArgs(process.argv.slice(2));
if (opts.help) {
  printHelp();
  process.exit(0);
}

const ts = Date.now();
const screenshotsDir = opts.screenshotsDir || `/var/tmp/digby-e2e-shots-${ts}`;
fs.mkdirSync(screenshotsDir, { recursive: true });

const userDataDir = `/var/tmp/chrome-digby-e2e-${ts}`;
const tmpFiles = {
  red: `/var/tmp/e2e-red-${ts}.png`,
  blue: `/var/tmp/e2e-blue-${ts}.png`,
  green: `/var/tmp/e2e-green-${ts}.png`,
  orange: `/var/tmp/e2e-orange-${ts}.png`,
  purple: `/var/tmp/e2e-purple-${ts}.png`,
};
fs.writeFileSync(tmpFiles.red, makeSolidPng(96, 96, [225, 35, 35]));
fs.writeFileSync(tmpFiles.blue, makeSolidPng(96, 96, [30, 90, 235]));
fs.writeFileSync(tmpFiles.green, makeSolidPng(96, 96, [30, 195, 65]));
fs.writeFileSync(tmpFiles.orange, makeSolidPng(96, 96, [245, 130, 30]));
fs.writeFileSync(tmpFiles.purple, makeSolidPng(96, 96, [150, 50, 220]));

const onlyTokens = new Set(
  opts.only
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
);
const shouldRun = (shortId, fullKey) =>
  onlyTokens.size === 0 || onlyTokens.has(shortId.toLowerCase()) || onlyTokens.has(fullKey.toLowerCase());

const createdChatIds = new Set();
const createdProjectIds = new Set();
let chromeProc = null;
let authToken = null;
let apiPrefix = DEFAULT_API_PREFIX;
let exitCode = 1;

async function createNamedChat(title) {
  const { data } = await apiJson(opts.baseUrl, authToken, 'POST', `${apiPrefix}/chats`, { title });
  const id = data?.id || data?.chat?.id || data?.data?.id;
  if (!id) throw new Error('Failed to create chat: ' + JSON.stringify(data));
  createdChatIds.add(id);
  return id;
}

try {
  const creds = loadQaCreds(opts.credsFile);
  const loginApi = await apiJson(opts.baseUrl, null, 'POST', '/api/auth/login', {
    email: creds.email,
    password: creds.password,
  });
  authToken = loginApi.data?.accessToken || loginApi.data?.data?.accessToken;
  if (!authToken) throw new Error(`API login failed (status ${loginApi.status})`);
  apiPrefix = await detectApiPrefix(opts.baseUrl, authToken, opts.apiPrefix);

  const proc = spawn(
    findChrome(opts.chromeBin),
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      '--window-size=1440,960',
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  chromeProc = proc;
  const wsUrl = await new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error('Chrome launch timeout: ' + buf)), 15000);
    proc.stderr.on('data', (c) => {
      buf += c.toString();
      const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
  });
  const port = new URL(wsUrl).port;

  // Connect initial tab & authenticate browser session
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const firstTarget = targets.find((t) => t.type === 'page') || targets[0];
  const ws0 = new WebSocket(firstTarget.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws0.addEventListener('open', res);
    ws0.addEventListener('error', rej);
  });
  const tabA = new CDP(ws0, screenshotsDir);
  await tabA.send('Page.enable');
  await tabA.send('Runtime.enable');
  await tabA.send('DOM.enable');
  await tabA.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 960, deviceScaleFactor: 1, mobile: false });

  await tabA.send('Page.navigate', { url: `${opts.baseUrl}/login` });
  await sleep(2200);
  const browserLogin = await tabA.eval(`(async () => {
    const r = await fetch('/api/auth/login', {
      method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: ${JSON.stringify(creds.email)}, password: ${JSON.stringify(creds.password)} })
    });
    const d = await r.json();
    if (d.accessToken) localStorage.setItem('accessToken', d.accessToken);
    if (d.refreshToken) localStorage.setItem('refreshToken', d.refreshToken);
    return { ok: r.ok };
  })()`);
  if (!browserLogin.ok) throw new Error('Browser login failed');

  const report = {
    baseUrl: opts.baseUrl,
    apiPrefix,
    screenshotsDir,
    scenarios: {},
    jsExceptions: [],
  };

  // =========================================================================
  // SCENARIO 1: Multi-Photo Burst Queue + Empty-Text Photo + UI Cancel + UI Run-Now (Promote)
  // =========================================================================
  if (shouldRun('s1', 's1_burst_cancel_promote')) {
    const s1Title = `agy-test-e2e-s1-burst-${ts}`;
    const s1Chat = await createNamedChat(s1Title);
    await tabA.send('Page.navigate', { url: `${opts.baseUrl}/digby?chatId=${s1Chat}` });
    await waitForTextarea(tabA);
    await waitForChatHydrated(tabA, s1Title);
    const clickedS1 = await clickSidebarChat(tabA, s1Title);

    await typeAndSubmit(
      tabA,
      'Write a detailed 350-word technical explanation of how inductive wireless electric toothbrush coils manage magnetic flux, efficiency, and thermal protection.',
    );
    await sleep(2000);

    // Q1: Attach 2 photos (red + blue) + text
    await attachFiles(tabA, [tmpFiles.red, tmpFiles.blue]);
    await typeAndSubmit(
      tabA,
      'E2E_Q1_COLORS: What two solid colors are in these two attached square images? Answer in one short sentence without repeating the code.',
    );
    await sleep(1000);

    // Q2: Attach 1 photo (green) with EMPTY text ("") — verifies empty-text image queue in UI
    await attachFiles(tabA, [tmpFiles.green]);
    await typeAndSubmit(tabA, '');
    await sleep(1000);

    // Q3: Text-only promote target
    await typeAndSubmit(tabA, 'E2E_Q3_PROMOTE: Reply with only the single token PROMOTED_OK and nothing else.');
    await sleep(1400);

    await tabA.screenshot('s1_mid_burst_queue_1440.png');

    const burstSnap = await tabA.eval(`(() => {
      const txt = document.body.innerText || '';
      const q1Count = (txt.match(/E2E_Q1_COLORS/g) || []).length;
      const q3Count = (txt.match(/E2E_Q3_PROMOTE/g) || []).length;
      const queuedBadges = (txt.match(/Queued #\\d/g) || []).length;
      const error400 = /Message is required|400/i.test(txt);
      return { q1Count, q3Count, queuedBadges, error400 };
    })()`);

    // Cancel Q2 via the 2nd [data-queued-bubble-actions] group's last button (X / Remove)
    const uiActions = await tabA.eval(`(() => {
      const groups = [...document.querySelectorAll('[data-queued-bubble-actions]')];
      let cancelledQ2 = false;
      if (groups.length >= 2) {
        const btns = groups[1].querySelectorAll('button');
        const xBtn = btns[btns.length - 1];
        if (xBtn) { xBtn.click(); cancelledQ2 = true; }
      }
      return { actionGroupCount: groups.length, cancelledQ2 };
    })()`);
    await sleep(1100);

    // Click "Run now" ([data-queued-run-now]) on Q3 (the last remaining queued item)
    const promotedQ3 = await tabA.eval(`(() => {
      const runNowBtns = [...document.querySelectorAll('[data-queued-run-now]')];
      if (runNowBtns.length >= 1) {
        runNowBtns[runNowBtns.length - 1].click();
        return true;
      }
      return false;
    })()`);

    let q1Vanished = 0;
    let q3Vanished = 0;
    let maxQ1 = 0;
    let maxQ3 = 0;
    let sawPromotedReply = false;
    let sawColorsReply = false;
    let sawHandoverStayActive = false;

    for (let tick = 0; tick < 280; tick++) {
      await sleep(300);
      const snap = await tabA.eval(`(() => {
        const main = document.querySelector('main') || document.body;
        const txt = main.innerText || '';
        const q1 = (txt.match(/E2E_Q1_COLORS/g) || []).length;
        const q3 = (txt.match(/E2E_Q3_PROMOTE/g) || []).length;
        const isReplying = /Digby is replying|Thinking\\s+\\d+s|Starting next|Sending now/i.test(document.body.innerText || '');
        const hasQueued = /Queued #\\d/i.test(txt);
        const idxQ3 = txt.lastIndexOf('E2E_Q3_PROMOTE');
        const afterQ3 = idxQ3 >= 0 ? txt.slice(idxQ3 + 14) : '';
        const idxQ1 = txt.lastIndexOf('E2E_Q1_COLORS');
        const afterQ1 = idxQ1 >= 0 ? txt.slice(idxQ1 + 13) : '';
        const hasPromoted = /PROMOTED_OK/.test(afterQ3);
        const hasRedBlue = /\\bred\\b/i.test(afterQ1) && /\\bblue\\b/i.test(afterQ1);
        return { q1, q3, isReplying, hasQueued, hasPromoted, hasRedBlue };
      })()`);
      if (tick <= 15 && snap.isReplying) sawHandoverStayActive = true;
      if (snap.q1 > maxQ1) maxQ1 = snap.q1;
      if (snap.q3 > maxQ3) maxQ3 = snap.q3;
      if (maxQ1 > 0 && snap.q1 === 0) q1Vanished++;
      if (maxQ3 > 0 && snap.q3 === 0) q3Vanished++;
      if (snap.hasPromoted) sawPromotedReply = true;
      if (snap.hasRedBlue) sawColorsReply = true;
      if (sawPromotedReply && sawColorsReply && !snap.isReplying && !snap.hasQueued) {
        await sleep(800);
        break;
      }
    }
    await tabA.screenshot('s1_after_promote_and_drain_1440.png');

    const { data: s1FinalRaw } = await apiJson(opts.baseUrl, authToken, 'GET', `${apiPrefix}/chats/${s1Chat}`);
    const s1Final = s1FinalRaw?.data || s1FinalRaw;
    const s1UserMsgs = (s1Final?.messages || []).filter((m) => m.role === 'user');
    const s1Q1Row = s1UserMsgs.find((m) => (m.content || '').includes('E2E_Q1_COLORS'));
    const s1Q1Atts = s1Q1Row?.metadata?.attachments || [];

    report.scenarios.s1_burst_cancel_promote = {
      clickedS1,
      burstSnap,
      uiActions,
      promotedQ3,
      sawHandoverStayActive,
      q1Vanished,
      q3Vanished,
      maxQ1,
      maxQ3,
      sawPromotedReply,
      sawColorsReply,
      persistedUserCount: s1UserMsgs.length,
      q1PersistedFileIdCount: s1Q1Atts.filter((a) => Boolean(a.fileId)).length,
      ok:
        !burstSnap.error400 &&
        burstSnap.queuedBadges >= 3 &&
        uiActions.cancelledQ2 &&
        promotedQ3 &&
        sawHandoverStayActive &&
        q1Vanished === 0 &&
        q3Vanished === 0 &&
        maxQ1 === 1 &&
        maxQ3 === 1 &&
        sawPromotedReply &&
        sawColorsReply &&
        s1UserMsgs.length === 3 &&
        s1Q1Atts.filter((a) => Boolean(a.fileId)).length === 2,
    };
  }

  // =========================================================================
  // SCENARIO 2: Chat Switching (Chat A -> Chat B -> Chat A) With Staged Attachment
  // =========================================================================
  if (shouldRun('s2', 's2_chat_switch_isolation')) {
    const titleA = `agy-test-e2e-s2-chatA-${ts}`;
    const titleB = `agy-test-e2e-s2-chatB-${ts}`;
    const chatA = await createNamedChat(titleA);
    await createNamedChat(titleB);
    await tabA.send('Page.navigate', { url: `${opts.baseUrl}/digby?chatId=${chatA}` });
    await waitForTextarea(tabA);
    await waitForChatHydrated(tabA, titleA);

    const headerA1 = await tabA.eval(`(document.querySelector('header, h1, h2')?.innerText || '').trim().slice(0, 80)`);
    await attachFiles(tabA, [tmpFiles.purple]);
    const purpleName = path.basename(tmpFiles.purple);
    const checkPurpleChip = `(() => {
      const main = document.querySelector('main') || document.body;
      const clone = main.cloneNode(true);
      clone.querySelectorAll('[data-sonner-toaster], [role="status"], ol[data-sonner-toaster]').forEach((n) => n.remove());
      return (clone.innerText || '').includes(${JSON.stringify(purpleName)});
    })()`;
    const inChatABefore = await tabA.eval(checkPurpleChip);

    const clickedB = await clickSidebarChat(tabA, titleB);
    await sleep(500);
    await tabA.screenshot('s2_chat_b_no_leak_1440.png');
    const leakedIntoChatB = await tabA.eval(checkPurpleChip);

    const clickedA2 = await clickSidebarChat(tabA, titleA);
    await sleep(500);
    const preservedInChatA = await tabA.eval(checkPurpleChip);

    report.scenarios.s2_chat_switch_isolation = {
      headerA1,
      clickedB,
      clickedA2,
      inChatABefore,
      leakedIntoChatB,
      preservedInChatA,
      ok: Boolean(clickedB) && Boolean(clickedA2) && inChatABefore && !leakedIntoChatB && preservedInChatA,
    };
  }

  // =========================================================================
  // SCENARIO 3: Hard Page Reload (F5) Mid-Stream With Queued Orange Photo
  // =========================================================================
  if (shouldRun('s3', 's3_midstream_reload')) {
    const s3Title = `agy-test-e2e-s3-reload-${ts}`;
    const s3Chat = await createNamedChat(s3Title);
    await tabA.send('Page.navigate', { url: `${opts.baseUrl}/digby?chatId=${s3Chat}` });
    await waitForTextarea(tabA);
    await waitForChatHydrated(tabA, s3Title);

    await typeAndSubmit(tabA, 'Write a detailed 300-word explanation of lithium-ion battery cell balancing in cordless power tools.');
    await sleep(2000);
    await attachFiles(tabA, [tmpFiles.orange]);
    await typeAndSubmit(tabA, 'E2E_S3_RELOAD_Q1: What solid color is this attached square image? Answer with only the color name.');
    await sleep(1200);

    // Hard reload straight onto the chat URL mid-stream
    await tabA.send('Page.navigate', { url: `${opts.baseUrl}/digby?chatId=${s3Chat}` });
    await waitForTextarea(tabA);
    await sleep(1200);

    let sawAfterReload = false;
    let vanishAfterReload = 0;
    let maxDup = 0;
    let sawOrange = false;
    for (let tick = 0; tick < 200; tick++) {
      await sleep(300);
      const snap = await tabA.eval(`(() => {
        const main = document.querySelector('main') || document.body;
        const txt = main.innerText || '';
        const q1 = (txt.match(/E2E_S3_RELOAD_Q1/g) || []).length;
        const isReplying = /Digby is replying|Thinking\\s+\\d+s/i.test(document.body.innerText || '');
        const idx = txt.lastIndexOf('E2E_S3_RELOAD_Q1');
        const after = idx >= 0 ? txt.slice(idx + 16) : '';
        const hasOrange = !isReplying && /\\borange\\b/i.test(after);
        return { q1, isReplying, hasOrange };
      })()`);
      if (snap.q1 > 0) sawAfterReload = true;
      if (sawAfterReload && snap.q1 === 0) vanishAfterReload++;
      if (snap.q1 > maxDup) maxDup = snap.q1;
      if (snap.hasOrange) {
        sawOrange = true;
        await sleep(700);
        break;
      }
    }
    await tabA.screenshot('s3_after_midstream_reload_1440.png');
    report.scenarios.s3_midstream_reload = {
      sawAfterReload,
      vanishAfterReload,
      maxDup,
      sawOrange,
      ok: sawAfterReload && vanishAfterReload === 0 && maxDup === 1 && sawOrange,
    };
  }

  // =========================================================================
  // SCENARIO 4: Dual-Tab Multi-Device Sync + Remote Cancel
  // =========================================================================
  if (shouldRun('s4', 's4_dual_tab_multidevice')) {
    const s4Title = `agy-test-e2e-s4-dualtab-${ts}`;
    const s4Chat = await createNamedChat(s4Title);
    const { cdp: tabB } = await openTab(port, screenshotsDir, `${opts.baseUrl}/digby?chatId=${s4Chat}`, 1440, 960, false);
    try {
      await tabA.send('Page.navigate', { url: `${opts.baseUrl}/digby?chatId=${s4Chat}` });
      await Promise.all([waitForTextarea(tabA), waitForTextarea(tabB)]);
      await Promise.all([waitForChatHydrated(tabA, s4Title), waitForChatHydrated(tabB, s4Title)]);
      await sleep(600);

      // Tab B starts Turn 1 while Tab A stays open on the exact same chat
      await typeAndSubmit(tabB, 'E2E_S4_TABB_TURN1: Write a 250-word summary of how USB-C Power Delivery negotiates voltage profiles.');
      await sleep(2200);

      // Tab A sends Q1 into the same chat while Tab B's Turn 1 is live
      await typeAndSubmit(tabA, 'E2E_S4_TABA_QUEUED_CANCEL: Should be cancelled from Device B');
      await sleep(2000);

      const tabASawTabBPrompt = await tabA.eval(
        `((document.querySelector('main') || document.body).innerText || '').includes('E2E_S4_TABB_TURN1')`,
      );

      // Cancel Tab A's queued message from Device B via API
      const { data: qDataRaw } = await apiJson(opts.baseUrl, authToken, 'GET', `${apiPrefix}/chats/${s4Chat}/queue`);
      const qPayload = qDataRaw?.data || qDataRaw;
      const qItems = Array.isArray(qPayload) ? qPayload : (qPayload?.queue || qPayload?.items || []);
      let remoteCancelled = false;
      for (const qi of qItems) {
        const res = await apiJson(opts.baseUrl, authToken, 'POST', `${apiPrefix}/chats/${s4Chat}/queue/${qi.id}/cancel`, {});
        if (res.ok) remoteCancelled = true;
      }

      let ghostClearedOnTabA = false;
      for (let tick = 0; tick < 120; tick++) {
        await sleep(500);
        const snap = await tabA.eval(`(() => {
          const txt = (document.querySelector('main') || document.body).innerText || '';
          const isReplying = /Digby is replying|Thinking\\s+\\d+s/i.test(document.body.innerText || '');
          const hasGhost = txt.includes('E2E_S4_TABA_QUEUED_CANCEL');
          return { isReplying, hasGhost };
        })()`);
        if (!snap.isReplying && !snap.hasGhost) {
          ghostClearedOnTabA = true;
          break;
        }
      }
      await tabA.screenshot('s4_dual_tab_sync_1440.png');
      report.jsExceptions.push(...tabB.exceptions);
      report.scenarios.s4_dual_tab_multidevice = {
        tabASawTabBPrompt,
        remoteCancelled,
        ghostClearedOnTabA,
        ok: tabASawTabBPrompt && remoteCancelled && ghostClearedOnTabA,
      };
    } finally {
      await tabB.close();
    }
  }

  // =========================================================================
  // SCENARIO 5: Mobile Viewport (390x844) Unified Project Folder + New Chat
  // =========================================================================
  if (shouldRun('s5', 's5_mobile_390')) {
    const { data: projRaw } = await apiJson(opts.baseUrl, authToken, 'POST', `${apiPrefix}/projects`, {
      name: `agy-test-e2e-proj-${ts}`,
    });
    const projId = projRaw?.id || projRaw?.data?.id || projRaw?.project?.id;
    if (projId) createdProjectIds.add(projId);

    const { cdp: mob } = await openTab(
      port,
      screenshotsDir,
      projId ? `${opts.baseUrl}/digby?projectId=${projId}` : `${opts.baseUrl}/digby`,
      390,
      844,
      true,
    );
    try {
      await waitForTextarea(mob);
      await sleep(1000);
      const overflowPx = await mob.eval(`Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth)`);
      const hasLegacyStartCoding = await mob.eval(`/Start coding on digby\\/session-/i.test(document.body.innerText || '')`);
      await mob.screenshot('s5_mobile_390.png');
      report.jsExceptions.push(...mob.exceptions);
      report.scenarios.s5_mobile_390 = {
        overflowPx,
        hasLegacyStartCoding,
        ok: overflowPx === 0 && !hasLegacyStartCoding,
      };
    } finally {
      await mob.close();
    }
  }

  // =========================================================================
  // SCENARIO 6: Live Parked `ask_user` + Multi-Photo Reply via Main Composer
  // =========================================================================
  if (shouldRun('s6', 's6_parked_ask_user_photos')) {
    const s6Title = `agy-test-w10-s6-askuser-${ts}`;
    const s6Chat = await createNamedChat(s6Title);
    await tabA.send('Page.navigate', { url: `${opts.baseUrl}/digby?chatId=${s6Chat}` });
    await waitForTextarea(tabA);
    await waitForChatHydrated(tabA, s6Title);
    await sleep(600);

    await typeAndSubmit(
      tabA,
      'Before answering, use the ask_user tool to ask me ONE clarifying question asking me to upload two color swatch photos so you can identify their colors. Do not answer yet — call ask_user now.',
    );

    // Wait up to 35s for ClarifyingQaCard in DOM OR GET /confirmations/pending returning kind === 'question' for this chat
    let parkedCardVisible = false;
    let parkedPendingApi = false;
    let parkedQuestionId = null;
    const s6Toasts = new Set();
    const parkDeadline = Date.now() + 35_000;
    while (Date.now() < parkDeadline) {
      for (const msg of await readVisibleToasts(tabA)) s6Toasts.add(msg);
      const domParked = await tabA.eval(`Boolean(document.querySelector('[data-question-card]'))`);
      if (domParked) parkedCardVisible = true;
      const { data: pendRaw } = await apiJson(opts.baseUrl, authToken, 'GET', `${apiPrefix}/confirmations/pending`);
      const pendList = pendRaw?.pending || pendRaw?.data?.pending || (Array.isArray(pendRaw) ? pendRaw : []);
      const match = pendList.find((p) => p && p.chatId === s6Chat && p.kind === 'question');
      if (match) {
        parkedPendingApi = true;
        parkedQuestionId = match.id || match.questionId || null;
      }
      if (parkedCardVisible && parkedPendingApi) break;
      await sleep(500);
    }
    await tabA.screenshot('s6_parked_ask_user_card.png');

    let cardClearedPromptly = false;
    let cardClearedMs = null;
    let sawBothThumbs = false;
    let thumbsVanished = 0;
    let finalReadyImgCount = 0;
    let sawRedAndBlue = false;
    let persistedAnswerFileIdCount = 0;
    let stuckCardAtEnd = false;

    if (parkedCardVisible || parkedPendingApi) {
      const redBase = path.basename(tmpFiles.red);
      const blueBase = path.basename(tmpFiles.blue);

      await attachFiles(tabA, [tmpFiles.red, tmpFiles.blue]);
      const answerSubmittedAt = Date.now();
      await typeAndSubmit(
        tabA,
        'W10_S6_PHOTO_ANS: Here are the two color swatches you asked for — what two solid colors are they?',
      );

      for (let tick = 0; tick < 240; tick++) {
        await sleep(300);
        const snap = await tabA.eval(`(() => {
          const hasCard = Boolean(document.querySelector('[data-question-card]'));
          const main = document.querySelector('main') || document.body;
          const form = main.querySelector('form');
          const redName = ${JSON.stringify(redBase)};
          const blueName = ${JSON.stringify(blueBase)};
          const visualEls = [...main.querySelectorAll('img, [data-authed-file-image]')]
            .filter((el) => !(form && form.contains(el)));
          const hasRedThumb = visualEls.some((el) => {
            const label = (el.getAttribute('alt') || el.getAttribute('aria-label') || '');
            return label.includes(redName);
          });
          const hasBlueThumb = visualEls.some((el) => {
            const label = (el.getAttribute('alt') || el.getAttribute('aria-label') || '');
            return label.includes(blueName);
          });
          const readyImgCount = visualEls.filter((el) => {
            if (el.tagName !== 'IMG') return false;
            const label = el.getAttribute('alt') || '';
            return (label.includes(redName) || label.includes(blueName)) && el.complete && el.naturalWidth > 0;
          }).length;
          const txt = main.innerText || '';
          const isReplying = /Digby is replying|Thinking\\s+\\d+s|Starting next|Sending now/i.test(document.body.innerText || '');
          const hasStopBtn = Boolean(document.querySelector('[data-composer-box] button[aria-label="Stop generating"], [data-composer-box] button[aria-label="Stop run"]'));
          const idxAns = txt.lastIndexOf('W10_S6_PHOTO_ANS');
          const afterAns = idxAns >= 0 ? txt.slice(idxAns + 16) : txt;
          const mentionsRedBlue = /\\bred\\b/i.test(afterAns) && /\\bblue\\b/i.test(afterAns);
          return {
            hasCard,
            thumbCount: (hasRedThumb ? 1 : 0) + (hasBlueThumb ? 1 : 0),
            readyImgCount,
            isReplying: isReplying || hasStopBtn,
            mentionsRedBlue,
          };
        })()`);

        if (!snap.hasCard && cardClearedMs === null) {
          cardClearedMs = Date.now() - answerSubmittedAt;
          if (cardClearedMs <= 10_000) cardClearedPromptly = true;
        }
        if (snap.thumbCount >= 2) sawBothThumbs = true;
        if (sawBothThumbs && snap.thumbCount < 2) thumbsVanished++;
        if (snap.readyImgCount > finalReadyImgCount) finalReadyImgCount = snap.readyImgCount;
        if (snap.mentionsRedBlue) sawRedAndBlue = true;
        stuckCardAtEnd = snap.hasCard;

        if (!snap.hasCard && !snap.isReplying && sawRedAndBlue && snap.readyImgCount >= 2) {
          await sleep(800);
          break;
        }
      }

      // Final API verification of persisted answer row attachments & assistant reply
      const { data: s6FinalRaw } = await apiJson(opts.baseUrl, authToken, 'GET', `${apiPrefix}/chats/${s6Chat}`);
      const s6Final = s6FinalRaw?.data || s6FinalRaw;
      const s6Msgs = s6Final?.messages || [];
      const s6AnsRow = s6Msgs.find((m) => m.role === 'user' && (m.content || '').includes('W10_S6_PHOTO_ANS'));
      const s6AnsAtts = s6AnsRow?.metadata?.attachments || [];
      persistedAnswerFileIdCount = s6AnsAtts.filter((a) => Boolean(a.fileId)).length;
      const s6AsstText = s6Msgs.filter((m) => m.role === 'assistant').map((m) => m.content || '').join('\n');
      if (/\bred\b/i.test(s6AsstText) && /\bblue\b/i.test(s6AsstText)) {
        sawRedAndBlue = true;
      }
      // Re-check ready thumbnails once settled
      finalReadyImgCount = await tabA.eval(`(() => {
        const main = document.querySelector('main') || document.body;
        const form = main.querySelector('form');
        const redName = ${JSON.stringify(redBase)};
        const blueName = ${JSON.stringify(blueBase)};
        return [...main.querySelectorAll('img')]
          .filter((el) => !(form && form.contains(el)))
          .filter((el) => {
            const alt = el.getAttribute('alt') || '';
            return (alt.includes(redName) || alt.includes(blueName)) && el.complete && el.naturalWidth > 0;
          }).length;
      })()`);
    }
    await tabA.screenshot('s6_after_photo_answer.png');

    report.scenarios.s6_parked_ask_user_photos = {
      parkedCardVisible,
      parkedPendingApi,
      parkedQuestionId,
      cardClearedPromptly,
      cardClearedMs,
      stuckCardAtEnd,
      sawBothThumbs,
      thumbsVanished,
      finalReadyImgCount,
      sawRedAndBlue,
      persistedAnswerFileIdCount,
      ...(s6Toasts.size > 0 ? { toasts: [...s6Toasts] } : {}),
      ok:
        (parkedCardVisible || parkedPendingApi) &&
        cardClearedPromptly &&
        !stuckCardAtEnd &&
        sawBothThumbs &&
        thumbsVanished === 0 &&
        finalReadyImgCount >= 2 &&
        sawRedAndBlue &&
        persistedAnswerFileIdCount === 2,
    };
  }

  // =========================================================================
  // SCENARIO 7: Mid-Stream Composer UI Stop + Immediate Clean Next Run
  // =========================================================================
  if (shouldRun('s7', 's7_stop_and_next_run')) {
    const s7Title = `agy-test-w10-s7-stop-${ts}`;
    const s7Chat = await createNamedChat(s7Title);
    await tabA.send('Page.navigate', { url: `${opts.baseUrl}/digby?chatId=${s7Chat}` });
    await waitForTextarea(tabA);
    await waitForChatHydrated(tabA, s7Title);
    await sleep(600);

    await typeAndSubmit(tabA, 'Write a 500-word essay on inductive charging coil physics.');
    await sleep(2500);

    // Wait up to 12s for the real Stop button inside [data-composer-box] and click it while Turn 1 is live
    let stopClicked = false;
    let stopButtonLabel = null;
    const s7Toasts = new Set();
    const stopDeadline = Date.now() + 12_000;
    while (Date.now() < stopDeadline) {
      for (const msg of await readVisibleToasts(tabA)) s7Toasts.add(msg);
      const clickRes = await tabA.eval(`(() => {
        const box = document.querySelector('[data-composer-box]') || document;
        const explicit = box.querySelector(
          'button[aria-label="Stop generating"], button[aria-label="Stop run"], button[title="Stop generating"], button[title="Stop run"]'
        );
        const fallback = [...box.querySelectorAll('button')].find((b) => {
          if (b.disabled) return false;
          const label = (b.getAttribute('aria-label') || b.getAttribute('title') || '').trim();
          return /^stop\\b/i.test(label) && !/recording|reading/i.test(label);
        });
        const btn = explicit || fallback;
        if (!btn || btn.disabled) return null;
        const label = btn.getAttribute('aria-label') || btn.getAttribute('title') || 'Stop';
        btn.click();
        return label;
      })()`);
      if (clickRes) {
        stopClicked = true;
        stopButtonLabel = clickRes;
        break;
      }
      await sleep(250);
    }

    // Wait until Turn 1 stops cleanly
    let turn1StoppedCleanly = false;
    const settleStopDeadline = Date.now() + 25_000;
    while (Date.now() < settleStopDeadline) {
      await sleep(250);
      const stillRunning = await tabA.eval(`(() => {
        const box = document.querySelector('[data-composer-box]') || document;
        const hasStopBtn = Boolean(box.querySelector(
          'button[aria-label="Stop generating"], button[aria-label="Stop run"], button[title="Stop generating"], button[title="Stop run"]'
        ));
        const txt = document.body.innerText || '';
        const hasLiveText = /Digby is replying|Thinking\\s+\\d+s|Stopping/i.test(txt);
        return hasStopBtn || hasLiveText;
      })()`);
      if (!stillRunning) {
        turn1StoppedCleanly = true;
        break;
      }
    }

    // IMMEDIATELY send Turn 2 — verifies run-scoped stop never leaks into and kills Turn 2
    await typeAndSubmit(tabA, 'W10_S7_AFTER_STOP: Reply with only the single token CLEAN_AFTER_STOP and nothing else.');

    let sawCleanAfterStop = false;
    let settledZeroSpinner = false;
    for (let tick = 0; tick < 200; tick++) {
      await sleep(300);
      const snap = await tabA.eval(`(() => {
        const main = document.querySelector('main') || document.body;
        const txt = main.innerText || '';
        const box = document.querySelector('[data-composer-box]') || document;
        const hasStopBtn = Boolean(box.querySelector(
          'button[aria-label="Stop generating"], button[aria-label="Stop run"], button[title="Stop generating"], button[title="Stop run"]'
        ));
        const isReplying = hasStopBtn || /Digby is replying|Thinking\\s+\\d+s|Stopping|Starting next|Sending now/i.test(document.body.innerText || '');
        const idx = txt.lastIndexOf('W10_S7_AFTER_STOP');
        const after = idx >= 0 ? txt.slice(idx + 17) : '';
        const hasToken = /CLEAN_AFTER_STOP/.test(after);
        return { isReplying, hasToken };
      })()`);
      if (snap.hasToken) sawCleanAfterStop = true;
      if (sawCleanAfterStop && !snap.isReplying) {
        settledZeroSpinner = true;
        await sleep(600);
        break;
      }
    }

    // Double-check persisted state via API
    const { data: s7FinalRaw } = await apiJson(opts.baseUrl, authToken, 'GET', `${apiPrefix}/chats/${s7Chat}`);
    const s7Final = s7FinalRaw?.data || s7FinalRaw;
    const s7Msgs = s7Final?.messages || [];
    const s7LastAsst = [...s7Msgs].reverse().find((m) => m.role === 'assistant');
    const apiSawCleanToken = /CLEAN_AFTER_STOP/.test(s7LastAsst?.content || '');
    const apiNotRunning = !s7Final?.running;

    await tabA.screenshot('s7_after_stop_next_run.png');

    report.scenarios.s7_stop_and_next_run = {
      stopClicked,
      stopButtonLabel,
      turn1StoppedCleanly,
      sawCleanAfterStop,
      settledZeroSpinner,
      apiSawCleanToken,
      apiNotRunning,
      ...(s7Toasts.size > 0 ? { toasts: [...s7Toasts] } : {}),
      ok:
        stopClicked &&
        turn1StoppedCleanly &&
        sawCleanAfterStop &&
        settledZeroSpinner &&
        apiSawCleanToken &&
        apiNotRunning,
    };
  }

  report.jsExceptions.push(...tabA.exceptions);
  const scenarioResults = Object.values(report.scenarios);
  report.allPassed =
    scenarioResults.length > 0 &&
    scenarioResults.every((s) => s.ok) &&
    report.jsExceptions.length === 0;
  console.log(JSON.stringify(report, null, 2));
  await tabA.close();
  exitCode = report.allPassed ? 0 : 1;
} finally {
  if (authToken) {
    for (const id of createdChatIds) {
      try { await apiJson(opts.baseUrl, authToken, 'DELETE', `${apiPrefix}/chats/${id}`); } catch {}
    }
    for (const pid of createdProjectIds) {
      try { await apiJson(opts.baseUrl, authToken, 'DELETE', `${apiPrefix}/projects/${pid}`); } catch {}
    }
  }
  if (chromeProc) {
    try { chromeProc.kill('SIGKILL'); } catch {}
  }
  try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  for (const p of Object.values(tmpFiles)) {
    try { fs.rmSync(p, { force: true }); } catch {}
  }
}

process.exit(exitCode);

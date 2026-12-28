/**
 * Local browser automation for the Digby Mac agent (v0.2.0+).
 *
 * Runs a Playwright Chromium browser on the user's own machine using a PERSISTENT
 * profile (~/.config/digby-agent/browser-profile), so once the user logs into a
 * site in this browser, the agent reuses that logged-in session on later tasks —
 * which is the whole point of the local driver vs. the cloud one.
 *
 * HEADLESS by default (v0.4.0 — the chat side panel streams a screenshot of every
 * step, so a Chromium window popping over the user's work is pure noise; since
 * v0.4.1 the backend captures that live-view frame after EVERY action as JPEG).
 *
 * What this browser IS: Digby's OWN persistent profile — signed in wherever the
 * user logged in through Digby (pop-out), NOT the user's everyday Chrome/Safari
 * profile. Two exceptions: (a) tasks that need the user's real browser session
 * run through the computer-use path (computer.ts) instead, which drives their
 * actual screen; (b) CDP-ATTACH mode (v0.5.0, ticket 4258335e) — when the owner
 * has BOTH switched attach on (config.json browserCdpAttach / env) AND the task
 * carries the per-task attach param, ensurePage connects to the owner's everyday
 * Chrome over the DevTools protocol and runs the task in a DEDICATED NEW TAB of
 * their real signed-in profile (see cdp-attach.ts for the gates + safety rails).
 * When the
 * user genuinely must act on the page (login / 2FA), the backend sends
 * `browser_pop_out` → popOut() relaunches the browser HEADED on the SAME persistent
 * profile and restores the current URL. Escalation is per-session: browser_close
 * leaves a popped-out window open for the user, and the next session returns to
 * headless. Env overrides: DIGBY_BROWSER_HEADED=1 restores the old always-headed
 * behavior; DIGBY_BROWSER_HEADLESS=1 forces headless and wins over everything
 * (pop_out refuses). Since v0.4.4 the browser launches WITH the Chromium
 * sandbox (ticket 88915954): Playwright defaults it off, which passes
 * --no-sandbox — Chrome's "unsupported command-line flag" warning in headed
 * pop-outs and a strong automation tell on anti-bot surfaces; the macOS
 * Seatbelt sandbox needs no setuid helper, so enabling it is safe here. The
 * backend's LocalBrowserDriver dispatches `browser_<action>`
 * commands here; each method returns a BrowserObservation-shaped object the backend
 * feeds back to the browser model.
 */

import { homedir } from 'os';
import { dirname, join } from 'path';
import { existsSync } from 'fs';
import { execFile } from 'child_process';
import type { Browser, BrowserContext, Locator, Page } from 'playwright';
import { loadConfig } from './config.js';
import {
  cdpAttachEnabled, cdpPort, probeCdpEndpoint, classifyElement,
  MIN_ATTACH_CHROME_MAJOR,
  ATTACH_REFUSAL_CREDENTIAL, ATTACH_REFUSAL_SUBMIT, ATTACH_REFUSAL_SUBMIT_KEY,
  type ElementAttrs,
} from './cdp-attach.js';

const PROFILE_DIR = join(homedir(), '.config', 'digby-agent', 'browser-profile');
const MAX_CONTENT_CHARS = 12000;
const NAV_TIMEOUT_MS = 30000;
/** Cap a browser command's wait for the first-run Chromium download, so the
 *  backend's 45s dispatch window gets a fast, honest "setting up" error instead
 *  of a silent timeout. The download keeps going in the background. */
const CHROMIUM_WAIT_CAP_MS = 35000;
const CHROMIUM_INSTALL_TIMEOUT_MS = 10 * 60_000;

function log(msg: string): void {
  console.log(`[${new Date().toISOString()}] [browser] ${msg}`);
}

interface Observation {
  ok: boolean;
  url?: string;
  content?: string;
  links?: Array<{ text: string; href: string }>;
  screenshotBase64?: string;
  error?: string;
  truncated?: boolean;
  /** Which browser ACTUALLY drove this action (4258335e): 'attached' = a
   *  dedicated new tab of the owner's everyday Chrome (CDP attach);
   *  'digby-profile' = Digby's own persistent profile (the default, and the
   *  attach fallback). The backend's disclosure wording branches on this. */
  mode?: 'digby-profile' | 'attached';
}

let ctx: BrowserContext | null = null;
let page: Page | null = null;
/** CDP-attach session state (4258335e): the owner's Chrome connection and the
 *  tab(s) WE opened in it — close() must close only those and DISCONNECT,
 *  never ctx.close() the owner's live context nor quit their Chrome. */
let attachedBrowser: Browser | null = null;
const ourPages = new Set<Page>();
let sessionMode: Observation['mode'] | null = null;
/** True while the live context is a pop-out (headed escalation for login/2FA). */
let poppedOut = false;
/** Set when browser_close deliberately left a popped-out window open for the
 *  user — the next session's first command replaces it with a fresh default
 *  launch instead of silently reusing the headed window. */
let userWindowPending = false;

const envFlag = (name: string): boolean => /^(1|true|yes)$/i.test(process.env[name] || '');

/** Stamp an observation with the mode that ACTUALLY drove it (4258335e) — the
 *  backend's disclosure branches on this, never on what was requested. */
function stamp<T extends Observation>(o: T): T {
  if (sessionMode) o.mode = sessionMode;
  return o;
}

/** Headless is the default (v0.4.0). DIGBY_BROWSER_HEADED=1 restores the old
 *  always-headed behavior; explicit DIGBY_BROWSER_HEADLESS=1 wins over everything. */
function defaultHeadless(): boolean {
  if (envFlag('DIGBY_BROWSER_HEADLESS')) return true;
  if (envFlag('DIGBY_BROWSER_HEADED')) return false;
  return true;
}

async function closeContext(): Promise<void> {
  try {
    if (sessionMode === 'attached') {
      // CDP-attach (4258335e): close only the tab(s) WE opened, then DISCONNECT
      // (Browser.close() on a connectOverCDP connection disconnects — it never
      // terminates the owner's Chrome). NEVER ctx.close(): that context is the
      // owner's live profile.
      for (const p of [...ourPages]) {
        try { if (!p.isClosed()) await p.close(); } catch { /* best-effort */ }
      }
      try { await attachedBrowser?.close(); } catch { /* best-effort — CDP disconnect */ }
    } else if (ctx) {
      await ctx.close();
    }
  } catch {
    /* best-effort */
  } finally {
    ctx = null;
    page = null;
    attachedBrowser = null;
    ourPages.clear();
    sessionMode = null;
  }
}

/** Path to the Playwright CLI shipped inside the playwright package. Resolved via
 *  the package's main entry (exports-map safe), cli.js sits at the package root. */
function playwrightCliPath(): string {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const main = require.resolve('playwright');
  return join(dirname(main), 'cli.js');
}

let chromiumInstall: Promise<void> | null = null;

/**
 * Ensure the Chromium binary Playwright launches is actually present. The npm
 * package ships in the app bundle, but the ~170MB browser is NOT bundled (keeps
 * the DMG small) — it is downloaded once on the Mac into the default Playwright
 * cache. Safe to call concurrently: one shared install; a failed install resets
 * so the next call retries.
 */
export function ensureChromium(): Promise<void> {
  if (chromiumInstall) return chromiumInstall;
  chromiumInstall = (async () => {
    const { chromium } = await import('playwright');
    if (existsSync(chromium.executablePath())) return;
    log('chromium not installed — downloading (one-time browser setup)…');
    await new Promise<void>((resolve, reject) => {
      execFile(
        process.execPath, // the bundled DigbyHelper node — no PATH dependence
        [playwrightCliPath(), 'install', 'chromium'],
        { timeout: CHROMIUM_INSTALL_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
        (err, _stdout, stderr) => (err ? reject(new Error(`playwright install chromium failed: ${err.message}${stderr ? ` — ${stderr.slice(-400)}` : ''}`)) : resolve()),
      );
    });
    log('chromium installed');
  })().catch((e) => {
    chromiumInstall = null; // allow retry on the next browser command / restart
    throw e;
  });
  return chromiumInstall;
}

/** True when the Chromium binary is present (no download pending/needed). */
export async function chromiumReady(): Promise<boolean> {
  try {
    const { chromium } = await import('playwright');
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
}

const SETUP_MSG =
  'Local browser is being set up on your Mac (one-time Chromium download) — please try again in a minute or two.';

async function ensurePage(opts: { attach?: boolean } = {}): Promise<Page> {
  if (ctx && page && !page.isClosed()) {
    if (!userWindowPending) return page;
    // The previous session left its popped-out window open for the user (login/
    // 2FA). A new session starts on the default mode — close the leftover window
    // (whatever they logged into is already persisted to the profile) and
    // relaunch below.
    await closeContext();
  }
  userWindowPending = false;
  // CDP-attach mode (4258335e): BOTH gates — the owner's master switch
  // (config.json browserCdpAttach / DIGBY_BROWSER_CDP_ATTACH) AND this
  // session's per-task attach param — plus a reachable owner Chrome on the
  // debugging port. Then connect and run in a DEDICATED NEW TAB of their real
  // signed-in profile. ANY failure falls through to Digby's own profile below
  // (the observation's mode field reports what actually drove).
  if (opts.attach && cdpAttachEnabled(loadConfig())) {
    const port = cdpPort(loadConfig());
    const probe = await probeCdpEndpoint(port);
    if (probe.ok && probe.webSocketDebuggerUrl) {
      try {
        const { chromium } = await import('playwright');
        attachedBrowser = await chromium.connectOverCDP(probe.webSocketDebuggerUrl);
        const ownerCtx = attachedBrowser.contexts()[0] ?? (await attachedBrowser.newContext());
        ctx = ownerCtx;
        sessionMode = 'attached';
        // ALWAYS a dedicated new tab of the owner's profile — never reuse or
        // steal focus of their existing tabs (ctx.pages()[0] is FORBIDDEN here).
        page = await ownerCtx.newPage();
        ourPages.add(page);
        page.setDefaultTimeout(NAV_TIMEOUT_MS);
        if (probe.chromeMajor && probe.chromeMajor < MIN_ATTACH_CHROME_MAJOR) {
          log(`attach: connected Chrome is ${probe.browser} — older than the recommended floor (${MIN_ATTACH_CHROME_MAJOR}); continuing, but suggest a Chrome upgrade if actions misbehave`);
        }
        log(`attach: connected to the owner's Chrome (${probe.browser || 'unknown build'}) on 127.0.0.1:${port} — task runs in a dedicated NEW TAB of THEIR signed-in profile`);
        return page;
      } catch (e: any) {
        log(`attach: connectOverCDP failed (${e?.message || e}) — falling back to Digby's own profile`);
        // Disconnect the half-open CDP connection before falling back — a
        // leaked connection holds the owner's Chrome debug port session.
        try { await attachedBrowser?.close(); } catch { /* best-effort */ }
        sessionMode = null;
        attachedBrowser = null;
        ctx = null;
        page = null;
      }
    } else {
      log(
        `attach: requested but no Chrome answered on http://127.0.0.1:${port} (${probe.error || 'no response'}) — ` +
        `falling back to Digby's own profile. To enable attach mode the owner launches their everyday Chrome with --remote-debugging-port=${port}.`,
      );
    }
  }
  // Reaching here means no live page. A previous ATTACHED session whose tab
  // died (the owner closed it) or whose new commands stopped carrying the
  // attach param must not leak the CDP connection — clean it up before the
  // persistent-profile launch below.
  if (sessionMode === 'attached' || attachedBrowser) {
    await closeContext();
  }
  // Gate on the browser binary. If the first-run download is still in flight,
  // wait up to the dispatch window; otherwise fail fast with an actionable
  // message (the install continues in the background and the retry succeeds).
  if (!(await chromiumReady())) {
    const DOWNLOADING = Symbol('downloading');
    const outcome = await Promise.race([
      ensureChromium()
        .then(() => chromiumReady())
        .catch((e: any) => {
          throw new Error(`Local browser setup failed on your Mac: ${e?.message || e}`);
        }),
      new Promise<symbol>((r) => setTimeout(() => r(DOWNLOADING), CHROMIUM_WAIT_CAP_MS)),
    ]);
    if (outcome !== true) throw new Error(SETUP_MSG);
  }
  // Lazy import so the agent still runs (list/send iMessage) on machines where
  // playwright isn't installed — only browser_* commands need it.
  const { chromium } = await import('playwright');
  // Headless default; a pop-out escalation (headed for login/2FA) wins for the
  // rest of the session it was requested in.
  const headless = poppedOut ? false : defaultHeadless();
  ctx = await chromium.launchPersistentContext(PROFILE_DIR, {
    headless,
    // Run WITH the Chromium sandbox (feedback 88915954): Playwright defaults it
    // OFF, which makes every launch pass --no-sandbox — Chrome then shows the
    // "unsupported command-line flag" warning in headed pop-outs, and the flag
    // is a strong automation tell on anti-bot surfaces. The macOS (Seatbelt)
    // sandbox needs no setuid helper, so enabling it is safe on a user's Mac.
    chromiumSandbox: true,
    viewport: { width: 1280, height: 900 },
  });
  sessionMode = 'digby-profile';
  page = ctx.pages()[0] || (await ctx.newPage());
  page.setDefaultTimeout(NAV_TIMEOUT_MS);
  return page;
}

function clip(s: string): { content: string; truncated: boolean } {
  if (s.length <= MAX_CONTENT_CHARS) return { content: s, truncated: false };
  return { content: s.slice(0, MAX_CONTENT_CHARS) + '\n…[truncated]', truncated: true };
}

async function getLinks(p: Page): Promise<Array<{ text: string; href: string }>> {
  try {
    const links = await p.$$eval('a[href]', (els) =>
      els
        .map((a) => ({ text: (a.textContent || '').trim().slice(0, 120), href: (a as HTMLAnchorElement).href }))
        .filter((l) => l.href && !l.href.startsWith('javascript:')),
    );
    return links.slice(0, 50);
  } catch {
    return [];
  }
}

/** Evaluate the rail-relevant DOM attributes of a locator's first match (null
 *  when it resolves to nothing — the action then fails on its own Playwright
 *  error). Shared by the CSS path and the visible-text fallback so the attach
 *  rails inspect the SAME element that is about to be clicked (C4 finding). */
async function inspectLocator(loc: Locator): Promise<ElementAttrs | null> {
  try {
    return await loc.first().evaluate((el) => ({
      tag: el.tagName.toLowerCase(),
      type: (el.getAttribute('type') || '').toLowerCase(),
      autocomplete: (el.getAttribute('autocomplete') || '').toLowerCase(),
      name: el.getAttribute('name') || '',
      id: el.id || '',
      placeholder: el.getAttribute('placeholder') || '',
      role: el.getAttribute('role') || '',
      text: (el.textContent || '').trim().slice(0, 80),
      insideForm: !!el.closest('form'),
    }));
  } catch {
    return null;
  }
}

/** Resolve a CSS selector to its rail-relevant DOM attributes. */
async function inspectElement(p: Page, selector: string): Promise<ElementAttrs | null> {
  return inspectLocator(p.locator(selector));
}

export async function navigate(url: string, opts: { attach?: boolean } = {}): Promise<Observation> {
  if (!url) return { ok: false, error: 'navigate requires a url' };
  const p = await ensurePage(opts);
  await p.goto(url, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
  return stamp({ ok: true, url: p.url() });
}

/** Normalize friendly key names (return/esc/cmd/ctrl/arrows) into Playwright keys. */
function normalizePlaywrightKey(key: string, modifiers?: string[]): string {
  const raw = String(key || '').trim();
  if (!raw) return '';
  const kMap: Record<string, string> = {
    return: 'Enter', enter: 'Enter', esc: 'Escape', escape: 'Escape',
    tab: 'Tab', space: 'Space', ' ': 'Space', backspace: 'Backspace',
    delete: 'Delete', del: 'Delete', up: 'ArrowUp', down: 'ArrowDown',
    left: 'ArrowLeft', right: 'ArrowRight', home: 'Home', end: 'End',
    pageup: 'PageUp', pagedown: 'PageDown',
  };
  const mMap: Record<string, string> = {
    cmd: 'Meta', command: 'Meta', meta: 'Meta', ctrl: 'Control', control: 'Control',
    alt: 'Alt', opt: 'Alt', option: 'Alt', shift: 'Shift',
  };
  const parts = raw.includes('+') ? raw.split('+') : [raw];
  const base = parts.pop()!;
  const mappedBase = kMap[base.toLowerCase()] ?? base;
  const mods = [...(modifiers || []), ...parts]
    .map((m) => mMap[String(m || '').trim().toLowerCase()] ?? String(m || '').trim())
    .filter(Boolean);
  const uniq = [...new Set(mods)];
  return uniq.length ? `${uniq.join('+')}+${mappedBase}` : mappedBase;
}

/** Deep DOM + Shadow DOM + same-origin iframe interactive snapshot (form-first). */
function buildFrameSnapshotExpr(refPrefix: string, maxElems: number): string {
  return `(function(prefix, maxElems) {
    const shortText = (s, max) => String(s || '').replace(/\\s+/g, ' ').trim().slice(0, max);
    const collectRoots = (root, out, seen) => {
      if (!root || seen.has(root)) return;
      seen.add(root);
      out.push(root);
      let nodes = [];
      try { nodes = root.querySelectorAll('*'); } catch { return; }
      for (const el of nodes) {
        if (el.shadowRoot) collectRoots(el.shadowRoot, out, seen);
        const tag = el.tagName ? el.tagName.toLowerCase() : '';
        if (tag === 'iframe' || tag === 'frame') {
          try {
            const doc = el.contentDocument || (el.contentWindow && el.contentWindow.document);
            if (doc && doc.documentElement) collectRoots(doc, out, seen);
          } catch {}
        }
      }
    };
    const roots = [];
    collectRoots(document, roots, new Set());
    for (const r of roots) {
      try { r.querySelectorAll('[data-digby-ref]').forEach((el) => el.removeAttribute('data-digby-ref')); } catch {}
    }
    const isVisible = (el) => {
      if (!el || !el.getBoundingClientRect) return false;
      const win = (el.ownerDocument && el.ownerDocument.defaultView) || window;
      const s = win.getComputedStyle(el);
      if (!s || s.display === 'none' || s.visibility === 'hidden' || parseFloat(s.opacity || '1') === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 1 && r.height > 1;
    };
    const isActionableVisible = (el) => {
      if (isVisible(el)) return true;
      const tag = el.tagName ? el.tagName.toLowerCase() : '';
      const t = (el.type || '').toLowerCase();
      if (tag === 'input' && (t === 'checkbox' || t === 'radio')) {
        const lbls = el.labels ? Array.from(el.labels) : [];
        if (lbls.some((l) => isVisible(l))) return true;
      }
      return false;
    };
    const resolveLabel = (el, root) => {
      const doc = el.ownerDocument || document;
      const aria = el.getAttribute('aria-label');
      if (aria) return shortText(aria, 90);
      const lb = el.getAttribute('aria-labelledby');
      if (lb) {
        const parts = lb.split(/\\s+/).map((id) => {
          const t = (root.getElementById ? root.getElementById(id) : null) || doc.getElementById(id);
          return t ? (t.innerText || t.textContent || '') : '';
        }).filter(Boolean);
        if (parts.length) return shortText(parts.join(' '), 90);
      }
      if (el.id) {
        try {
          const esc = CSS.escape(el.id);
          const l = (root.querySelector && root.querySelector('label[for="' + esc + '"]')) || doc.querySelector('label[for="' + esc + '"]');
          if (l) return shortText(l.innerText || l.textContent, 90);
        } catch {}
      }
      const wrap = el.closest ? el.closest('label') : null;
      if (wrap) {
        const txt = shortText(wrap.innerText || wrap.textContent, 90);
        if (txt) return txt;
      }
      return shortText(el.getAttribute('placeholder') || el.innerText || el.getAttribute('title') || el.getAttribute('name') || '', 90);
    };
    const formSel = 'input, textarea, select, button, [role="button"], [role="textbox"], [role="combobox"], [role="listbox"], [role="option"], [role="checkbox"], [role="radio"], [role="switch"], [role="tab"], [role="menuitem"], [contenteditable="true"]';
    const linkSel = 'a[href], [role="link"]';
    const seenEl = new Set();
    const ordered = [];
    for (const sel of [formSel, linkSel]) {
      for (const r of roots) {
        let list = [];
        try { list = Array.from(r.querySelectorAll(sel)); } catch { continue; }
        for (const el of list) {
          if (seenEl.has(el)) continue;
          seenEl.add(el);
          ordered.push({ el, root: r });
        }
      }
    }
    const elems = [];
    let idx = 0;
    for (const item of ordered) {
      if (idx >= maxElems) break;
      const el = item.el;
      const tag = el.tagName ? el.tagName.toLowerCase() : '';
      if (tag === 'input' && (el.type || '').toLowerCase() === 'hidden') continue;
      if (!isActionableVisible(el)) continue;
      idx += 1;
      const ref = prefix + 'e' + idx;
      try { el.setAttribute('data-digby-ref', ref); } catch {}
      const type = tag === 'input' ? (el.type || 'text').toLowerCase() : '';
      const role = el.getAttribute('role') || (tag === 'a' ? 'link' : tag === 'input' ? ('input[' + type + ']') : tag);
      const label = resolveLabel(el, item.root);
      const flags = [];
      if (tag === 'input' && (type === 'checkbox' || type === 'radio')) flags.push(el.checked ? 'checked' : 'unchecked');
      else if (el.hasAttribute('aria-checked')) flags.push(el.getAttribute('aria-checked') === 'true' ? 'checked' : 'unchecked');
      if (el.required || el.getAttribute('aria-required') === 'true') flags.push('required');
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') flags.push('disabled');
      if (el.getAttribute('aria-invalid') === 'true') flags.push('invalid');
      const isPwd = tag === 'input' && type === 'password';
      let valHint = '';
      if (!isPwd) {
        if (tag === 'select') {
          const opts = Array.from(el.options || []).slice(0, 20).map((o) => (o.selected ? '*' : '') + shortText(o.text || o.label || o.value, 36));
          if (opts.length) valHint = ' options=[' + opts.join(' | ') + ']';
        } else if ((tag === 'input' && !['checkbox', 'radio', 'submit', 'button', 'reset'].includes(type)) || tag === 'textarea') {
          if (el.value) valHint = ' value="' + shortText(el.value, 50) + '"';
        }
      }
      const idHint = el.id ? (' #' + el.id) : '';
      const flagHint = flags.length ? (' [' + flags.join(',') + ']') : '';
      elems.push('[' + ref + '] ' + role + (label ? (' "' + label + '"') : '') + idHint + flagHint + valHint);
    }
    const alerts = [];
    for (const r of roots) {
      try {
        r.querySelectorAll('[role="alert"], [aria-live="assertive"]').forEach((a) => {
          if (alerts.length < 6 && isVisible(a)) {
            const t = shortText(a.innerText || a.textContent, 160);
            if (t && !alerts.includes(t)) alerts.push(t);
          }
        });
      } catch {}
    }
    const bodyText = shortText((document.body && document.body.innerText) ? document.body.innerText : '', 6500);
    return JSON.stringify({ title: document.title || '', elems, alerts, bodyText });
  })(${JSON.stringify(refPrefix)}, ${maxElems})`;
}

async function capturePageSnapshot(p: Page): Promise<{ content: string; truncated: boolean; links: Array<{ text: string; href: string }> }> {
  const frames = p.frames();
  const mainRaw = await p.evaluate(buildFrameSnapshotExpr('', 180)).catch(() => null);
  const links = await getLinks(p);
  if (typeof mainRaw !== 'string') {
    const text = (await p.innerText('body').catch(() => '')) || '';
    const { content, truncated } = clip(text);
    return { content, truncated, links };
  }
  const mainSnap = JSON.parse(mainRaw) as { title: string; elems: string[]; alerts: string[]; bodyText: string };
  const allElems = [...mainSnap.elems];
  const allAlerts = [...(mainSnap.alerts || [])];
  const frameTexts: string[] = [];
  for (let i = 1; i < Math.min(frames.length, 6); i++) {
    const f = frames[i];
    const fUrl = f.url();
    if (!fUrl || fUrl === 'about:blank' || fUrl.startsWith('javascript:')) continue;
    try {
      const fRaw = await f.evaluate(buildFrameSnapshotExpr(`f${i}_`, 50));
      if (typeof fRaw !== 'string') continue;
      const fSnap = JSON.parse(fRaw) as { elems: string[]; alerts: string[]; bodyText: string };
      if (fSnap.elems.length) {
        allElems.push(`--- Embedded frame f${i} (${fUrl.slice(0, 100)}) ---`, ...fSnap.elems);
      }
      if (fSnap.alerts?.length) allAlerts.push(...fSnap.alerts);
      if (fSnap.bodyText) frameTexts.push(`[Frame f${i}]: ${fSnap.bodyText.slice(0, 1200)}`);
    } catch { /* skip detached/unreadable frame */ }
  }
  const sections: string[] = [];
  if (mainSnap.title) sections.push(`Title: ${mainSnap.title}`);
  if (allAlerts.length) sections.push(`Validation/alerts:\n${allAlerts.map((a) => `! ${a}`).join('\n')}`);
  if (allElems.length) sections.push(`Interactive elements:\n${allElems.join('\n')}`);
  const body = [mainSnap.bodyText, ...frameTexts].filter(Boolean).join('\n\n');
  if (body) sections.push(`Page text:\n${body}`);
  const { content, truncated } = clip(sections.join('\n\n'));
  return { content, truncated, links };
}

/** Resolve a target locator across all frames (Playwright locators pierce open Shadow DOM). */
async function resolveLocator(
  p: Page,
  target: { ref?: string; selector?: string; element?: string; kind?: 'click' | 'input' | 'select' },
): Promise<{ loc: Locator; frame: ReturnType<Page['frames']>[number] } | null> {
  const frames = p.frames();
  const ref = (target.ref || '').trim();
  if (ref && /^(f\d+_)?e\d+$/.test(ref)) {
    const fMatch = /^f(\d+)_/.exec(ref);
    const ordered = fMatch && frames[Number(fMatch[1])] ? [frames[Number(fMatch[1])], ...frames] : frames;
    const seen = new Set();
    for (const f of ordered) {
      if (seen.has(f)) continue;
      seen.add(f);
      try {
        const l = f.locator(`[data-digby-ref="${ref}"]`).first();
        if ((await l.count()) > 0) return { loc: l, frame: f };
      } catch {}
    }
  }
  const sel = (target.selector || '').trim();
  if (sel) {
    for (const f of frames) {
      try {
        const l = f.locator(sel).first();
        if ((await l.count()) > 0) return { loc: l, frame: f };
      } catch {}
    }
  }
  const hint = (sel || target.element || '').trim();
  if (hint) {
    for (const f of frames) {
      if (target.kind === 'input' || target.kind === 'select') {
        for (const cand of [f.getByLabel(hint, { exact: false }).first(), f.getByPlaceholder(hint, { exact: false }).first()]) {
          try { if ((await cand.count()) > 0) return { loc: cand, frame: f }; } catch {}
        }
      } else {
        for (const cand of [
          f.getByRole('button', { name: hint, exact: false }).first(),
          f.getByRole('link', { name: hint, exact: false }).first(),
          f.getByText(hint, { exact: false }).first(),
        ]) {
          try { if ((await cand.count()) > 0) return { loc: cand, frame: f }; } catch {}
        }
      }
    }
  }
  return null;
}

export async function getContent(format: 'text' | 'html' | 'snapshot' = 'text', opts: { attach?: boolean } = {}): Promise<Observation> {
  const p = await ensurePage(opts);
  if (format === 'html') {
    const html = await p.content();
    const { content, truncated } = clip(html);
    return stamp({ ok: true, url: p.url(), content, truncated });
  }
  if (format === 'snapshot') {
    const snap = await capturePageSnapshot(p);
    return stamp({ ok: true, url: p.url(), ...snap });
  }
  const text = (await p.innerText('body').catch(() => '')) || '';
  const { content, truncated } = clip(text);
  return stamp({ ok: true, url: p.url(), content, truncated });
}

/** Click a ref, CSS selector, or visible text (piercing Shadow DOM & iframes). */
export async function click(selector: string, opts: { attach?: boolean; ref?: string; element?: string } = {}): Promise<Observation> {
  if (!selector && !opts.ref && !opts.element) return { ok: false, error: 'click requires a ref or selector' };
  const p = await ensurePage(opts);
  const resolved = await resolveLocator(p, { ref: opts.ref, selector, element: opts.element, kind: 'click' });
  // Attach-mode rail (4258335e): never submit forms in the owner's real Chrome.
  // Fail closed when the target element cannot be inspected in attached mode.
  if (sessionMode === 'attached') {
    const attrs = resolved ? await inspectLocator(resolved.loc) : (selector ? await inspectElement(p, selector) : null);
    if (!attrs || classifyElement(attrs) === 'submit') {
      log(`attach rail: refusing click (${!attrs ? 'uninspectable target' : 'form-submit control'}) ("${(opts.ref || selector).slice(0, 60)}")`);
      return stamp({ ok: false, url: p.url(), error: ATTACH_REFUSAL_SUBMIT });
    }
  }
  if (resolved) {
    await resolved.loc.click({ timeout: 8000 });
  } else {
    try {
      await p.click(selector, { timeout: 8000 });
    } catch {
      const fb = p.getByText(selector, { exact: false }).first();
      if (sessionMode === 'attached') {
        const fbAttrs = await inspectLocator(fb);
        if (fbAttrs && classifyElement(fbAttrs) === 'submit') {
          log(`attach rail: refusing to click a form-submit control via the text fallback ("${selector.slice(0, 60)}")`);
          return stamp({ ok: false, url: p.url(), error: ATTACH_REFUSAL_SUBMIT });
        }
      }
      await fb.click({ timeout: 8000 });
    }
  }
  await p.waitForLoadState('domcontentloaded').catch(() => {});
  return stamp({ ok: true, url: p.url() });
}

export async function type(
  selector: string,
  text: string,
  submit = false,
  opts: { attach?: boolean; ref?: string; element?: string; clear?: boolean } = {},
): Promise<Observation> {
  if (!selector && !opts.ref && !opts.element) return { ok: false, error: 'type requires a ref or selector' };
  const p = await ensurePage(opts);
  const resolved = await resolveLocator(p, { ref: opts.ref, selector, element: opts.element, kind: 'input' });
  // Attach-mode rails (4258335e): never type into password/credential fields,
  // never press Enter to submit — the owner does those by hand in their Chrome.
  // Fail closed when the target element cannot be inspected in attached mode.
  if (sessionMode === 'attached') {
    const attrs = resolved ? await inspectLocator(resolved.loc) : (selector ? await inspectElement(p, selector) : null);
    if (!attrs || classifyElement(attrs) === 'credential') {
      log(`attach rail: refusing type (${!attrs ? 'uninspectable target' : 'credential field'}) ("${(opts.ref || selector).slice(0, 60)}")`);
      return stamp({ ok: false, url: p.url(), error: ATTACH_REFUSAL_CREDENTIAL });
    }
    if (submit) {
      log(`attach rail: refusing Enter-to-submit ("${(opts.ref || selector).slice(0, 60)}")`);
      return stamp({ ok: false, url: p.url(), error: ATTACH_REFUSAL_SUBMIT_KEY });
    }
  }
  if (resolved) {
    const tag = String(await resolved.loc.evaluate((el) => el.tagName.toLowerCase()).catch(() => ''));
    if (tag === 'select') {
      return selectOption({ ref: opts.ref, selector, element: opts.element, label: text, value: text, attach: opts.attach });
    }
    if (opts.clear === false) {
      await resolved.loc.click({ timeout: 8000 });
      await resolved.loc.pressSequentially(text || '');
    } else {
      await resolved.loc.fill(text || '');
    }
    if (submit) {
      await resolved.loc.press('Enter');
      await p.waitForLoadState('domcontentloaded').catch(() => {});
    }
  } else {
    await p.fill(selector, text || '');
    if (submit) {
      await p.keyboard.press('Enter');
      await p.waitForLoadState('domcontentloaded').catch(() => {});
    }
  }
  return stamp({ ok: true, url: p.url() });
}

export async function selectOption(opts: {
  ref?: string;
  selector?: string;
  element?: string;
  value?: string;
  label?: string;
  index?: number;
  attach?: boolean;
}): Promise<Observation> {
  if (!opts.ref && !opts.selector && !opts.element) {
    return { ok: false, error: 'select_option requires a ref or selector' };
  }
  const p = await ensurePage(opts);
  const resolved = await resolveLocator(p, { ref: opts.ref, selector: opts.selector, element: opts.element, kind: 'select' });
  if (!resolved) {
    return stamp({ ok: false, url: p.url(), error: `Dropdown not found for ${opts.ref || opts.selector || opts.element}` });
  }
  const tag = String(await resolved.loc.evaluate((el) => el.tagName.toLowerCase()).catch(() => ''));
  if (tag === 'select') {
    const res = await resolved.loc.evaluate((el: HTMLSelectElement, args: { value?: string; label?: string; index?: number }) => {
      const options = Array.from(el.options || []);
      if (!options.length) return { ok: false, error: 'select has no options' };
      let chosen: HTMLOptionElement | undefined;
      if (typeof args.index === 'number' && args.index >= 0 && args.index < options.length) chosen = options[args.index];
      const norm = (s: string) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
      if (!chosen && args.value) {
        chosen = options.find((o) => o.value === args.value) || options.find((o) => norm(o.value) === norm(args.value!));
      }
      const lbl = args.label || args.value;
      if (!chosen && lbl) {
        chosen = options.find((o) => norm(o.text || o.label) === norm(lbl)) || options.find((o) => norm(o.text || o.label).includes(norm(lbl)));
      }
      if (!chosen) {
        return { ok: false, error: `Option "${lbl || args.value}" not found. Available: ${options.slice(0, 12).map((o) => o.text.trim()).join(', ')}` };
      }
      const desc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
      if (desc && desc.set) desc.set.call(el, chosen.value);
      else el.value = chosen.value;
      chosen.selected = true;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.dispatchEvent(new Event('blur', { bubbles: true }));
      return { ok: true, selected: chosen.text.trim() };
    }, { value: opts.value, label: opts.label, index: opts.index });
    if (!res.ok) return stamp({ ok: false, url: p.url(), error: res.error });
    const snap = await capturePageSnapshot(p);
    return stamp({ ok: true, url: p.url(), ...snap });
  }
  await resolved.loc.click({ timeout: 8000 });
  await new Promise((r) => setTimeout(r, 250));
  const needle = (opts.label || opts.value || '').trim();
  if (needle) {
    for (const role of ['option', 'menuitem', 'radio'] as const) {
      const optLoc = resolved.frame.getByRole(role, { name: needle, exact: false }).first();
      if ((await optLoc.count().catch(() => 0)) > 0) {
        await optLoc.click({ timeout: 8000 });
        const snap = await capturePageSnapshot(p);
        return stamp({ ok: true, url: p.url(), ...snap });
      }
    }
    const txtLoc = resolved.frame.getByText(needle, { exact: false }).first();
    if ((await txtLoc.count().catch(() => 0)) > 0) {
      await txtLoc.click({ timeout: 8000 });
      const snap = await capturePageSnapshot(p);
      return stamp({ ok: true, url: p.url(), ...snap });
    }
  }
  return stamp({ ok: false, url: p.url(), error: `Opened dropdown but could not find option "${needle}"` });
}

export async function pressKey(
  key: string,
  modifiers?: string[],
  opts: { ref?: string; selector?: string; attach?: boolean } = {},
): Promise<Observation> {
  const chord = normalizePlaywrightKey(key, modifiers);
  if (!chord) return { ok: false, error: 'press_key requires a key' };
  const p = await ensurePage(opts);
  // Attach-mode rail: never send Enter to submit a form in the owner's Chrome.
  if (sessionMode === 'attached' && /(?:^|\+)Enter$/i.test(chord)) {
    log('attach rail: refusing Enter key press in attached mode');
    return stamp({ ok: false, url: p.url(), error: ATTACH_REFUSAL_SUBMIT_KEY });
  }
  if (opts.ref || opts.selector) {
    const resolved = await resolveLocator(p, { ref: opts.ref, selector: opts.selector, kind: 'click' });
    if (resolved) {
      await resolved.loc.focus({ timeout: 5000 }).catch(() => {});
      await resolved.loc.press(chord, { timeout: 8000 });
      await p.waitForLoadState('domcontentloaded').catch(() => {});
      return stamp({ ok: true, url: p.url() });
    }
  }
  await p.keyboard.press(chord);
  await p.waitForLoadState('domcontentloaded').catch(() => {});
  return stamp({ ok: true, url: p.url() });
}

export async function waitFor(opts: { seconds?: number; selector?: string; text?: string; attach?: boolean } = {}): Promise<Observation> {
  const p = await ensurePage(opts);
  const secs = Math.max(0.5, Math.min(10, Number(opts.seconds) || 2));
  const waitMs = Math.round(secs * 1000);
  if (opts.selector) {
    await p.waitForSelector(opts.selector, { timeout: waitMs, state: 'visible' }).catch(() => {});
  } else if (opts.text) {
    const deadline = Date.now() + waitMs;
    const want = opts.text.toLowerCase();
    while (Date.now() < deadline) {
      const has = await p.evaluate((w) => ((document.body && document.body.innerText) || '').toLowerCase().includes(w), want).catch(() => false);
      if (has) break;
      await new Promise((r) => setTimeout(r, 250));
    }
  } else {
    await new Promise((r) => setTimeout(r, waitMs));
  }
  const snap = await capturePageSnapshot(p);
  return stamp({ ok: true, url: p.url(), ...snap });
}

export async function scroll(direction: 'up' | 'down' | 'top' | 'bottom' = 'down', amount?: number, opts: { attach?: boolean } = {}): Promise<Observation> {
  const p = await ensurePage(opts);
  const px = amount && amount > 0 ? amount : 800;
  await p.evaluate(
    ({ direction, px }) => {
      if (direction === 'top') window.scrollTo(0, 0);
      else if (direction === 'bottom') window.scrollTo(0, document.body.scrollHeight);
      else window.scrollBy(0, direction === 'up' ? -px : px);
    },
    { direction, px },
  );
  return stamp({ ok: true, url: p.url() });
}

/**
 * Screenshot of the current page. PNG by default (the model's own `screenshot`
 * tool); the backend's live-view captures (v0.4.1+, one per action, purely for
 * the chat side panel) ask for JPEG at a modest quality so the per-step frame is
 * a fraction of the PNG's bytes. `mime` rides back so the UI renders either.
 */
export async function screenshot(opts: { format?: 'png' | 'jpeg'; quality?: number; attach?: boolean } = {}): Promise<Observation & { mime: string }> {
  const p = await ensurePage(opts);
  const jpeg = opts.format === 'jpeg';
  const quality = jpeg ? Math.min(95, Math.max(20, Math.round(opts.quality ?? 60))) : undefined;
  const buf = await p.screenshot(jpeg ? { type: 'jpeg', quality } : { type: 'png' });
  return stamp({ ok: true, url: p.url(), screenshotBase64: buf.toString('base64'), mime: jpeg ? 'image/jpeg' : 'image/png' });
}

export async function getUrl(opts: { attach?: boolean } = {}): Promise<Observation> {
  const p = await ensurePage(opts);
  return stamp({ ok: true, url: p.url() });
}

/**
 * Headed escalation (v0.4.0): relaunch the browser HEADED on the SAME persistent
 * profile (cookies/sessions kept) and restore the current URL, so the user can
 * complete a login / 2FA by hand. Sent by the backend as `browser_pop_out` when
 * the model asks the user to intervene. Per-session, not sticky: browser_close
 * leaves the window open for the user, and the NEXT session starts headless again.
 */
export async function popOut(): Promise<Observation> {
  if (envFlag('DIGBY_BROWSER_HEADLESS')) {
    return { ok: false, error: 'DIGBY_BROWSER_HEADLESS=1 forces headless on this Mac — pop-out is disabled.' };
  }
  if (sessionMode === 'attached') {
    // CDP-attach (4258335e): the owner's everyday Chrome is already headed and
    // visible on their screen — there is nothing to pop out.
    if (page && !page.isClosed()) return stamp({ ok: true, url: page.url() });
    return { ok: false, error: 'no live attached tab to show' };
  }
  if (!ctx || !page || page.isClosed()) {
    return { ok: false, error: 'no live browser session to pop out' };
  }
  const restoreUrl = page.url();
  if (poppedOut || !defaultHeadless()) return { ok: true, url: restoreUrl }; // already headed
  log('pop_out: relaunching headed so the user can interact');
  await closeContext();
  poppedOut = true;
  try {
    const p = await ensurePage(); // poppedOut → launches headed on the same profile
    if (restoreUrl && restoreUrl !== 'about:blank') {
      await p.goto(restoreUrl, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS }).catch(() => {});
    }
    return { ok: true, url: p.url() };
  } catch (e: any) {
    poppedOut = false;
    return { ok: false, error: `pop-out relaunch failed: ${e?.message || e}` };
  }
}

export async function close(): Promise<Observation> {
  if (poppedOut && ctx && page && !page.isClosed()) {
    // The window was popped out FOR THE USER (login/2FA) — leave it open so they
    // can finish what they were asked to do. The next session's first browser
    // command replaces it with a fresh headless launch; the persistent profile
    // keeps whatever they logged into.
    poppedOut = false; // escalation is per-session, never sticky
    userWindowPending = true; // consumed by the next ensurePage
    log('close: leaving the popped-out window open for the user');
    return { ok: true };
  }
  poppedOut = false;
  await closeContext();
  return { ok: true };
}

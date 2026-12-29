/**
 * Hosted hardened browser service — core (ticket ea3ad8a8).
 *
 * ONE pinned Chromium process; the isolation unit is the per-session browser
 * CONTEXT (own cookies / storage / cache — never a shared profile). Each
 * context's storage state is persisted to disk after every mutating action so
 * a recreated context resumes logged-in ("saved cache/VM-style" behavior).
 *
 * Auth: every request carries Authorization: Bearer <token> where
 * token = hmacSha256(BROWSER_SERVICE_SECRET, contextKey). The backend derives
 * the same token, so a token for one session never works for another, and the
 * secret itself is only ever an env var on the two services.
 *
 * Caps: max 1 live context per session key; max BROWSER_CONTEXTS_MAX total
 * (LRU-evicted); idle contexts reaped after BROWSER_CONTEXT_IDLE_MS.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import {
  createDefaultProxyResolver,
  detectBotBlock,
  extractHostname,
  isRetriableBlockedNavError,
  parseProxyUrl,
  type ProxyResolver,
  type ResolvedProxyConfig,
} from './brightdata-proxy';
import {
  assertSafeBrowserUrl,
  checkBrowserUrlSync,
  UnsafeBrowserUrlError,
  type DnsResolver,
} from './url-safety';
import {
  BASE_CHROMIUM_ARGS,
  BASE_STEALTH_INIT_SCRIPT,
  resolveStealthLaunch,
  type StealthLaunchResolution,
} from './stealth';

export { detectBotBlock, isRetriableBlockedNavError, extractHostname } from './brightdata-proxy';
export {
  assertSafeBrowserUrl,
  checkBrowserUrlSync,
  expandIpv6Groups,
  UnsafeBrowserUrlError,
  type DnsLookupAddress,
  type DnsResolver,
} from './url-safety';

export interface ServiceConfig {
  port: number;
  secret: string;
  dataDir: string;
  contextsMax: number;
  idleMs: number;
  /** Playwright module — injected so tests can pass a fake. */
  playwright: PlaywrightModule;
  /** Optional smart escalation proxy resolver (defaults to BrightData via BRIGHTDATA_API_TOKEN). */
  proxyResolver?: ProxyResolver;
  /** Optional DNS resolver for async pre-navigation SSRF checks (defaults to dns.promises.lookup). */
  dnsResolver?: DnsResolver;
}

export interface PlaywrightLauncher {
  launch(opts: {
    headless: boolean;
    executablePath?: string;
    args?: string[];
    proxy?: { server: string; username?: string; password?: string; bypass?: string };
  }): Promise<PlaywrightBrowser>;
}

export interface PlaywrightModule {
  chromium: PlaywrightLauncher;
  /** Optional Firefox launcher used when `BROWSER_STEALTH_ENGINE=camoufox`. */
  firefox?: PlaywrightLauncher;
}

export interface PlaywrightBrowser {
  newContext(opts?: Record<string, unknown>): Promise<PlaywrightContext>;
  close(): Promise<void>;
}

export interface PlaywrightCDPSession {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  on(event: string, listener: (payload: any) => void): void;
  off?(event: string, listener: (payload: any) => void): void;
  detach(): Promise<void>;
}

export interface PlaywrightContext {
  newPage(): Promise<PlaywrightPage>;
  storageState(opts?: { path?: string }): Promise<unknown>;
  close(): Promise<void>;
  on?(event: any, listener: (...args: any[]) => void): any;
  addInitScript?(script: any): Promise<void>;
  route?(url: any, handler: (route: any) => Promise<void> | void): Promise<void>;
  newCDPSession?(page: any): Promise<PlaywrightCDPSession>;
  /** Ticket 3676aa63 — Playwright's APIRequestContext (BrowserContext.request):
   *  shares THIS context's cookie jar, so a signed-in document URL can be
   *  fetched as RAW bytes without running any page JavaScript. Absent on
   *  minimal test fakes. */
  request?: PlaywrightRequestContext;
}

/** Ticket 3676aa63 — the subset of Playwright's APIResponse the `download`
 *  action reads (context.request.get). */
export interface PlaywrightApiResponse {
  status(): number;
  headers(): Record<string, string>;
  body(): Promise<Buffer>;
  dispose?(): Promise<void>;
}

/** Ticket 3676aa63 — the subset of Playwright's APIRequestContext used by the
 *  `download` action. */
export interface PlaywrightRequestContext {
  get(url: string, opts?: { timeout?: number; maxRedirects?: number; failOnStatusCode?: boolean }): Promise<PlaywrightApiResponse>;
}

export interface PlaywrightPage {
  /** Ticket b887f84b — set a file input (upload action). */
  setInputFiles?(selector: string, files: { name: string; mimeType: string; buffer: Buffer }): Promise<unknown>;
  goto(url: string, opts?: { waitUntil?: string; timeout?: number }): Promise<unknown>;
  content(): Promise<string>;
  title(): Promise<string>;
  url(): string;
  close(): Promise<void>;
  click(selector: string, opts?: { timeout?: number }): Promise<void>;
  fill(selector: string, text: string, opts?: { timeout?: number }): Promise<void>;
  press(selector: string, key: string, opts?: { timeout?: number }): Promise<void>;
  evaluate<T>(fn: string, arg?: unknown): Promise<T>;
  screenshot(opts?: Record<string, unknown>): Promise<Buffer>;
  /** Optional Playwright Locator/Frame helpers — absent on minimal test fakes. */
  locator?(selector: string): any;
  frames?(): Array<{
    url(): string;
    evaluate<T>(fn: string, arg?: unknown): Promise<T>;
    locator?(selector: string): any;
  }>;
  selectOption?(selector: string, values: unknown, opts?: { timeout?: number }): Promise<string[]>;
  waitForSelector?(selector: string, opts?: { timeout?: number; state?: string }): Promise<unknown>;
  /** Ticket 9a4ee7d5 — print the page to PDF bytes (Chromium print pipeline;
   * headless only). Optional so a test fake need not implement it. */
  pdf?(opts?: Record<string, unknown>): Promise<Buffer>;
  /** Ticket 9a4ee7d5 — inject a raw HTML document for rendering (email bodies
   * have no URL). Optional for the same fake-page reason. */
  setContent?(html: string, opts?: { waitUntil?: string; timeout?: number }): Promise<void>;
  setViewportSize(size: { width: number; height: number }): Promise<void>;
  goBack?(opts?: { waitUntil?: string; timeout?: number }): Promise<unknown>;
  goForward?(opts?: { waitUntil?: string; timeout?: number }): Promise<unknown>;
  reload?(opts?: { waitUntil?: string; timeout?: number }): Promise<unknown>;
  bringToFront?(): Promise<void>;
  isClosed?(): boolean;
  on?(event: string, listener: (...args: any[]) => void): void;
  off?(event: string, listener: (...args: any[]) => void): void;
  /** Optional so a test fake need not implement it. Real Playwright always
   *  does — `settleAfterNavigate` uses it for the network-idle leg and falls
   *  back to the DOM-stability poll when it is absent or times out. */
  waitForLoadState?(state: string, opts?: { timeout?: number }): Promise<void>;
  /** AGT-4 takeover input. Optional so a test fake need not implement them;
   *  real Playwright always has both. */
  mouse?: {
    click(x: number, y: number, opts?: { button?: 'left' | 'right' | 'middle'; clickCount?: number }): Promise<void>;
    move(x: number, y: number, opts?: { steps?: number }): Promise<void>;
    down(opts?: { button?: 'left' | 'right' | 'middle' }): Promise<void>;
    up(opts?: { button?: 'left' | 'right' | 'middle' }): Promise<void>;
    wheel(deltaX: number, deltaY: number): Promise<void>;
  };
  keyboard?: {
    press(key: string): Promise<void>;
    insertText(text: string): Promise<void>;
  };
}

export interface BrowserTabInfo {
  /** Stable tab id (ticket c8c54edb): assigned when the page joins the context
   *  and never reused — unlike `index`, it survives other callers opening or
   *  closing tabs, so a run can pin its actions to ITS tab by id. */
  id: string;
  index: number;
  url: string;
  title: string;
  active: boolean;
}

// ── SSRF / internal-network egress guard (delegated to ./url-safety) ─────────

/** Returns a refusal reason if a URL targets a non-http(s), parser-differential,
 *  or private/internal destination (SSRF guard), or null if allowed. */
export function isBlockedBrowserUrl(rawUrl: string): string | null {
  if (process.env.BS_SSRF_GUARD_DISABLED === '1') return null;
  return checkBrowserUrlSync(rawUrl);
}

// ── Headless JS dialog auto-capture helper (prevents alert/confirm/prompt hangs) ─

export interface PlaywrightDialogLike {
  type(): string;
  message(): string;
  defaultValue?(): string;
  accept(promptText?: string): Promise<void>;
  dismiss(): Promise<void>;
}

export interface CapturedDialog {
  type: string;
  message: string;
  defaultValue: string;
  action: 'accepted' | 'dismissed';
  timestamp: number;
}

export interface DialogAutoCaptureOptions {
  /** Max captured dialog entries kept in memory per page (default 20). */
  maxBuffered?: number;
  /** Auto-accept `beforeunload` dialogs so navigations never hang (default true). */
  acceptBeforeUnload?: boolean;
  /** Optional text submitted when auto-handling `prompt` dialogs (default dismiss). */
  promptText?: string;
}

export interface DialogCaptureHandle {
  readonly dialogs: CapturedDialog[];
  drain(): CapturedDialog[];
  detach(): void;
}

const attachedDialogHandles = new WeakMap<PlaywrightPage, DialogCaptureHandle>();

/**
 * Attach an idempotent JS dialog listener (`alert` / `confirm` / `prompt` / `beforeunload`)
 * to a Playwright page so unexpected modal dialogs are captured cleanly instead of
 * hanging headless navigations and clicks indefinitely.
 */
export function attachDialogAutoCapture(
  page: PlaywrightPage,
  opts?: DialogAutoCaptureOptions,
): DialogCaptureHandle {
  const existing = attachedDialogHandles.get(page);
  if (existing) return existing;

  const maxBuffered = Math.max(1, Math.floor(opts?.maxBuffered ?? 20));
  const acceptBeforeUnload = opts?.acceptBeforeUnload !== false;
  const promptText = opts?.promptText;
  const dialogs: CapturedDialog[] = [];
  let detached = false;

  const onDialog = (dialog: PlaywrightDialogLike): void => {
    if (detached || !dialog) return;
    let type = 'alert';
    let message = '';
    let defaultValue = '';
    try { type = String(dialog.type?.() ?? 'alert'); } catch { /* ignore */ }
    try { message = String(dialog.message?.() ?? ''); } catch { /* ignore */ }
    try { defaultValue = String(dialog.defaultValue?.() ?? ''); } catch { /* ignore */ }

    const shouldAccept =
      (type === 'beforeunload' && acceptBeforeUnload) ||
      (type === 'prompt' && promptText !== undefined);

    const entry: CapturedDialog = {
      type,
      message: message.slice(0, 1000),
      defaultValue: defaultValue.slice(0, 500),
      action: shouldAccept ? 'accepted' : 'dismissed',
      timestamp: Date.now(),
    };
    dialogs.push(entry);
    if (dialogs.length > maxBuffered) {
      dialogs.splice(0, dialogs.length - maxBuffered);
    }

    if (shouldAccept) {
      void Promise.resolve(type === 'prompt' ? dialog.accept?.(promptText) : dialog.accept?.()).catch(() => {});
    } else {
      void Promise.resolve(dialog.dismiss?.()).catch(() => {});
    }
  };

  if (typeof page.on === 'function') {
    page.on('dialog', onDialog);
  }

  const handle: DialogCaptureHandle = {
    dialogs,
    drain(): CapturedDialog[] {
      return dialogs.splice(0, dialogs.length);
    },
    detach(): void {
      if (detached) return;
      detached = true;
      if (typeof page.off === 'function') {
        try { page.off('dialog', onDialog); } catch { /* ignore */ }
      }
      attachedDialogHandles.delete(page);
    },
  };

  attachedDialogHandles.set(page, handle);
  return handle;
}

const STEALTH_INIT_SCRIPT = BASE_STEALTH_INIT_SCRIPT;

// ── Context manager ──────────────────────────────────────────────────────────

const CHROMIUM_LAUNCH_ARGS = [...BASE_CHROMIUM_ARGS];

const BLOCKED_HOST_TTL_MS = 6 * 60 * 60_000;
const BLOCKED_HOST_MAX = 256;

interface LiveContext {
  key: string;
  context: PlaywrightContext;
  page: PlaywrightPage | null;
  pages: PlaywrightPage[];
  activeIndex: number;
  lastUsed: number;
  proxied: boolean;
  proxyZone?: string;
  /** Ticket c8c54edb — stable id per open page (see BrowserTabInfo.id). */
  tabIds: Map<PlaywrightPage, string>;
  tabSeq: number;
}

/** A pinned action named a tab id that is no longer open in the context. The
 *  action FAILS instead of silently landing on whichever page is active now
 *  (the old behaviour turned one run's click into another run's page). */
export class TabNotFoundError extends Error {
  readonly code = 'tab_not_found';
  constructor(tabId: string) {
    super(`tab ${tabId} not found (it was closed or its context was reset)`);
  }
}

/** How long one operation may hold a per-key lifecycle lock, wait for the one
 *  ahead of it, or spend opening a context (ticket c8c54edb, conductor review).
 *  A legitimate call takes seconds; its slowest step is a cold proxy browser
 *  launch. The backend calls this service with a 60 s request timeout
 *  (session-browser-client.ts, `client(sessionKey, timeoutMs = 60_000)`), so
 *  the bound sits at half of that: the caller of a hung operation receives this
 *  named error instead of its own timeout, and an operation queued behind a
 *  hung one still has half its budget once the key is free. */
export const LIFECYCLE_LOCK_DEADLINE_MS = 30_000;

function deadlineSpan(ms: number): string {
  return ms < 1000 ? `${ms} ms` : `${Math.round(ms / 1000)} seconds`;
}

/** A context lifecycle operation (or the wait for the one ahead of it) ran
 *  past `LIFECYCLE_LOCK_DEADLINE_MS` (ticket c8c54edb, conductor review). The
 *  lock is released first, so the context stays usable; only the operation
 *  that overran, or gave up waiting, fails. */
export class LifecycleDeadlineError extends Error {
  readonly code = 'lifecycle_deadline_exceeded';
  constructor(message: string) {
    super(message);
  }

  /** The operation that HELD the lock overran the deadline and was given up. */
  static held(what: string, ms: number): LifecycleDeadlineError {
    return new LifecycleDeadlineError(
      `${what} did not finish within ${deadlineSpan(ms)} and was given up; `
        + 'the browser context was released for the next operation — retry the step',
    );
  }

  /** A caller gave up WAITING for the operation ahead of it. */
  static waiting(ms: number): LifecycleDeadlineError {
    return new LifecycleDeadlineError(
      `Gave up waiting ${deadlineSpan(ms)} for an earlier browser operation on this context to finish; `
        + 'nothing was changed — retry the step',
    );
  }
}

/** Handed to a guarded lifecycle call. Once the lock's deadline passes the
 *  caller has already failed; `abandoned` tells the still-running call to stop
 *  at its next safe point instead of changing the context under the operation
 *  that took the lock over. */
export interface LifecycleGuard {
  abandoned: boolean;
}

export class BrowserContextManager {
  private browser: PlaywrightBrowser | null = null;
  private launching: Promise<PlaywrightBrowser> | null = null;
  private proxyBrowser: PlaywrightBrowser | null = null;
  private proxyLaunching: Promise<PlaywrightBrowser | null> | null = null;
  private resolvedProxy: ResolvedProxyConfig | null = null;
  private readonly proxyResolver: ProxyResolver;
  private readonly blockedHosts = new Map<string, number>();
  private readonly live = new Map<string, LiveContext>();
  /** Per-key active page/context change listeners (kept across proxy migration so /v1/stream stays attached). */
  private readonly pageListeners = new Map<string, Set<() => void>>();
  /** Per-key in-flight context creation (review M2): two simultaneous first
   *  requests for one key must share ONE context, not race two into existence
   *  (the loser would leak an invisible Chromium context outside the map). */
  private readonly creating = new Map<string, Promise<LiveContext>>();
  /** Keys with a create in flight (review R3): `live.size + creating.size`
   *  must respect contextsMax ACROSS the async create window — a pre-create
   *  check alone let N concurrent distinct keys all pass before any landed. */
  private reserved(key: string): number {
    let n = 0;
    for (const k of this.creating.keys()) if (k !== key) n++;
    return n;
  }
  private reaper: NodeJS.Timeout | null = null;
  /** SUP-4: keys whose context must not be LRU-evicted or idle-reaped (a meeting in progress). */
  private readonly pinned = new Set<string>();
  /** SUP-4: keys whose storage state is never written to disk (a meeting guest has no login to keep). */
  private readonly ephemeral = new Set<string>();

  constructor(private readonly cfg: ServiceConfig) {
    this.proxyResolver = cfg.proxyResolver ?? createDefaultProxyResolver();
  }

  /** Async pre-navigation SSRF check (syntax + parser differentials + IPv6 + DNS). */
  async checkBlockedUrlAsync(rawUrl: string): Promise<string | null> {
    if (process.env.BS_SSRF_GUARD_DISABLED === '1') return null;
    try {
      await assertSafeBrowserUrl(rawUrl, { resolver: this.cfg.dnsResolver });
      return null;
    } catch (err: unknown) {
      if (err instanceof UnsafeBrowserUrlError) return err.reason;
      return err instanceof Error ? err.message : String(err);
    }
  }

  pin(key: string): void { this.pinned.add(key); }
  unpin(key: string): void { this.pinned.delete(key); }
  setEphemeral(key: string): void { this.ephemeral.add(key); }

  /** True when an escalation proxy (BrightData or explicit escalation proxy) is configured. */
  hasProxyAvailable(): boolean {
    if ((process.env.BROWSER_PROXY_URL || '').trim()) return false;
    return this.proxyResolver.isConfigured();
  }

  /** Whether this session's current live context is routed through the escalation proxy. */
  isContextProxied(key: string): { proxied: boolean; zone?: string } {
    const live = this.live.get(key);
    return live ? { proxied: live.proxied, zone: live.proxyZone } : { proxied: false };
  }

  /** Remember that a hostname triggered datacenter bot protection so repeat visits
   *  skip the wasted direct Cloudflare wall and route straight through BrightData. */
  markHostBlocked(host: string | null | undefined): void {
    const h = (host || '').trim().toLowerCase();
    if (!h) return;
    if (this.blockedHosts.size >= BLOCKED_HOST_MAX && !this.blockedHosts.has(h)) {
      const oldest = this.blockedHosts.keys().next().value;
      if (oldest) this.blockedHosts.delete(oldest);
    }
    this.blockedHosts.set(h, Date.now());
  }

  isHostBlocked(host: string | null | undefined): boolean {
    const h = (host || '').trim().toLowerCase();
    if (!h) return false;
    const check = (candidate: string): boolean => {
      const ts = this.blockedHosts.get(candidate);
      if (ts == null) return false;
      if (Date.now() - ts > BLOCKED_HOST_TTL_MS) {
        this.blockedHosts.delete(candidate);
        return false;
      }
      return true;
    };
    if (check(h)) return true;
    // Also match apex/parent host (e.g., www.oplaytcg.com ↔ oplaytcg.com)
    const bare = h.startsWith('www.') ? h.slice(4) : `www.${h}`;
    return check(bare);
  }

  /** Context key → on-disk storage-state path (hash so ids never become paths). */
  statePath(key: string): string {
    const h = crypto.createHash('sha256').update(key).digest('hex').slice(0, 32);
    return path.join(this.cfg.dataDir, `ctx-${h}.json`);
  }

  /** The per-session bearer token. Empty secret → '' — an empty HMAC key is a
   *  computable key (review R1: with secret='' an attacker forges any session's
   *  token), so NO token can ever match when unconfigured. verifyToken rejects
   *  '' before the constant-time compare. */
  tokenFor(key: string): string {
    if (!this.cfg.secret) return '';
    return crypto.createHmac('sha256', this.cfg.secret).update(`ctx:${key}`).digest('hex');
  }

  /** Verify a request's token against a context key (constant-time compare). */
  verifyToken(key: string, presented: string | undefined): boolean {
    if (!presented) return false;
    const expected = this.tokenFor(key);
    // Empty expected = unconfigured secret = INERT: reject everything (R1).
    if (!expected) return false;
    const a = Buffer.from(expected);
    const b = Buffer.from(presented);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  /** Resolve active stealth profile from env (`BROWSER_STEALTH_ENGINE`, `BROWSER_EXECUTABLE_PATH`). */
  stealthProfile(): StealthLaunchResolution {
    return resolveStealthLaunch({
      engineEnv: process.env.BROWSER_STEALTH_ENGINE,
      executablePathEnv: process.env.BROWSER_EXECUTABLE_PATH,
      hasFirefoxLauncher: Boolean(this.cfg.playwright.firefox),
    });
  }

  private async ensureBrowser(): Promise<PlaywrightBrowser> {
    if (this.browser) return this.browser;
    if (this.launching) return this.launching;
    const parsedEnvProxy = parseProxyUrl(process.env.BROWSER_PROXY_URL);
    const stealth = this.stealthProfile();
    if (stealth.fallbackReason) {
      console.warn(`browser-service: ${stealth.fallbackReason}`);
    }
    const launcher = stealth.browserFamily === 'firefox' && this.cfg.playwright.firefox
      ? this.cfg.playwright.firefox
      : this.cfg.playwright.chromium;
    this.launching = launcher
      .launch({
        headless: true,
        ...(stealth.executablePath ? { executablePath: stealth.executablePath } : {}),
        // Hardened defaults: no first-run noise, no background throttling of
        // agent-driven pages, sandbox on (the container runs as non-root),
        // AutomationControlled blink feature off for stealth compatibility.
        ...(stealth.args.length > 0 ? { args: stealth.args } : {}),
        ...(parsedEnvProxy
          ? {
            proxy: {
              server: parsedEnvProxy.server,
              ...(parsedEnvProxy.username ? { username: parsedEnvProxy.username } : {}),
              ...(parsedEnvProxy.password ? { password: parsedEnvProxy.password } : {}),
            },
          }
          : {}),
      })
      .then((b) => {
        this.browser = b;
        return b;
      })
      .finally(() => { this.launching = null; });
    return this.launching;
  }

  /** Lazily launch the BrightData-proxied Chromium instance ONLY when a session
   *  escalates past a bot block (zero RAM overhead when unused). */
  private async ensureProxyBrowser(): Promise<{ browser: PlaywrightBrowser; cfg: ResolvedProxyConfig } | null> {
    if (this.proxyBrowser && this.resolvedProxy) {
      return { browser: this.proxyBrowser, cfg: this.resolvedProxy };
    }
    if (this.proxyLaunching) {
      const b = await this.proxyLaunching;
      return b && this.resolvedProxy ? { browser: b, cfg: this.resolvedProxy } : null;
    }
    const cfg = await this.proxyResolver.resolve();
    if (!cfg) return null;
    this.proxyLaunching = this.cfg.playwright.chromium
      .launch({
        headless: true,
        args: CHROMIUM_LAUNCH_ARGS,
        proxy: {
          server: cfg.server,
          ...(cfg.username ? { username: cfg.username } : {}),
          ...(cfg.password ? { password: cfg.password } : {}),
        },
      })
      .then((b) => {
        this.proxyBrowser = b;
        this.resolvedProxy = cfg;
        return b;
      })
      .catch((err) => {
        console.warn('browser-service: failed to launch BrightData proxy browser:', err instanceof Error ? err.message : String(err));
        return null;
      })
      .finally(() => { this.proxyLaunching = null; });
    const b = await this.proxyLaunching;
    return b && this.resolvedProxy ? { browser: b, cfg: this.resolvedProxy } : null;
  }

  /** Reap the lazy proxy Chromium process once zero proxied contexts remain,
   *  keeping container memory well inside the 2g limit. */
  private async maybeReapProxyBrowser(): Promise<void> {
    if (!this.proxyBrowser || this.proxyLaunching) return;
    for (const c of this.live.values()) {
      if (c.proxied) return;
    }
    const b = this.proxyBrowser;
    this.proxyBrowser = null;
    this.resolvedProxy = null;
    await b.close().catch(() => {});
  }

  /** Total-contexts cap: evict the least-recently-used context when full.
   *  `inFlight` = other keys with a create currently racing (review R3): the
   *  effective occupancy is live + in-flight, so the cap holds across the
   *  async create window, not just between awaits. */
  private evictIfFull(inFlight = 0): void {
    while (this.live.size + inFlight >= this.cfg.contextsMax) {
      let oldestKey: string | null = null;
      let oldest = Infinity;
      for (const [k, c] of this.live) {
        if (this.pinned.has(k)) continue; // SUP-4: a meeting in progress is never the victim
        if (c.lastUsed < oldest) { oldest = c.lastUsed; oldestKey = k; }
      }
      if (!oldestKey) return;
      const victim = this.live.get(oldestKey)!;
      this.live.delete(oldestKey);
      void victim.context.close().catch(() => {}).finally(() => {
        if (victim.proxied) void this.maybeReapProxyBrowser();
      });
    }
  }

  /** Ensure exactly ONE live context per session key (max-1 rule). Concurrent
   *  first-requests for the same key share one creation (review M2). A corrupt
   *  persisted state file is detected at newContext, DELETED, and retried
   *  fresh (review M1) — one bad JSON never bricks a session. */
  /**
   * Ticket 3676aa63 — fetch a URL's RAW BYTES with this session's own cookies.
   * Playwright's BrowserContext.request shares the context's cookie jar, so a
   * signed-in document URL (Chase statement docKey) downloads directly and NO
   * page JavaScript runs — a Download button whose click throws and blanks the
   * page cannot break it.
   */
  async downloadFor(
    key: string,
    url: string,
    timeoutMs = 45_000,
  ): Promise<
    | { ok: true; buffer: Buffer; contentType: string; filename: string; status: number }
    | { ok: false; error: string; status?: number; errorCode?: ActionErrorCode }
  > {
    const live = await this.ensureContext(key);
    const req = live.context.request;
    if (!req || typeof req.get !== 'function') {
      return { ok: false, error: 'this browser context cannot fetch file bytes directly', errorCode: 'browser_error' };
    }
    try {
      // Ticket 3676aa63 (review B1) — redirects are followed MANUALLY with an
      // SSRF re-check on EVERY hop: Playwright's APIRequestContext issues its
      // own Node HTTP request and does NOT consult the context's route guard,
      // so a page-supplied URL could 302 to an internal host (IMDS/loopback/
      // RFC1918). maxRedirects: 0 returns the 3xx UNFOLLOWED with its
      // Location header readable.
      let current = url;
      for (let hop = 0; hop <= BROWSER_DOWNLOAD_MAX_REDIRECTS; hop++) {
        const resp = await req.get(current, { timeout: timeoutMs, maxRedirects: 0 });
        const status = typeof resp.status === 'function' ? resp.status() : 0;
        const headers = typeof resp.headers === 'function' ? resp.headers() : {};
        const header = (name: string): string => {
          const v = headers[name] ?? headers[name.toLowerCase()] ?? headers[name.toUpperCase()];
          return typeof v === 'string' ? v : '';
        };
        if (status >= 300 && status < 400) {
          const loc = header('location');
          try { await resp.dispose?.(); } catch { /* ignore */ }
          if (!loc) {
            return { ok: false, status, error: `download failed: HTTP ${status} with no Location header`, errorCode: 'download_failed' };
          }
          let next = '';
          try { next = new URL(loc, current).toString(); } catch { next = ''; }
          if (!next || !/^https?:\/\//i.test(next)) {
            return { ok: false, status, error: 'download failed: redirect to an invalid or non-http(s) url', errorCode: 'download_failed' };
          }
          const blocked = await this.checkBlockedUrlAsync(next);
          if (blocked) {
            return { ok: false, status, error: `download redirect blocked: ${blocked}`, errorCode: 'download_failed' };
          }
          current = next;
          continue;
        }
        if (status >= 400 || status === 0) {
          try { await resp.dispose?.(); } catch { /* ignore */ }
          return { ok: false, status, error: `download failed: HTTP ${status}`, errorCode: status === 0 ? 'browser_error' : 'download_failed' };
        }
        // Review N1: refuse a declared-oversize body before buffering it.
        const declared = Number(header('content-length'));
        if (Number.isFinite(declared) && declared > BROWSER_DOWNLOAD_MAX_BYTES) {
          try { await resp.dispose?.(); } catch { /* ignore */ }
          return {
            ok: false,
            status,
            error: `download too large: ${declared} bytes exceeds the ${Math.round(BROWSER_DOWNLOAD_MAX_BYTES / (1024 * 1024))}MB cap`,
            errorCode: 'download_too_large',
          };
        }
        const raw = await resp.body();
        const buffer = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
        if (buffer.length > BROWSER_DOWNLOAD_MAX_BYTES) {
          return {
            ok: false,
            status,
            error: `download too large: ${buffer.length} bytes exceeds the ${Math.round(BROWSER_DOWNLOAD_MAX_BYTES / (1024 * 1024))}MB cap`,
            errorCode: 'download_too_large',
          };
        }
        const contentType = header('content-type').split(';')[0].trim() || 'application/octet-stream';
        const filename =
          downloadFilenameFromDisposition(header('content-disposition')) || downloadFilenameFromUrl(current) || 'download';
        return { ok: true, buffer, contentType, filename, status };
      }
      return { ok: false, error: `download failed: too many redirects (>${BROWSER_DOWNLOAD_MAX_REDIRECTS})`, errorCode: 'download_failed' };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, error: msg, errorCode: /timeout \d+ms exceeded|timed out/i.test(msg) ? 'timeout' : 'browser_error' };
    }
  }

  /** External callers wait for an in-progress whole-context swap (review P-2):
   *  a tab created mid-swap would land in a context that is being replaced. */
  async ensureContext(key: string, createOpts?: { proxied?: boolean }): Promise<LiveContext> {
    await this.awaitKeyLock(key);
    return this.ensureContextUnlocked(key, createOpts);
  }

  async ensureContextUnlocked(key: string, createOpts?: { proxied?: boolean }): Promise<LiveContext> {
    const existing = this.live.get(key);
    if (existing) {
      existing.lastUsed = Date.now();
      return existing;
    }
    const inFlight = this.creating.get(key);
    if (inFlight) return inFlight;

    // Reserve FIRST (review R3): the creating entry lands in the map BEFORE
    // the async body runs, so concurrent DISTINCT keys each count the others
    // — the cap holds across the async create window, not just between awaits.
    let settle!: (v: LiveContext) => void;
    let fail!: (e: unknown) => void;
    const created = new Promise<LiveContext>((res, rej) => { settle = res; fail = rej; });
    this.creating.set(key, created);
    // Every later caller for this key joins `created`, so the creation answers
    // to the lifecycle deadline as well (ticket c8c54edb): a Chromium call that
    // never settles fails the waiting callers by name and frees the next
    // caller to start a fresh creation. One that settles late is closed, never
    // installed over a context a later caller already opened.
    let abandoned = false;
    const creationDeadline = setTimeout(() => {
      abandoned = true;
      if (this.creating.get(key) === created) this.creating.delete(key);
      fail(LifecycleDeadlineError.held('Opening the browser context', this.lifecycleDeadlineMs));
    }, this.lifecycleDeadlineMs);
    created.finally(() => clearTimeout(creationDeadline)).catch(() => {});

    void (async () => {
      try {
        const others = this.reserved(key); // other in-flight creates
        this.evictIfFull(others);
        if (this.live.size + others >= this.cfg.contextsMax) {
          // Nothing left to evict and live + in-flight already fills the cap:
          // reject rather than overshoot (the idle reaper + LRU free slots
          // continuously; the caller retries).
          throw new Error(
            `browser service at capacity (${this.cfg.contextsMax} contexts) — retry shortly`,
          );
        }
        let browser: PlaywrightBrowser;
        let usingProxy = false;
        let proxyZone: string | undefined;
        let ignoreHTTPSErrors = Boolean(parseProxyUrl(process.env.BROWSER_PROXY_URL)?.ignoreHTTPSErrors);

        if (createOpts?.proxied) {
          const proxiedHandle = await this.ensureProxyBrowser();
          if (proxiedHandle) {
            browser = proxiedHandle.browser;
            usingProxy = true;
            proxyZone = proxiedHandle.cfg.zone;
            ignoreHTTPSErrors = proxiedHandle.cfg.ignoreHTTPSErrors;
          } else {
            browser = await this.ensureBrowser();
          }
        } else {
          browser = await this.ensureBrowser();
        }

        const stealth = this.stealthProfile();
        const stateFile = this.statePath(key);
        const opts: Record<string, unknown> = {
          viewport: { width: 1280, height: 900 },
          locale: 'en-US',
          userAgent: stealth.userAgent,
          ...(ignoreHTTPSErrors ? { ignoreHTTPSErrors: true } : {}),
        };
        const hadState = fs.existsSync(stateFile);
        if (hadState) opts.storageState = stateFile;
        const wireContext = async (context: PlaywrightContext): Promise<LiveContext> => {
          const live: LiveContext = {
            key,
            context,
            page: null,
            pages: [],
            activeIndex: -1,
            lastUsed: Date.now(),
            proxied: usingProxy,
            proxyZone,
            tabIds: new Map(),
            tabSeq: 0,
          };
          if (typeof context.addInitScript === 'function') {
            await context.addInitScript(stealth.initScript || STEALTH_INIT_SCRIPT).catch(() => {});
          }
          // Network-level SSRF guard on real Playwright contexts: stops
          // redirects/subresources from reaching AWS IMDS or internal hosts
          // (meetings run against loopback fixtures in tests, so skip meeting:*).
          if (typeof context.route === 'function' && !key.startsWith('meeting:')) {
            await context.route('**/*', async (route) => {
              const reqUrl = route.request().url();
              if (/^https?:\/\//i.test(reqUrl) && isBlockedBrowserUrl(reqUrl)) {
                await route.abort('blockedbyclient').catch(() => {});
                return;
              }
              await route.continue().catch(() => {});
            }).catch(() => {});
          }
          if (typeof context.on === 'function') {
            context.on('page', (popup: PlaywrightPage) => {
              this.registerPage(live, popup, true);
            });
          }
          if (abandoned) {
            // Settled after the deadline: installing it would replace the
            // context a later caller opened once this creation was given up.
            try { await context.close(); } catch { /* best-effort */ }
            throw LifecycleDeadlineError.held('Opening the browser context', this.lifecycleDeadlineMs);
          }
          this.live.set(key, live);
          return live;
        };
        try {
          const context = await browser.newContext(opts);
          settle(await wireContext(context));
          return;
        } catch (e) {
          // Only a STATE-LOAD failure justifies destroying the persisted file
          // (review R2): a transient newContext error (browser overloaded, IPC
          // hiccup) must NOT delete a good login. Unlink only when the error
          // names the storage state, then retry once with the key omitted.
          const msg = e instanceof Error ? e.message : String(e);
          if (hadState && /storage state/i.test(msg)) {
            try { fs.unlinkSync(stateFile); } catch { /* best-effort */ }
            const { storageState: _bad, ...freshOpts } = opts as { storageState?: string };
            const context = await browser.newContext(freshOpts);
            settle(await wireContext(context));
            return;
          }
          throw e;
        }
      } catch (e) {
        fail(e);
      } finally {
        // Identity-checked: a creation given up at its deadline can still be
        // running here after a later caller registered a fresh one.
        if (this.creating.get(key) === created) this.creating.delete(key);
      }
    })();

    return created;
  }

  /** Migrate an existing session context between direct egress and BrightData
   *  proxy while preserving persisted cookies/storageState and live /v1/stream
   *  CDP listeners. Returns null if proxy escalation could not activate.
   *  `carryTabId` (ticket c8c54edb) is the stable id of the page whose navigate
   *  triggered the migration: the fresh page inherits it, so the run that hit
   *  the bot wall keeps its pinned tab across the context swap instead of its
   *  next action failing with tab-not-found. */
  /** Per-context-key lifecycle lock (ticket c8c54edb, review P-2): whole-context
   *  swaps, profile imports and tab creation each run one at a time per key,
   *  and every other context/page operation waits for one in flight.
   *
   *  The lock is BOUNDED (conductor review of the same ticket). It used to be
   *  released only in a `finally`, so a guarded call that never settles — a
   *  tab creation whose Chromium call hangs — held the key until the service
   *  restarted, and with it every later operation for that user's context.
   *  Both halves now answer to `lifecycleDeadlineMs`: the wait for the
   *  operation ahead, and the guarded call itself. */
  private keyLocks = new Map<string, Promise<unknown>>();

  /** `LIFECYCLE_LOCK_DEADLINE_MS`; a field so tests can shorten it. */
  private lifecycleDeadlineMs = LIFECYCLE_LOCK_DEADLINE_MS;

  private async awaitKeyLock(key: string): Promise<void> {
    // Bounded by the holder's own deadline: a guarded call releases the key
    // when its deadline passes, so this wait ends within one deadline.
    const held = this.keyLocks.get(key);
    if (held) await held.catch(() => {});
  }

  private async runExclusive<T>(key: string, what: string, fn: (guard: LifecycleGuard) => Promise<T>): Promise<T> {
    const ms = this.lifecycleDeadlineMs;
    const prev = this.keyLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const chained = prev.then(() => gate);
    this.keyLocks.set(key, chained);
    const guard: LifecycleGuard = { abandoned: false };
    let waitTimer: NodeJS.Timeout | undefined;
    let callTimer: NodeJS.Timeout | undefined;
    try {
      // Waiting for the operation ahead is itself bounded: a caller never
      // waits longer than one deadline for its turn.
      await Promise.race([
        prev.catch(() => {}),
        new Promise<never>((_resolve, reject) => {
          waitTimer = setTimeout(() => reject(LifecycleDeadlineError.waiting(ms)), ms);
        }),
      ]);
      // The guarded call too. When the deadline passes the lock is released
      // (the `finally` below), this caller fails by name, and the call is told
      // it was abandoned so a late settle changes nothing.
      return await Promise.race([
        fn(guard),
        new Promise<never>((_resolve, reject) => {
          callTimer = setTimeout(() => {
            guard.abandoned = true;
            reject(LifecycleDeadlineError.held(what, ms));
          }, ms);
        }),
      ]);
    } finally {
      clearTimeout(waitTimer);
      clearTimeout(callTimer);
      release();
      if (this.keyLocks.get(key) === chained) this.keyLocks.delete(key);
    }
  }

  /** Replace the WHOLE context only while no tab is open in it (review P-1):
   *  importing a profile closes the shared context, which must never destroy
   *  another run's tab. Resolves false when tabs are open. */
  async replaceContextIfEmpty(key: string, replace: (guard: LifecycleGuard) => Promise<void>): Promise<boolean> {
    return this.runExclusive(key, 'Importing browser state', async (guard) => {
      const live = this.live.get(key);
      if (live) {
        this.pruneClosedPages(live);
        if (live.pages.length > 0) return false;
      }
      await replace(guard);
      return true;
    });
  }

  async switchContextProxy(
    key: string,
    wantProxied: boolean,
    carryTabId?: string,
  ): Promise<{ page: PlaywrightPage; proxied: boolean; zone?: string } | null> {
    // One whole-context swap at a time per context key: two runs hitting a bot
    // wall together used to interleave two swaps of the SAME shared context.
    return this.runExclusive(key, 'Switching the browser proxy', (guard) =>
      this.doSwitchContextProxy(key, wantProxied, carryTabId, guard));
  }

  private async doSwitchContextProxy(
    key: string,
    wantProxied: boolean,
    carryTabId: string | undefined,
    guard: LifecycleGuard,
  ): Promise<{ page: PlaywrightPage; proxied: boolean; zone?: string } | null> {
    if (wantProxied) {
      const handle = await this.ensureProxyBrowser();
      if (!handle) return null;
    }
    // Given up while the proxy browser was launching (the slow step): finishing
    // the swap now would close tabs a later operation opened after the lock was
    // released, so the swap stops here, BEFORE anything is closed.
    if (guard.abandoned) throw LifecycleDeadlineError.held('Switching the browser proxy', this.lifecycleDeadlineMs);
    const existing = this.live.get(key);
    if (existing && existing.proxied === wantProxied) {
      const own = carryTabId ? existing.pages.find((p) => existing.tabIds.get(p) === carryTabId) : undefined;
      const page = own ?? await this.pageForUnlocked(key);
      return { page, proxied: existing.proxied, zone: existing.proxyZone };
    }
    // The tab that was active before the swap stays the one unpinned callers
    // address afterwards.
    const activeId = existing ? existing.tabIds.get(existing.pages[existing.activeIndex] ?? existing.pages[0]) : undefined;
    // Every open tab of the shared context is about to be closed. Remember
    // each one's stable id: the context serves several runs at once and each
    // of THEIR pinned tabs must survive this swap too, not only the run that
    // hit the bot wall.
    const carried: string[] = [];
    if (existing) {
      this.pruneClosedPages(existing);
      for (const p of existing.pages) {
        const id = existing.tabIds.get(p);
        if (id && !carried.includes(id)) carried.push(id);
      }
      await this.persist(key);
      this.live.delete(key);
      for (const p of existing.pages) {
        try { await p.close(); } catch { /* best-effort */ }
      }
      try { await existing.context.close(); } catch { /* best-effort */ }
      if (existing.proxied && !wantProxied) {
        await this.maybeReapProxyBrowser();
      }
    }
    const next = await this.ensureContextUnlocked(key, { proxied: wantProxied });
    const page = await this.pageForUnlocked(key);
    // Given up while the fresh context or its first page was being opened: that
    // context stays (later operations may already be using it) but the swap
    // stops here — no tab is re-numbered and no extra page is opened under it.
    if (guard.abandoned) throw LifecycleDeadlineError.held('Switching the browser proxy', this.lifecycleDeadlineMs);
    // The fresh page the caller continues on takes the triggering run's id.
    const order = carryTabId ? [carryTabId, ...carried.filter((id) => id !== carryTabId)] : carried;
    if (order.length) {
      for (const [p, id] of next.tabIds) if (order.includes(id)) next.tabIds.delete(p);
      next.tabIds.set(page, order[0]);
      for (const id of order) {
        const n = Number(String(id).replace(/^t/, ''));
        if (Number.isFinite(n)) next.tabSeq = Math.max(next.tabSeq, n);
      }
      // Each OTHER run's tab is re-opened as a blank page under its own id, so
      // its next pinned action finds a live tab instead of tab-not-found (its
      // page content is gone — the context was replaced — but the run goes on).
      for (const id of order.slice(1)) {
        const extra = await next.context.newPage();
        this.registerPage(next, extra, false);
        next.tabIds.set(extra, id);
      }
      const activeIdx = activeId ? next.pages.findIndex((p) => next.tabIds.get(p) === activeId) : -1;
      if (activeIdx >= 0) next.activeIndex = activeIdx;
    }
    this.notifyPageChange(next);
    return { page, proxied: next.proxied, zone: next.proxyZone };
  }

  private notifyPageChange(live: LiveContext): void {
    const listeners = this.pageListeners.get(live.key);
    if (!listeners) return;
    for (const fn of listeners) {
      try { fn(); } catch { /* listener error must not disrupt page lifecycle */ }
    }
  }

  private pruneClosedPages(live: LiveContext): void {
    const before = live.pages.length;
    if (!before) return;
    const active = live.pages[live.activeIndex] ?? null;
    const isClosed = (p: PlaywrightPage) => typeof p.isClosed === 'function' && p.isClosed();
    for (const p of live.pages) if (isClosed(p)) live.tabIds.delete(p);
    live.pages = live.pages.filter((p) => !isClosed(p));
    if (!live.pages.length) {
      live.activeIndex = -1;
      live.page = null;
      return;
    }
    const idx = active ? live.pages.indexOf(active) : -1;
    live.activeIndex = idx >= 0 ? idx : live.pages.length - 1;
    live.page = live.pages[live.activeIndex] ?? null;
  }

  /** Ticket c8c54edb — the stable id of an open page (undefined for a page
   *  this context never registered). */
  tabIdFor(key: string, page: PlaywrightPage): string | undefined {
    return this.live.get(key)?.tabIds.get(page);
  }

  /** Ticket c8c54edb — resolve a tab by its stable id. Never creates a page
   *  and never moves the context's active tab: the caller's run keeps working
   *  in ITS tab while the user (or another run) works in theirs. */
  async pageById(key: string, tabId: string): Promise<PlaywrightPage | null> {
    const live = this.live.get(key);
    if (!live) return null;
    this.pruneClosedPages(live);
    return live.pages.find((p) => live.tabIds.get(p) === tabId) ?? null;
  }

  private registerPage(live: LiveContext, page: PlaywrightPage, activate: boolean): string {
    this.pruneClosedPages(live);
    let idx = live.pages.indexOf(page);
    let id = live.tabIds.get(page);
    if (!id) {
      id = `t${++live.tabSeq}`;
      live.tabIds.set(page, id);
    }
    if (idx < 0) {
      live.pages.push(page);
      idx = live.pages.length - 1;
      if (typeof page.on === 'function') {
        attachDialogAutoCapture(page);
        page.on('close', () => {
          const i = live.pages.indexOf(page);
          if (i >= 0) live.pages.splice(i, 1);
          live.tabIds.delete(page);
          live.activeIndex = live.pages.length ? Math.min(Math.max(0, live.activeIndex), live.pages.length - 1) : -1;
          live.page = live.activeIndex >= 0 ? live.pages[live.activeIndex] : null;
          void this.persist(live.key).catch(() => {});
          this.notifyPageChange(live);
        });
      }
    }
    if (activate || live.activeIndex < 0) {
      live.activeIndex = idx;
      live.page = page;
      this.notifyPageChange(live);
    }
    return id;
  }

  async pageFor(key: string): Promise<PlaywrightPage> {
    await this.awaitKeyLock(key);
    return this.pageForUnlocked(key);
  }

  private async pageForUnlocked(key: string): Promise<PlaywrightPage> {
    const live = await this.ensureContextUnlocked(key);
    this.pruneClosedPages(live);
    if (live.page) return live.page;
    const page = await live.context.newPage();
    this.registerPage(live, page, true);
    return page;
  }

  /** Subscribe to active-page changes (OAuth popups opening/closing, tab switches, proxy escalation). */
  onActivePageChange(key: string, fn: () => void): () => void {
    let set = this.pageListeners.get(key);
    if (!set) {
      set = new Set();
      this.pageListeners.set(key, set);
    }
    set.add(fn);
    return () => {
      const s = this.pageListeners.get(key);
      if (!s) return;
      s.delete(fn);
      if (s.size === 0) this.pageListeners.delete(key);
    };
  }

  /** List all open tabs in this session's context (including OAuth popups). */
  async tabsFor(key: string): Promise<BrowserTabInfo[]> {
    const live = this.live.get(key);
    if (!live) return [];
    this.pruneClosedPages(live);
    const out: BrowserTabInfo[] = [];
    for (let i = 0; i < live.pages.length; i++) {
      const p = live.pages[i];
      let title = '';
      try { title = (await p.title()) || ''; } catch { title = ''; }
      out.push({
        id: live.tabIds.get(p) || '',
        index: i,
        url: safeUrl(p),
        title: title.slice(0, 120),
        active: i === live.activeIndex,
      });
    }
    return out;
  }

  /** Ticket c8c54edb — resolve a tab by stable id (optionally making it the
   *  context's active tab). Returns null when the id is no longer open. */
  async switchTabById(key: string, tabId: string, activate = true): Promise<PlaywrightPage | null> {
    const live = this.live.get(key);
    const page = await this.pageById(key, tabId);
    if (!live || !page) return null;
    if (activate) {
      live.activeIndex = live.pages.indexOf(page);
      live.page = page;
      await page.bringToFront?.().catch(() => {});
      this.notifyPageChange(live);
    }
    live.lastUsed = Date.now();
    return page;
  }

  /** Close a tab by stable id. Returns false when the id is no longer open. */
  async closeTabById(key: string, tabId: string): Promise<boolean> {
    const live = this.live.get(key);
    const page = await this.pageById(key, tabId);
    if (!live || !page) return false;
    return this.closeTab(key, live.pages.indexOf(page));
  }

  async switchTab(key: string, tabIndex: number): Promise<PlaywrightPage | null> {
    const live = this.live.get(key);
    if (!live) return null;
    this.pruneClosedPages(live);
    if (!Number.isInteger(tabIndex) || tabIndex < 0 || tabIndex >= live.pages.length) return null;
    live.activeIndex = tabIndex;
    live.page = live.pages[tabIndex];
    live.lastUsed = Date.now();
    await live.page.bringToFront?.().catch(() => {});
    this.notifyPageChange(live);
    return live.page;
  }

  /** Open a fresh tab in the session's context (capped at 16 tabs). */
  async newTab(key: string, activate = true): Promise<{ page: PlaywrightPage; index: number; id: string }> {
    // Tab creation and id allocation run under the per-key lifecycle lock, so
    // a swap cannot interleave and hand out an id that is about to be carried.
    return this.runExclusive(key, 'Opening a tab', (guard) => this.newTabUnlocked(key, activate, guard));
  }

  private async newTabUnlocked(key: string, activate: boolean, guard: LifecycleGuard): Promise<{ page: PlaywrightPage; index: number; id: string }> {
    const live = await this.ensureContextUnlocked(key);
    this.pruneClosedPages(live);
    if (live.pages.length >= 16) {
      throw new Error('maximum open tabs (16) reached — close a tab first');
    }
    const page = await live.context.newPage();
    if (guard.abandoned) {
      // The caller was already told the deadline passed: a page that appears
      // afterwards belongs to no run, so it is closed instead of registered.
      try { await page.close(); } catch { /* best-effort */ }
      throw LifecycleDeadlineError.held('Opening a tab', this.lifecycleDeadlineMs);
    }
    const id = this.registerPage(live, page, activate);
    live.lastUsed = Date.now();
    const index = live.pages.indexOf(page);
    if (activate) await page.bringToFront?.().catch(() => {});
    return { page, index: index >= 0 ? index : live.pages.length - 1, id };
  }

  /** Resolve the page an action targets: a pinned tab id (ticket c8c54edb)
   *  wins and never moves the active tab; else an explicit index; else the
   *  context's active page. */
  async pageForTab(key: string, tabIndex?: number, tabId?: string): Promise<PlaywrightPage> {
    // A pinned action waits for an in-progress swap, then lands on the page
    // its id was carried to.
    await this.awaitKeyLock(key);
    if (typeof tabId === 'string' && tabId) {
      const page = await this.pageById(key, tabId);
      if (!page) throw new TabNotFoundError(tabId);
      return page;
    }
    if (typeof tabIndex === 'number' && Number.isInteger(tabIndex) && tabIndex >= 0) {
      const switched = await this.switchTab(key, tabIndex);
      if (!switched) throw new Error(`tab ${tabIndex} not found`);
      return switched;
    }
    return this.pageFor(key);
  }

  async closeTab(key: string, tabIndex: number): Promise<boolean> {
    const live = this.live.get(key);
    if (!live) return false;
    this.pruneClosedPages(live);
    if (!Number.isInteger(tabIndex) || tabIndex < 0 || tabIndex >= live.pages.length) return false;
    const target = live.pages[tabIndex];
    live.pages.splice(tabIndex, 1);
    live.tabIds.delete(target);
    live.activeIndex = live.pages.length ? Math.min(live.activeIndex, live.pages.length - 1) : -1;
    live.page = live.activeIndex >= 0 ? live.pages[live.activeIndex] : null;
    try { await target.close(); } catch { /* best-effort */ }
    await this.persist(key);
    this.notifyPageChange(live);
    return true;
  }

  /** Wipe a session's live context AND its persisted cookies/storageState file. */
  async resetProfile(key: string): Promise<void> {
    const live = this.live.get(key);
    if (live) {
      this.live.delete(key);
      for (const p of live.pages) {
        try { await p.close(); } catch { /* best-effort */ }
      }
      try { await live.context.close(); } catch { /* best-effort */ }
      if (live.proxied) await this.maybeReapProxyBrowser();
    }
    try { fs.unlinkSync(this.statePath(key)); } catch { /* absent is fine */ }
  }

  /** Persist cookies + localStorage so the NEXT context resumes this session. */
  async persist(key: string): Promise<void> {
    const live = this.live.get(key);
    if (!live) return;
    if (this.ephemeral.has(key)) return; // SUP-4: nothing of a meeting guest is kept
    try {
      fs.mkdirSync(this.cfg.dataDir, { recursive: true });
      await live.context.storageState({ path: this.statePath(key) });
    } catch { /* best-effort: state persists from the last successful save */ }
  }

  async closeContext(key: string): Promise<void> {
    await this.awaitKeyLock(key);
    await this.closeContextUnlocked(key);
  }

  async closeContextUnlocked(key: string, guard?: LifecycleGuard): Promise<void> {
    const live = this.live.get(key);
    if (!live) return;
    // Persist FIRST — persist() looks the context up in the live map, so the
    // entry must still exist when it runs. A failing save must not block
    // teardown (best-effort: state persists from the last successful save).
    try { await this.persist(key); } catch { /* best-effort */ }
    // A replace given up at its deadline while the state was being saved must
    // not finish the teardown afterwards: by then a later operation may have
    // opened a tab in this very context (ticket c8c54edb).
    if (guard?.abandoned) throw LifecycleDeadlineError.held('Importing browser state', this.lifecycleDeadlineMs);
    this.live.delete(key);
    for (const p of live.pages) {
      try { await p.close(); } catch { /* best-effort */ }
    }
    try { await live.context.close(); } catch { /* best-effort */ }
    if (live.proxied) await this.maybeReapProxyBrowser();
    if (this.ephemeral.delete(key)) {
      try { fs.unlinkSync(this.statePath(key)); } catch { /* never written */ }
    }
  }

  /** Idle reaper: close contexts untouched for idleMs. */
  startReaper(): void {
    if (this.reaper) return;
    this.reaper = setInterval(() => {
      const now = Date.now();
      for (const [key, live] of [...this.live.entries()]) {
        if (this.pinned.has(key)) continue; // SUP-4: a meeting can sit quiet for longer than idleMs
        if (now - live.lastUsed > this.cfg.idleMs) {
          void this.closeContext(key).catch(() => {});
        }
      }
    }, Math.min(this.cfg.idleMs, 60_000));
    this.reaper.unref?.();
  }

  async closeAll(): Promise<void> {
    if (this.reaper) { clearInterval(this.reaper); this.reaper = null; }
    for (const key of [...this.live.keys()]) {
      await this.closeContext(key).catch(() => {});
    }
    if (this.proxyBrowser) {
      await this.proxyBrowser.close().catch(() => {});
      this.proxyBrowser = null;
      this.resolvedProxy = null;
    }
    if (this.browser) {
      await this.browser.close().catch(() => {});
      this.browser = null;
    }
  }

  stats(): { contexts: number; proxyConfigured: boolean; proxyBrowserActive: boolean } {
    // Review M3: /health is UNAUTHENTICATED (it is the liveness probe) — it
    // reports the COUNT only. Session keys are ids; enumerating them to
    // anything on the network is a leak.
    return {
      contexts: this.live.size,
      proxyConfigured: this.hasProxyAvailable(),
      proxyBrowserActive: this.proxyBrowser !== null,
    };
  }

  /** Is a secret configured? (BS-1 D3, 2026-11-02.) With no secret every token
   *  check fails by construction, so the service can serve NOTHING — yet it
   *  used to answer /health 200 and look perfectly healthy to a deploy wave.
   *  The server renders this as an unhealthy /health instead. */
  configured(): boolean {
    return !!this.cfg.secret;
  }
}

// ── Action execution (the driver-agnostic browser vocabulary) ────────────────

export interface ActionRequest {
  sessionId: string;
  action: {
    name: string;
    url?: string;
    format?: 'text' | 'html' | 'snapshot';
    selector?: string;
    /** Snapshot element ref (e.g. "e12" or child-frame "f1_e4"). */
    ref?: string;
    /** Human-readable element hint fallback when ref/selector misses. */
    element?: string;
    text?: string;
    /** Clear existing text before typing (default true). */
    clear?: boolean;
    submit?: boolean;
    /** select_option parameters for native <select> and custom ARIA comboboxes. */
    value?: string;
    label?: string;
    index?: number;
    /** press_key parameters. */
    key?: string;
    modifiers?: string[];
    /** Ticket b887f84b — `upload`: the file to set on the page's file input
     *  (resolved by the backend; the service only receives bytes). */
    file?: { name: string; mimeType: string; dataBase64: string };
    /** wait duration in seconds (0.5–10). */
    seconds?: number;
    direction?: string;
    amount?: number;
    reasoning?: string;
    /** AGT-4 — action 'input': one user input event forwarded during an
     *  in-app takeover (coordinates are viewport CSS pixels). */
    input?: TakeoverInput;
    /** Screenshot encoding ('png' default for backward compatibility; 'jpeg' for fast live frames). */
    imageFormat?: 'png' | 'jpeg';
    /** JPEG quality 30..95 (default 72) when imageFormat === 'jpeg'. */
    quality?: number;
    /** Tab index for switch_tab / close_tab / per-tab action targeting. */
    tabIndex?: number;
    /** Ticket c8c54edb — stable tab id for per-tab action targeting (wins over
     *  tabIndex; the action never moves the context's active tab). */
    tabId?: string;
    /** Optional activate flag for new_tab (default true). */
    activate?: boolean;
    /** Optional newTab flag for navigate (the new tab follows `activate`). */
    newTab?: boolean;
    /** Serialized Playwright storageState JSON for cross-box profile sync (import_state). */
    stateJson?: string;
    /** Apply the state only while no tab is open in the context (ticket c8c54edb). */
    onlyWhenEmpty?: boolean;
    /** Optional explicit proxy override for navigate (true = force BrightData proxy, false = force direct). */
    useProxy?: boolean;
    /** Ticket 9a4ee7d5 — action 'pdf': raw HTML document to render instead of
     * navigating a url (an email's HTML body has no URL). Exactly one of
     * url | html. */
    html?: string;
    /** Action 'viewport': resize page viewport (e.g. mobile 390×780 or desktop 1280×900). */
    width?: number;
    height?: number;
  };
}

/**
 * AGT-4 — one input event from the user's in-app takeover of this session's
 * page. Never logged by this service: during a takeover the user may be typing
 * a password.
 */
export type TakeoverInput =
  | { type: 'click'; x: number; y: number; button?: 'left' | 'right' | 'middle'; clickCount?: number }
  | { type: 'move'; x: number; y: number }
  | { type: 'down'; x: number; y: number; button?: 'left' | 'right' | 'middle' }
  | { type: 'up'; x: number; y: number; button?: 'left' | 'right' | 'middle' }
  | { type: 'wheel'; x?: number; y?: number; dx: number; dy: number }
  | { type: 'key'; key: string }
  | { type: 'text'; text: string };

/** Keys a takeover may press: printable single characters, the named keys
 *  Playwright knows, and modifier chords like "Shift+Tab" / "Control+a". */
const TAKEOVER_NAMED_KEYS = new Set([
  'Enter', 'Tab', 'Backspace', 'Delete', 'Escape', 'Space', 'Home', 'End', 'PageUp', 'PageDown',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Insert',
  'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12',
]);
const TAKEOVER_MODIFIERS = new Set(['Shift', 'Control', 'Alt', 'Meta']);

export function validTakeoverKey(key: unknown): key is string {
  if (typeof key !== 'string' || !key || key.length > 40) return false;
  const parts = key.split('+');
  const last = parts.pop()!;
  if (!parts.every((p) => TAKEOVER_MODIFIERS.has(p))) return false;
  return TAKEOVER_NAMED_KEYS.has(last) || TAKEOVER_MODIFIERS.has(last) || [...last].length === 1;
}

const VIEWPORT = { width: 1280, height: 900 };
const inViewport = (x: unknown, y: unknown): boolean =>
  typeof x === 'number' && typeof y === 'number' && Number.isFinite(x) && Number.isFinite(y)
  && x >= 0 && y >= 0 && x <= VIEWPORT.width && y <= VIEWPORT.height;

/** Apply one takeover input to the page. Throws on a malformed event. */
export async function applyTakeoverInput(page: PlaywrightPage, input: TakeoverInput | undefined): Promise<void> {
  if (!input || typeof input !== 'object') throw new Error('invalid input: missing event');
  if (!page.mouse || !page.keyboard) throw new Error('invalid input: this browser cannot take input');
  const button = (b: unknown) => (b === 'right' || b === 'middle' ? b : 'left') as 'left' | 'right' | 'middle';
  switch (input.type) {
    case 'click': {
      if (!inViewport(input.x, input.y)) throw new Error('invalid input: click outside the page');
      const clickCount = input.clickCount === 2 || input.clickCount === 3 ? input.clickCount : 1;
      await page.mouse.click(input.x, input.y, { button: button(input.button), clickCount });
      return;
    }
    case 'move':
    case 'down':
    case 'up': {
      if (!inViewport(input.x, input.y)) throw new Error('invalid input: pointer outside the page');
      await page.mouse.move(input.x, input.y);
      if (input.type === 'down') await page.mouse.down({ button: button(input.button) });
      if (input.type === 'up') await page.mouse.up({ button: button(input.button) });
      return;
    }
    case 'wheel': {
      const dx = Math.max(-5000, Math.min(5000, Number(input.dx) || 0));
      const dy = Math.max(-5000, Math.min(5000, Number(input.dy) || 0));
      if (inViewport(input.x, input.y)) await page.mouse.move(input.x as number, input.y as number);
      await page.mouse.wheel(dx, dy);
      return;
    }
    case 'key': {
      if (!validTakeoverKey(input.key)) throw new Error('invalid input: unsupported key');
      await page.keyboard.press(input.key);
      return;
    }
    case 'text': {
      if (typeof input.text !== 'string' || !input.text || input.text.length > 2000) throw new Error('invalid input: text must be 1-2000 characters');
      await page.keyboard.insertText(input.text);
      return;
    }
    default:
      throw new Error('invalid input: unknown event type');
  }
}

export interface ActionResponse {
  /** import_state{onlyWhenEmpty} was not applied because tabs are open (ticket c8c54edb). */
  skipped?: boolean;
  ok: boolean;
  action: string;
  url?: string;
  content?: string;
  screenshotBase64?: string;
  /** Ticket 9a4ee7d5 — action 'pdf': the printed page as base64 PDF bytes
   * (the caller mints the file row; the bytes never appear in a log). */
  pdfBase64?: string;
  /** Raw PDF byte count for the pdf action (pre-base64). */
  pdfBytes?: number;
  /** Ticket 3676aa63 — action 'download': the fetched file's raw bytes as
   * base64 (the caller mints the file row; the bytes never appear in a log),
   * the byte count, the server-suggested file name and the MIME type (mime). */
  downloadBase64?: string;
  downloadBytes?: number;
  filename?: string;
  mime?: string;
  tabs?: BrowserTabInfo[];
  /** Ticket c8c54edb — the stable id of the tab this action was applied to
   *  (navigate / new_tab / switch_tab / close_tab). */
  tabId?: string;
  links?: Array<{ text: string; href: string }>;
  error?: string;
  truncated?: boolean;
  /** Machine-readable failure reason (BS-1 D1, 2026-11-02). Present iff
   *  `ok === false`; the HTTP status is derived from it, so a caller can
   *  branch on a stable code instead of pattern-matching prose. */
  errorCode?: ActionErrorCode;
  /** How navigate settled the page (BS-1 D2) — absent on non-navigate actions. */
  settle?: SettleResult;
  /** True when the session is currently routed through the BrightData escalation proxy. */
  proxyUsed?: boolean;
  /** True when this action triggered automatic escalation to the BrightData proxy. */
  proxyEscalated?: boolean;
  /** Machine-readable reason when proxy auto-escalation engaged (e.g. cloudflare-security-verification). */
  proxyReason?: string;
  /** BrightData zone name when routed via BrightData proxy (never contains secrets). */
  proxyZone?: string;
}

/**
 * Machine-readable failure codes (BS-1 D1, 2026-11-02).
 *
 * Before this existed, `send(res, out.ok || out.error ? 200 : 200, out)` sent
 * BOTH branches to 200 — a failed navigate, a click that hit nothing and a
 * too-large screenshot all came back HTTP 200 with the failure buried in the
 * body, so every upstream branch on status code read a dead session as
 * healthy. These codes are the stable vocabulary the status map keys on.
 */
export type ActionErrorCode =
  | 'invalid_request'        // 400 — the action payload itself is unusable
  | 'unsupported_action'     // 400 — action name not in the vocabulary
  | 'selector_not_found'     // 422 — the element never appeared
  | 'navigation_failed'      // 502 — the URL could not be loaded at all
  | 'timeout'                // 504 — the page/action exceeded its budget
  | 'screenshot_too_large'   // 413 — the payload would blow the API budget
  | 'pdf_too_large'          // 413 — the printed PDF would blow the API budget
  | 'upload_too_large'       // 413 — an uploaded file exceeds the 25MB cap (ticket b887f84b)
  | 'download_too_large'     // 413 — a downloaded file exceeds the 25MB cap (ticket 3676aa63)
  | 'download_failed'        // 502 — the file URL could not be fetched (ticket 3676aa63)
  | 'capacity'               // 503 — context cap reached, retry shortly
  | 'tab_not_found'          // 404 — the pinned tab id is no longer open
  | 'lifecycle_deadline_exceeded' // 504 — a context lifecycle operation, or the wait for one, overran its deadline and was given up
  | 'browser_error';         // 500 — anything else from the driver

/** Failure code → the HTTP status a caller (and a monitor) must see. */
export const STATUS_FOR_ERROR_CODE: Record<ActionErrorCode, number> = {
  invalid_request: 400,
  unsupported_action: 400,
  selector_not_found: 422,
  navigation_failed: 502,
  timeout: 504,
  screenshot_too_large: 413,
  pdf_too_large: 413,
  upload_too_large: 413,
  download_too_large: 413,
  download_failed: 502,
  capacity: 503,
  tab_not_found: 404,
  lifecycle_deadline_exceeded: 504,
  browser_error: 500,
};

/** The real status for one action outcome — the whole point of D1. */
export function statusForResponse(out: ActionResponse): number {
  if (out.ok) return 200;
  return STATUS_FOR_ERROR_CODE[out.errorCode ?? 'browser_error'] ?? 500;
}

/**
 * Map a driver error into the machine-readable vocabulary (BS-1 D1).
 * Playwright signals these classes in the MESSAGE, so classification is
 * message-shaped; anything unrecognised is `browser_error` (never a 200).
 */
export function classifyActionError(msg: string): ActionErrorCode {
  const m = String(msg ?? '');
  if (/at capacity|too many contexts/i.test(m)) return 'capacity';
  if (/timeout \d+ms exceeded|exceeded.*timeout|timed out/i.test(m)) {
    // A selector timeout means the element was never there; a page timeout is
    // the page's own budget. Both are honest failures, told apart for triage.
    return /waiting for (?:selector|locator)/i.test(m) ? 'selector_not_found' : 'timeout';
  }
  if (/no node found for selector|failed to find element|element (?:is )?not (?:visible|attached)|strict mode violation/i.test(m)) {
    return 'selector_not_found';
  }
  if (/net::ERR_|ERR_NAME_NOT_RESOLVED|ERR_CONNECTION_|ERR_SSL|ERR_CERT|navigating to|page\.goto/i.test(m)) {
    return 'navigation_failed';
  }
  return 'browser_error';
}

const MAX_CONTENT_CHARS = 8000;
const NAV_TIMEOUT_MS = 45_000;
const ACT_TIMEOUT_MS = 20_000;

// ── Render settle (BS-1 D2, 2026-11-02) ──────────────────────────────────────
/**
 * `navigate` used to resolve on `domcontentloaded`, which fires BEFORE a
 * client-side app has rendered: `get_content` then captured the empty shell and
 * reported success — exactly what the Facebook Ad Library returned.
 *
 * Navigating now settles the page before returning:
 *   1. `waitForLoadState('networkidle')` — the in-flight XHR/fetch that
 *      populates a JS app has finished; bounded and failure-tolerant.
 *   2. A DOM-stability poll — sample a cheap document signature until it stops
 *      changing (N consecutive equal samples). This is the documented fallback
 *      for pages whose network never goes idle (websocket, polling feed, ad
 *      SDK): `networkidle` alone times out on those and hands back the same
 *      shell we started with.
 *
 * Total budget is bounded (RENDER_SETTLE_MS) so a settle can never turn a
 * navigation into an unbounded wait. `BS_RENDER_SETTLE_DISABLED=1` restores the
 * pre-fix domcontentloaded-only behaviour wholesale.
 */
const RENDER_SETTLE_MS = Number(process.env.BS_RENDER_SETTLE_MS || 8_000);
const NETWORK_IDLE_TIMEOUT_MS = Number(process.env.BS_NETWORK_IDLE_TIMEOUT_MS || 6_000);
const SETTLE_POLL_INTERVAL_MS = 250;
const SETTLE_STABLE_SAMPLES = 2;
/** Kill switch (BS-1 D2): =1 restores domcontentloaded-only navigation. */
export const renderSettleDisabled = (): boolean => process.env.BS_RENDER_SETTLE_DISABLED === '1';

export interface SettleResult {
  /** Did any render evidence get observed (false = disabled, or no DOM at all)? */
  settled: boolean;
  /** How the settle concluded — surfaced on the navigate response for triage. */
  via: 'disabled' | 'networkidle' | 'dom-stable' | 'budget-exhausted';
  waitedMs: number;
}

/** Cheap, cheap-to-compare document signature: how much rendered text exists. */
const DOM_SIGNATURE_EXPR =
  `(() => { const b = document.body; if (!b) return '0';`
  + ` const t = b.innerText || ''; return String(t.length) + ':' + String(b.children.length); })()`;

// ── Settle after INTERACTION (BS-1 D2b, 2026-11-03) ──────────────────────────
/**
 * Resolving `navigate` on domcontentloaded was only HALF the D2 defect. A
 * `click` that triggers a client-side route change navigates the page exactly
 * like `goto` does — but nothing settled it, so the very next `get_content`
 * captured the same empty shell, this time while reporting `ok:true`.
 *
 * Measured in production 2026-11-03 (box A, session `ab-click-…`), the same
 * destination reached two ways:
 *
 *   navigate → https://quotes.toscrape.com/js/page/2/   read 3341 chars, 7 quotes
 *   navigate → …/js/ then click `li.next a`             read   45 chars, 0 quotes
 *   (…the same session re-read 2.5 s later)             read 3341 chars, 7 quotes
 *
 * so the content was always there — the read simply landed first. This is the
 * owner's Facebook Ad Library symptom surviving through the interaction door.
 *
 * `click` / `type` / `type+submit` therefore settle AFTER acting. Two guards
 * keep that honest and cheap:
 *
 *   1. PRE-CHECK — the settle budget is only spent when the page actually
 *      navigated. We record the URL before acting and settle only if it changed
 *      (or content went empty → something clearly replaced the document). A
 *      click that merely toggles state must not cost every caller 8 seconds.
 *   2. POST-POLL — after an observed navigation we give the new document a
 *      bounded window to appear before settling, because at click-return the
 *      document is often still empty. A url-only check would fire the settle
 *      against that empty document, leg 2 would bail on three empty signatures
 *      and we would be back to the shell.
 *
 * Detecting navigation with `page.url()` keeps the `PlaywrightPage` surface
 * unchanged, so a test fake needs no new method.
 */
export interface InteractionSettle {
  /** Did the page navigate as a result of the interaction? */
  navigated: boolean;
  /** The settle outcome when it navigated; absent when it did not. */
  settle?: SettleResult;
  /** Why it was skipped, for triage. */
  skipped?: 'disabled' | 'no-navigation';
}

/** Kill switch (BS-1 D2b): =1 restores interaction-without-settle (pre-fix). */
export const interactionSettleDisabled = (): boolean =>
  renderSettleDisabled() || process.env.BS_INTERACTION_SETTLE_DISABLED === '1';

/** Bound on waiting for a click-driven document to REPLACE the old one. Kept
 *  well under RENDER_SETTLE_MS so the two legs together stay inside budget. */
const NAV_SETTLE_WAIT_MS = Number(process.env.BS_INTERACTION_SETTLE_WAIT_MS || 3_000);
const INTERACTION_POLL_MS = 150;

/** Read the page URL without letting a hostile page throw. '' when unreadable. */
function safeUrl(page: PlaywrightPage): string {
  try { return page.url() || ''; } catch { return ''; }
}

/** Cheap "is there any rendered text?" probe. '' / '0:…' means empty document. */
async function domSignature(page: PlaywrightPage): Promise<string> {
  try {
    const raw = await page.evaluate<string>(DOM_SIGNATURE_EXPR);
    return raw == null ? '' : String(raw);
  } catch {
    return ''; // refused (cross-origin frame / torn-down page)
  }
}

/** Signature of a document with no rendered text — leg 2 bails on these. */
const isEmptySig = (sig: string): boolean => !sig || sig === '0' || sig === '0:0';

/**
 * Settle the page after an interaction that may have navigated it.
 * Never throws: a settle failure must not turn a successful click into an error.
 */
export async function settleAfterInteraction(
  page: PlaywrightPage,
  opts: { act: () => Promise<void>; urlBefore?: string; settleOnEmpty?: boolean },
): Promise<InteractionSettle> {
  const disabled = interactionSettleDisabled();
  const urlBefore = opts.urlBefore ?? safeUrl(page);

  await opts.act();
  if (disabled) return { navigated: false, skipped: 'disabled' };

  const urlAfter = safeUrl(page);
  const navigated = urlAfter !== urlBefore;

  // PRE-CHECK: a same-URL interaction (a toggle, a tab, a modal) must not pay
  // the settle budget. `settleOnEmpty` covers a document swap that keeps the
  // URL (in-page routing) and a same-URL reload.
  if (!navigated && !opts.settleOnEmpty) return { navigated: false, skipped: 'no-navigation' };

  // POST-POLL: at click-return the new document is frequently still empty.
  // Wait for it to appear (bounded) before handing over to the settle legs.
  const deadline = Date.now() + NAV_SETTLE_WAIT_MS;
  while (Date.now() < deadline && isEmptySig(await domSignature(page))) {
    await new Promise((r) => setTimeout(r, INTERACTION_POLL_MS));
  }

  return { navigated: true, settle: await settleAfterNavigate(page) };
}

/** Settle a freshly navigated page. Never throws — a settle failure must not
 *  turn a successful navigation into a failed one. */
export async function settleAfterNavigate(page: PlaywrightPage): Promise<SettleResult> {
  if (renderSettleDisabled()) return { settled: false, via: 'disabled', waitedMs: 0 };
  const started = Date.now();
  const deadline = started + RENDER_SETTLE_MS;

  // Leg 1 — network idle. Absent on a fake/older page object → skip to leg 2.
  let networkIdle = false;
  if (typeof page.waitForLoadState === 'function') {
    try {
      await page.waitForLoadState('networkidle', {
        timeout: Math.max(1, Math.min(NETWORK_IDLE_TIMEOUT_MS, deadline - Date.now())),
      });
      networkIdle = true;
    } catch { /* the page never idles (websocket/poller) — leg 2 decides */ }
  }

  // Leg 2 — DOM stability. Runs even after a successful networkidle, because an
  // idle network is not the same as a rendered frame (the app may still be on
  // its first layout). Stops as soon as the signature repeats.
  let last = '';
  let stable = 0;
  let sawDom = false;
  let empty = 0;
  while (Date.now() < deadline) {
    let sig = '';
    try {
      const raw = await page.evaluate<string>(DOM_SIGNATURE_EXPR);
      // Keep the raw value: String(null) is the TRUTHY "null", which would be
      // mistaken for real DOM evidence. Only a genuine signature counts.
      sig = raw == null ? '' : String(raw);
    } catch {
      sig = ''; // evaluation refused (cross-origin frame / torn-down page)
    }
    if (!sig || sig === '0' || sig === '0:0') {
      // No body / no rendered DOM yet. Three consecutive empties means there is
      // nothing to settle (about:blank, a PDF frame, a torn-down page) — bail
      // instead of burning the whole budget waiting for a DOM that is not
      // coming. `settled:false` tells the caller to treat content as unproven.
      empty += 1;
      if (empty >= 3) return { settled: false, via: 'dom-stable', waitedMs: Date.now() - started };
      await new Promise((r) => setTimeout(r, SETTLE_POLL_INTERVAL_MS));
      continue;
    }
    empty = 0;
    sawDom = true;
    if (sig === last) {
      stable += 1;
      if (stable >= SETTLE_STABLE_SAMPLES - 1) {
        return { settled: sawDom, via: networkIdle ? 'networkidle' : 'dom-stable', waitedMs: Date.now() - started };
      }
    } else {
      stable = 0;
      last = sig;
    }
    await new Promise((r) => setTimeout(r, SETTLE_POLL_INTERVAL_MS));
  }
  return {
    settled: sawDom,
    via: networkIdle ? 'networkidle' : 'budget-exhausted',
    waitedMs: Date.now() - started,
  };
}

const SNAPSHOT_MAX_CONTENT_CHARS = 12_000;

function clip(s: string, max = MAX_CONTENT_CHARS): { content: string; truncated: boolean } {
  if (s.length <= max) return { content: s, truncated: false };
  return { content: s.slice(0, max) + '\n…[truncated]', truncated: true };
}

/** Normalize human-friendly key names (e.g. "return", "esc", "cmd") into Playwright key strings. */
export function normalizeBrowserKey(key: string, modifiers?: string[]): string | null {
  const rawKey = String(key || '').trim();
  if (!rawKey) return null;
  const keyMap: Record<string, string> = {
    return: 'Enter',
    enter: 'Enter',
    esc: 'Escape',
    escape: 'Escape',
    tab: 'Tab',
    space: 'Space',
    ' ': 'Space',
    backspace: 'Backspace',
    delete: 'Delete',
    del: 'Delete',
    up: 'ArrowUp',
    arrowup: 'ArrowUp',
    down: 'ArrowDown',
    arrowdown: 'ArrowDown',
    left: 'ArrowLeft',
    arrowleft: 'ArrowLeft',
    right: 'ArrowRight',
    arrowright: 'ArrowRight',
    home: 'Home',
    end: 'End',
    pageup: 'PageUp',
    pagedown: 'PageDown',
  };
  const modMap: Record<string, string> = {
    cmd: 'Meta',
    command: 'Meta',
    meta: 'Meta',
    ctrl: 'Control',
    control: 'Control',
    alt: 'Alt',
    opt: 'Alt',
    option: 'Alt',
    shift: 'Shift',
  };
  const parts = rawKey.includes('+') ? rawKey.split('+') : [rawKey];
  const basePart = parts.pop()!;
  const mappedBase = keyMap[basePart.toLowerCase()] ?? basePart;
  const mods = [
    ...(Array.isArray(modifiers) ? modifiers : []),
    ...parts,
  ]
    .map((m) => modMap[String(m || '').trim().toLowerCase()] ?? String(m || '').trim())
    .filter(Boolean);
  const dedupedMods = [...new Set(mods)];
  const chord = dedupedMods.length ? `${dedupedMods.join('+')}+${mappedBase}` : mappedBase;
  return validTakeoverKey(chord) ? chord : null;
}

/**
 * SOTA Deep Interactive Snapshot script — walks Light DOM + open Shadow DOM +
 * same-origin iframes in TWO passes (Pass 1: form controls, buttons, dialogs,
 * options; Pass 2: links), stamping `data-digby-ref` attributes up to maxElems
 * and capturing rich ARIA/form metadata (values, checked, required, disabled,
 * invalid, expanded, <select> options, alerts, dialogs).
 */
export function buildInteractiveSnapshotScript(refPrefix: string, maxElems: number): string {
  const prefixLit = JSON.stringify(refPrefix);
  const maxLit = Math.max(10, Math.min(250, Math.floor(maxElems)));
  return `(function(prefix, maxElems) {
  const url = location.href || '';
  const title = document.title || '';
  const shortText = (s, max) => String(s || '').replace(/\\s+/g, ' ').trim().slice(0, max);
  const collectRoots = (root, out, seen, crossOrigin) => {
    if (!root || seen.has(root)) return;
    seen.add(root);
    out.push(root);
    let nodes = [];
    try { nodes = root.querySelectorAll('*'); } catch { return; }
    for (const el of nodes) {
      if (el.shadowRoot) collectRoots(el.shadowRoot, out, seen, crossOrigin);
      const tag = el.tagName ? el.tagName.toLowerCase() : '';
      if (tag === 'iframe' || tag === 'frame') {
        try {
          const doc = el.contentDocument || (el.contentWindow && el.contentWindow.document);
          if (doc && doc.documentElement) collectRoots(doc, out, seen, crossOrigin);
        } catch {
          const src = el.getAttribute('src') || '';
          const lbl = el.getAttribute('title') || el.getAttribute('name') || src.slice(0, 80);
          if (lbl) crossOrigin.push(lbl);
        }
      }
    }
  };
  const roots = [];
  const crossOriginFrames = [];
  collectRoots(document, roots, new Set(), crossOriginFrames);

  for (const r of roots) {
    try { r.querySelectorAll('[data-digby-ref]').forEach((el) => el.removeAttribute('data-digby-ref')); } catch {}
  }

  const isVisible = (el) => {
    if (!el || !el.getBoundingClientRect) return false;
    const win = (el.ownerDocument && el.ownerDocument.defaultView) || window;
    const style = win.getComputedStyle(el);
    if (!style || style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity || '1') === 0) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 1 && rect.height > 1;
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
    const ariaLabel = el.getAttribute('aria-label');
    if (ariaLabel) return shortText(ariaLabel, 90);
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const parts = labelledBy.split(/\\s+/).map((id) => {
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
    const wrapLabel = el.closest ? el.closest('label') : null;
    if (wrapLabel) {
      const txt = shortText(wrapLabel.innerText || wrapLabel.textContent, 90);
      if (txt) return txt;
    }
    return shortText(
      el.getAttribute('placeholder') ||
      el.innerText ||
      el.getAttribute('title') ||
      el.getAttribute('name') ||
      ((el.tagName && el.tagName.toLowerCase() === 'input' && (el.type === 'submit' || el.type === 'button')) ? el.value : ''),
      90
    );
  };

  const formSel = 'input, textarea, select, button, [role="button"], [role="textbox"], [role="combobox"], [role="listbox"], [role="option"], [role="checkbox"], [role="radio"], [role="switch"], [role="tab"], [role="menuitem"], [contenteditable="true"]';
  const linkSel = 'a[href], [role="link"]';
  const seenEl = new Set();
  const ordered = [];
  for (const sel of [formSel, linkSel]) {
    for (const r of roots) {
      let matches = [];
      try { matches = Array.from(r.querySelectorAll(sel)); } catch { continue; }
      for (const el of matches) {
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
    if (tag === 'input' && (type === 'checkbox' || type === 'radio')) {
      flags.push(el.checked ? 'checked' : 'unchecked');
    } else if (el.hasAttribute('aria-checked')) {
      flags.push(el.getAttribute('aria-checked') === 'true' ? 'checked' : 'unchecked');
    }
    if (el.required || el.getAttribute('aria-required') === 'true') flags.push('required');
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') flags.push('disabled');
    if (el.getAttribute('aria-invalid') === 'true') flags.push('invalid');
    const exp = el.getAttribute('aria-expanded');
    if (exp === 'true' || exp === 'false') flags.push(exp === 'true' ? 'expanded' : 'collapsed');
    const isPwd = tag === 'input' && type === 'password';
    let valHint = '';
    if (!isPwd) {
      if (tag === 'select') {
        const opts = Array.from(el.options || []).slice(0, 20).map((o) => {
          const t = shortText(o.text || o.label || o.value, 36);
          return (o.selected ? '*' : '') + t;
        });
        const extra = (el.options && el.options.length > 20) ? (' (+' + (el.options.length - 20) + ' more)') : '';
        if (opts.length) valHint = ' options=[' + opts.join(' | ') + ']' + extra;
      } else if ((tag === 'input' && !['checkbox', 'radio', 'submit', 'button', 'reset'].includes(type)) || tag === 'textarea') {
        if (el.value) valHint = ' value="' + shortText(el.value, 50) + '"';
      } else if (el.isContentEditable) {
        const cv = shortText(el.innerText || el.textContent, 50);
        if (cv) valHint = ' value="' + cv + '"';
      }
    }
    const idHint = el.id ? (' #' + el.id) : '';
    const hrefHint = (tag === 'a' && el.href && /^https?:/i.test(el.href)) ? (' -> ' + el.href.slice(0, 110)) : '';
    const flagHint = flags.length ? (' [' + flags.join(',') + ']') : '';
    elems.push('[' + ref + '] ' + role + (label ? (' "' + label + '"') : '') + idHint + flagHint + valHint + hrefHint);
  }

  const alerts = [];
  const dialogs = [];
  for (const r of roots) {
    try {
      r.querySelectorAll('[role="alert"], [aria-live="assertive"]').forEach((a) => {
        if (alerts.length < 6 && isVisible(a)) {
          const t = shortText(a.innerText || a.textContent, 160);
          if (t && !alerts.includes(t)) alerts.push(t);
        }
      });
      r.querySelectorAll('[role="dialog"], [aria-modal="true"], dialog[open]').forEach((d) => {
        if (dialogs.length < 4 && isVisible(d)) {
          const h = d.querySelector('h1, h2, h3, [role="heading"]');
          const t = shortText((h && h.innerText) || d.getAttribute('aria-label') || '', 100);
          if (t && !dialogs.includes(t)) dialogs.push(t);
        }
      });
    } catch {}
  }

  const links = [];
  const seenHref = new Set();
  for (const r of roots) {
    try {
      r.querySelectorAll('a[href]').forEach((a) => {
        if (links.length >= 50 || !isVisible(a)) return;
        const href = a.href || '';
        if (!/^https?:/i.test(href) || seenHref.has(href)) return;
        const text = shortText(a.innerText || a.getAttribute('aria-label') || a.title, 100);
        if (!text) return;
        seenHref.add(href);
        links.push({ text, href });
      });
    } catch {}
  }

  const bodyText = shortText((document.body && document.body.innerText) ? document.body.innerText : '', 6500);
  return JSON.stringify({
    __digbySnapshot: true,
    url,
    title,
    elems,
    alerts,
    dialogs,
    crossOriginFrames: crossOriginFrames.slice(0, 8),
    bodyText,
    links,
  });
})(${prefixLit}, ${maxLit});`;
}

interface ParsedFrameSnapshot {
  __digbySnapshot: true;
  url?: string;
  title?: string;
  elems: string[];
  alerts?: string[];
  dialogs?: string[];
  crossOriginFrames?: string[];
  bodyText?: string;
  links?: Array<{ text: string; href: string }>;
}

function parseSnapshotJson(raw: unknown): ParsedFrameSnapshot | null {
  if (typeof raw !== 'string' || !raw.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<ParsedFrameSnapshot>;
    if (!parsed || parsed.__digbySnapshot !== true || !Array.isArray(parsed.elems)) return null;
    return parsed as ParsedFrameSnapshot;
  } catch {
    return null;
  }
}

/** Capture a rich interactive DOM + Shadow DOM + multi-frame snapshot on real
 *  Playwright pages; returns null on minimal test fakes so callers fall back
 *  cleanly to htmlToText + extractLinks. */
async function captureInteractiveSnapshot(
  page: PlaywrightPage,
): Promise<{ content: string; truncated: boolean; links: Array<{ text: string; href: string }> } | null> {
  let mainSnap: ParsedFrameSnapshot | null = null;
  try {
    const raw = await page.evaluate<string>(buildInteractiveSnapshotScript('', 180));
    mainSnap = parseSnapshotJson(raw);
  } catch {
    return null;
  }
  if (!mainSnap) return null;

  const allElems = [...mainSnap.elems];
  const allAlerts = [...(mainSnap.alerts || [])];
  const allDialogs = [...(mainSnap.dialogs || [])];
  const allLinks = [...(mainSnap.links || [])];
  const frameTexts: string[] = [];

  // Playwright's page.frames() also accesses cross-origin child iframes!
  if (typeof page.frames === 'function') {
    const childFrames = page.frames().slice(1, 6);
    for (let i = 0; i < childFrames.length; i++) {
      const f = childFrames[i];
      const fUrl = (() => { try { return f.url() || ''; } catch { return ''; } })();
      if (!fUrl || fUrl === 'about:blank' || fUrl.startsWith('javascript:')) continue;
      try {
        const fRaw = await f.evaluate<string>(buildInteractiveSnapshotScript(`f${i + 1}_`, 50));
        const fSnap = parseSnapshotJson(fRaw);
        if (!fSnap) continue;
        if (fSnap.elems.length) {
          allElems.push(`--- Embedded frame f${i + 1} (${fUrl.slice(0, 100)}) ---`);
          allElems.push(...fSnap.elems);
        }
        if (fSnap.alerts?.length) allAlerts.push(...fSnap.alerts);
        if (fSnap.bodyText) frameTexts.push(`[Frame f${i + 1}]: ${fSnap.bodyText.slice(0, 1200)}`);
      } catch { /* detached/restricted frame — skip cleanly */ }
    }
  }

  const sections: string[] = [];
  if (mainSnap.title) sections.push(`Title: ${mainSnap.title}`);
  if (allDialogs.length) sections.push(`Active dialogs:\n${allDialogs.map((d) => `- ${d}`).join('\n')}`);
  if (allAlerts.length) sections.push(`Validation/alerts:\n${allAlerts.map((al) => `! ${al}`).join('\n')}`);
  if (allElems.length) sections.push(`Interactive elements:\n${allElems.join('\n')}`);
  if (mainSnap.crossOriginFrames?.length && typeof page.frames !== 'function') {
    sections.push(`Cross-origin iframes:\n${mainSnap.crossOriginFrames.map((f) => `- ${f}`).join('\n')}`);
  }
  const combinedBody = [mainSnap.bodyText || '', ...frameTexts].filter(Boolean).join('\n\n');
  if (combinedBody) sections.push(`Page text:\n${combinedBody}`);
  const c = clip(sections.join('\n\n'), SNAPSHOT_MAX_CONTENT_CHARS);
  return { content: c.content, truncated: c.truncated, links: allLinks.slice(0, 50) };
}

/** Resolve a target locator across main frame and child frames (Playwright's
 *  CSS locator automatically pierces open Shadow DOM). Returns null when the
 *  page is a minimal test fake without `.locator()`. */
async function resolveDeepLocator(
  page: PlaywrightPage,
  target: { ref?: string; selector?: string; element?: string; kind?: 'click' | 'input' | 'select' },
): Promise<{ locator: any; frame: any } | null> {
  if (typeof page.locator !== 'function') return null;
  const frames: any[] = typeof page.frames === 'function' ? page.frames() : [page];
  const ref = String(target.ref || '').trim();
  if (ref && /^(f\d+_)?e\d+$/.test(ref)) {
    const fMatch = /^f(\d+)_/.exec(ref);
    const orderedFrames = fMatch && frames[Number(fMatch[1])]
      ? [frames[Number(fMatch[1])], ...frames]
      : frames;
    const seen = new Set();
    for (const f of orderedFrames) {
      if (!f || seen.has(f) || typeof f.locator !== 'function') continue;
      seen.add(f);
      try {
        const loc = f.locator(`[data-digby-ref="${ref}"]`).first();
        if ((await loc.count()) > 0) return { locator: loc, frame: f };
      } catch { /* try next frame */ }
    }
  }
  const sel = String(target.selector || '').trim();
  if (sel) {
    for (const f of frames) {
      if (!f || typeof f.locator !== 'function') continue;
      try {
        const loc = f.locator(sel).first();
        if ((await loc.count()) > 0) return { locator: loc, frame: f };
      } catch { /* invalid CSS selector — fall through to text/label fallback */ }
    }
  }
  const hint = (sel || String(target.element || '')).trim();
  if (hint) {
    for (const f of frames) {
      if (!f) continue;
      const tryLoc = async (fn: () => any) => {
        try {
          const l = fn().first();
          if (l && (await l.count()) > 0) return l;
        } catch { /* continue */ }
        return null;
      };
      if (target.kind === 'input' || target.kind === 'select') {
        const byLabel = typeof f.getByLabel === 'function' ? await tryLoc(() => f.getByLabel(hint, { exact: false })) : null;
        if (byLabel) return { locator: byLabel, frame: f };
        const byPh = typeof f.getByPlaceholder === 'function' ? await tryLoc(() => f.getByPlaceholder(hint, { exact: false })) : null;
        if (byPh) return { locator: byPh, frame: f };
      } else {
        const byBtn = typeof f.getByRole === 'function' ? await tryLoc(() => f.getByRole('button', { name: hint, exact: false })) : null;
        if (byBtn) return { locator: byBtn, frame: f };
        const byLink = typeof f.getByRole === 'function' ? await tryLoc(() => f.getByRole('link', { name: hint, exact: false })) : null;
        if (byLink) return { locator: byLink, frame: f };
        const byText = typeof f.getByText === 'function' ? await tryLoc(() => f.getByText(hint, { exact: false })) : null;
        if (byText) return { locator: byText, frame: f };
      }
    }
  }
  return null;
}

/** Select an option in a native <select> or custom ARIA combobox/listbox. */
async function performSelectOption(
  page: PlaywrightPage,
  loc: any,
  frame: any,
  opts: { value?: string; label?: string; index?: number },
): Promise<{ ok: boolean; selected?: string; error?: string }> {
  const tag = String(await loc.evaluate((el: any) => (el.tagName || '').toLowerCase()).catch(() => ''));
  if (tag === 'select') {
    const res = await loc.evaluate(
      (el: any, args: { value?: string; label?: string; index?: number }) => {
        const options = Array.from(el.options || []) as any[];
        if (!options.length) return { ok: false, error: 'select element has no options' };
        let chosen: any = null;
        if (typeof args.index === 'number' && Number.isInteger(args.index) && args.index >= 0 && args.index < options.length) {
          chosen = options[args.index];
        }
        const wantVal = (args.value || '').trim();
        const wantLbl = (args.label || args.value || '').trim();
        const norm = (s: string) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
        if (!chosen && wantVal) {
          chosen = options.find((o) => o.value === wantVal) || options.find((o) => norm(o.value) === norm(wantVal));
        }
        if (!chosen && wantLbl) {
          chosen =
            options.find((o) => norm(o.text || o.label) === norm(wantLbl)) ||
            options.find((o) => norm(o.text || o.label).includes(norm(wantLbl)));
        }
        if (!chosen) {
          const sample = options.slice(0, 12).map((o) => (o.text || o.value || '').trim()).join(', ');
          return { ok: false, error: `option "${wantLbl || wantVal}" not found. Available: ${sample}` };
        }
        const SelectCtor = (globalThis as any).HTMLSelectElement;
        const desc = SelectCtor ? Object.getOwnPropertyDescriptor(SelectCtor.prototype, 'value') : undefined;
        if (desc && desc.set) desc.set.call(el, chosen.value);
        else el.value = chosen.value;
        chosen.selected = true;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        el.dispatchEvent(new Event('blur', { bubbles: true }));
        return { ok: true, selected: (chosen.text || chosen.value || '').trim() };
      },
      opts,
    );
    return res as { ok: boolean; selected?: string; error?: string };
  }

  // Custom ARIA combobox / dropdown trigger: click to open, then pick matching option.
  await loc.click({ timeout: ACT_TIMEOUT_MS });
  await new Promise((r) => setTimeout(r, 250));
  const needle = (opts.label || opts.value || '').trim();
  if (!needle) return { ok: false, error: 'select_option requires value, label, or index' };
  const targetFrame = frame || page;
  if (typeof targetFrame.getByRole === 'function') {
    for (const role of ['option', 'menuitem', 'radio']) {
      try {
        const optLoc = targetFrame.getByRole(role, { name: needle, exact: false }).first();
        if ((await optLoc.count()) > 0) {
          await optLoc.click({ timeout: ACT_TIMEOUT_MS });
          return { ok: true, selected: needle };
        }
      } catch { /* try next role */ }
    }
  }
  if (typeof targetFrame.getByText === 'function') {
    try {
      const txtLoc = targetFrame.getByText(needle, { exact: false }).first();
      if ((await txtLoc.count()) > 0) {
        await txtLoc.click({ timeout: ACT_TIMEOUT_MS });
        return { ok: true, selected: needle };
      }
    } catch { /* fall through */ }
  }
  return { ok: false, error: `Opened dropdown but could not find option "${needle}" — inspect snapshot and click the option ref.` };
}

/** Extract links from rendered HTML (kept compact for the model). */
export function extractLinks(html: string): Array<{ text: string; href: string }> {
  const out: Array<{ text: string; href: string }> = [];
  const re = /<a\b[^>]*href=["'](https?:\/\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) && out.length < 50) {
    const text = m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
    if (text) out.push({ text, href: m[1] });
  }
  return out;
}

function extractResponseStatus(resp: unknown): number | null {
  if (!resp || typeof resp !== 'object') return null;
  const st = (resp as { status?: unknown }).status;
  if (typeof st === 'function') {
    try {
      const code = (st as () => unknown)();
      return typeof code === 'number' ? code : null;
    } catch { return null; }
  }
  return typeof st === 'number' ? st : null;
}

async function inspectAndMaybeEscalate(
  mgr: BrowserContextManager,
  key: string,
  page: PlaywrightPage,
  targetUrl: string,
  navStatus: number | null,
): Promise<{
  escalated: boolean;
  page: PlaywrightPage;
  settle?: SettleResult;
  reason?: string;
  zone?: string;
}> {
  if (key.startsWith('meeting:') || !mgr.hasProxyAvailable()) {
    return { escalated: false, page };
  }
  if (mgr.isContextProxied(key).proxied) {
    return { escalated: false, page };
  }
  let title = '';
  let html = '';
  try { title = (await page.title()) || ''; } catch { title = ''; }
  try { html = (await page.content()) || ''; } catch { html = ''; }
  const currentUrl = safeUrl(page) || targetUrl;
  const check = detectBotBlock({ status: navStatus, url: currentUrl, title, html });
  if (!check.blocked) {
    return { escalated: false, page };
  }

  mgr.markHostBlocked(extractHostname(targetUrl));
  mgr.markHostBlocked(extractHostname(currentUrl));
  const switched = await mgr.switchContextProxy(key, true, mgr.tabIdFor(key, page));
  if (!switched || !switched.proxied) {
    return { escalated: false, page };
  }
  const retryUrl = targetUrl || currentUrl;
  console.log(
    `browser-service: auto-escalated ${extractHostname(retryUrl) || 'site'} to BrightData proxy (${check.reason || 'bot-block'}${switched.zone ? `, zone=${switched.zone}` : ''})`,
  );
  await switched.page.goto(retryUrl, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
  const settle = await settleAfterNavigate(switched.page);
  await mgr.persist(key);
  return {
    escalated: true,
    page: switched.page,
    settle,
    reason: check.reason,
    zone: switched.zone,
  };
}

/** Execute one browser action against a session's page. Pure-ish: all Playwright
 *  access goes through the manager so a fake module tests the full HTTP path. */
/** Ticket 3676aa63 — cap on a `download` action's fetched bytes. */
export const BROWSER_DOWNLOAD_MAX_BYTES = 25 * 1024 * 1024;
/** Ticket 3676aa63 — how many redirects a `download` follows (each hop
 *  SSRF-checked by downloadFor). */
export const BROWSER_DOWNLOAD_MAX_REDIRECTS = 5;

/**
 * Ticket 3676aa63 — the file name for a `download` action's fetched bytes:
 * the server's Content-Disposition wins (RFC 5987 `filename*` first, then
 * `filename=`), else the URL path's last segment, else 'download'. Path
 * separators and control characters are stripped — this is a label, never a
 * filesystem path.
 */
export function downloadFilenameFromDisposition(header: string): string {
  const h = String(header || '');
  if (!h) return '';
  const star = /filename\*\s*=\s*(?:UTF-8'')?([^;]+)/i.exec(h);
  const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(h);
  const raw = String(star?.[1] ?? plain?.[1] ?? '').trim();
  if (!raw) return '';
  try {
    return sanitizeDownloadFilename(decodeURIComponent(raw));
  } catch {
    return sanitizeDownloadFilename(raw);
  }
}

export function downloadFilenameFromUrl(url: string): string {
  try {
    const u = new URL(url);
    const last = u.pathname.split('/').filter(Boolean).pop() || '';
    let decoded = last;
    try { decoded = decodeURIComponent(last); } catch { /* keep raw */ }
    return sanitizeDownloadFilename(decoded);
  } catch {
    return '';
  }
}

function sanitizeDownloadFilename(name: string): string {
  return String(name || '')
    .replace(/[\\/\u0000-\u001f\u007f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

export async function executeAction(
  mgr: BrowserContextManager,
  req: ActionRequest,
): Promise<ActionResponse> {
  const key = req.sessionId;
  const a = req.action;
  const base: ActionResponse = { ok: false, action: a.name };
  const proxyMeta = (): Partial<ActionResponse> => {
    const st = mgr.isContextProxied(key);
    return st.proxied ? { proxyUsed: true, ...(st.zone ? { proxyZone: st.zone } : {}) } : { proxyUsed: false };
  };
  try {
    if (a.name === 'reset_profile') {
      await mgr.resetProfile(key);
      return { ...base, ok: true, tabs: [], proxyUsed: false };
    }
    if (a.name === 'export_state') {
      await mgr.persist(key);
      const stateFile = mgr.statePath(key);
      const raw = fs.existsSync(stateFile) ? fs.readFileSync(stateFile, 'utf8') : '';
      return { ...base, ok: true, content: raw };
    }
    if (a.name === 'import_state') {
      if (typeof a.stateJson !== 'string' || !a.stateJson || a.stateJson.length > 2_000_000) {
        return { ...base, error: 'import_state requires valid stateJson', errorCode: 'invalid_request' };
      }
      try {
        const parsed = JSON.parse(a.stateJson);
        if (!parsed || typeof parsed !== 'object') throw new Error('not object');
      } catch {
        return { ...base, error: 'import_state stateJson must be valid JSON object', errorCode: 'invalid_request' };
      }
      // Close any existing in-memory context first so the next ensureContext loads the imported state cleanly.
      const stateJson: string = a.stateJson;
      const writeState = () => {
        fs.mkdirSync(path.dirname(mgr.statePath(key)), { recursive: true });
        fs.writeFileSync(mgr.statePath(key), stateJson, 'utf8');
      };
      if (a.onlyWhenEmpty) {
        // ticket c8c54edb (review P-1): importing replaces the whole shared
        // context, so it is applied only while no tab is open in it.
        const applied = await mgr.replaceContextIfEmpty(key, (guard) => mgr.closeContextUnlocked(key, guard));
        if (!applied) return { ...base, ok: true, skipped: true, content: 'The browser is in use; its saved sign-in state was left as is.' };
        writeState();
        return { ...base, ok: true };
      }
      await mgr.closeContext(key);
      writeState();
      return { ...base, ok: true };
    }
    if (a.name === 'close') {
      await mgr.closeContext(key);
      return { ...base, ok: true };
    }
    if (a.name === 'tabs' || a.name === 'list_tabs') {
      const tabs = await mgr.tabsFor(key);
      const active = tabs.find((t) => t.active);
      const summary = tabs.length
        ? tabs.map((t) => `[${t.index}]${t.active ? '*' : ''} ${t.title || '(untitled)'} — ${t.url || 'about:blank'}`).join('\n')
        : 'No open tabs.';
      return { ...base, ok: true, url: active?.url, content: summary, tabs, ...proxyMeta() };
    }
    if (a.name === 'new_tab') {
      const activate = a.activate !== false;
      const created = await mgr.newTab(key, activate);
      if (a.url) {
        const nav = await executeAction(mgr, {
          sessionId: key,
          action: { name: 'navigate', url: a.url, tabId: created.id, ...(a.useProxy !== undefined ? { useProxy: a.useProxy } : {}) },
        });
        if (!nav.ok) return { ...base, error: nav.error, errorCode: nav.errorCode };
        const tabs = await mgr.tabsFor(key);
        return { ...base, ok: true, url: nav.url, tabs, tabId: created.id, ...proxyMeta() };
      }
      const tabs = await mgr.tabsFor(key);
      return { ...base, ok: true, url: safeUrl(created.page), tabs, tabId: created.id, ...proxyMeta() };
    }
    if (a.name === 'switch_tab') {
      // c8c54edb: a stable tabId wins over the index; `activate: false` lets a
      // run move between ITS tabs without pulling the user's view away.
      const switched = typeof a.tabId === 'string' && a.tabId
        ? await mgr.switchTabById(key, a.tabId, a.activate !== false)
        : await mgr.switchTab(key, Number(a.tabIndex));
      if (!switched) return { ...base, error: 'tab not found', errorCode: 'invalid_request' };
      const tabs = await mgr.tabsFor(key);
      const snap = await captureInteractiveSnapshot(switched).catch(() => null);
      return { ...base, ok: true, url: safeUrl(switched), ...(snap ? { content: snap.content, truncated: snap.truncated, links: snap.links } : {}), tabs, tabId: mgr.tabIdFor(key, switched), ...proxyMeta() };
    }
    if (a.name === 'close_tab') {
      let closed: boolean;
      if (typeof a.tabId === 'string' && a.tabId) {
        closed = await mgr.closeTabById(key, a.tabId);
      } else {
        const tabsBefore = await mgr.tabsFor(key);
        const activeBefore = tabsBefore.find((t) => t.active);
        const idx = typeof a.tabIndex === 'number' ? Number(a.tabIndex) : (activeBefore ? activeBefore.index : 0);
        closed = await mgr.closeTab(key, idx);
      }
      if (!closed) return { ...base, error: 'tab not found', errorCode: 'invalid_request' };
      const tabs = await mgr.tabsFor(key);
      const active = tabs.find((t) => t.active);
      return { ...base, ok: true, url: active?.url, tabs, ...proxyMeta() };
    }

    if (a.name === 'navigate') {
      if (!a.url || !/^https?:\/\//i.test(a.url)) {
        return { ...base, error: 'navigate requires an http(s) url', errorCode: 'invalid_request' };
      }
      const blocked = await mgr.checkBlockedUrlAsync(a.url);
      if (blocked) {
        return { ...base, error: `blocked url: ${blocked}`, errorCode: 'invalid_request' };
      }

      // c8c54edb: the tab this navigate targets — a pinned id, a new tab, an
      // explicit index, or (legacy callers) the context's active page.
      let navTabId = typeof a.tabId === 'string' && a.tabId ? a.tabId : undefined;
      if (a.newTab === true) {
        navTabId = (await mgr.newTab(key, a.activate !== false)).id;
      } else if (navTabId) {
        await mgr.pageForTab(key, undefined, navTabId);
      } else if (typeof a.tabIndex === 'number') {
        await mgr.pageForTab(key, a.tabIndex);
      }

      const host = extractHostname(a.url);
      let proxyEscalated = false;
      let proxyReason: string | undefined;

      // Explicit proxy switch or cached blocked host → route via BrightData upfront
      if (a.useProxy === false && mgr.isContextProxied(key).proxied) {
        await mgr.switchContextProxy(key, false, navTabId);
      } else if (
        a.useProxy !== false
        && !mgr.isContextProxied(key).proxied
        && mgr.hasProxyAvailable()
        && (a.useProxy === true || mgr.isHostBlocked(host))
      ) {
        const pre = await mgr.switchContextProxy(key, true, navTabId);
        if (pre?.proxied) {
          proxyEscalated = true;
          proxyReason = a.useProxy === true ? 'explicit' : 'cached-blocked-host';
        }
      }

      let activePage = await mgr.pageForTab(key, undefined, navTabId);
      let navResp: unknown = null;
      try {
        navResp = await activePage.goto(a.url, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
      } catch (navErr: unknown) {
        const errMsg = navErr instanceof Error ? navErr.message : String(navErr);
        // If direct egress hit a WAF transport drop (HTTP/2 reset / connection reset), escalate once.
        if (
          a.useProxy !== false
          && !mgr.isContextProxied(key).proxied
          && mgr.hasProxyAvailable()
          && isRetriableBlockedNavError(errMsg)
        ) {
          mgr.markHostBlocked(host);
          const switched = await mgr.switchContextProxy(key, true, mgr.tabIdFor(key, activePage));
          if (switched?.proxied) {
            activePage = switched.page;
            proxyEscalated = true;
            proxyReason = 'network-reset';
            console.log(`browser-service: auto-escalated ${host || 'site'} to BrightData proxy after direct network reset`);
            navResp = await activePage.goto(a.url, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
          } else {
            throw navErr;
          }
        } else {
          throw navErr;
        }
      }

      // BS-1 D2: domcontentloaded fires BEFORE a client-side app renders, so
      // reading the page right after it returns the empty shell. Settle first
      // (network-idle + DOM-stability, both bounded), then check for bot blocks.
      let settle = await settleAfterNavigate(activePage);
      await mgr.persist(key);

      if (a.useProxy !== false && !mgr.isContextProxied(key).proxied) {
        const esc = await inspectAndMaybeEscalate(mgr, key, activePage, a.url, extractResponseStatus(navResp));
        if (esc.escalated) {
          activePage = esc.page;
          if (esc.settle) settle = esc.settle;
          proxyEscalated = true;
          proxyReason = esc.reason;
        }
      }

      const tabs = await mgr.tabsFor(key);
      return {
        ...base,
        ok: true,
        url: activePage.url(),
        settle,
        tabs,
        tabId: mgr.tabIdFor(key, activePage),
        ...proxyMeta(),
        ...(proxyEscalated ? { proxyEscalated: true, ...(proxyReason ? { proxyReason } : {}) } : {}),
      };
    }

    if (a.name === 'download') {
      // Ticket 3676aa63 — save a file straight from its URL using THIS
      // session's own cookie jar (context.request), never page JavaScript.
      // On Chase's Statements & Documents page the Download button throws and
      // blanks the page, and the doc URL with download=true fails the same
      // way — while the docKey URL itself answers an authenticated GET.
      if (!a.url || !/^https?:\/\//i.test(a.url)) {
        return { ...base, error: 'download requires an http(s) url', errorCode: 'invalid_request' };
      }
      const blocked = await mgr.checkBlockedUrlAsync(a.url);
      if (blocked) {
        return { ...base, error: `blocked url: ${blocked}`, errorCode: 'invalid_request' };
      }
      const got = await mgr.downloadFor(key, a.url);
      if (!got.ok) {
        // downloadFor classifies every failure (download_failed / download_too_large / timeout / browser_error).
        return { ...base, error: got.error, errorCode: got.errorCode ?? 'browser_error' };
      }
      return {
        ...base,
        ok: true,
        url: a.url,
        downloadBase64: got.buffer.toString('base64'),
        downloadBytes: got.buffer.length,
        filename: got.filename,
        mime: got.contentType,
        ...proxyMeta(),
      };
    }

    if (a.name === 'pdf') {
      // Ticket 9a4ee7d5 — print the page to PDF. Exactly one source: a url
      // (routed through the full navigate semantics — SSRF guard, BrightData
      // auto-escalation, settle — by dispatching a navigate first) or a raw
      // HTML document (an email body). Rendered in the SESSION'S OWN context,
      // so pages the session is signed into capture signed-in; the context
      // persists after, like navigate.
      if (a.url && a.html) {
        return { ...base, error: 'pdf takes either url or html, not both', errorCode: 'invalid_request' };
      }
      if (!a.url && !a.html) {
        return { ...base, error: 'pdf requires a url (http(s)) or an html string', errorCode: 'invalid_request' };
      }
      if (a.url && !/^https?:\/\//i.test(a.url)) {
        return { ...base, error: 'pdf requires an http(s) url', errorCode: 'invalid_request' };
      }
      if (a.html !== undefined && (typeof a.html !== 'string' || !a.html.trim())) {
        return { ...base, error: 'pdf html must be a non-empty string', errorCode: 'invalid_request' };
      }
      if (typeof a.html === 'string' && a.html.length > 5_000_000) {
        return { ...base, error: 'pdf html too large (max 5,000,000 characters)', errorCode: 'invalid_request' };
      }
      if (a.url) {
        // Reuse navigate wholesale (its guard + escalation + settle + persist)
        // — a capture IS a navigation followed by a print.
        const nav = await executeAction(mgr, {
          sessionId: key,
          action: {
            name: 'navigate',
            url: a.url,
            ...(a.useProxy !== undefined ? { useProxy: a.useProxy } : {}),
            // c8c54edb: a pinned run's capture is taken in ITS tab, never in
            // whichever page is active in the shared context.
            ...(a.tabId ? { tabId: a.tabId } : {}),
            ...(typeof a.tabIndex === 'number' ? { tabIndex: a.tabIndex } : {}),
          },
        });
        if (!nav.ok) {
          return { ...base, error: nav.error, errorCode: nav.errorCode };
        }
      }
      const page = a.tabId || typeof a.tabIndex === 'number'
        ? await mgr.pageForTab(key, a.tabIndex, a.tabId)
        : await mgr.pageFor(key);
      if (a.html) {
        if (typeof page.setContent !== 'function') {
          return { ...base, error: 'pdf html is not supported by this page driver', errorCode: 'browser_error' };
        }
        // Review hardening (council + adversarial review class): setContent
        // alone keeps the page on whatever origin the user's tab last sat on
        // — a hostile email body's scripts would run WITH that origin's
        // cookies. Route through about:blank first so the injected document
        // lands on an opaque origin with no cookie/localStorage access.
        await page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
        await page.setContent(a.html, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
        await settleAfterNavigate(page);
      }
      if (typeof page.pdf !== 'function') {
        return { ...base, error: 'pdf printing is not supported by this page driver', errorCode: 'browser_error' };
      }
      const buf = await page.pdf({ printBackground: true });
      if (!buf || !buf.length) {
        return { ...base, error: 'pdf printing returned no bytes', errorCode: 'browser_error' };
      }
      // Same class of cap as screenshot_too_large: a page printing to a huge
      // PDF would otherwise answer with a multi-MB JSON body while text clips.
      const b64 = buf.toString('base64');
      if (buf.length > 10 * 1024 * 1024) {
        return { ...base, ok: false, error: 'pdf too large (>10MB) — the page prints to more than the capture budget; capture a narrower page', errorCode: 'pdf_too_large' };
      }
      // Clipped page text so the caller can file it as the row's textContent.
      const c = clip(htmlToText(await page.content()));
      const tabs = await mgr.tabsFor(key);
      return {
        ...base,
        ok: true,
        url: page.url(),
        pdfBase64: b64,
        pdfBytes: buf.length,
        mime: 'application/pdf',
        content: c.content,
        truncated: c.truncated,
        tabs,
        ...proxyMeta(),
      };
    }

    // c8c54edb: a pinned action reads back the page it was applied to. Only
    // legacy (un-pinned) callers follow a popup the click opened.
    const pinned = typeof a.tabId === 'string' && a.tabId.length > 0;
    const page = await mgr.pageForTab(key, a.tabIndex, a.tabId);
    switch (a.name) {
      case 'viewport': {
        const rawW = Number(a.width);
        const rawH = Number(a.height);
        const width = Number.isFinite(rawW) ? Math.max(320, Math.min(1920, Math.round(rawW))) : 1280;
        const height = Number.isFinite(rawH) ? Math.max(480, Math.min(1200, Math.round(rawH))) : 900;
        if (typeof page.setViewportSize === 'function') {
          await page.setViewportSize({ width, height });
        }
        const tabs = await mgr.tabsFor(key);
        return { ...base, ok: true, url: page.url(), tabs, ...proxyMeta() };
      }
      case 'back': {
        if (typeof page.goBack === 'function') {
          await page.goBack({ waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS }).catch(() => {});
          await settleAfterNavigate(page);
          await mgr.persist(key);
        }
        const tabs = await mgr.tabsFor(key);
        return { ...base, ok: true, url: page.url(), tabs, ...proxyMeta() };
      }
      case 'forward': {
        if (typeof page.goForward === 'function') {
          await page.goForward({ waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS }).catch(() => {});
          await settleAfterNavigate(page);
          await mgr.persist(key);
        }
        const tabs = await mgr.tabsFor(key);
        return { ...base, ok: true, url: page.url(), tabs, ...proxyMeta() };
      }
      case 'reload': {
        let activePage = page;
        let proxyEscalated = false;
        let proxyReason: string | undefined;
        let navResp: unknown = null;
        if (typeof page.reload === 'function') {
          navResp = await page.reload({ waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS }).catch(() => null);
          await settleAfterNavigate(page);
          await mgr.persist(key);
          const curUrl = safeUrl(page);
          if (curUrl && /^https?:\/\//i.test(curUrl)) {
            const esc = await inspectAndMaybeEscalate(mgr, key, page, curUrl, extractResponseStatus(navResp));
            if (esc.escalated) {
              activePage = esc.page;
              proxyEscalated = true;
              proxyReason = esc.reason;
            }
          }
        }
        const tabs = await mgr.tabsFor(key);
        return {
          ...base,
          ok: true,
          url: activePage.url(),
          tabs,
          ...proxyMeta(),
          ...(proxyEscalated ? { proxyEscalated: true, ...(proxyReason ? { proxyReason } : {}) } : {}),
        };
      }
      case 'get_content':
      case 'extract': {
        if (a.format === 'html') {
          const html = await page.content();
          const c = clip(html);
          return { ...base, ok: true, url: page.url(), ...c, ...proxyMeta() };
        }
        if (a.name === 'get_content' && a.format === 'snapshot') {
          const snap = await captureInteractiveSnapshot(page);
          if (snap) {
            const tabs = await mgr.tabsFor(key);
            return { ...base, ok: true, url: page.url(), ...snap, tabs, ...proxyMeta() };
          }
        }
        const html = await page.content();
        const text = htmlToText(html);
        const c = clip(text);
        return { ...base, ok: true, url: page.url(), ...c, links: extractLinks(html), ...proxyMeta() };
      }
      case 'click': {
        if (!a.selector && !a.ref && !a.element) return { ...base, error: 'click requires a selector or ref', errorCode: 'invalid_request' };
        // BS-1 D2b: a click that routes the app must settle before the caller
        // reads — otherwise get_content returns the empty shell with ok:true.
        const resolved = await resolveDeepLocator(page, { ref: a.ref, selector: a.selector, element: a.element, kind: 'click' });
        const inter = await settleAfterInteraction(page, {
          act: async () => {
            if (resolved) {
              await resolved.locator.click({ timeout: ACT_TIMEOUT_MS });
            } else if (a.selector) {
              await page.click(a.selector as string, { timeout: ACT_TIMEOUT_MS });
            } else {
              throw new Error(`element not found for ${a.ref || a.element || 'click'}`);
            }
          },
        });
        await mgr.persist(key);
        // A click may have opened an OAuth popup — read the active page now.
        let activeNow = pinned ? page : await mgr.pageFor(key);
        let settle = inter.settle;
        let proxyEscalated = false;
        let proxyReason: string | undefined;
        if (inter.navigated) {
          const curUrl = safeUrl(activeNow);
          if (curUrl && /^https?:\/\//i.test(curUrl)) {
            const esc = await inspectAndMaybeEscalate(mgr, key, activeNow, curUrl, null);
            if (esc.escalated) {
              activeNow = esc.page;
              if (esc.settle) settle = esc.settle;
              proxyEscalated = true;
              proxyReason = esc.reason;
            }
          }
        }
        const tabs = await mgr.tabsFor(key);
        const snap = resolved ? await captureInteractiveSnapshot(activeNow).catch(() => null) : null;
        return {
          ...base,
          ok: true,
          url: activeNow.url(),
          ...(snap ? { content: snap.content, truncated: snap.truncated, links: snap.links } : {}),
          tabs,
          ...(settle ? { settle } : {}),
          ...proxyMeta(),
          ...(proxyEscalated ? { proxyEscalated: true, ...(proxyReason ? { proxyReason } : {}) } : {}),
        };
      }
      case 'type': {
        if ((!a.selector && !a.ref && !a.element) || a.text == null) return { ...base, error: 'type requires selector/ref + text', errorCode: 'invalid_request' };
        const resolved = await resolveDeepLocator(page, { ref: a.ref, selector: a.selector, element: a.element, kind: 'input' });
        // `submit` may navigate (a search form); a plain fill may not. The
        // pre-check inside settleAfterInteraction decides, so `type` without
        // submit pays nothing unless the page actually moved.
        const inter = await settleAfterInteraction(page, {
          act: async () => {
            if (resolved) {
              const tag = String(await resolved.locator.evaluate((el: any) => (el.tagName || '').toLowerCase()).catch(() => ''));
              if (tag === 'select') {
                const sr = await performSelectOption(page, resolved.locator, resolved.frame, { label: String(a.text), value: String(a.text) });
                if (!sr.ok) throw new Error(sr.error || 'select failed');
                return;
              }
              if (a.clear === false && typeof resolved.locator.pressSequentially === 'function') {
                await resolved.locator.click({ timeout: ACT_TIMEOUT_MS });
                await resolved.locator.pressSequentially(String(a.text), { timeout: ACT_TIMEOUT_MS });
              } else {
                await resolved.locator.fill(String(a.text), { timeout: ACT_TIMEOUT_MS });
              }
              if (a.submit) {
                await resolved.locator.press('Enter', { timeout: ACT_TIMEOUT_MS });
              } else {
                await resolved.locator.evaluate((el: any) => {
                  try { el.dispatchEvent(new Event('change', { bubbles: true })); } catch {}
                }).catch(() => {});
              }
            } else if (a.selector) {
              await page.fill(a.selector as string, a.text as string, { timeout: ACT_TIMEOUT_MS });
              if (a.submit) await page.press(a.selector as string, 'Enter', { timeout: ACT_TIMEOUT_MS });
            } else {
              throw new Error(`input element not found for ${a.ref || a.element || 'type'}`);
            }
          },
        });
        await mgr.persist(key);
        const snap = resolved ? await captureInteractiveSnapshot(page).catch(() => null) : null;
        return {
          ...base,
          ok: true,
          url: page.url(),
          ...(snap ? { content: snap.content, truncated: snap.truncated, links: snap.links } : {}),
          ...(inter.settle ? { settle: inter.settle } : {}),
        };
      }
      case 'select_option': {
        if (!a.selector && !a.ref && !a.element) {
          return { ...base, error: 'select_option requires a ref or selector', errorCode: 'invalid_request' };
        }
        if (a.value == null && a.label == null && typeof a.index !== 'number') {
          return { ...base, error: 'select_option requires value, label, or index', errorCode: 'invalid_request' };
        }
        const resolved = await resolveDeepLocator(page, { ref: a.ref, selector: a.selector, element: a.element, kind: 'select' });
        if (!resolved) {
          if (a.selector && typeof page.selectOption === 'function') {
            await page.selectOption(
              a.selector,
              a.label != null ? { label: a.label } : a.value != null ? { value: a.value } : { index: a.index },
              { timeout: ACT_TIMEOUT_MS },
            );
            await mgr.persist(key);
            return { ...base, ok: true, url: page.url(), ...proxyMeta() };
          }
          return { ...base, error: `select element not found for ${a.ref || a.selector || a.element}`, errorCode: 'selector_not_found' };
        }
        const sr = await performSelectOption(page, resolved.locator, resolved.frame, {
          value: a.value,
          label: a.label,
          index: a.index,
        });
        if (!sr.ok) {
          return { ...base, error: sr.error || 'select_option failed', errorCode: 'selector_not_found' };
        }
        await mgr.persist(key);
        const snap = await captureInteractiveSnapshot(page).catch(() => null);
        const tabs = await mgr.tabsFor(key);
        return {
          ...base,
          ok: true,
          url: page.url(),
          content: snap ? `Selected: ${sr.selected || a.label || a.value}\n\n${snap.content}` : `Selected: ${sr.selected || a.label || a.value}`,
          ...(snap ? { truncated: snap.truncated, links: snap.links } : {}),
          tabs,
          ...proxyMeta(),
        };
      }
      case 'upload': {
        // Ticket b887f84b: set a page's <input type="file"> from bytes the
        // backend resolved. Targets the FIRST file input when no ref/selector
        // is given; a hidden input is fine (setInputFiles needs no visibility).
        const file = a.file;
        if (!file || typeof file.dataBase64 !== 'string' || !file.dataBase64) {
          return { ...base, error: 'upload requires file {name, mimeType, dataBase64}', errorCode: 'invalid_request' };
        }
        // Judge the DECODED size before allocating it (base64 length bounds it).
        if (file.dataBase64.length > Math.ceil(BROWSER_UPLOAD_MAX_BYTES / 3) * 4) {
          return { ...base, error: 'upload file exceeds the 25MB cap', errorCode: 'upload_too_large' };
        }
        const bytes = Buffer.from(file.dataBase64, 'base64');
        if (bytes.length === 0) return { ...base, error: 'upload file is empty', errorCode: 'invalid_request' };
        if (bytes.length > BROWSER_UPLOAD_MAX_BYTES) return { ...base, error: 'upload file exceeds the 25MB cap', errorCode: 'upload_too_large' };
        const resolved = (a.ref || a.selector || a.element)
          ? await resolveDeepLocator(page, { ref: a.ref, selector: a.selector, element: a.element, kind: 'input' })
          : null;
        const payload = { name: String(file.name || 'upload.bin').slice(0, 180), mimeType: String(file.mimeType || 'application/octet-stream'), buffer: bytes };
        if (resolved) {
          if (typeof resolved.locator.setInputFiles !== 'function') {
            return { ...base, error: 'upload target does not support file input', errorCode: 'invalid_request' };
          }
          await resolved.locator.setInputFiles(payload);
        } else {
          if (a.ref || a.selector || a.element) {
            return { ...base, error: `file input not found for ${a.ref || a.selector || a.element}`, errorCode: 'selector_not_found' };
          }
          if (typeof page.setInputFiles !== 'function') {
            return { ...base, error: 'no file input on this page', errorCode: 'selector_not_found' };
          }
          await page.setInputFiles('input[type="file"]', payload);
        }
        await settleAfterInteraction(page, { act: async () => {}, urlBefore: page.url() }).catch(() => null);
        await mgr.persist(key);
        const snap = await captureInteractiveSnapshot(page).catch(() => null);
        const tabs = await mgr.tabsFor(key);
        return {
          ...base,
          ok: true,
          url: page.url(),
          content: `Uploaded: ${payload.name} (${payload.mimeType}, ${bytes.length} bytes)${snap ? `\n\n${snap.content}` : ''}`,
          ...(snap ? { truncated: snap.truncated, links: snap.links } : {}),
          tabs,
          ...proxyMeta(),
        };
      }
      case 'press_key': {
        const chord = normalizeBrowserKey(a.key || '', a.modifiers);
        if (!chord) return { ...base, error: `press_key requires a valid key (got "${a.key || ''}")`, errorCode: 'invalid_request' };
        const resolved = (a.ref || a.selector || a.element)
          ? await resolveDeepLocator(page, { ref: a.ref, selector: a.selector, element: a.element, kind: 'click' })
          : null;
        const inter = await settleAfterInteraction(page, {
          act: async () => {
            if (resolved) {
              await resolved.locator.focus?.({ timeout: ACT_TIMEOUT_MS }).catch(() => {});
              await resolved.locator.press(chord, { timeout: ACT_TIMEOUT_MS });
            } else if (page.keyboard) {
              await page.keyboard.press(chord);
            } else if (a.selector) {
              await page.press(a.selector, chord, { timeout: ACT_TIMEOUT_MS });
            } else {
              throw new Error('keyboard input unavailable on this page');
            }
          },
        });
        await mgr.persist(key);
        const snap = await captureInteractiveSnapshot(page).catch(() => null);
        const tabs = await mgr.tabsFor(key);
        return {
          ...base,
          ok: true,
          url: page.url(),
          ...(snap ? { content: snap.content, truncated: snap.truncated, links: snap.links } : {}),
          ...(inter.settle ? { settle: inter.settle } : {}),
          tabs,
          ...proxyMeta(),
        };
      }
      case 'wait': {
        const secs = Math.max(0.5, Math.min(10, Number(a.seconds) || 2));
        const waitMs = Math.round(secs * 1000);
        if (a.selector && typeof page.waitForSelector === 'function') {
          await page.waitForSelector(a.selector, { timeout: waitMs, state: 'visible' }).catch(() => {});
        } else if (a.text) {
          const deadline = Date.now() + waitMs;
          const want = String(a.text).toLowerCase();
          while (Date.now() < deadline) {
            const found = await page.evaluate<boolean>(
              `(() => ((document.body && document.body.innerText) || '').toLowerCase().includes(${JSON.stringify(want)}))()`,
            ).catch(() => false);
            if (found) break;
            await new Promise((r) => setTimeout(r, 250));
          }
        } else {
          await new Promise((r) => setTimeout(r, waitMs));
        }
        const snap = await captureInteractiveSnapshot(page).catch(() => null);
        const tabs = await mgr.tabsFor(key);
        return {
          ...base,
          ok: true,
          url: page.url(),
          ...(snap ? { content: snap.content, truncated: snap.truncated, links: snap.links } : {}),
          tabs,
          ...proxyMeta(),
        };
      }
      case 'scroll': {
        const px = Math.max(0, Math.min(10_000, Math.floor(Number(a.amount ?? 800)) || 0)) || 800;
        const delta = a.direction === 'up' ? -px : px;
        if (a.direction === 'top' || a.direction === 'bottom') {
          await page.evaluate(
            `window.scrollTo(0, ${a.direction === 'top' ? 0 : 'document.body.scrollHeight'})`,
          );
        } else {
          await page.evaluate(`window.scrollBy(0, ${delta})`);
        }
        return { ...base, ok: true, url: page.url() };
      }
      case 'screenshot': {
        const isJpeg = a.imageFormat === 'jpeg';
        const quality = Math.max(30, Math.min(95, Math.round(Number(a.quality) || 72)));
        const buf = await page.screenshot(
          isJpeg ? { type: 'jpeg', quality, fullPage: false } : { type: 'png', fullPage: false },
        );
        // Cap the base64 payload fed back through the API (review LOW): a huge
        // page screenshot otherwise returns megabytes while text clips at 8k.
        const b64 = buf.toString('base64');
        if (b64.length > 4_000_000) {
          return { ...base, ok: false, error: 'screenshot too large (>3MB raw) — reduce the viewport or scroll before capturing', errorCode: 'screenshot_too_large' };
        }
        const tabs = await mgr.tabsFor(key);
        return {
          ...base,
          ok: true,
          url: page.url(),
          screenshotBase64: b64,
          mime: isJpeg ? 'image/jpeg' : 'image/png',
          tabs,
          ...proxyMeta(),
        };
      }
      case 'input': {
        // AGT-4 takeover: the user's own mouse/keyboard event. Persist after,
        // like click/type — a takeover is often a sign-in, and the login must
        // survive into the next context. The event itself is never logged.
        try {
          await applyTakeoverInput(page, a.input);
        } catch (e: unknown) {
          const msg = e instanceof Error ? e.message : String(e);
          if (msg.startsWith('invalid input:')) return { ...base, error: msg, errorCode: 'invalid_request' };
          throw e;
        }
        await mgr.persist(key);
        const activeNow = pinned ? page : await mgr.pageFor(key);
        const tabs = await mgr.tabsFor(key);
        return { ...base, ok: true, url: activeNow.url(), tabs, ...proxyMeta() };
      }
      default:
        return { ...base, error: `unsupported action: ${a.name}`, errorCode: 'unsupported_action' };
    }
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    // BS-1 D1: the catch-all carries a classified code so the HTTP status is
    // the real one (never a 200 dressing up a failure).
    return {
      ...base,
      error: msg.slice(0, 500),
      errorCode: e instanceof TabNotFoundError || e instanceof LifecycleDeadlineError ? e.code : classifyActionError(msg),
    };
  }
}

/** Minimal HTML → text (the service ships no cheerio; the model reads text). */
export function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(?:br|\/p|\/div|\/li|\/h[1-6]|\/tr)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n\s*\n+/g, '\n\n')
    .trim();
}

// ── HTTP server ──────────────────────────────────────────────────────────────

/** Ticket b887f84b — one uploaded file is at most 25MB (matches the backend's
 *  BROWSER_UPLOAD_MAX_BYTES); as base64 in a JSON action that is ~34MB. */
export const BROWSER_UPLOAD_MAX_BYTES = 25 * 1024 * 1024;
export const BROWSER_SERVICE_ACTION_BODY_MAX_BYTES = 36 * 1024 * 1024;

export class BodyTooLargeError extends Error {
  readonly errorCode: 'upload_too_large';
  constructor(message = 'upload file exceeds the 25MB cap') {
    super(message);
    this.name = 'BodyTooLargeError';
    this.errorCode = 'upload_too_large';
  }
}

export function readBody(req: http.IncomingMessage, limit = 10 * 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    let done = false;
    const chunks: Buffer[] = [];
    const fail = (err: Error): void => {
      if (done) return;
      done = true;
      req.pause();
      reject(err);
    };
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) { fail(new BodyTooLargeError()); return; }
      chunks.push(c);
    });
    req.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(chunks).toString('utf8')); } });
    req.on('error', (err) => fail(err));
  });
}

export function send(res: http.ServerResponse, code: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(payload);
}

/** An extra route family (SUP-4 meetings): answers true when it handled the request. */
export type ExtraRoutes = (req: http.IncomingMessage, res: http.ServerResponse, url: URL) => Promise<boolean>;

export function createServer(mgr: BrowserContextManager, opts: { routes?: ExtraRoutes[]; healthExtra?: () => Record<string, unknown> } = {}): http.Server {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');
    try {
      if (url.pathname === '/health' && req.method === 'GET') {
        // Review M3: count only — no session keys (unauthenticated endpoint).
        //
        // BS-1 D3 (2026-11-02): this endpoint used to answer 200 unconditionally,
        // so a service with NO BROWSER_SERVICE_SECRET — which can never create a
        // context because every token check fails — reported itself healthy and
        // a deploy wave went green over a completely inert feature. Configured →
        // 200 as before. Unconfigured → 503 with `inert:true`, so the container's
        // own healthcheck (and anything else probing it) sees the truth.
        if (!mgr.configured()) {
          return send(res, 503, {
            ok: false,
            status: 'inert',
            service: 'digby-browser-service',
            reason: 'BROWSER_SERVICE_SECRET unset — every token check fails, so no context can ever be created (set the secret to activate)',
            ...mgr.stats(),
          });
        }
        return send(res, 200, { ok: true, status: 'ready', service: 'digby-browser-service', ...mgr.stats(), ...(opts.healthExtra?.() ?? {}) });
      }

      if (url.pathname === '/v1/action' && req.method === 'POST') {
        // Ticket b887f84b: an `upload` carries its file as base64 (~4/3 of the
        // bytes), so the action route allows a body that fits the 25MB upload
        // cap. Every other route keeps the 10MB default.
        const raw = await readBody(req, BROWSER_SERVICE_ACTION_BODY_MAX_BYTES);
        let parsed: ActionRequest;
        try { parsed = JSON.parse(raw) as ActionRequest; } catch { return send(res, 400, { error: 'invalid json' }); }
        if (!parsed || typeof parsed.sessionId !== 'string' || !parsed.sessionId || !parsed.action?.name) {
          return send(res, 400, { error: 'sessionId + action.name required' });
        }
        const presented = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
        if (!mgr.verifyToken(parsed.sessionId, presented)) {
          return send(res, 401, { error: 'invalid session token' });
        }
        // SUP-4: a meeting's page is driven only by its meeting session — a
        // generic action would navigate a live meeting away.
        if (parsed.sessionId.startsWith('meeting:')) {
          return send(res, 409, { ok: false, action: parsed.action.name, error: 'meeting sessions are driven through /v1/meeting/*', errorCode: 'invalid_request' });
        }
        const out = await executeAction(mgr, parsed);
        // BS-1 D1 (2026-11-02): this line used to read
        //   send(res, out.ok || out.error ? 200 : 200, out)
        // — both ternary branches were 200, so a failed navigate, a click that
        // hit nothing and an over-cap screenshot all reported HTTP 200 with the
        // error buried in the body. The status now comes from the outcome.
        return send(res, statusForResponse(out), out);
      }

      if (url.pathname === '/v1/stream' && req.method === 'GET') {
        const key = url.searchParams.get('sessionId') || '';
        if (!key) return send(res, 400, { error: 'sessionId required' });
        const presented = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
        if (!mgr.verifyToken(key, presented)) return send(res, 401, { error: 'invalid session token' });
        if (key.startsWith('meeting:')) {
          return send(res, 409, { ok: false, error: 'meeting sessions cannot be streamed via /v1/stream' });
        }
        const quality = Math.max(30, Math.min(95, Math.round(Number(url.searchParams.get('quality')) || 72)));
        // Ticket c8c54edb: a run's live view follows ITS tab by stable id. When
        // that tab closes the stream ENDS instead of drifting to whichever
        // page is active in the shared context (another run's or the user's).
        const streamTabId = url.searchParams.get('tabId') || '';
        const streamPage = async (): Promise<PlaywrightPage | null> =>
          (streamTabId ? mgr.pageById(key, streamTabId) : mgr.pageFor(key));
        if (streamTabId && !(await streamPage())) {
          return send(res, 404, { ok: false, error: 'tab not found' });
        }
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        let closed = false;
        let cdp: PlaywrightCDPSession | null = null;
        let lastFrameAt = 0;
        let pollTimer: NodeJS.Timeout | null = null;
        let keepaliveTimer: NodeJS.Timeout | null = null;
        let unsubPage: (() => void) | null = null;

        const writeFrame = (payload: { screenshotBase64: string; mime: string; url: string; tabs: BrowserTabInfo[]; proxyUsed?: boolean }) => {
          if (closed || res.writableEnded) return;
          try {
            res.write(`event: frame\ndata: ${JSON.stringify(payload)}\n\n`);
          } catch { /* socket closed */ }
        };

        const captureAndSend = async () => {
          if (closed) return;
          try {
            const p = await streamPage();
            if (!p) { cleanup(); return; }
            const buf = await p.screenshot({ type: 'jpeg', quality, fullPage: false });
            const b64 = buf.toString('base64');
            if (b64.length <= 4_000_000) {
              const tabs = await mgr.tabsFor(key);
              lastFrameAt = Date.now();
              writeFrame({
                screenshotBase64: b64,
                mime: 'image/jpeg',
                url: safeUrl(p),
                tabs,
                proxyUsed: mgr.isContextProxied(key).proxied,
              });
            }
          } catch { /* transient capture error while navigating */ }
        };

        const stopCdp = async () => {
          const s = cdp;
          cdp = null;
          if (!s) return;
          try { await s.send('Page.stopScreencast'); } catch { /* best-effort */ }
          try { await s.detach(); } catch { /* best-effort */ }
        };

        const attachCdp = async () => {
          await stopCdp();
          if (closed) return;
          try {
            const live = await mgr.ensureContext(key);
            const p = await streamPage();
            if (!p) { cleanup(); return; }
            if (typeof live.context.newCDPSession !== 'function') return;
            const session = await live.context.newCDPSession(p);
            if (closed) { await session.detach().catch(() => {}); return; }
            cdp = session;
            session.on('Page.screencastFrame', (ev: { data?: string; sessionId?: number }) => {
              if (ev?.sessionId != null) {
                void session.send('Page.screencastFrameAck', { sessionId: ev.sessionId }).catch(() => {});
              }
              if (closed || !ev?.data) return;
              const now = Date.now();
              if (now - lastFrameAt < 65) return; // cap ~15 FPS
              lastFrameAt = now;
              void mgr.tabsFor(key).then((tabs) => {
                writeFrame({
                  screenshotBase64: ev.data!,
                  mime: 'image/jpeg',
                  url: safeUrl(p),
                  tabs,
                  proxyUsed: mgr.isContextProxied(key).proxied,
                });
              }).catch(() => {});
            });
            await session.send('Page.startScreencast', {
              format: 'jpeg',
              quality,
              maxWidth: VIEWPORT.width,
              maxHeight: VIEWPORT.height,
              everyNthFrame: 1,
            });
          } catch { /* fallback poll loop still delivers frames */ }
        };

        const cleanup = () => {
          if (closed) return;
          closed = true;
          if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
          if (keepaliveTimer) { clearInterval(keepaliveTimer); keepaliveTimer = null; }
          if (unsubPage) { unsubPage(); unsubPage = null; }
          void stopCdp();
          if (!res.writableEnded) res.end();
        };

        req.on('close', cleanup);
        res.on('close', cleanup);

        await mgr.ensureContext(key);
        if (closed || res.writableEnded) return;
        await captureAndSend();
        if (closed || res.writableEnded) return;
        await attachCdp();
        if (closed || res.writableEnded) {
          void stopCdp();
          return;
        }
        unsubPage = mgr.onActivePageChange(key, () => {
          void attachCdp().then(() => captureAndSend());
        });
        // Fallback / static-page refresh: when CDP hasn't emitted recently (or on fakes without CDP)
        pollTimer = setInterval(() => {
          if (closed) return;
          const staleMs = cdp ? 1500 : 350;
          if (Date.now() - lastFrameAt >= staleMs) {
            void captureAndSend();
          }
        }, 350);
        keepaliveTimer = setInterval(() => {
          if (!closed && !res.writableEnded) {
            try { res.write(': keepalive\n\n'); } catch { cleanup(); }
          }
        }, 15_000);
        return;
      }

      if (url.pathname === '/v1/close' && req.method === 'POST') {
        const raw = await readBody(req);
        let parsed: { sessionId?: string };
        try { parsed = JSON.parse(raw) as { sessionId?: string }; } catch { return send(res, 400, { error: 'invalid json' }); }
        const key = parsed?.sessionId;
        if (typeof key !== 'string' || !key) return send(res, 400, { error: 'sessionId required' });
        const presented = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
        if (!mgr.verifyToken(key, presented)) return send(res, 401, { error: 'invalid session token' });
        await mgr.closeContext(key);
        return send(res, 200, { ok: true });
      }

      for (const route of opts.routes ?? []) {
        if (await route(req, res, url)) return;
      }

      return send(res, 404, { error: 'not found' });
    } catch (e: unknown) {
      // b887f84b: an over-limit body is a coded 413, never a 500 / reset.
      if (e instanceof BodyTooLargeError) {
        if (!res.headersSent) return send(res, 413, { ok: false, error: e.message, errorCode: 'upload_too_large' });
        return;
      }
      const msg = e instanceof Error ? e.message : String(e);
      if (res.headersSent) return;
      return send(res, 500, { error: msg.slice(0, 300) });
    }
  });
}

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
}

export interface PlaywrightPage {
  goto(url: string, opts?: { waitUntil?: string; timeout?: number }): Promise<unknown>;
  content(): Promise<string>;
  title(): Promise<string>;
  url(): string;
  close(): Promise<void>;
  click(selector: string, opts?: { timeout?: number }): Promise<void>;
  fill(selector: string, text: string, opts?: { timeout?: number }): Promise<void>;
  press(selector: string, key: string, opts?: { timeout?: number }): Promise<void>;
  evaluate<T>(fn: string): Promise<T>;
  screenshot(opts?: Record<string, unknown>): Promise<Buffer>;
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
  async ensureContext(key: string, createOpts?: { proxied?: boolean }): Promise<LiveContext> {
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
          };
          if (typeof context.addInitScript === 'function') {
            await context.addInitScript(stealth.initScript || STEALTH_INIT_SCRIPT).catch(() => {});
          }
          // Network-level SSRF guard on real Playwright contexts: enforces BOTH
          // synchronous syntax/single-label/IP checks AND async DNS resolution
          // on every redirect hop and subresource so DNS-rebinding or compose
          // service redirects cannot reach IMDS, RFC1918, CGNAT, or internal
          // hosts (meetings run against loopback fixtures in tests, so skip meeting:*).
          if (typeof context.route === 'function' && !key.startsWith('meeting:')) {
            await context.route('**/*', async (route) => {
              const reqUrl = route.request().url();
              if (/^https?:\/\//i.test(reqUrl)) {
                const blocked = isBlockedBrowserUrl(reqUrl) ?? await this.checkBlockedUrlAsync(reqUrl);
                if (blocked) {
                  await route.abort('blockedbyclient').catch(() => {});
                  return;
                }
              }
              await route.continue().catch(() => {});
            }).catch(() => {});
          }
          if (typeof context.on === 'function') {
            context.on('page', (popup: PlaywrightPage) => {
              this.registerPage(live, popup, true);
            });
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
        this.creating.delete(key);
      }
    })();

    return created;
  }

  /** Migrate an existing session context between direct egress and BrightData
   *  proxy while preserving persisted cookies/storageState and live /v1/stream
   *  CDP listeners. Returns null if proxy escalation could not activate. */
  async switchContextProxy(
    key: string,
    wantProxied: boolean,
  ): Promise<{ page: PlaywrightPage; proxied: boolean; zone?: string } | null> {
    if (wantProxied) {
      const handle = await this.ensureProxyBrowser();
      if (!handle) return null;
    }
    const existing = this.live.get(key);
    if (existing && existing.proxied === wantProxied) {
      const page = await this.pageFor(key);
      return { page, proxied: existing.proxied, zone: existing.proxyZone };
    }
    if (existing) {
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
    const next = await this.ensureContext(key, { proxied: wantProxied });
    const page = await this.pageFor(key);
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
    live.pages = live.pages.filter((p) => !(typeof p.isClosed === 'function' && p.isClosed()));
    if (!live.pages.length) {
      live.activeIndex = -1;
      live.page = null;
      return;
    }
    const idx = active ? live.pages.indexOf(active) : -1;
    live.activeIndex = idx >= 0 ? idx : live.pages.length - 1;
    live.page = live.pages[live.activeIndex] ?? null;
  }

  private registerPage(live: LiveContext, page: PlaywrightPage, activate: boolean): void {
    this.pruneClosedPages(live);
    let idx = live.pages.indexOf(page);
    if (idx < 0) {
      live.pages.push(page);
      idx = live.pages.length - 1;
      if (typeof page.on === 'function') {
        attachDialogAutoCapture(page);
        page.on('close', () => {
          const i = live.pages.indexOf(page);
          if (i >= 0) live.pages.splice(i, 1);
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
  }

  async pageFor(key: string): Promise<PlaywrightPage> {
    const live = await this.ensureContext(key);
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
        index: i,
        url: safeUrl(p),
        title: title.slice(0, 120),
        active: i === live.activeIndex,
      });
    }
    return out;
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

  async closeTab(key: string, tabIndex: number): Promise<boolean> {
    const live = this.live.get(key);
    if (!live) return false;
    this.pruneClosedPages(live);
    if (!Number.isInteger(tabIndex) || tabIndex < 0 || tabIndex >= live.pages.length) return false;
    const target = live.pages[tabIndex];
    live.pages.splice(tabIndex, 1);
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
    const live = this.live.get(key);
    if (!live) return;
    // Persist FIRST — persist() looks the context up in the live map, so the
    // entry must still exist when it runs. A failing save must not block
    // teardown (best-effort: state persists from the last successful save).
    try { await this.persist(key); } catch { /* best-effort */ }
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
    text?: string;
    submit?: boolean;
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
    /** Tab index for switch_tab / close_tab. */
    tabIndex?: number;
    /** Serialized Playwright storageState JSON for cross-box profile sync (import_state). */
    stateJson?: string;
    /** Optional explicit proxy override for navigate (true = force BrightData proxy, false = force direct). */
    useProxy?: boolean;
    /** Ticket 9a4ee7d5 — action 'pdf': raw HTML document to render instead of
     * navigating a url (an email's HTML body has no URL). Exactly one of
     * url | html. */
    html?: string;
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
  mime?: string;
  tabs?: BrowserTabInfo[];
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
  | 'capacity'               // 503 — context cap reached, retry shortly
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
  capacity: 503,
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

function clip(s: string): { content: string; truncated: boolean } {
  if (s.length <= MAX_CONTENT_CHARS) return { content: s, truncated: false };
  return { content: s.slice(0, MAX_CONTENT_CHARS) + '\n…[truncated]', truncated: true };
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
  const switched = await mgr.switchContextProxy(key, true);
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
      await mgr.closeContext(key);
      fs.mkdirSync(path.dirname(mgr.statePath(key)), { recursive: true });
      fs.writeFileSync(mgr.statePath(key), a.stateJson, 'utf8');
      return { ...base, ok: true };
    }
    if (a.name === 'close') {
      await mgr.closeContext(key);
      return { ...base, ok: true };
    }
    if (a.name === 'tabs') {
      const tabs = await mgr.tabsFor(key);
      const active = tabs.find((t) => t.active);
      return { ...base, ok: true, url: active?.url, tabs, ...proxyMeta() };
    }
    if (a.name === 'switch_tab') {
      const idx = Number(a.tabIndex);
      const switched = await mgr.switchTab(key, idx);
      if (!switched) return { ...base, error: 'tab not found', errorCode: 'invalid_request' };
      const tabs = await mgr.tabsFor(key);
      return { ...base, ok: true, url: safeUrl(switched), tabs, ...proxyMeta() };
    }
    if (a.name === 'close_tab') {
      const idx = Number(a.tabIndex);
      const closed = await mgr.closeTab(key, idx);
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

      const host = extractHostname(a.url);
      let proxyEscalated = false;
      let proxyReason: string | undefined;

      // Explicit proxy switch or cached blocked host → route via BrightData upfront
      if (a.useProxy === false && mgr.isContextProxied(key).proxied) {
        await mgr.switchContextProxy(key, false);
      } else if (
        a.useProxy !== false
        && !mgr.isContextProxied(key).proxied
        && mgr.hasProxyAvailable()
        && (a.useProxy === true || mgr.isHostBlocked(host))
      ) {
        const pre = await mgr.switchContextProxy(key, true);
        if (pre?.proxied) {
          proxyEscalated = true;
          proxyReason = a.useProxy === true ? 'explicit' : 'cached-blocked-host';
        }
      }

      let activePage = await mgr.pageFor(key);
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
          const switched = await mgr.switchContextProxy(key, true);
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
        ...proxyMeta(),
        ...(proxyEscalated ? { proxyEscalated: true, ...(proxyReason ? { proxyReason } : {}) } : {}),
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
          action: { name: 'navigate', url: a.url, ...(a.useProxy !== undefined ? { useProxy: a.useProxy } : {}) },
        });
        if (!nav.ok) {
          return { ...base, error: nav.error, errorCode: nav.errorCode };
        }
      }
      const page = await mgr.pageFor(key);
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

    const page = await mgr.pageFor(key);
    switch (a.name) {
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
      case 'get_content': {
        const html = await page.content();
        if (a.format === 'html') {
          const c = clip(html);
          return { ...base, ok: true, url: page.url(), ...c, ...proxyMeta() };
        }
        const text = htmlToText(html);
        const c = clip(text);
        return { ...base, ok: true, url: page.url(), ...c, links: extractLinks(html), ...proxyMeta() };
      }
      case 'click': {
        if (!a.selector) return { ...base, error: 'click requires a selector', errorCode: 'invalid_request' };
        // BS-1 D2b: a click that routes the app must settle before the caller
        // reads — otherwise get_content returns the empty shell with ok:true.
        const inter = await settleAfterInteraction(page, {
          act: () => page.click(a.selector as string, { timeout: ACT_TIMEOUT_MS }),
        });
        await mgr.persist(key);
        // A click may have opened an OAuth popup — read the active page now.
        let activeNow = await mgr.pageFor(key);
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
        return {
          ...base,
          ok: true,
          url: activeNow.url(),
          tabs,
          ...(settle ? { settle } : {}),
          ...proxyMeta(),
          ...(proxyEscalated ? { proxyEscalated: true, ...(proxyReason ? { proxyReason } : {}) } : {}),
        };
      }
      case 'type': {
        if (!a.selector || a.text == null) return { ...base, error: 'type requires selector + text', errorCode: 'invalid_request' };
        // `submit` may navigate (a search form); a plain fill may not. The
        // pre-check inside settleAfterInteraction decides, so `type` without
        // submit pays nothing unless the page actually moved.
        const inter = await settleAfterInteraction(page, {
          act: async () => {
            await page.fill(a.selector as string, a.text as string, { timeout: ACT_TIMEOUT_MS });
            if (a.submit) await page.press(a.selector as string, 'Enter', { timeout: ACT_TIMEOUT_MS });
          },
        });
        await mgr.persist(key);
        return { ...base, ok: true, url: page.url(), ...(inter.settle ? { settle: inter.settle } : {}) };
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
        const activeNow = await mgr.pageFor(key);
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
    return { ...base, error: msg.slice(0, 500), errorCode: classifyActionError(msg) };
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

export function readBody(req: http.IncomingMessage, limit = 10 * 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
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
        const raw = await readBody(req);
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
            const p = await mgr.pageFor(key);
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
            const p = await mgr.pageFor(key);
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
        await captureAndSend();
        await attachCdp();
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
      const msg = e instanceof Error ? e.message : String(e);
      return send(res, 500, { error: msg.slice(0, 300) });
    }
  });
}

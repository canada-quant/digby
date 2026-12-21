/**
 * BrightData smart proxy resolution & bot-block detection for digby-browser-service.
 *
 * Design:
 *   - Normal sites load DIRECTLY from the container's egress IP (zero proxy
 *     bandwidth / cost, minimum latency).
 *   - When a target site blocks datacenter egress (Cloudflare security
 *     verification, WAF 403/503 challenge interstitials, DataDome, PerimeterX,
 *     Akamai, etc.), the browser service automatically escalates that session
 *     to BrightData's proxy using the existing BRIGHTDATA_API_TOKEN (zero extra
 *     secrets required), preserving cookies/storageState and retrying cleanly.
 *   - Never logs tokens, passwords, or customer IDs.
 *   - Never solves or bypasses CAPTCHAs programmatically: only routes egress
 *     through BrightData's proxy so datacenter IP blocks don't trigger false
 *     security walls. Any interactive human check still hands off to the user
 *     via the live sidebar takeover.
 */

import * as https from 'https';

export interface ResolvedProxyConfig {
  /** Playwright proxy server URL without credentials, e.g. http://brd.superproxy.io:33335 */
  server: string;
  username?: string;
  password?: string;
  /** BrightData Web Unlocker proxies HTTPS with a BrightData CA cert. */
  ignoreHTTPSErrors: boolean;
  source: 'brightdata' | 'env';
  zone?: string;
}

export interface BrightDataActiveZone {
  name: string;
  type: string;
}

export interface BotBlockInput {
  status?: number | null;
  url?: string;
  title?: string;
  html?: string;
  text?: string;
}

export interface BotBlockSignal {
  blocked: boolean;
  reason?: string;
}

export interface ProxyResolver {
  isConfigured(): boolean;
  resolve(): Promise<ResolvedProxyConfig | null>;
  clearCache(): void;
}

export type JsonFetcher = (
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
) => Promise<{ status: number; data: unknown }>;

/** Parse an explicit proxy URL (`http(s)://[user[:pass]@]host[:port]`) into
 *  Playwright's `{ server, username, password }` structure. */
export function parseProxyUrl(
  raw: string | undefined,
  opts: { ignoreHTTPSErrors?: boolean; source?: 'brightdata' | 'env' } = {},
): ResolvedProxyConfig | null {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:' && u.protocol !== 'socks5:') return null;
  if (!u.hostname) return null;
  const server = `${u.protocol}//${u.hostname}${u.port ? `:${u.port}` : ''}`;
  const username = u.username ? decodeURIComponent(u.username) : undefined;
  const password = u.password ? decodeURIComponent(u.password) : undefined;
  const isBrightDataHost = /(?:^|\.)(?:superproxy\.io|lum-superproxy\.io|brightdata\.com)$/i.test(u.hostname);
  return {
    server,
    ...(username ? { username } : {}),
    ...(password ? { password } : {}),
    ignoreHTTPSErrors: opts.ignoreHTTPSErrors ?? isBrightDataHost,
    source: opts.source ?? (isBrightDataHost ? 'brightdata' : 'env'),
  };
}

/** Pick the best HTTP proxy-capable BrightData zone from an account's active zones.
 *
 *  Preference order:
 *    1. Explicit `preferredZone` (BRIGHTDATA_PROXY_ZONE) if present in active zones
 *    2. Explicit `unlockerZone` (BRIGHTDATA_WEB_UNLOCKER_ZONE) if present in active zones
 *    3. Any active `type === 'unblocker'` zone (preferring non-`selfhost_` names first)
 *    4. Any active `type` matching residential/isp/datacenter if no unblocker exists
 *    5. Fallback to `preferredZone || unlockerZone` when active zone list is empty
 */
export function pickBestBrightDataZone(
  zones: BrightDataActiveZone[],
  preferredZone?: string,
  unlockerZone?: string,
): string | null {
  const pref = (preferredZone || '').trim();
  const unlocker = (unlockerZone || '').trim();
  const byName = new Map(zones.map((z) => [z.name.toLowerCase(), z]));

  if (pref && byName.has(pref.toLowerCase())) return byName.get(pref.toLowerCase())!.name;
  if (unlocker && byName.has(unlocker.toLowerCase())) return byName.get(unlocker.toLowerCase())!.name;

  const unlockers = zones.filter((z) => /^unblocker$/i.test(z.type));
  if (unlockers.length) {
    const primary = unlockers.find((z) => !/^selfhost[_-]/i.test(z.name));
    return (primary ?? unlockers[0]).name;
  }

  const genericProxies = zones.filter((z) => /^(res_rotating|isp|dc|shared_ips|dedicated_ips)$/i.test(z.type));
  if (genericProxies.length) return genericProxies[0].name;

  if (pref) return pref;
  if (unlocker) return unlocker;
  return null;
}

function defaultFetchJson(
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<{ status: number; data: unknown }> {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers, timeout: timeoutMs }, (res) => {
      let body = '';
      res.on('data', (chunk: Buffer | string) => {
        if (body.length < 256_000) body += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      });
      res.on('end', () => {
        let data: unknown = null;
        try { data = JSON.parse(body); } catch { data = body; }
        resolve({ status: res.statusCode ?? 0, data });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('BrightData API request timed out')); });
  });
}

export interface BrightDataResolverOptions {
  apiToken?: string;
  preferredZone?: string;
  unlockerZone?: string;
  proxyHost?: string;
  proxyPort?: number;
  explicitProxyUrl?: string;
  fetchJson?: JsonFetcher;
  cacheTtlMs?: number;
  failureBackoffMs?: number;
  timeoutMs?: number;
  log?: (msg: string) => void;
}

const DEFAULT_CACHE_TTL_MS = 30 * 60_000;
const DEFAULT_FAILURE_BACKOFF_MS = 60_000;
const DEFAULT_API_TIMEOUT_MS = 6_000;

/** Lazily resolves BrightData superproxy credentials from BRIGHTDATA_API_TOKEN
 *  via BrightData's account status + active zones + zone password APIs. */
export class BrightDataProxyResolver implements ProxyResolver {
  private readonly apiToken: string;
  private readonly preferredZone: string;
  private readonly unlockerZone: string;
  private readonly proxyHost: string;
  private readonly proxyPort: number;
  private readonly explicitProxy: ResolvedProxyConfig | null;
  private readonly fetchJson: JsonFetcher;
  private readonly cacheTtlMs: number;
  private readonly failureBackoffMs: number;
  private readonly timeoutMs: number;
  private readonly log: (msg: string) => void;

  private cached: { config: ResolvedProxyConfig | null; expiresAt: number } | null = null;
  private inFlight: Promise<ResolvedProxyConfig | null> | null = null;

  constructor(opts: BrightDataResolverOptions = {}) {
    this.apiToken = (opts.apiToken ?? '').trim();
    this.preferredZone = (opts.preferredZone ?? '').trim();
    this.unlockerZone = (opts.unlockerZone ?? '').trim();
    this.proxyHost = (opts.proxyHost ?? 'brd.superproxy.io').trim() || 'brd.superproxy.io';
    this.proxyPort = Number(opts.proxyPort) || 33335;
    this.explicitProxy = parseProxyUrl(opts.explicitProxyUrl);
    this.fetchJson = opts.fetchJson ?? defaultFetchJson;
    this.cacheTtlMs = opts.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.failureBackoffMs = opts.failureBackoffMs ?? DEFAULT_FAILURE_BACKOFF_MS;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_API_TIMEOUT_MS;
    this.log = opts.log ?? ((msg) => console.log(`browser-service: ${msg}`));
  }

  isConfigured(): boolean {
    return Boolean(this.explicitProxy || this.apiToken);
  }

  clearCache(): void {
    this.cached = null;
  }

  async resolve(): Promise<ResolvedProxyConfig | null> {
    if (this.explicitProxy) return this.explicitProxy;
    if (!this.apiToken) return null;

    const now = Date.now();
    if (this.cached && now < this.cached.expiresAt) {
      return this.cached.config;
    }
    if (this.inFlight) return this.inFlight;

    this.inFlight = this.resolveFromApi()
      .then((cfg) => {
        this.cached = {
          config: cfg,
          expiresAt: Date.now() + (cfg ? this.cacheTtlMs : this.failureBackoffMs),
        };
        return cfg;
      })
      .catch(() => {
        this.cached = { config: null, expiresAt: Date.now() + this.failureBackoffMs };
        return null;
      })
      .finally(() => {
        this.inFlight = null;
      });

    return this.inFlight;
  }

  private async resolveFromApi(): Promise<ResolvedProxyConfig | null> {
    const authHeaders = { Authorization: `Bearer ${this.apiToken}`, Accept: 'application/json' };

    const [statusResp, zonesResp] = await Promise.all([
      this.fetchJson('https://api.brightdata.com/status', authHeaders, this.timeoutMs),
      this.fetchJson('https://api.brightdata.com/zone/get_active_zones', authHeaders, this.timeoutMs).catch(() => ({ status: 0, data: null })),
    ]);

    if (statusResp.status < 200 || statusResp.status >= 300 || !statusResp.data || typeof statusResp.data !== 'object') {
      this.log(`brightdata proxy: account status check failed (HTTP ${statusResp.status})`);
      return null;
    }
    const customer = String((statusResp.data as { customer?: unknown }).customer ?? '').trim();
    if (!customer) {
      this.log('brightdata proxy: account status response missing customer id');
      return null;
    }

    const rawZones = Array.isArray(zonesResp.data)
      ? zonesResp.data
      : Array.isArray((zonesResp.data as { zones?: unknown[] } | null)?.zones)
        ? (zonesResp.data as { zones: unknown[] }).zones
        : [];
    const activeZones: BrightDataActiveZone[] = rawZones
      .map((z: any) => ({
        name: String(z?.name ?? z?.zone ?? '').trim(),
        type: String(z?.type ?? '').trim(),
      }))
      .filter((z) => Boolean(z.name));

    const zone = pickBestBrightDataZone(activeZones, this.preferredZone, this.unlockerZone);
    if (!zone) {
      this.log('brightdata proxy: no eligible proxy/unlocker zone found on account');
      return null;
    }

    const pwResp = await this.fetchJson(
      `https://api.brightdata.com/zone/passwords?zone=${encodeURIComponent(zone)}`,
      authHeaders,
      this.timeoutMs,
    );
    if (pwResp.status < 200 || pwResp.status >= 300 || !pwResp.data || typeof pwResp.data !== 'object') {
      this.log(`brightdata proxy: could not fetch credentials for zone ${zone} (HTTP ${pwResp.status})`);
      return null;
    }
    const passwords = (pwResp.data as { passwords?: unknown }).passwords;
    const password = Array.isArray(passwords) ? String(passwords[0] ?? '').trim() : '';
    if (!password) {
      this.log(`brightdata proxy: zone ${zone} has no active password`);
      return null;
    }

    this.log(`brightdata proxy: resolved zone=${zone} via ${this.proxyHost}:${this.proxyPort}`);
    return {
      server: `http://${this.proxyHost}:${this.proxyPort}`,
      username: `brd-customer-${customer}-zone-${zone}`,
      password,
      ignoreHTTPSErrors: true,
      source: 'brightdata',
      zone,
    };
  }
}

/** Build the default escalation proxy resolver from process.env. */
export function createDefaultProxyResolver(): BrightDataProxyResolver {
  return new BrightDataProxyResolver({
    apiToken: process.env.BRIGHTDATA_API_TOKEN || '',
    preferredZone: process.env.BRIGHTDATA_PROXY_ZONE || '',
    unlockerZone: process.env.BRIGHTDATA_WEB_UNLOCKER_ZONE || '',
    proxyHost: process.env.BRIGHTDATA_PROXY_HOST || 'brd.superproxy.io',
    proxyPort: Number(process.env.BRIGHTDATA_PROXY_PORT || 33335) || 33335,
    explicitProxyUrl: process.env.BROWSER_ESCALATION_PROXY_URL || '',
  });
}

// ── Bot-block / WAF interstitial detection ───────────────────────────────────

/** Extract lowercase hostname from an http(s) URL, or null. */
export function extractHostname(rawUrl: string | undefined): string | null {
  if (!rawUrl) return null;
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

function stripTagsToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const INTERSTITIAL_TITLE_RE =
  /^(?:just a moment\.{0,3}|attention required!\s*\|\s*cloudflare|security verification|checking your browser(?:\.{0,3})?|ddos-guard|one more step|please wait\.{0,3}|access denied|you have been blocked|pardon our interruption)$/i;

/**
 * Pure detector for datacenter-IP / anti-bot WAF block pages (Cloudflare
 * security verification, Turnstile interstitials, DataDome, PerimeterX,
 * Akamai Bot Manager, Imperva/Incapsula, AWS WAF, and 403/503 bot walls).
 *
 * Tuned for zero false positives on normal rich pages (e.g. articles mentioning
 * Cloudflare, or standard login pages that merely embed a small widget).
 */
export function detectBotBlock(input: BotBlockInput): BotBlockSignal {
  const url = String(input.url || '').trim();
  if (!url || url === 'about:blank' || !/^https?:\/\//i.test(url)) {
    return { blocked: false };
  }

  const status = typeof input.status === 'number' ? input.status : null;
  const title = String(input.title || '').trim();
  const html = String(input.html || '');
  const text = input.text != null ? String(input.text).trim() : (html ? stripTagsToText(html) : '');
  const textLen = text.length;
  const isShortPage = textLen < 2200;
  const isBlockStatus = status === 403 || status === 503 || status === 429;

  // 1. Cloudflare security verification / JS challenge / Turnstile interstitial
  if (INTERSTITIAL_TITLE_RE.test(title)) {
    if (
      /cloudflare|ray id|turnstile|security service|protect against malicious bots|checking if the site connection is secure|ddos-guard|incapsula|perimeterx|datadome|access denied/i.test(html + ' ' + text)
      || isBlockStatus
      || textLen < 1200
    ) {
      return { blocked: true, reason: `interstitial:${title.toLowerCase().slice(0, 48)}` };
    }
  }

  if (
    /performing security verification/i.test(text)
    && (/cloudflare|protect against malicious bots|ray id/i.test(text + ' ' + html))
  ) {
    return { blocked: true, reason: 'cloudflare-security-verification' };
  }

  if (
    /id=["'](?:challenge-running|challenge-form|cf-challenge-running|cf-error-details)["']/i.test(html)
    || /\/cdn-cgi\/challenge-platform\//i.test(html)
    || /window\._cf_chl_opt\b/i.test(html)
  ) {
    return { blocked: true, reason: 'cloudflare-challenge' };
  }

  if (
    /challenges\.cloudflare\.com\/turnstile/i.test(html)
    && (isBlockStatus || textLen < 1200)
    && !/continue with google|create an account|sign up|forgot password/i.test(text)
  ) {
    return { blocked: true, reason: 'cloudflare-turnstile-interstitial' };
  }

  // 2. DataDome
  if (/geo\.captcha-delivery\.com|captcha-delivery\.com/i.test(html)) {
    return { blocked: true, reason: 'datadome-block' };
  }

  // 3. PerimeterX / HUMAN
  if (/id=["']px-captcha["']/i.test(html) || (/press\s*&\s*hold/i.test(text) && isShortPage)) {
    return { blocked: true, reason: 'perimeterx-block' };
  }

  // 4. Imperva / Incapsula
  if (/incapsula incident id|_incapsula_resource/i.test(html + ' ' + text)) {
    return { blocked: true, reason: 'incapsula-block' };
  }

  // 5. AWS WAF challenge
  if (/aws-waf-captcha|awswaf\.com\/.*challenge\.js/i.test(html) && (isBlockStatus || isShortPage)) {
    return { blocked: true, reason: 'aws-waf-challenge' };
  }

  // 6. Akamai Bot Manager / generic 403/503/429 WAF block wall
  if (isBlockStatus && isShortPage) {
    if (/access denied/i.test(text) && /reference\s*#|edgesuite\.net/i.test(text + ' ' + html)) {
      return { blocked: true, reason: 'akamai-access-denied' };
    }
    if (
      /sorry,\s*you have been blocked|you have been blocked|checking if the site connection is secure|enable javascript and cookies to continue|protect against malicious bots|automated access|ray id:/i.test(text)
      || (status === 403 && /access denied|403 forbidden|request blocked/i.test(text) && textLen < 1200)
    ) {
      return { blocked: true, reason: `http-${status}-bot-block` };
    }
  }

  return { blocked: false };
}

/** True when a direct navigation failed at transport level due to an edge WAF
 *  reset/drop that is worth retrying once through BrightData proxy. */
export function isRetriableBlockedNavError(errMsg: string): boolean {
  return /ERR_HTTP2_PROTOCOL_ERROR|ERR_CONNECTION_RESET|ERR_EMPTY_RESPONSE/i.test(String(errMsg || ''));
}

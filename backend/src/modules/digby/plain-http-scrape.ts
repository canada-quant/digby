/**
 * Shared SSRF-safe plain-HTTP reader + parallel single-page scrape fast path.
 *
 * Extracted from `coding/web-pipe.ts` so both `web_pipe` (`scrapeOne`) and
 * `tool-executor.ts` (`scrape_as_markdown`) share ONE hardened plain-HTTP
 * implementation with:
 *   - name-shape + resolved-IP SSRF guards + socket-level `guardedLookup` on
 *     every redirect hop (`safe-fetch.ts`);
 *   - clean HTML → text conversion (`htmlToText`, zero raw markup surviving);
 *   - SPA JS-shell detection (`looksLikeJsShell`) and bot-challenge/interstitial
 *     refusal (`looksLikeChallengePage`);
 *   - bounded LRU skip-host memo (`plainHttpSkipHosts`, max 512 hosts, 60 min TTL)
 *     for hosts that return 403/429/JS-shell/bot-challenge;
 *   - `scrapeWithPlainHttpFastPath`: races a bounded 2.5 s plain-HTTP GET in
 *     parallel with BrightData on eligible public URLs so fast static/docs/news
 *     pages finish in ~150–400 ms and immediately abort BrightData (cancelling
 *     both in-flight direct BrightData and MCP gateway HTTP legs via `signal`
 *     in `mcp-search.ts:routeMcpTool`), while anti-bot/SPA hosts suffer 0 ms
 *     added latency.
 */

import axios from 'axios';
import logger from '../../utils/logger';
import {
  safeFetchBlockedReason,
  isPrivateAddress as safeFetchAddressIsPrivate,
  safeFetchResolveBlockedReason,
  SAFE_FETCH_DNS_TIMEOUT_MS,
  guardedHttpAgent,
  guardedHttpsAgent,
} from './safe-fetch';
import { isRedditScrapeUrl } from './reddit-direct';
import { playbookFor } from './scrape-strategy';
import { recordWebFetchPath } from './web-fetch-path-metric';

export const DIRECT_FETCH_MAX_BYTES = 500_000;
export const DIRECT_FETCH_TIMEOUT_MS = 10_000;
export const DIRECT_FETCH_DNS_TIMEOUT_MS = SAFE_FETCH_DNS_TIMEOUT_MS;
export const PLAIN_HTTP_FAST_PATH_TIMEOUT_MS = 2_500;
export const MIN_FAST_PATH_CHARS = 500;
export const PLAIN_HTTP_SKIP_MAX_HOSTS = 512;
export const PLAIN_HTTP_SKIP_TTL_MS = 60 * 60 * 1000;

const MAX_REDIRECTS = 3;
const HTML_CONTENT_TYPE_RE = /^\s*(?:text\/html|application\/xhtml\+xml)/i;
const HTML_DOC_RE = /^\s*(?:<!doctype\s+html|<html[\s>])/i;
// A challenge/interstitial is SHORT by construction. Gating on length keeps a
// real article ABOUT captchas (long, has the word) from being misread as one.
const CHALLENGE_MAX_CHARS = 8_000;
const CHALLENGE_HTML_RE = /(?:cf-browser-verification|cf-challenge|challenge-platform|g-recaptcha|hcaptcha|captcha-delivery|are you a robot|unusual traffic|verify you are (?:a )?human|checking your browser|attention required|access denied|too many requests|rate limit exceeded|request (?:was )?blocked|enable (?:javascript|) ?cookies)/i;
const HTML_TEXT_MAX_CHARS = 200_000;

// JS-shell heuristic (ticket 7f236c00): a pre-render SPA shell ("Loading..."
// placeholder, "enable JavaScript" notice, empty root div) is SHORT and content-
// free — storing it as a good scrape poisons the digest with confident nothing.
const JS_SHELL_MAX_CHARS = 6_000;
const JS_SHELL_MARKERS = [
  /you need to enable javascript/i,
  /enable javascript to (run|view|use|continue)/i,
  /<div[^>]*\bid=["'](root|app|__next)["'][^>]*>\s*<\/div>/i, // empty SPA mount point
  /\bloading\b\s*(\.{3}|…)/i,                                 // "Loading..." placeholder
  /^[\s#*_>-]*loading[\s.…]*$/im,                             // a line that is ONLY "Loading"
];

export const JS_SHELL_NOTE = 'JS-rendered page — content unavailable';

/** Note on a source read through the HTML fallback — says HOW it was read, so an
 *  operator never mistakes it for a provider scrape and a model never presents
 *  it as the same evidence class. */
export const HTML_DIRECT_NOTE = 'read via direct fetch — provider scrape returned nothing, page HTML converted to text';

/** Note when the direct fetch got a bot challenge / block interstitial instead of content. */
export const HTML_CHALLENGE_NOTE = 'blocked — the host answered the direct fetch with a bot-challenge/interstitial page (no content read; nothing to bypass)';

/** Re-exported SSRF guards (historical names preserved for web-pipe callers/tests).
 *  `safeFetchResolveBlockedReason` enforces the shared 1,500 ms bounded DNS lookup. */
export const directFetchBlockedReason = safeFetchBlockedReason;
export const isPrivateAddress = safeFetchAddressIsPrivate;
export const directFetchResolveBlockedReason = safeFetchResolveBlockedReason;

/** Short body + an SPA-shell marker → the scrape got the pre-JS shell, not content. */
export function looksLikeJsShell(text: string): boolean {
  if (!text || text.length > JS_SHELL_MAX_CHARS) return false;
  return JS_SHELL_MARKERS.some((re) => re.test(text));
}

/** True when an HTML body looks like a short bot-challenge / interstitial page. Pure. */
export function looksLikeChallengePage(body: string): boolean {
  if (!body || body.length > CHALLENGE_MAX_CHARS) return false;
  return CHALLENGE_HTML_RE.test(body);
}

/** True when a scrape result is actually a structured unfetchable/error message
 *  rather than real page content — regardless of length (unfetchable/premium
 *  guidance strings routinely exceed MIN_GOOD_CHARS = 200 chars). Pure. */
export function isScrapeErrorResult(text: string): boolean {
  const trimmed = String(text || '').trimStart();
  if (!trimmed) return false;
  if (/^\[unfetchable target\]/i.test(trimmed)) return true;
  if (/^\[scrape failed\b/i.test(trimmed)) return true;
  if (/^\[error\b/i.test(trimmed) && !/^\[[^\]]+\]\(/.test(trimmed)) return true;
  return false;
}

/** Decode the entity set that shows up in real page text. Bounded: a numeric
 *  entity is only decoded in the Unicode scalar range, so a hostile `&#99999999;`
 *  is left alone rather than throwing. Pure. */
function decodeHtmlEntities(s: string): string {
  const named: Record<string, string> = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—',
    hellip: '…', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', middot: '·', bull: '•', copy: '©', reg: '®', trade: '™',
  };
  return s
    .replace(/&#(\d{1,7});/g, (_m, d: string) => {
      const code = Number(d);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : _m;
    })
    .replace(/&#x([0-9a-f]{1,6});/gi, (_m, h: string) => {
      const code = parseInt(h, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : _m;
    })
    .replace(/&([a-z]{2,8});/gi, (m, name: string) => named[name.toLowerCase()] ?? m);
}

/** A residual markup SHAPE — a tag with a letter-led name, or an HTML comment. */
const RESIDUAL_COMMENT_RE = /<!--[\s\S]*?-->/g;
const RESIDUAL_TAG_RE = /<\/?[a-zA-Z][a-zA-Z0-9:-]*(?:\s[^<>]*)?\/?>/g;

/** Convert an HTML document to readable TEXT — script/style/noscript/svg/
 *  iframe/template bodies and every tag are dropped, block boundaries become
 *  newlines, entities are decoded, whitespace is collapsed. Pure. */
export function htmlToText(html: string): string {
  if (!html) return '';
  let s = html.slice(0, DIRECT_FETCH_MAX_BYTES);
  s = s.replace(RESIDUAL_COMMENT_RE, ' ');
  s = s.replace(/<(script|style|noscript|template|svg|iframe|object|canvas|form|select|button)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ');
  // An UNCLOSED script/style (truncated body) would otherwise leak its source into the text.
  s = s.replace(/<(script|style)\b[^>]*>[\s\S]*$/gi, ' ');
  s = s.replace(/<\/?(?:p|div|section|article|header|footer|main|aside|nav|h[1-6]|ul|ol|li|tr|td|th|table|thead|tbody|blockquote|pre|hr|br|figure|figcaption|dl|dt|dd|title|body|html)\b[^>]*>/gi, '\n');
  s = s.replace(/<[^>]*>/g, ' ');
  s = decodeHtmlEntities(s);
  s = s.replace(RESIDUAL_COMMENT_RE, ' ').replace(RESIDUAL_TAG_RE, ' ');
  s = s
    .replace(/[ \t\f\v\u00a0\u200b]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return s.slice(0, HTML_TEXT_MAX_CHARS);
}

/** Does this response body look like an HTML document? Content type wins when it
 *  names one; otherwise the first bytes decide. Pure. */
export function looksLikeHtmlBody(body: string, contentType?: string): boolean {
  const ct = (contentType || '').trim();
  if (ct) {
    if (HTML_CONTENT_TYPE_RE.test(ct)) return true;
    if (/^text\/|json|xml|javascript|csv/i.test(ct)) return false;
  }
  return HTML_DOC_RE.test(body.slice(0, 512));
}

// ── Bounded LRU skip-host memo (403/429/JS-shell/challenge) ───────────────────

const plainHttpSkipHosts = new Map<string, number>();

function extractHostname(urlOrHost: string): string | null {
  const raw = String(urlOrHost ?? '').trim();
  if (!raw) return null;
  try {
    return new URL(raw).hostname.toLowerCase() || null;
  } catch {
    if (/^[a-z0-9.-]+$/i.test(raw)) return raw.toLowerCase();
    return null;
  }
}

/** Memoize a host that returned 403/429/JS-shell/bot-challenge so subsequent
 *  scrapes skip the plain-HTTP fast path for 60 min (bounded LRU, max 512). */
export function notePlainHttpSkipHost(urlOrHost: string, now: number = Date.now()): void {
  const host = extractHostname(urlOrHost);
  if (!host) return;
  if (plainHttpSkipHosts.has(host)) {
    plainHttpSkipHosts.delete(host);
  } else if (plainHttpSkipHosts.size >= PLAIN_HTTP_SKIP_MAX_HOSTS) {
    const oldest = plainHttpSkipHosts.keys().next().value;
    if (oldest !== undefined) plainHttpSkipHosts.delete(oldest);
  }
  plainHttpSkipHosts.set(host, now + PLAIN_HTTP_SKIP_TTL_MS);
}

/** True when `urlOrHost` is currently memoized in `plainHttpSkipHosts`. */
export function isPlainHttpSkipHost(urlOrHost: string, now: number = Date.now()): boolean {
  const host = extractHostname(urlOrHost);
  if (!host) return false;
  const exp = plainHttpSkipHosts.get(host);
  if (exp === undefined) return false;
  if (exp <= now) {
    plainHttpSkipHosts.delete(host);
    return false;
  }
  // Refresh LRU recency
  plainHttpSkipHosts.delete(host);
  plainHttpSkipHosts.set(host, exp);
  return true;
}

/** Test seam for clearing the plain-HTTP skip-host memo. */
export function clearPlainHttpSkipHostsForTest(): void {
  plainHttpSkipHosts.clear();
}

const BINARY_OR_PDF_PATH_RE = /\.(?:pdf|png|jpe?g|gif|webp|avif|svg|ico|bmp|tiff?|zip|tar|gz|tgz|bz2|xz|7z|rar|mp3|mp4|m4a|m4v|mov|avi|mkv|webm|wav|ogg|flac|woff2?|ttf|otf|eot|exe|dmg|pkg|deb|rpm|apk|iso|bin|docx?|xlsx?|pptx?)$/i;
const PDF_PATH_SEG_RE = /(^|\/)pdf(\/|$)/i;

/**
 * Pure eligibility check for the plain-HTTP parallel fast path.
 * Excludes non-http(s) URLs, SSRF-blocked targets, PDFs/binaries, curated
 * login-walled/special domains (`playbookFor`), Reddit (`isRedditScrapeUrl`),
 * and recently skip-memoized hosts (`plainHttpSkipHosts`).
 */
export function isEligibleForPlainHttpFastPath(url: string, now: number = Date.now()): boolean {
  if (!url || typeof url !== 'string') return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (safeFetchBlockedReason(url) !== null) return false;
  if (BINARY_OR_PDF_PATH_RE.test(parsed.pathname) || PDF_PATH_SEG_RE.test(parsed.pathname)) return false;
  if (playbookFor(url) !== null) return false;
  if (isRedditScrapeUrl(url)) return false;
  if (isPlainHttpSkipHost(parsed.hostname, now)) return false;
  return true;
}

// ── Hardened plain-HTTP GET ───────────────────────────────────────────────────

interface DirectFetchResult { body: string; status?: number; contentType?: string }

export interface DirectFetchDiag {
  status?: number;
  /** True once `axios.get` was actually invoked (false if blocked or aborted pre-GET). */
  fetched?: boolean;
  /** True when the target was deterministically refused by SSRF guards (shape or non-public resolved IP). */
  ssrfBlocked?: boolean;
  /** True when `axios.get` failed due to a request timeout (short fast-path timeout is retryable at 10 s). */
  timedOut?: boolean;
}

export interface DirectFetchOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Suppress per-attempt info logs (used on speculative parallel fast-path races). */
  silent?: boolean;
}

/** ONE bounded plain-HTTP GET. Public targets only (name-shape + resolved IP +
 *  socket-level `guardedLookup` on every redirect hop); no auth, no cookies. */
async function directFetchRaw(
  url: string,
  diag?: DirectFetchDiag,
  opts?: DirectFetchOptions,
): Promise<DirectFetchResult | null> {
  if (opts?.signal?.aborted) return null;
  const shapeBlocked = directFetchBlockedReason(url);
  const resolveBlocked = shapeBlocked ? null : await directFetchResolveBlockedReason(url);
  const blocked = shapeBlocked || resolveBlocked;
  if (blocked) {
    if (diag && (shapeBlocked || (resolveBlocked && !resolveBlocked.includes('ETIMEOUT')))) {
      diag.ssrfBlocked = true;
    }
    if (!opts?.silent) {
      logger.info(`web_pipe: direct fetch refused for "${url.slice(0, 60)}" — ${blocked}`);
    }
    return null;
  }
  if (opts?.signal?.aborted) return null;
  if (diag) diag.fetched = true;
  try {
    const r = await axios.get(url, {
      timeout: opts?.timeoutMs ?? DIRECT_FETCH_TIMEOUT_MS,
      ...(opts?.signal ? { signal: opts.signal } : {}),
      responseType: 'text',
      transformResponse: [(d: any) => d],
      maxContentLength: DIRECT_FETCH_MAX_BYTES,
      maxBodyLength: DIRECT_FETCH_MAX_BYTES,
      maxRedirects: MAX_REDIRECTS,
      httpAgent: guardedHttpAgent,
      httpsAgent: guardedHttpsAgent,
      beforeRedirect: (redirOpts: any) => {
        const next = typeof redirOpts?.href === 'string'
          ? redirOpts.href
          : `${redirOpts?.protocol || 'https:'}//${redirOpts?.hostname || ''}${redirOpts?.path || ''}`;
        const why = directFetchBlockedReason(next);
        if (why) throw new Error(`blocked redirect to a non-public target (${why})`);
      },
      headers: { Accept: 'text/html, text/plain, application/xhtml+xml, application/json;q=0.8, */*;q=0.5' },
    });
    if (diag) diag.status = r.status;
    if (typeof r.status === 'number' && r.status >= 400) return null;
    const body = (typeof r.data === 'string' ? r.data : JSON.stringify(r.data ?? '')) || '';
    if (!body.trim() || body.trimStart().startsWith('%PDF-')) return null;
    return { body, status: r.status, contentType: String(r.headers?.['content-type'] || '') };
  } catch (err: any) {
    if (opts?.signal?.aborted || err?.code === 'ERR_CANCELED') return null;
    if (diag) {
      diag.status = err?.response?.status;
      if (
        err?.code === 'ECONNABORTED'
        || err?.code === 'ETIMEDOUT'
        || /\btimeout\b/i.test(String(err?.message ?? ''))
      ) {
        diag.timedOut = true;
      }
    }
    if (!opts?.silent) {
      logger.info(`web_pipe: direct fetch failed for "${url.slice(0, 60)}" (${err?.message || err})`);
    }
    return null;
  }
}

/** The outcome of ONE bounded plain-HTTP read, as TEXT — never raw markup. */
export type DirectRead =
  | { kind: 'text'; text: string; html: boolean }
  | { kind: 'blocked' }  // a bot-challenge / interstitial: the host refused
  | { kind: 'none' };    // failed / empty / PDF / non-public target

/** ONE bounded plain-HTTP read converted to TEXT. An HTML body goes through
 *  htmlToText (so raw markup is never stored or digested); a challenge or an
 *  interstitial is reported as `blocked`, never converted into content. */
export async function directFetchReadableText(
  url: string,
  diag?: DirectFetchDiag,
  opts?: DirectFetchOptions,
): Promise<DirectRead> {
  const r = await directFetchRaw(url, diag, opts);
  if (!r) return { kind: 'none' };
  if (!looksLikeHtmlBody(r.body, r.contentType)) {
    const body = r.body.trim();
    return body ? { kind: 'text', text: body.slice(0, DIRECT_FETCH_MAX_BYTES), html: false } : { kind: 'none' };
  }
  if (looksLikeChallengePage(r.body)) {
    if (!opts?.silent) {
      logger.info(`web_pipe: direct fetch got a challenge/interstitial page for "${url.slice(0, 60)}" — reporting blocked`);
    }
    return { kind: 'blocked' };
  }
  const text = htmlToText(r.body);
  if (!text) return { kind: 'none' };
  if (!opts?.silent) {
    logger.info(`web_pipe: direct fetch read "${url.slice(0, 60)}" as HTML → ${text.length} chars of text from ${r.body.length} bytes`);
  }
  return { kind: 'text', text, html: true };
}

/** The raw-text shape used by text-like and JS-shell alternates. */
export async function directFetchText(
  url: string,
  diag?: DirectFetchDiag,
  opts?: DirectFetchOptions,
): Promise<string | null> {
  const r = await directFetchReadableText(url, diag, opts);
  if (r.kind !== 'text') return null;
  if (!opts?.silent) {
    logger.info(`web_pipe: direct fetch fallback ok for "${url.slice(0, 60)}" (${r.text.length} chars)`);
  }
  return r.text;
}

// ── Parallel Plain-HTTP vs. BrightData Fast Path ──────────────────────────────

export interface ScrapeFastPathOptions {
  /** Timeout for the speculative plain-HTTP leg (default 2,500 ms). */
  plainHttpTimeoutMs?: number;
  /** Minimum clean readable text chars required for plain-HTTP to beat BrightData early (default 500). */
  minFastPathChars?: number;
  /** Minimum chars required for BrightData to win early without waiting for plain-HTTP fallback (default 1). */
  minBrightDataUsableChars?: number;
  /** Minimum chars for plain-HTTP to serve as a fallback if BrightData fails/returns empty (default 200). */
  minFallbackChars?: number;
  /** Record `web_fetch_path` metric when plain-HTTP wins (default true). */
  recordMetric?: boolean;
  /** Allow real network plain-HTTP inside Jest even when `axios.get` is unmocked (default false). */
  allowRealNetworkInJest?: boolean;
  /** Skip the parallel plain-HTTP fast path (e.g. when a caller kill-switch disables direct HTML fetch). */
  disabled?: boolean;
  /** Optional clock for skip-host TTL checks in tests. */
  now?: number;
}

export interface ScrapeFastPathResult {
  text: string | null;
  winner: 'plain_http' | 'brightdata' | 'none';
  plainHttpAttempted: boolean;
  /** True when the plain-HTTP leg timed out on the short fast-path budget. */
  plainHttpTimedOut?: boolean;
  /** True ONLY when the plain-HTTP leg hit a deterministic rejection (HTTP 4xx/5xx,
   *  bot-challenge, JS-shell, or SSRF block) — false on short fast-path timeouts so
   *  callers can still run a longer direct fallback if BrightData also fails. */
  plainHttpTerminalReject?: boolean;
  plainHttpHtml?: boolean;
  plainHttpRead?: DirectRead;
  plainHttpStatus?: number;
  brightDataEmpty: boolean;
  brightDataRaw: string | null;
  brightDataElapsedMs: number;
}

export type PlainHttpFastPathResult = ScrapeFastPathResult;

function isUsableBrightData(val: string | null, minChars: number): val is string {
  if (typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (!trimmed || trimmed.length < minChars) return false;
  if (looksLikeJsShell(val) || isScrapeErrorResult(val) || trimmed.startsWith('%PDF-')) return false;
  return true;
}

function isAxiosGetMocked(): boolean {
  const fn = axios?.get as any;
  return Boolean(fn && (fn._isMockFunction === true || typeof fn.mock === 'object'));
}

/**
 * Race a bounded SSRF-safe plain-HTTP GET (2.5 s, zero retries) in parallel
 * with BrightData on eligible public URLs.
 *
 * - If plain-HTTP returns verified clean non-JS-shell, non-challenge readable
 *   text (`>= minFastPathChars`) first, immediately aborts BrightData, records
 *   `web_fetch_path` (`winner: 'plain_http'`), and returns it.
 * - If BrightData returns usable content first, immediately aborts plain-HTTP
 *   and returns BrightData's result (0 ms added latency on anti-bot/SPA hosts).
 * - If plain-HTTP hits 403/429/challenge/JS-shell, memoizes the host in
 *   `plainHttpSkipHosts` (60 min LRU) and seamlessly awaits BrightData.
 * - If BrightData returns empty/null/error and plain-HTTP returned readable text
 *   (>= `minFallbackChars`), returns plain-HTTP's text cleanly.
 */
export async function scrapeWithPlainHttpFastPath(
  url: string,
  callBrightData: (signal: AbortSignal) => Promise<string | null>,
  opts?: ScrapeFastPathOptions,
): Promise<ScrapeFastPathResult> {
  const minFastPathChars = opts?.minFastPathChars ?? MIN_FAST_PATH_CHARS;
  const minBrightDataUsableChars = opts?.minBrightDataUsableChars ?? 1;
  const minFallbackChars = opts?.minFallbackChars ?? 200;
  const plainTimeoutMs = opts?.plainHttpTimeoutMs ?? PLAIN_HTTP_FAST_PATH_TIMEOUT_MS;
  const shouldRecordMetric = opts?.recordMetric !== false;
  const skipUnmockedInJest = Boolean(process.env.JEST_WORKER_ID)
    && !isAxiosGetMocked()
    && opts?.allowRealNetworkInJest !== true;

  if (opts?.disabled || skipUnmockedInJest || !isEligibleForPlainHttpFastPath(url, opts?.now)) {
    const bdT0 = Date.now();
    const bdAbort = new AbortController();
    let bdRaw: string | null = null;
    try {
      const r = await callBrightData(bdAbort.signal);
      bdRaw = typeof r === 'string' ? r : null;
    } catch {
      bdRaw = null;
    }
    const bdElapsedMs = Date.now() - bdT0;
    const usable = isUsableBrightData(bdRaw, minBrightDataUsableChars);
    return {
      text: usable ? bdRaw : null,
      winner: usable ? 'brightdata' : 'none',
      plainHttpAttempted: false,
      plainHttpTimedOut: false,
      plainHttpTerminalReject: false,
      brightDataEmpty: !usable,
      brightDataRaw: bdRaw,
      brightDataElapsedMs: bdElapsedMs,
    };
  }

  const t0 = Date.now();
  const bdAbort = new AbortController();
  const plainAbort = new AbortController();
  const diag: DirectFetchDiag = {};

  let bdDone = false;
  let bdRaw: string | null = null;
  let bdElapsedMs = 0;

  let plainDone = false;
  let plainRead: DirectRead = { kind: 'none' };

  // Start BrightData synchronously BEFORE plain-HTTP's DNS await and attach a
  // single direct `.then` handler (no extra `.catch().then()` hops) so an
  // already-resolved cache/mock response aborts plain-HTTP before `axios.get` fires.
  let bdCallPromise: Promise<string | null>;
  try {
    const raw = callBrightData(bdAbort.signal);
    bdCallPromise = raw && typeof (raw as Promise<string | null>).then === 'function'
      ? raw
      : Promise.resolve(raw);
  } catch {
    bdCallPromise = Promise.resolve(null);
  }

  const plainPromise = directFetchReadableText(url, diag, {
    timeoutMs: plainTimeoutMs,
    signal: plainAbort.signal,
    silent: true,
  })
    .catch((): DirectRead => ({ kind: 'none' }))
    .then((r) => {
      plainDone = true;
      plainRead = r;
      if (
        !plainAbort.signal.aborted
        && (
          r.kind === 'blocked'
          || diag.status === 403
          || diag.status === 429
          || (r.kind === 'text' && looksLikeJsShell(r.text))
        )
      ) {
        notePlainHttpSkipHost(url, opts?.now);
      }
      return r;
    });

  const isCleanPlainFastWin = (r: DirectRead): r is { kind: 'text'; text: string; html: boolean } =>
    r.kind === 'text'
    && r.text.length >= minFastPathChars
    && !looksLikeJsShell(r.text)
    && !isScrapeErrorResult(r.text);

  const isPlainTerminalReject = (): boolean => Boolean(
    diag.ssrfBlocked
    || (typeof diag.status === 'number' && diag.status >= 400)
    || plainRead.kind === 'blocked'
    || (plainRead.kind === 'text' && looksLikeJsShell(plainRead.text)),
  );

  return await new Promise<ScrapeFastPathResult>((resolve) => {
    let settled = false;
    const finish = (res: ScrapeFastPathResult) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };

    const maybeFinishBoth = () => {
      if (!bdDone || !plainDone || settled) return;
      const bdUsable = isUsableBrightData(bdRaw, minBrightDataUsableChars);
      if (bdUsable) {
        finish({
          text: bdRaw,
          winner: 'brightdata',
          plainHttpAttempted: !!diag.fetched,
          plainHttpTimedOut: !!diag.timedOut,
          plainHttpTerminalReject: isPlainTerminalReject(),
          plainHttpRead: plainRead,
          plainHttpStatus: diag.status,
          brightDataEmpty: false,
          brightDataRaw: bdRaw,
          brightDataElapsedMs: bdElapsedMs,
        });
        return;
      }
      if (
        plainRead.kind === 'text'
        && plainRead.text.length >= minFallbackChars
        && !looksLikeJsShell(plainRead.text)
        && !isScrapeErrorResult(plainRead.text)
      ) {
        const elapsedMs = Date.now() - t0;
        if (shouldRecordMetric) {
          recordWebFetchPath(
            'scrape_as_markdown',
            { winner: 'plain_http', directOutcome: 'ok', fallback: true, plainHttpMs: elapsedMs, chars: plainRead.text.length, html: plainRead.html },
            elapsedMs,
          );
        }
        finish({
          text: plainRead.text,
          winner: 'plain_http',
          plainHttpAttempted: !!diag.fetched,
          plainHttpTimedOut: false,
          plainHttpTerminalReject: false,
          plainHttpHtml: plainRead.html,
          plainHttpRead: plainRead,
          plainHttpStatus: diag.status,
          brightDataEmpty: true,
          brightDataRaw: bdRaw,
          brightDataElapsedMs: bdElapsedMs,
        });
        return;
      }
      finish({
        text: null,
        winner: 'none',
        plainHttpAttempted: !!diag.fetched,
        plainHttpTimedOut: !!diag.timedOut,
        plainHttpTerminalReject: isPlainTerminalReject(),
        plainHttpRead: plainRead,
        plainHttpStatus: diag.status,
        brightDataEmpty: true,
        brightDataRaw: bdRaw,
        brightDataElapsedMs: bdElapsedMs,
      });
    };

    const onBdSettled = (v: unknown) => {
      bdDone = true;
      bdElapsedMs = Date.now() - t0;
      bdRaw = typeof v === 'string' ? v : null;
      if (settled) return;
      if (isUsableBrightData(bdRaw, minBrightDataUsableChars)) {
        plainAbort.abort();
        finish({
          text: bdRaw,
          winner: 'brightdata',
          plainHttpAttempted: !!diag.fetched,
          plainHttpTimedOut: plainDone ? !!diag.timedOut : false,
          plainHttpTerminalReject: plainDone ? isPlainTerminalReject() : false,
          plainHttpRead: plainDone ? plainRead : undefined,
          plainHttpStatus: diag.status,
          brightDataEmpty: false,
          brightDataRaw: bdRaw,
          brightDataElapsedMs: bdElapsedMs,
        });
        return;
      }
      maybeFinishBoth();
    };

    bdCallPromise.then(onBdSettled, () => onBdSettled(null));

    void plainPromise.then((r) => {
      if (settled) return;
      if (isCleanPlainFastWin(r)) {
        const elapsedMs = Date.now() - t0;
        bdAbort.abort();
        if (shouldRecordMetric) {
          recordWebFetchPath(
            'scrape_as_markdown',
            { winner: 'plain_http', directOutcome: 'ok', plainHttpMs: elapsedMs, chars: r.text.length, html: r.html },
            elapsedMs,
          );
        }
        finish({
          text: r.text,
          winner: 'plain_http',
          plainHttpAttempted: !!diag.fetched,
          plainHttpTimedOut: false,
          plainHttpTerminalReject: false,
          plainHttpHtml: r.html,
          plainHttpRead: r,
          plainHttpStatus: diag.status,
          brightDataEmpty: bdDone ? !isUsableBrightData(bdRaw, minBrightDataUsableChars) : false,
          brightDataRaw: bdDone ? bdRaw : null,
          brightDataElapsedMs: bdDone ? bdElapsedMs : 0,
        });
        return;
      }
      maybeFinishBoth();
    });
  });
}

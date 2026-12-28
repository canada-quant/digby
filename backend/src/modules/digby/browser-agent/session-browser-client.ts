/**
 * session-browser-client.ts (ticket ea3ad8a8) — the backend's HTTP client for
 * the hosted hardened browser service.
 *
 * The service is a standalone pinned-Chromium container (browser-service/);
 * this module is the pure-HTTP caller: it derives the SAME per-session HMAC
 * token the service derives (secret shared via env), and POSTs actions.
 *
 * All routing decisions live in the router/driver — this module never decides
 * anything, it just talks HTTP. No Playwright import on the backend side.
 */

import { reduceErrorText, reduceObsUrls, withLinkRefs } from './report-guard';
import axios, { AxiosInstance } from 'axios';
import logger from '../../../utils/logger';

export const BROWSER_SERVICE_ENABLED = () =>
  /^(1|true|yes)$/i.test(process.env.BROWSER_SERVICE_ENABLED || '');

export const BROWSER_SERVICE_URL = () =>
  process.env.BROWSER_SERVICE_URL || 'http://browser-service:3100';

const BROWSER_SERVICE_SECRET = () => process.env.BROWSER_SERVICE_SECRET || '';

/** Derived token cache (per session key) — HMAC is cheap but we memoize anyway. */
const tokenCache = new Map<string, string>();

export function sessionBrowserToken(sessionKey: string): string {
  const cached = tokenCache.get(sessionKey);
  if (cached) return cached;
  const secret = BROWSER_SERVICE_SECRET();
  if (!secret) return '';
  // Keep the derivation in sync with browser-service/src/core.ts tokenFor().
  // crypto is imported lazily so this module stays importable in test envs
  // that mock child_process but not crypto (it's a Node builtin — always there).
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { createHmac } = require('crypto') as typeof import('crypto');
  const token = createHmac('sha256', secret).update(`ctx:${sessionKey}`).digest('hex');
  tokenCache.set(sessionKey, token);
  return token;
}

function client(sessionKey: string, timeoutMs = 60_000): { http: AxiosInstance; token: string } | null {
  const token = sessionBrowserToken(sessionKey);
  if (!token) {
    logger.warn('session-browser: BROWSER_SERVICE_SECRET unset — hosted browser unavailable');
    return null;
  }
  const http = axios.create({
    baseURL: BROWSER_SERVICE_URL(),
    timeout: timeoutMs,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  });
  return { http, token };
}

export interface SessionBrowserTab {
  /** Stable tab id (service ≥ ticket c8c54edb). Absent from an older service. */
  id?: string;
  index: number;
  url: string;
  title: string;
  active: boolean;
}

export interface SessionBrowserAction {
  name: string;
  url?: string;
  format?: 'text' | 'html' | 'snapshot';
  selector?: string;
  ref?: string;
  element?: string;
  text?: string;
  clear?: boolean;
  submit?: boolean;
  value?: string;
  label?: string;
  index?: number;
  key?: string;
  modifiers?: string[];
  seconds?: number;
  direction?: string;
  amount?: number;
  reasoning?: string;
  /** AGT-4 — action 'input': one user input event during an in-app takeover
   *  (browser-service TakeoverInput). Never logged on either side. */
  input?: Record<string, unknown>;
  /** Fast live-view JPEG encoding for screenshot action. */
  imageFormat?: 'png' | 'jpeg';
  quality?: number;
  /** Tab index for switch_tab / close_tab / per-tab targeting. */
  tabIndex?: number;
  /** Ticket c8c54edb — stable tab id for per-tab targeting (wins over tabIndex;
   * the action never moves the context's active tab). */
  tabId?: string;
  activate?: boolean;
  newTab?: boolean;
  /** Serialized Playwright storageState JSON for import_state. */
  stateJson?: string;
  /** Apply the state only while no tab is open in the context (ticket c8c54edb). */
  onlyWhenEmpty?: boolean;
  /** Optional explicit BrightData proxy override on navigate. */
  useProxy?: boolean;
  /** Ticket 9a4ee7d5 — action 'pdf': raw HTML document to render instead of
   * navigating a url (an email's HTML body). Exactly one of url | html. */
  html?: string;
  /** Action 'viewport': resize hosted browser viewport (e.g. mobile 390×780). */
  width?: number;
  height?: number;
  /** Ticket b887f84b — action 'upload': the file to set on the page's file input. */
  file?: { name: string; mimeType: string; dataBase64: string };
}

export interface SessionBrowserActionResponse {
  ok: boolean;
  action: string;
  url?: string;
  content?: string;
  screenshotBase64?: string;
  /** Ticket 9a4ee7d5 — action 'pdf': the printed page as base64 PDF bytes
   * (the caller mints the GeneratedFile row; bytes never reach the agent). */
  pdfBase64?: string;
  /** Raw PDF byte count for the pdf action (pre-base64). */
  pdfBytes?: number;
  /** Ticket 3676aa63 — action 'download': the fetched file's bytes (base64),
   *  its byte count, the server-suggested file name and its MIME type (mime). */
  downloadBase64?: string;
  downloadBytes?: number;
  filename?: string;
  mime?: string;
  tabs?: SessionBrowserTab[];
  /** Ticket c8c54edb — stable id of the tab the action was applied to (when
   *  the service reports one: navigate / new_tab / switch_tab / close_tab). */
  tabId?: string;
  links?: Array<{ text: string; href: string }>;
  error?: string;
  truncated?: boolean;
  /**
   * Machine-readable failure class from the service (ticket 169d5080). The
   * service now answers a NON-2xx status for a failed action, so the class is
   * forwarded here instead of being flattened into a bare `error` string.
   */
  errorCode?: string;
  /** The HTTP status the service answered (200 on success). */
  status?: number;
  /** True when routed via the BrightData escalation proxy. */
  proxyUsed?: boolean;
  /** True when this action triggered automatic escalation to BrightData proxy. */
  proxyEscalated?: boolean;
  /** Machine-readable bot-block reason that triggered BrightData escalation. */
  proxyReason?: string;
  /** BrightData zone name when proxied (never contains secrets). */
  proxyZone?: string;
}

/** Authenticated SSE stream endpoint for a session's real-time CDP screencast.
 *  `tabId` (ticket c8c54edb) pins the stream to one run's tab in the shared context. */
export function sessionBrowserStreamConfig(
  sessionKey: string,
  quality = 72,
  tabId?: string | null,
): { url: string; token: string } | null {
  const token = sessionBrowserToken(sessionKey);
  if (!token) return null;
  const q = Math.max(30, Math.min(95, Math.round(quality) || 72));
  const base = BROWSER_SERVICE_URL().replace(/\/+$/, '');
  const tab = tabId ? `&tabId=${encodeURIComponent(tabId)}` : '';
  return {
    url: `${base}/v1/stream?sessionId=${encodeURIComponent(sessionKey)}&quality=${q}${tab}`,
    token,
  };
}

/** Execute one browser action in the session's own persistent context.
 * @param refScope Review round 11 (main product line): the run scope link references are made under;
 *  none: no reference is made (fail closed). */
export async function sessionBrowserAction(
  sessionKey: string,
  action: SessionBrowserAction,
  timeoutMs = 60_000,
  refScope?: string | null,
): Promise<SessionBrowserActionResponse> {
  const c = client(sessionKey, timeoutMs);
  if (!c) return { ok: false, action: action.name, error: 'hosted browser service not configured (BROWSER_SERVICE_SECRET unset)' };
  try {
    const res = await c.http.post('/v1/action', { sessionId: sessionKey, action });
    const data = res.data as SessionBrowserActionResponse;
    // an executor may answer 200 with ok:false — the same error text, reduced alike (ticket eebeef31)
    // ticket eebeef31: the service's page URL and its tabs' are reduced here, where the
    // hosted service's answer enters the agent — every hosted reader gets the reduced form
    return { ...reduceObsUrls(withLinkRefs(data, refScope)), ...(data?.error ? { error: reduceErrorText(data.error).slice(0, 500) } : {}), status: res.status };
  } catch (e: unknown) {
    // Ticket 169d5080: the service answers a NON-2xx status for a real failure
    // (invalid/incomplete URL, missing selector, element action failed, page
    // failed to render, oversized screenshot, at capacity). axios throws on
    // those, so the body is the ONLY place the class + partial content live —
    // keep them instead of collapsing everything into a bare string.
    const err = e as {
      response?: { status?: number; data?: Partial<SessionBrowserActionResponse> };
      message?: string;
    };
    const data = err.response?.data;
    if (data && typeof data === 'object') {
      // a non-2xx answer carries the page URL and the tabs' too: reduced alike (ticket eebeef31)
      return {
        ...reduceObsUrls(withLinkRefs(data as SessionBrowserActionResponse, refScope)),
        ok: false,
        action: data.action || action.name,
        status: err.response?.status,
        error: reduceErrorText(data.error || `hosted browser service error (HTTP ${err.response?.status ?? '?'})`).slice(0, 500),
      };
    }
    const detail = err.message || String(e);
    return {
      ok: false,
      action: action.name,
      status: err.response?.status,
      error: reduceErrorText(`hosted browser service error: ${detail}`).slice(0, 500),
    };
  }
}

/** Close the session's context (state persists — next call resumes it). */
export async function sessionBrowserClose(sessionKey: string): Promise<void> {
  const c = client(sessionKey, 15_000);
  if (!c) return;
  try {
    await c.http.post('/v1/close', { sessionId: sessionKey });
  } catch {
    /* best-effort: the service's idle reaper also closes idle contexts */
  }
}

// ── Unreachable-dependency observability (ticket 940c69e5, 2026-11-25) ───────
// A configured dependency going dark must not be SILENT. When
// BROWSER_SERVICE_ENABLED is set the router probes /health before selecting
// the hosted driver — and this probe used to swallow every failure. A coding
// box whose workers carry the env but has NO browser-service container (its
// deploy script never provisioned base services) failed every session_browser
// with "getaddrinfo EAI_AGAIN browser-service" for 1h+ while ZERO
// app_error_logs rows landed — get_fleet_telemetry view 'errors' reads that
// table, so platform-side the outage did not exist. Emit a throttled warn row
// (the DB transport persists warn+): first failure immediately, then at most
// one per interval, so a per-task probe cannot spam the table during a
// sustained outage but the outage stays visible where errors are triaged.
const BROWSER_SERVICE_UNREACHABLE_WARN_INTERVAL_MS = 10 * 60_000;
let lastBrowserServiceWarnAt = 0;

function warnBrowserServiceUnreachable(e: unknown): void {
  if (!BROWSER_SERVICE_ENABLED()) return; // flag off → not a configured dependency
  const now = Date.now();
  if (now - lastBrowserServiceWarnAt < BROWSER_SERVICE_UNREACHABLE_WARN_INTERVAL_MS) return;
  lastBrowserServiceWarnAt = now;
  const detail = (e as { message?: string }).message || String(e);
  logger.warn(
    `browser-service unreachable while BROWSER_SERVICE_ENABLED=1 — hosted browser driver unavailable, routing falls back to other drivers: ${detail}`,
    { source: 'session-browser-client', url: BROWSER_SERVICE_URL(), ticket: '940c69e5' },
  );
}

/** Cheap liveness probe — used by the router before selecting the hosted driver. */
export async function sessionBrowserAvailable(sessionKey: string): Promise<boolean> {
  const c = client(sessionKey, 3_000);
  if (!c) return false;
  try {
    const res = await c.http.get('/health');
    return res.status === 200 && res.data?.ok === true;
  } catch (e: unknown) {
    // Ticket 940c69e5: probe failure = unavailable, but never SILENT while the
    // dependency is configured (warnBrowserServiceUnreachable above).
    warnBrowserServiceUnreachable(e);
    return false;
  }
}

/** Test hook: clear the token memo (tokens are secret-derived, stable per key). */
export function __resetTokenCacheForTests(): void {
  tokenCache.clear();
}

/** Test hook (ticket 940c69e5): reset the unreachable-warn throttle. */
export function __resetBrowserServiceWarnForTests(): void {
  lastBrowserServiceWarnAt = 0;
}

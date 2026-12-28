/**
 * Reconnect legibility (ticket eda9119a — Edge, "Connection lost — retrying… ·
 * 1m 16s" with no recovery and no reason shown).
 *
 * The reconnect loop itself is deliberately unbounded (guest-reconnect.ts:
 * fast retries, then a slow phase every 15 s that reconciles with the server
 * first — a deploy window outlasts any short budget, prod incident
 * 2026-07-22). What was missing is what the OWNER could not tell from the
 * banner: how many retries have run, WHY the stream keeps failing, and what
 * to do. EventSource exposes no status code or network error, so after the
 * fast retries this runs ONE small reachability probe (same-origin + the
 * public /api/health) and classifies the drop:
 *
 *   offline      — navigator.onLine is false
 *   network      — not even the page's own origin answers (nothing reachable)
 *   unreachable  — the origin answers but Digby's API does not: a browser
 *                  extension / security setting / corporate proxy is blocking
 *                  it, or Digby itself is down
 *   server       — the API answers with an HTTP 5xx (Digby is struggling)
 *   stream       — the API is healthy, only the live stream is cut (the
 *                  classic extension / proxy / Edge-security signature)
 *
 * The diagnosis is INFORMATIONAL ONLY — it never changes the retry control
 * flow (a probe failure is just 'unknown'). Pure halves are unit-tested in
 * stream-reconnect-status.test.ts; the view wiring in
 * stream-drops-wiring.test.ts. Zero-disclosure: the hints name no vendor,
 * endpoint or internal seat.
 */

/** Status line while a dropped stream is being re-attached (the attempt number is 1-based). */
export function reconnectStatusLine(attempts: number, slow: boolean): string {
  const n = attempts + 1;
  return slow ? `Connection lost — retrying (attempt ${n})…` : `Reconnecting… (attempt ${n})`;
}

export type StreamDropDiagnosis = 'offline' | 'network' | 'unreachable' | 'server' | 'stream' | 'unknown';

/** What the two probes saw. 'fail' = the fetch threw (network level), a number = the HTTP status. */
export interface ReachabilityReading {
  sameOrigin: 'ok' | 'fail';
  api: 'ok' | 'fail' | number;
}

export function classifyStreamDrop(reading: ReachabilityReading | null, onLine: boolean = true): StreamDropDiagnosis {
  if (!onLine) return 'offline';
  if (!reading) return 'unknown';
  // The API probe decides first: a same-origin HEAD can be filtered while the API answers.
  if (reading.api === 'fail') return reading.sameOrigin === 'fail' ? 'network' : 'unreachable';
  if (reading.api === 'ok') return 'stream';
  if (reading.api >= 500) return 'server';
  return 'stream';
}

/** The plain-language line under the status (undefined for 'unknown': nothing new to say). */
export function streamDropHint(diagnosis: StreamDropDiagnosis): string | undefined {
  switch (diagnosis) {
    case 'offline':
      return 'You appear to be offline. Digby will reconnect when the network is back.';
    case 'network':
      return 'This browser cannot reach the network right now. Check your connection.';
    case 'unreachable':
      return 'Digby cannot be reached from this browser. A browser extension, a security setting or a corporate proxy may be blocking it — try reloading in a private window.';
    case 'server':
      return 'Digby is having trouble on the server side right now — retrying.';
    case 'stream':
      return 'Digby is reachable but the live stream keeps getting cut off. This is usually a browser extension, a security setting or a corporate proxy — try reloading in a private window.';
    default:
      return undefined;
  }
}

export const REACHABILITY_PROBE_TIMEOUT_MS = 6_000;

/**
 * The public, unauthenticated health route. The backend serves it at
 * `<api base>/health` (app.ts: /api/health), NOT under the /digby prefix the
 * chat routes use — so this must not go through apiPrefix().
 */
export function healthUrl(now: number = Date.now()): string {
  const apiBase = (process.env.NEXT_PUBLIC_API_URL || 'http://localhost:4000/api').replace(/\/+$/, '');
  return `${apiBase}/health?_t=${now}`;
}

async function probeOne(fetchFn: typeof fetch, url: string, init: RequestInit, timeoutMs: number): Promise<'ok' | 'fail' | number> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetchFn(url, { ...init, cache: 'no-store', signal: ctl.signal });
    return r.ok ? 'ok' : r.status;
  } catch {
    return 'fail';
  } finally {
    clearTimeout(t);
  }
}

/**
 * Probe the page's own origin (HEAD /) and Digby's /health. Never throws;
 * null when no fetch is available (SSR). `fetchFn`, `origin`, `onLine` and
 * `now` are injectable for the tests.
 */
export async function probeReachability(deps: {
  fetchFn?: typeof fetch | null;
  origin?: string;
  onLine?: boolean;
  now?: number;
  /** Probe timeout per request (tests shorten it). */
  timeoutMs?: number;
} = {}): Promise<{ reading: ReachabilityReading | null; onLine: boolean }> {
  const fetchFn = deps.fetchFn !== undefined ? deps.fetchFn : (typeof fetch !== 'undefined' ? fetch : null);
  const onLine = deps.onLine ?? (typeof navigator !== 'undefined' ? navigator.onLine : true);
  if (!fetchFn) return { reading: null, onLine };
  const timeoutMs = deps.timeoutMs ?? REACHABILITY_PROBE_TIMEOUT_MS;
  const origin = deps.origin ?? (typeof window !== 'undefined' ? window.location.origin : '');
  const sameOrigin = origin
    ? await probeOne(fetchFn, `${origin}/`, { method: 'HEAD' }, timeoutMs)
    : 'ok';
  const api = await probeOne(fetchFn, healthUrl(deps.now), { method: 'GET' }, timeoutMs);
  return { reading: { sameOrigin: sameOrigin === 'ok' ? 'ok' : 'fail', api }, onLine };
}

/** One call for the view: probe + classify + hint (never throws). */
export async function diagnoseStreamDrop(deps: Parameters<typeof probeReachability>[0] = {}): Promise<{ diagnosis: StreamDropDiagnosis; hint?: string }> {
  try {
    const { reading, onLine } = await probeReachability(deps);
    const diagnosis = classifyStreamDrop(reading, onLine);
    return { diagnosis, hint: streamDropHint(diagnosis) };
  } catch {
    return { diagnosis: 'unknown' };
  }
}

/** True for a status line that is a reconnect status (the hint renders only under these). */
export function isReconnectStatus(status: string | undefined | null): boolean {
  return !!status && (status.startsWith('Connection lost — retrying') || status.startsWith('Reconnecting…'));
}

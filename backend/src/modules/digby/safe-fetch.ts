/**
 * Shared guarded outbound fetch — ONE SSRF policy for every fetch of an
 * untrusted URL.
 *
 * WHY THIS FILE EXISTS. Several call sites fetch URLs that arrive from untrusted
 * input (a scraped search result, a `[PDF](…)` citation in a model transcript, a
 * model-chosen image link, a search-engine redirect payload). Before this leaf,
 * each one either fetched blindly or carried its own partial guard, and the
 * copies drifted apart. `coding/web-pipe.ts` already imports
 * `extractPdfTextFromUrl` from `mcp-search.ts`, so the PDF path could not borrow
 * web-pipe's guard without an import cycle. The fix is this leaf: it imports
 * nothing but node builtins + axios, so every caller can share it.
 *
 * THE THREAT MODEL (what each rule stops):
 *   - `file:`/`ftp:`/`gopher:`/`data:` — a non-http scheme never reaches the
 *     socket.
 *   - `user:pass@host` — credentials smuggled into the authority.
 *   - an IP-literal host — the caller could address loopback/RFC1918/link-local
 *     (incl. the cloud metadata service at 169.254.169.254) directly. The WHATWG
 *     URL parser normalises decimal/hex/short IPv4 spellings (`2130706433`,
 *     `0x7f.1`) to dotted form first, so they are refused too.
 *   - a `localhost`/`.localhost`/`.local`/`.internal` host — names that resolve
 *     inside the instance's own network by convention.
 *   - a non-80/443 port — internal service ports are only reachable if the URL
 *     is allowed to choose the port.
 *   - a PUBLIC-LOOKING NAME that RESOLVES to a private address (`localtest.me`,
 *     `<ip>.nip.io`, a dotless docker-compose service name) — the name-shape
 *     rules cannot see this, so `safeFetchResolveVerdict` resolves and judges
 *     the ANSWER.
 *   - a DNS REBIND between the check and the connect, or a 30x hop to an
 *     internal target — `guardedLookup` runs per SOCKET CONNECTION and hands
 *     the socket only an address it has judged (so every redirect hop is
 *     covered too), and each hop's URL is re-checked before it is followed.
 *   - unbounded time / bytes — every call carries a timeout, a redirect cap and
 *     a byte ceiling, so a hostile or merely huge response cannot occupy the
 *     worker.
 *
 * FAIL-CLOSED ON LOOKUP ERROR, EXCEPT "THE NAME DOES NOT EXIST". A lookup that
 * fails for any reason OTHER than ENOTFOUND/ENODATA is a REFUSAL: the name may
 * resolve on the next attempt, so treating a timeout/servfail as "public" would
 * turn this guard into a no-op in exactly the path where it IS the SSRF
 * defence. A name that genuinely does not exist stays fail-open — it cannot be
 * connected to at all, and if it suddenly resolves by connect time the socket
 * lookup (`guardedLookup`) judges that answer anyway. An address we DID get is
 * always judged.
 *
 * TWO REFUSAL TAXONOMIES, NEVER MIXED. A non-public ANSWER is attacker evidence
 * and carries `REFUSED_TARGET_MARKER`. An unresolvable name is OPERATIONAL
 * evidence and carries `RESOLVER_UNAVAILABLE_MARKER`, so a DNS outage is never
 * logged as an SSRF attempt. Both are marker-tagged in the MESSAGE because the
 * transport (`follow-redirects`) re-wraps anything thrown inside
 * `beforeRedirect`, so the error CLASS does not survive to the caller.
 *
 * NO INTERNAL-URL ALLOWLIST. Every caller here handles model- or web-supplied
 * URLs; there is deliberately no switch that re-opens private targets for them.
 *
 * KNOWN LIMIT — OUTBOUND PROXY. When an `HTTP(S)_PROXY` environment variable
 * routes these requests through a forward proxy, the transport connects to the
 * PROXY, so the per-socket address check judges the proxy and the target name is
 * resolved by the proxy. The pre-flight resolve and the per-hop name-shape check
 * still run; the connect-time rebind defence does not.
 *
 * This module logs nothing: callers own their message shape (the PDF path's
 * one-warn-per-target line is a pinned contract, see the log-signal tests).
 */

import axios from 'axios';
import * as net from 'node:net';
import * as dns from 'node:dns';
import * as http from 'node:http';
import * as https from 'node:https';

/** Redirect hops a guarded fetch will follow before giving up. */
export const SAFE_FETCH_MAX_REDIRECTS = 3;

/** Why a plain outbound fetch must NOT be made to this URL, or null when it is
 *  a public http(s) target. Pure (no DNS) — the resolved-address half is
 *  `safeFetchResolveVerdict`. */
export function safeFetchBlockedReason(raw: string): string | null {
  let u: URL;
  try { u = new URL(String(raw ?? '').trim()); } catch { return 'not a valid absolute URL'; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return `unsupported scheme ${u.protocol}`;
  if (u.username || u.password) return 'URL carries credentials';
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return 'no host';
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.localhost')) return `private hostname ${host}`;
  // Every IP literal is refused — a hostname the resolver can judge is the only
  // shape a guarded fetch should reach (this covers 127/8, 10/8, 192.168/16,
  // 172.16/12, 169.254/16 link-local, ::1 and every IPv6 literal).
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(':')) return `IP-literal host ${host}`;
  if (u.port && u.port !== '80' && u.port !== '443') return `non-standard port ${u.port}`;
  return null;
}

/** Expand an IPv6 address into its EIGHT 16-bit groups, or null when the text
 *  is not a well-formed address. Group-based on purpose: `::ffff:7f00:1`,
 *  `0:0:0:0:0:ffff:7f00:1` and `::ffff:127.0.0.1` are the SAME address in
 *  different spellings, and a textual match that recognises one of them would
 *  classify the others as public. */
function ipv6Groups(raw: string): number[] | null {
  let s = String(raw || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  s = s.split('%')[0]; // drop an IPv6 zone id (fe80::1%eth0)
  if (!s.includes(':')) return null;
  // Normalise a trailing dotted-quad into two hex groups so the rest is uniform.
  const dq = s.match(/^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (dq) {
    const v = [dq[2], dq[3], dq[4], dq[5]].map(Number);
    if (v.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    s = `${dq[1]}${((v[0] << 8) | v[1]).toString(16)}:${((v[2] << 8) | v[3]).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const parseGroups = (part: string): number[] | null => {
    if (part === '') return [];
    const out: number[] = [];
    for (const g of part.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };
  const head = parseGroups(halves[0]);
  if (!head) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const tail = parseGroups(halves[1]);
  if (!tail) return null;
  const fill = 8 - head.length - tail.length;
  if (fill < 1) return null;
  return [...head, ...new Array(fill).fill(0), ...tail];
}

/** Judge the EIGHT expanded groups. Every rule is expressed on the NUMERIC
 *  groups (bit masks over the prefix), so no spelling can slip past it — e.g.
 *  site-local is the whole `fec0::/10` (`fec0`–`feff`), not just the literal
 *  `fec0` hextet. */
function ipv6GroupsNonPublic(g: number[]): boolean {
  const first = g[0];
  if ((first & 0xff00) === 0xff00) return true;   // multicast ff00::/8
  if ((first & 0xffc0) === 0xfe80) return true;   // link-local fe80::/10
  if ((first & 0xfe00) === 0xfc00) return true;   // unique-local fc00::/7 (incl. fd00::/8)
  if ((first & 0xffc0) === 0xfec0) return true;   // site-local fec0::/10 (deprecated, still routable internally)
  const headZero = (n: number) => g.slice(0, n).every((x) => x === 0);
  if (headZero(8)) return true;                   // ::  (unspecified)
  if (headZero(7) && g[7] === 1) return true;     // ::1 (loopback)
  // Every embedded-IPv4 shape is judged by the IPv4 destination it reaches.
  const embedded = (hi: number, lo: number) =>
    isPrivateAddress(`${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`);
  if (headZero(5) && g[5] === 0xffff) return embedded(g[6], g[7]);   // ::ffff:a.b.c.d   (IPv4-mapped)
  if (headZero(4) && g[4] === 0xffff) return embedded(g[6], g[7]);   // ::ffff:0:a.b.c.d (IPv4-translated)
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) {
    return embedded(g[6], g[7]);                                     // 64:ff9b::/96     (NAT64)
  }
  // Transition / translation prefixes that carry an IPv4 destination in a
  // shape the embedded-IPv4 checks above do not decode (or that is
  // operator-defined). Refused OUTRIGHT — a judged-public guess here could
  // reach an internal IPv4 host through a relay or translator:
  if (g[0] === 0x2002) return true;                                  // 2002::/16        (6to4)
  if (g[0] === 0x2001 && g[1] === 0x0000) return true;               // 2001::/32        (Teredo)
  if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 0x0001) return true; // 64:ff9b:1::/48 (local-use NAT64)
  if (headZero(6)) return embedded(g[6], g[7]);                      // ::a.b.c.d        (IPv4-compatible, deprecated)
  return false;
}

/** True when an IP address is NOT a public internet address. Pure.
 *
 *  `safeFetchBlockedReason` is NAME-SHAPE only — it refuses IP literals and
 *  `.local`-ish names but never resolves, so a public hostname that points
 *  somewhere private passes it. This classifier is the missing half: it judges
 *  the RESOLVED address, both before the fetch and inside the connection-level
 *  `guardedLookup` below (which runs per socket, so every redirect hop is
 *  covered too). Numeric only — `net.isIPv4`/`net.isIPv6` decide the family,
 *  then octet / 16-bit-group arithmetic decides the range. */
export function isPrivateAddress(ip: string): boolean {
  const addr = String(ip || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!addr) return true;
  if (net.isIPv4(addr)) {
    const p = addr.split('.').map(Number);
    if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = p;
    if (a === 0 || a === 10 || a === 127) return true;          // this-network / RFC1918 / loopback
    if (a === 169 && b === 254) return true;                    // link-local (cloud metadata)
    if (a === 172 && b >= 16 && b <= 31) return true;           // RFC1918
    if (a === 192 && (b === 168 || b === 0)) return true;       // RFC1918 / IETF assignments
    if (a === 100 && b >= 64 && b <= 127) return true;          // CGNAT 100.64/10
    if (a === 198 && (b === 18 || b === 19)) return true;       // benchmarking
    if (a >= 224) return true;                                  // multicast / reserved / broadcast
    return false;
  }
  if (net.isIPv6(addr)) {
    // ONE decision path: expand to the eight numeric groups, then judge THOSE.
    const groups = ipv6Groups(addr);
    if (!groups) return true; // unparseable — refuse rather than guess
    return ipv6GroupsNonPublic(groups);
  }
  return true; // unparseable — refuse rather than guess
}

/** Resolver error codes that mean "the name genuinely does not exist". ONLY
 *  these two are fail-open (see the file header). EVERY other lookup error —
 *  transient, unknown, or no code at all — is a REFUSAL. */
const NONEXISTENT_CODES = new Set(['ENOTFOUND', 'ENODATA']);

/** Bounded wall-clock cap on pre-flight DNS resolution so a hung resolver
 *  never stalls plain-HTTP or guarded fetches. */
export const SAFE_FETCH_DNS_TIMEOUT_MS = 1_500;

/** How a resolved-address refusal should be classified. `non-public` is
 *  ATTACKER evidence (a name that points inside the network);
 *  `resolver-unavailable` is OPERATIONAL evidence (DNS is sick) and must never
 *  be recorded as an SSRF attempt. */
export type ResolveRefusalKind = 'non-public' | 'resolver-unavailable';

/** Name-shape check, then resolve the host (bounded by `timeoutMs`, default
 *  1,500 ms) and judge EVERY answer. Returns the refusal (with its kind) or
 *  null when the target may be fetched. Not pure (DNS). */
export async function safeFetchResolveVerdict(
  raw: string,
  timeoutMs: number = SAFE_FETCH_DNS_TIMEOUT_MS,
): Promise<{ reason: string; kind: ResolveRefusalKind } | null> {
  const shape = safeFetchBlockedReason(raw);
  if (shape) return { reason: shape, kind: 'non-public' };
  let host: string;
  try { host = new URL(String(raw ?? '').trim()).hostname.toLowerCase().replace(/^\[|\]$/g, ''); } catch { return { reason: 'not a valid absolute URL', kind: 'non-public' }; }
  let answers: Array<{ address: string }>;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const lookupPromise = dns.promises.lookup(host, { all: true });
    // Prevent a late rejection after timeout from surfacing as unhandledRejection.
    lookupPromise.catch(() => undefined);
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(Object.assign(new Error(`DNS lookup timed out after ${timeoutMs}ms`), { code: 'ETIMEOUT' }));
      }, Math.max(1, timeoutMs));
      (timer as { unref?: () => void })?.unref?.();
    });
    answers = await Promise.race([lookupPromise, timeoutPromise]);
  } catch (err: any) {
    const code = String(err?.code || '');
    if (NONEXISTENT_CODES.has(code)) return null; // the name does not exist — unreachable, not a refusal
    return {
      reason: `could not resolve ${host} (${code || 'no resolver code'}) — refusing rather than fetching an unverified host`,
      kind: 'resolver-unavailable',
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (!Array.isArray(answers) || !answers.length) {
    return { reason: `could not resolve ${host} (no addresses) — refusing rather than fetching an unverified host`, kind: 'resolver-unavailable' };
  }
  for (const a of answers) {
    if (isPrivateAddress(String(a?.address || ''))) {
      return { reason: `hostname ${host} resolves to the non-public address ${a?.address}`, kind: 'non-public' };
    }
  }
  return null;
}

/** Reason-only form of `safeFetchResolveVerdict` (null = may be fetched). */
export async function safeFetchResolveBlockedReason(
  raw: string,
  timeoutMs: number = SAFE_FETCH_DNS_TIMEOUT_MS,
): Promise<string | null> {
  const verdict = await safeFetchResolveVerdict(raw, timeoutMs);
  return verdict ? verdict.reason : null;
}

/** The marker every NON-PUBLIC refusal message carries (attacker evidence). */
export const REFUSED_TARGET_MARKER = 'refused non-public target';

/** Operational counterpart: the host could not be resolved (DNS is sick, the
 *  resolver is unreachable). NOT an SSRF signal. */
export const RESOLVER_UNAVAILABLE_MARKER = 'unresolved host (resolver unavailable)';

/** A DNS lookup that refuses to hand a non-public address to the socket.
 *  Attached to the agents below, so it runs for EVERY connection — including
 *  each redirect hop. The socket connects only to an address judged in THIS
 *  callback, so there is no window between "checked" and "connected": that is
 *  what makes the guard hold against a hostname→private-IP rebind.
 *
 *  The refusal carries `REFUSED_TARGET_MARKER` (a rebind is the strongest
 *  attack shape and must be visible as one). A plain resolver failure is passed
 *  through as itself — it is an outage, not a refusal. */
export function guardedLookup(hostname: string, options: any, callback: any): void {
  const wantAll = !!(options && typeof options === 'object' && options.all);
  dns.lookup(hostname, { ...(typeof options === 'object' ? options : {}), all: true } as any, (err: any, addresses: any) => {
    if (err) return callback(err); // transport/resolver failure: reported as itself, never as a refusal
    const list: any[] = Array.isArray(addresses) ? addresses : [];
    if (!list.length) {
      const e: any = new Error(`no addresses for ${hostname}`);
      e.code = 'ENOTFOUND';
      return callback(e);
    }
    const bad = list.find((a) => isPrivateAddress(String(a?.address || '')));
    if (bad) {
      const e: any = new Error(`${REFUSED_TARGET_MARKER}: refused a non-public address (${bad.address}) for ${hostname}`);
      e.code = 'ENONPUBLIC';
      return callback(e);
    }
    if (wantAll) return callback(null, list);
    return callback(null, list[0].address, list[0].family);
  });
}

export const guardedHttpAgent = new http.Agent({
  lookup: guardedLookup as any,
  keepAlive: true,
  maxSockets: 16,
  maxTotalSockets: 128,
});
export const guardedHttpsAgent = new https.Agent({
  lookup: guardedLookup as any,
  keepAlive: true,
  maxSockets: 16,
  maxTotalSockets: 128,
});

/** The rejected target of a guarded fetch, with a human-readable reason the
 *  caller can put straight into its own log line or tool result. The message
 *  is ALWAYS marker-tagged (see the file header for why the class alone is not
 *  enough). */
export class SafeFetchRefusedError extends Error {
  readonly reason: string;
  readonly kind: ResolveRefusalKind;
  constructor(reason: string, kind: ResolveRefusalKind = 'non-public') {
    super(`${kind === 'resolver-unavailable' ? RESOLVER_UNAVAILABLE_MARKER : REFUSED_TARGET_MARKER}: ${reason}`);
    this.name = 'SafeFetchRefusedError';
    this.reason = reason;
    this.kind = kind;
  }
}

export interface SafeFetchOptions {
  /** Hard wall-clock bound for the whole request (ms). */
  timeoutMs: number;
  /** Byte ceiling for the response body. */
  maxBytes: number;
  /** Redirect hops to follow. Omit for `SAFE_FETCH_MAX_REDIRECTS`. */
  maxRedirects?: number;
  /** Accept header. Omit for a permissive document-friendly default. */
  accept?: string;
  /** Outbound `User-Agent`. Omit to let the transport choose its default. */
  userAgent?: string;
}

export interface SafeFetchResult {
  buffer: Buffer;
  contentType: string;
  status: number;
  /** The URL the body actually came from (after redirects). */
  finalUrl: string;
}

/** Error codes `safeFetchStream` sets, so a caller can map ONE failure to its
 *  own user-facing sentence without string-matching our prose. */
export const SAFE_FETCH_HTTP_STATUS_CODE = 'ESAFEHTTPSTATUS';
export const SAFE_FETCH_TOO_LARGE_CODE = 'ESAFETOOLARGE';
export const SAFE_FETCH_TIMEOUT_CODE = 'ESAFETIMEOUT';
export const SAFE_FETCH_EMPTY_CODE = 'ESAFEEMPTY';

/** The per-hop `beforeRedirect` shared by both fetchers. It applies the pure
 *  NAME-SHAPE rule only: follow-redirects calls it SYNCHRONOUSLY (no await), so
 *  an async lookup here would be silently discarded. The ADDRESS check for the
 *  hop happens on the hop's own socket through `guardedLookup` — every hop opens
 *  a new connection through the same guarded agents. */
function safeRedirectGuard(o: any): void {
  const next = typeof o?.href === 'string'
    ? o.href
    : `${o?.protocol || 'https:'}//${o?.hostname || ''}${o?.path || ''}`;
  const why = safeFetchBlockedReason(next);
  if (why) throw new SafeFetchRefusedError(`blocked redirect to a non-public target (${why})`);
}

/** Options for `safeFetchStream` — same bounds as `safeFetchBuffer`. */
export type SafeFetchStreamOptions = SafeFetchOptions;

/** One read from a `guardedFetch` body (the fetch ReadableStream reader's result shape). */
export type GuardedReadResult = { done: true; value?: undefined } | { done: false; value: Uint8Array };

/** The slice of a fetch `Response` that `guardedFetch` provides. */
export interface GuardedFetchResponse {
  status: number;
  ok: boolean;
  headers: { get(name: string): string | null };
  body: { getReader(): { read(): Promise<GuardedReadResult>; cancel(): Promise<void> } } | null;
  text(): Promise<string>;
}

/**
 * A minimal fetch-SHAPED GET over the guarded agents, for a caller that runs
 * its OWN redirect loop and body cap (today: the premise source re-check). It
 * NEVER follows a redirect — a 3xx comes back with its `Location` so the caller
 * can re-check the next hop — and the body is a stream the caller reads (and
 * caps) itself.
 *
 * What it adds over the global `fetch` the caller used before: the socket
 * connects only to an address `guardedLookup` judged in that same lookup (no
 * DNS-rebind window between a pre-flight check and the connect), and the URL
 * passes the name-shape rule first (no IP literal, no internal name, no
 * non-80/443 port). Throws `SafeFetchRefusedError` on a refused URL; a refused
 * socket address surfaces as the transport's error carrying
 * `REFUSED_TARGET_MARKER`. `init.signal` aborts the request and the body.
 */
export async function guardedFetch(
  input: string | URL,
  init: { headers?: Record<string, string>; signal?: AbortSignal } = {},
): Promise<GuardedFetchResponse> {
  const url = String(input ?? '').trim();
  const shape = safeFetchBlockedReason(url);
  if (shape) throw new SafeFetchRefusedError(shape);
  const r = await axios.get(url, {
    responseType: 'stream',
    signal: init.signal,
    // The caller owns the redirect loop (and re-checks every hop): with 0,
    // axios uses the plain node transport, so the 3xx itself is returned.
    maxRedirects: 0,
    // The caller owns the byte cap (see safeFetchStream for why axios must not
    // wrap the stream in its own limiter).
    maxContentLength: -1,
    validateStatus: () => true,
    httpAgent: guardedHttpAgent,
    httpsAgent: guardedHttpsAgent,
    headers: { ...(init.headers ?? {}) },
  });
  const status = typeof r.status === 'number' ? r.status : 0;
  const rawHeaders: Record<string, unknown> = (r.headers ?? {}) as any;
  const stream: any = r.data;
  const headerValue = (name: string): string | null => {
    const v = rawHeaders[String(name).toLowerCase()];
    if (v === undefined || v === null) return null;
    return Array.isArray(v) ? v.join(', ') : String(v);
  };
  let iterator: AsyncIterator<any> | null = null;
  const body = stream && typeof stream[Symbol.asyncIterator] === 'function'
    ? {
      getReader() {
        iterator = iterator ?? stream[Symbol.asyncIterator]();
        const it = iterator!;
        return {
          async read(): Promise<GuardedReadResult> {
            const next = await it.next();
            if (next.done) return { done: true };
            const chunk = next.value;
            return { done: false, value: chunk instanceof Uint8Array ? chunk : Buffer.from(chunk) };
          },
          async cancel() {
            try { stream.destroy?.(); } catch { /* already gone */ }
            try { await it.return?.(); } catch { /* already gone */ }
          },
        };
      },
    }
    : null;
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: headerValue },
    body,
    async text() {
      if (!stream || typeof stream.on !== 'function') return '';
      return (await readCappedStream(stream, Number.MAX_SAFE_INTEGER)).toString('utf8');
    },
  };
}

/**
 * Read a Node stream into a Buffer, refusing the moment the running total
 * crosses `maxBytes` (the socket is destroyed; the rest of the body is never
 * read).
 *
 * Exported so the cap can be proven against the stream axios REALLY produces:
 * with a finite axios `maxContentLength` alongside `responseType:'stream'`,
 * axios wraps the socket stream in its own limiter that throws BEFORE yielding
 * the crossing chunk, which would make this function's coded refusal
 * unreachable. A hand-made `Readable` in a mocked test cannot show that.
 *
 * `signal` (optional) tears the read down on an external deadline.
 */
export async function readCappedStream(
  stream: any,
  maxBytes: number,
  opts: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  let onAbort: (() => void) | null = null;
  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (fn: () => void) => { if (settled) return; settled = true; fn(); };
      onAbort = () => {
        try { stream?.destroy?.(); } catch { /* already gone */ }
        const e: any = new Error(`timed out after ${opts.timeoutMs ?? 0}ms`);
        e.code = SAFE_FETCH_TIMEOUT_CODE;
        done(() => reject(e));
      };
      if (opts.signal) {
        if (opts.signal.aborted) return onAbort();
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }
      stream.on('data', (chunk: Buffer) => {
        if (settled) return;
        total += chunk.length;
        if (total > maxBytes) {
          // The cap bites HERE, mid-stream.
          try { stream.destroy?.(); } catch { /* already gone */ }
          const e: any = new Error(`response body exceeds the ${maxBytes}-byte cap (aborted mid-stream at ${total} bytes)`);
          e.code = SAFE_FETCH_TOO_LARGE_CODE;
          e.limit = maxBytes;
          e.observed = total;
          done(() => reject(e));
          return;
        }
        chunks.push(Buffer.from(chunk));
      });
      stream.on('end', () => done(() => resolve()));
      stream.on('error', (err: any) => done(() => reject(err)));
    });
  } finally {
    if (opts.signal && onAbort) opts.signal.removeEventListener?.('abort', onAbort);
  }
  return Buffer.concat(chunks);
}

/**
 * ONE guarded, bounded binary GET whose byte ceiling is enforced WHILE THE BODY
 * STREAMS: the moment the running total crosses `maxBytes` the socket is
 * destroyed, so a hostile multi-GB response costs one chunk past the limit
 * instead of the whole body in memory.
 *
 * Why axios and not global `fetch`: `fetch` cannot be handed `guardedLookup`
 * (there is no importable dispatcher to pin the lookup on), so a resolver check
 * in front of it would be a check-then-connect TOCTOU — exactly the DNS-rebind
 * hole the guarded agents close.
 *
 * Uniform with `safeFetchBuffer`: same name-shape refusal, same resolved-address
 * verdict (and the same two markers), same redirect cap, same per-hop re-check,
 * same `finalUrl` provenance. Differences, both deliberate:
 *   - the byte cap aborts mid-stream (above);
 *   - a non-2xx status is thrown as a CODED error carrying `.status`, so a
 *     caller can name the status in its own sentence; the body of a non-2xx is
 *     discarded without being read.
 */
export async function safeFetchStream(rawUrl: string, opts: SafeFetchStreamOptions): Promise<SafeFetchResult> {
  const url = String(rawUrl ?? '').trim();
  const verdict = await safeFetchResolveVerdict(url);
  if (verdict) throw new SafeFetchRefusedError(verdict.reason, verdict.kind);

  // ONE deadline for the WHOLE exchange (all hops + the body read). axios's own
  // `timeout` covers the request/response headers; this signal additionally
  // tears down a body that trickles forever.
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs);
  (timer as any).unref?.();

  try {
    const r = await axios.get(url, {
      responseType: 'stream',
      signal: ctrl.signal,
      timeout: opts.timeoutMs,
      // THE CAP IS OURS, SO AXIOS MUST NOT ALSO ENFORCE ONE. With a finite
      // `maxContentLength` + `responseType:'stream'`, axios wraps the socket
      // stream in its own limiter that throws `ERR_BAD_RESPONSE` before yielding
      // the chunk that crosses the limit — `readCappedStream`'s coded refusal
      // would then never run and the caller's "too large" sentence would be
      // replaced by an axios string. -1 turns that wrapper off. Pinned against a
      // real server by safe-fetch.stream-cap.realserver.test.ts.
      maxContentLength: -1,
      maxRedirects: opts.maxRedirects ?? SAFE_FETCH_MAX_REDIRECTS,
      httpAgent: guardedHttpAgent,
      httpsAgent: guardedHttpsAgent,
      // The caller maps the status into its own message; a thrown transport
      // error would lose it.
      validateStatus: () => true,
      beforeRedirect: safeRedirectGuard,
      headers: {
        Accept: opts.accept || 'application/octet-stream, */*;q=0.5',
        ...(opts.userAgent ? { 'user-agent': opts.userAgent } : {}),
      },
    });

    const status = typeof r.status === 'number' ? r.status : 0;
    const contentType = String(r.headers?.['content-type'] || '');
    const finalUrl = String((r as any)?.request?.res?.responseUrl || (r as any)?.request?.responseURL || url);
    const stream: any = r.data;

    if (status < 200 || status >= 300) {
      try { stream?.destroy?.(); } catch { /* already gone */ }
      const e: any = new Error(`HTTP ${status}`);
      e.code = SAFE_FETCH_HTTP_STATUS_CODE;
      e.status = status;
      throw e;
    }

    const buffer = await readCappedStream(stream, opts.maxBytes, { signal: ctrl.signal, timeoutMs: opts.timeoutMs });
    if (buffer.length === 0) {
      const e: any = new Error('the response body was empty');
      e.code = SAFE_FETCH_EMPTY_CODE;
      throw e;
    }
    return { buffer, contentType, status, finalUrl };
  } catch (err: any) {
    // An abort raised by our own deadline can surface as the transport's
    // CanceledError/AbortError rather than our coded error — normalise it so a
    // caller has ONE timeout shape to map.
    if (err?.code === 'ERR_CANCELED' || err?.name === 'CanceledError' || err?.name === 'AbortError') {
      const e: any = new Error(`timed out after ${opts.timeoutMs}ms`);
      e.code = SAFE_FETCH_TIMEOUT_CODE;
      throw e;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * ONE guarded, bounded binary GET — the shared safe path for any fetch of an
 * untrusted URL whose body is wanted whole (today: the PDF retrieval path).
 *
 * Throws `SafeFetchRefusedError` when the target is not a public http(s)
 * endpoint, and a marker-tagged error when a redirect hop or the socket address
 * is refused, so the caller's catch logs ONE line naming the reason. Every
 * other failure surfaces as the transport's own error.
 */
export async function safeFetchBuffer(rawUrl: string, opts: SafeFetchOptions): Promise<SafeFetchResult> {
  const url = String(rawUrl ?? '').trim();
  // Name-shape refusal first (cheap, pure), then the RESOLVED-address refusal:
  // a public hostname that points at loopback/RFC1918/link-local is refused
  // too. The VERDICT (not just the reason) picks the marker, so a DNS outage is
  // logged as an outage and never as attacker traffic.
  const verdict = await safeFetchResolveVerdict(url);
  if (verdict) throw new SafeFetchRefusedError(verdict.reason, verdict.kind);

  const r = await axios.get(url, {
    responseType: 'arraybuffer',
    timeout: opts.timeoutMs,
    maxContentLength: opts.maxBytes,
    maxBodyLength: opts.maxBytes,
    maxRedirects: opts.maxRedirects ?? SAFE_FETCH_MAX_REDIRECTS,
    httpAgent: guardedHttpAgent,
    httpsAgent: guardedHttpsAgent,
    // Every hop gets TWO different checks: the NAME-SHAPE rule here (pure,
    // synchronous — refuses `http://169.254.169.254/`, `file:`, a non-80/443
    // port), and the ADDRESS check on the hop's own socket via `guardedLookup`
    // (refuses `http://10.0.0.1.nip.io/` — a public-looking name whose answer is
    // private).
    beforeRedirect: safeRedirectGuard,
    headers: {
      Accept: opts.accept || 'application/pdf, application/octet-stream, */*;q=0.5',
      ...(opts.userAgent ? { 'user-agent': opts.userAgent } : {}),
    },
  });

  const buffer = Buffer.from(r.data);
  // axios's maxContentLength is the live bound; this asserts it, so a transport
  // that ignores it (or a decompressed body) cannot slip a larger payload past
  // the caller.
  if (buffer.length > opts.maxBytes) {
    throw new Error(`response body ${buffer.length} bytes exceeds the ${opts.maxBytes}-byte cap`);
  }
  // The URL the body ACTUALLY came from: `follow-redirects` records the final
  // hop on `request.res.responseUrl`; the request URL is the honest answer only
  // when no hop was followed.
  const finalUrl = String((r as any)?.request?.res?.responseUrl || (r as any)?.request?.responseURL || url);
  return {
    buffer,
    contentType: String(r.headers?.['content-type'] || ''),
    status: typeof r.status === 'number' ? r.status : 0,
    finalUrl,
  };
}

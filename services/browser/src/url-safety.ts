/**
 * Hardened URL safety & SSRF guard for browser-service.
 *
 * Closes parser-differential, IPv6-expansion, and DNS-rebinding gaps:
 *   - Rejects WHATWG parser differentials (`\` in authority, C0/DEL control chars,
 *     IDNA ideographic/fullwidth dots `。`/`．`/`｡`, userinfo `@`, percent-encoded hosts,
 *     non-`//` authority forms).
 *   - Expands full 8-group IPv6 addresses (including embedded IPv4 tails) and blocks
 *     loopback, RFC1918, CGNAT (100.64.0.0/10), link-local, IMDS (IPv4 + IPv6 `fd00:ec2::254`),
 *     IPv4-mapped/translated/compatible, NAT64 (`64:ff9b::/96` & `64:ff9b:1::/48`),
 *     6to4 (`2002::/16`), Teredo (`2001::/32`), ULA (`fc00::/7`), site-local (`fec0::/10`),
 *     multicast, and reserved ranges.
 *   - `assertSafeBrowserUrl(rawUrl)`: combines synchronous syntax/static checks with
 *     async DNS resolution verifying ALL resolved A/AAAA records are public.
 */

import * as dns from 'dns';

export const INTERNAL_HOSTNAMES: ReadonlySet<string> = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  'browser-service',
  'digby-browser-service',
  'backend',
  'frontend',
  'caddy',
  'relay',
  'worker',
  'migrate',
  'digby-backend',
  'digby-frontend',
  'digby-worker',
  'digby-relay',
  'digby-caddy',
  'digby-postgres',
  'digby-redis',
  'digby-stt',
  'digby-mcp-gateway',
  'redis',
  'postgres',
  'mcp-connectors',
  'digby-mcp',
  'brightdata-mcp',
  'docker-socket-proxy',
  'stt',
]);

const INTERNAL_HOST_SUFFIXES = [
  '.internal',
  '.local',
  '.localhost',
  '.localdomain',
  '.home.arpa',
] as const;

// IDNA dots that browsers/WHATWG fold into ASCII '.' (`。` U+3002, `．` U+FF0E, `｡` U+FF61).
const IDNA_DOT_RE = /[\u3002\uFF0E\uFF61]/;

// C0 controls (0x00..0x1F) and DEL (0x7F) — WHATWG strips tab/CR/LF anywhere in URLs.
const CONTROL_CHAR_RE = /[\x00-\x1F\x7F]/;

export class UnsafeBrowserUrlError extends Error {
  readonly code = 'unsafe_browser_url';
  readonly reason: string;

  constructor(reason: string) {
    super(`blocked url: ${reason}`);
    this.name = 'UnsafeBrowserUrlError';
    this.reason = reason;
  }
}

export interface DnsLookupAddress {
  address: string;
  family: number;
}

export type DnsResolver = (hostname: string) => Promise<DnsLookupAddress[]>;

export interface AssertSafeBrowserUrlOptions {
  /** Custom DNS resolver for hermetic tests; defaults to `dns.promises.lookup(host, { all: true, verbatim: true })`. */
  resolver?: DnsResolver;
  /** Skip local DNS resolution when traffic is delegated to an external proxy (static/IP/syntax checks still apply). */
  skipDns?: boolean;
}

export interface SafeBrowserUrlResult {
  url: string;
  hostname: string;
  resolvedAddresses: string[];
}

// ── Parser-differential pre-checks ───────────────────────────────────────────

/**
 * Inspect the raw URL string BEFORE WHATWG `new URL()` silently rewrites
 * backslashes, strips C0 controls, or folds IDNA ideographic dots.
 * Returns a refusal reason or `null` if clean.
 */
export function checkUrlParserDifferential(rawUrl: string): string | null {
  if (typeof rawUrl !== 'string') return 'invalid URL';
  const trimmed = rawUrl.trim();
  if (!trimmed) return 'invalid URL';

  if (CONTROL_CHAR_RE.test(rawUrl)) {
    return 'control character in URL';
  }

  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):(.*)$/.exec(trimmed);
  if (!schemeMatch) return 'invalid URL';
  const scheme = schemeMatch[1].toLowerCase();
  if (scheme !== 'http' && scheme !== 'https') {
    return 'only http(s) URLs are allowed';
  }

  const afterScheme = schemeMatch[2];
  if (!afterScheme.startsWith('//') || afterScheme.startsWith('///')) {
    return 'authority must be introduced by exactly //';
  }

  const rest = afterScheme.slice(2);
  let authorityEnd = rest.length;
  for (let i = 0; i < rest.length; i++) {
    const ch = rest[i];
    if (ch === '/' || ch === '?' || ch === '#') {
      authorityEnd = i;
      break;
    }
  }
  const authority = rest.slice(0, authorityEnd);
  if (!authority) return 'missing hostname';

  if (authority.includes('\\')) {
    return 'backslash in URL authority';
  }
  if (authority.includes('@')) {
    return 'userinfo not allowed in URL authority';
  }
  if (IDNA_DOT_RE.test(authority)) {
    return 'IDNA ideographic/fullwidth dot in URL authority';
  }
  if (/\s/.test(authority)) {
    return 'whitespace in URL authority';
  }
  if (authority.includes('%')) {
    return 'percent-encoding not allowed in URL host';
  }

  return null;
}

// ── IPv4 Parsing & Blocking ──────────────────────────────────────────────────

/** Parse strict dotted-quad IPv4 (`a.b.c.d`) into 4 octets, or `null`. */
export function parseIpv4Strict(host: string): [number, number, number, number] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const parts = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return [parts[0], parts[1], parts[2], parts[3]];
}

function octetsFromUint32(val: number): [number, number, number, number] {
  return [(val >>> 24) & 0xff, (val >>> 16) & 0xff, (val >>> 8) & 0xff, val & 0xff];
}

/** Return a block reason if IPv4 octets are non-public (loopback, RFC1918, CGNAT, link-local/IMDS, multicast, reserved), else `null`. */
export function isBlockedIpv4Octets(octets: readonly [number, number, number, number]): string | null {
  const [a, b, c] = octets;
  if (a === 0) return 'unspecified network (0.0.0.0/8)';
  if (a === 10) return 'private RFC1918 address (10.0.0.0/8)';
  if (a === 100 && b >= 64 && b <= 127) return 'CGNAT / shared internal address (100.64.0.0/10)';
  if (a === 127) return 'loopback address (127.0.0.0/8)';
  if (a === 169 && b === 254) return 'link-local / cloud metadata address (169.254.0.0/16)';
  if (a === 172 && b >= 16 && b <= 31) return 'private RFC1918 address (172.16.0.0/12)';
  if (a === 192 && b === 0 && c === 0) return 'IETF protocol assignment (192.0.0.0/24)';
  if (a === 192 && b === 0 && c === 2) return 'documentation range (192.0.2.0/24)';
  if (a === 192 && b === 168) return 'private RFC1918 address (192.168.0.0/16)';
  if (a === 198 && (b === 18 || b === 19)) return 'benchmarking range (198.18.0.0/15)';
  if (a === 198 && b === 51 && c === 100) return 'documentation range (198.51.100.0/24)';
  if (a === 203 && b === 0 && c === 113) return 'documentation range (203.0.113.0/24)';
  if (a >= 224 && a <= 239) return 'multicast address (224.0.0.0/4)';
  if (a >= 240) return 'reserved/broadcast address (240.0.0.0/4)';
  return null;
}

// ── Full 8-Group IPv6 Expander & Blocking ────────────────────────────────────

/**
 * Expand any textual IPv6 literal (with or without `[...]` brackets, optional `%zone`,
 * `::` zero-compression, and optional embedded dotted-quad IPv4 suffix) into exactly
 * 8 16-bit integer groups `[g0..g7]`, or `null` if invalid.
 */
export function expandIpv6Groups(raw: string): number[] | null {
  let clean = raw.trim().toLowerCase();
  if (clean.startsWith('[') && clean.endsWith(']')) {
    clean = clean.slice(1, -1);
  }
  const zoneIdx = clean.indexOf('%');
  if (zoneIdx >= 0) clean = clean.slice(0, zoneIdx);
  if (!clean.includes(':')) return null;

  // Handle embedded dotted-quad IPv4 tail (e.g. `::ffff:127.0.0.1`, `64:ff9b::169.254.169.254`).
  let ipv4Groups: number[] | null = null;
  if (clean.includes('.')) {
    const lastColon = clean.lastIndexOf(':');
    const tail = clean.slice(lastColon + 1);
    const v4 = parseIpv4Strict(tail);
    if (!v4) return null;
    ipv4Groups = [(v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]];
    clean = clean.slice(0, lastColon);
    if (clean.endsWith(':')) {
      // e.g. `::127.0.0.1` left `:` — restore `::` marker
      clean = clean + ':';
    }
  }

  const targetGroups = ipv4Groups ? 6 : 8;
  const doubleColonParts = clean.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseHexPart = (seg: string): number[] | null => {
    if (!seg) return [];
    const pieces = seg.split(':');
    const nums: number[] = [];
    for (const p of pieces) {
      if (!/^[0-9a-f]{1,4}$/.test(p)) return null;
      nums.push(parseInt(p, 16));
    }
    return nums;
  };

  let groups: number[];
  if (doubleColonParts.length === 2) {
    const left = parseHexPart(doubleColonParts[0]);
    const right = parseHexPart(doubleColonParts[1]);
    if (!left || !right) return null;
    const missing = targetGroups - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...new Array<number>(missing).fill(0), ...right];
  } else {
    const full = parseHexPart(clean);
    if (!full || full.length !== targetGroups) return null;
    groups = full;
  }

  if (ipv4Groups) {
    groups = [...groups, ...ipv4Groups];
  }
  return groups.length === 8 ? groups : null;
}

/** Format an expanded 8-group IPv6 array into canonical 8-group lowercase hex (`0000:...:0001`). */
export function formatExpandedIpv6(groups: readonly number[]): string {
  return groups.map((g) => g.toString(16).padStart(4, '0')).join(':');
}

/**
 * Return a block reason if an expanded 8-group IPv6 address is non-public or uses
 * an IPv4-embedding transition mechanism (IPv4-mapped/translated/compatible, NAT64,
 * 6to4, Teredo), else `null`.
 */
export function isBlockedIpv6Groups(g: readonly number[]): string | null {
  if (g.length !== 8) return 'invalid IPv6 address';
  const [g0, g1, g2, g3, g4, g5, g6, g7] = g;

  // Unspecified `::` and Loopback `::1`
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0) {
    if (g7 === 0) return 'unspecified IPv6 address (::)';
    if (g7 === 1) return 'loopback IPv6 address (::1)';
  }

  // IPv4-mapped `::ffff:0:0/96`
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    const embedded = octetsFromUint32(((g6 << 16) | g7) >>> 0);
    const v4Reason = isBlockedIpv4Octets(embedded);
    return v4Reason ? `IPv4-mapped IPv6 (${v4Reason})` : 'IPv4-mapped IPv6 address (::ffff:0:0/96)';
  }

  // IPv4-translated `::ffff:0:0:0/96`
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
    const embedded = octetsFromUint32(((g6 << 16) | g7) >>> 0);
    const v4Reason = isBlockedIpv4Octets(embedded);
    return v4Reason ? `IPv4-translated IPv6 (${v4Reason})` : 'IPv4-translated IPv6 address (::ffff:0:0:0/96)';
  }

  // IPv4-compatible `::/96` (deprecated RFC 4291)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return 'deprecated IPv4-compatible IPv6 address (::/96)';
  }

  // NAT64 well-known `64:ff9b::/96` and local-use `64:ff9b:1::/48`
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return 'NAT64 well-known prefix (64:ff9b::/96)';
  }
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) {
    return 'NAT64 local-use prefix (64:ff9b:1::/48)';
  }

  // 6to4 `2002::/16`
  if (g0 === 0x2002) {
    return '6to4 IPv6 transition prefix (2002::/16)';
  }

  // Teredo `2001:0000::/32`
  if (g0 === 0x2001 && g1 === 0x0000) {
    return 'Teredo IPv6 transition prefix (2001::/32)';
  }

  // Discard `100::/64`
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) {
    return 'discard-only IPv6 range (100::/64)';
  }

  // Benchmarking `2001:2::/48`, Documentation `2001:db8::/32`, ORCHIDv2 `2001:20::/28`
  if (g0 === 0x2001 && g1 === 0x0002 && g2 === 0) return 'benchmarking IPv6 range (2001:2::/48)';
  if (g0 === 0x2001 && g1 === 0x0db8) return 'documentation IPv6 range (2001:db8::/32)';
  if (g0 === 0x2001 && (g1 & 0xfff0) === 0x0020) return 'ORCHIDv2 IPv6 range (2001:20::/28)';

  // Unique Local Addresses (ULA) `fc00::/7` (includes AWS IPv6 IMDS `fd00:ec2::254`)
  if ((g0 & 0xfe00) === 0xfc00) {
    return 'unique local IPv6 address (fc00::/7)';
  }

  // Link-local `fe80::/10`
  if ((g0 & 0xffc0) === 0xfe80) {
    return 'link-local IPv6 address (fe80::/10)';
  }

  // Deprecated site-local `fec0::/10`
  if ((g0 & 0xffc0) === 0xfec0) {
    return 'site-local IPv6 address (fec0::/10)';
  }

  // Multicast `ff00::/8`
  if ((g0 & 0xff00) === 0xff00) {
    return 'multicast IPv6 address (ff00::/8)';
  }

  return null;
}

/** Check a literal IPv4 or IPv6 address string; returns block reason or `null` if public (or not an IP). */
export function isBlockedIpAddress(addr: string): string | null {
  const clean = addr.trim().replace(/^\[|\]$/g, '').toLowerCase();
  const v4 = parseIpv4Strict(clean);
  if (v4) return isBlockedIpv4Octets(v4);
  if (clean.includes(':')) {
    const groups = expandIpv6Groups(clean);
    if (!groups) return `unparseable IPv6 address: ${clean}`;
    return isBlockedIpv6Groups(groups);
  }
  return null;
}

/** True when `hostname` is a literal IPv4 or IPv6 address. */
export function isLiteralIpHost(hostname: string): boolean {
  const clean = hostname.trim().replace(/^\[|\]$/g, '');
  if (parseIpv4Strict(clean)) return true;
  if (clean.includes(':')) return expandIpv6Groups(clean) !== null;
  return false;
}

// ── Synchronous & Asynchronous URL Safety API ────────────────────────────────

/**
 * Synchronous URL SSRF check: parser differentials, scheme, internal hostnames,
 * and literal IPv4/IPv6 private/reserved/transition ranges.
 * Returns a refusal reason string if blocked, or `null` if syntactically/statically allowed.
 */
export function checkBrowserUrlSync(rawUrl: string): string | null {
  const diffReason = checkUrlParserDifferential(rawUrl);
  if (diffReason) return diffReason;

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return 'invalid URL';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return 'only http(s) URLs are allowed';
  }

  const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (!host) return 'missing hostname';

  if (
    INTERNAL_HOSTNAMES.has(host) ||
    INTERNAL_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))
  ) {
    return `blocked internal host: ${host}`;
  }

  // Reject single-label non-IP internal hostnames (e.g., Docker/K8s service names without a dot)
  // while keeping valid bracketed IPv6 literals checked below.
  const bareHost = host.replace(/^\[|\]$/g, '');
  if (bareHost.includes(':')) {
    const groups = expandIpv6Groups(bareHost);
    if (!groups) return `invalid IPv6 host: ${host}`;
    const v6Reason = isBlockedIpv6Groups(groups);
    if (v6Reason) return `blocked private or metadata IP (${v6Reason}): ${host}`;
    return null;
  }

  const v4 = parseIpv4Strict(bareHost);
  if (v4) {
    const v4Reason = isBlockedIpv4Octets(v4);
    if (v4Reason) return `blocked private or metadata IP (${v4Reason}): ${host}`;
    return null;
  }

  // Enforce the single-label non-IP rejection promised above: any bare host
  // without a dot (e.g. Docker/K8s service names like `backend`, `worker`,
  // `intranet`, `custom-svc`) is internal-only and must never be reached.
  if (!bareHost.includes('.')) {
    return `blocked single-label internal host: ${host}`;
  }

  return null;
}

const defaultDnsResolver: DnsResolver = async (hostname: string): Promise<DnsLookupAddress[]> => {
  const records = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  return records.map((r) => ({ address: r.address, family: r.family }));
};

/**
 * Full async SSRF assertion for pre-navigation validation:
 *   1. Enforces all WHATWG parser-differential, internal-host, and literal IPv4/IPv6 rules.
 *   2. Resolves DNS for domain hostnames and requires EVERY returned A/AAAA record
 *      to be a public routable IP address (fail-closed on DNS failure or empty results).
 *
 * Throws `UnsafeBrowserUrlError` on any violation.
 */
export async function assertSafeBrowserUrl(
  rawUrl: string,
  opts?: AssertSafeBrowserUrlOptions,
): Promise<SafeBrowserUrlResult> {
  const syncReason = checkBrowserUrlSync(rawUrl);
  if (syncReason) {
    throw new UnsafeBrowserUrlError(syncReason);
  }

  const parsed = new URL(rawUrl.trim());
  const hostname = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  const bareHost = hostname.replace(/^\[|\]$/g, '');

  if (isLiteralIpHost(bareHost)) {
    return { url: parsed.toString(), hostname, resolvedAddresses: [bareHost] };
  }

  if (opts?.skipDns) {
    return { url: parsed.toString(), hostname, resolvedAddresses: [] };
  }

  const resolver = opts?.resolver ?? defaultDnsResolver;
  let records: DnsLookupAddress[];
  try {
    records = await resolver(hostname);
  } catch (err: unknown) {
    const code = (err as any)?.code ? ` (${String((err as any).code)})` : '';
    throw new UnsafeBrowserUrlError(`DNS resolution failed for ${hostname}${code}`);
  }

  if (!Array.isArray(records) || records.length === 0) {
    throw new UnsafeBrowserUrlError(`DNS returned no addresses for ${hostname}`);
  }

  const resolvedAddresses: string[] = [];
  for (const rec of records) {
    const addr = String(rec?.address ?? '').trim();
    if (!addr) {
      throw new UnsafeBrowserUrlError(`DNS returned empty address for ${hostname}`);
    }
    const cleanAddr = addr.split('%')[0];
    if (!isLiteralIpHost(cleanAddr)) {
      throw new UnsafeBrowserUrlError(`DNS returned unparseable address ${addr} for ${hostname}`);
    }
    const blockReason = isBlockedIpAddress(cleanAddr);
    if (blockReason) {
      throw new UnsafeBrowserUrlError(`DNS resolved ${hostname} to blocked address ${cleanAddr} (${blockReason})`);
    }
    resolvedAddresses.push(cleanAddr);
  }

  return { url: parsed.toString(), hostname, resolvedAddresses };
}

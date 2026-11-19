/**
 * Client-identity headers the `/api` proxy forwards to the backend
 * (audit 2026-11-10, frontend-chat-ux #4; trust depth + IP validation added
 * from adversarial review findings M1/M2, 2026-11-11).
 *
 * Before this, app/api/[...path]/route.ts forwarded only authorization,
 * content-type, content-length and cookie. The backend therefore saw the
 * frontend container as every caller: guest geolocation collapsed to the
 * datacenter, per-IP rate limits shared one bucket, and the X-Digby-Visitor
 * fallback (for browsers that block the dg_vid cookie) never arrived.
 *
 * ── TRUST RULE ─────────────────────────────────────────────────────────────
 * Every proxy APPENDS the address it saw, so the entries at the RIGHT are the
 * ones written by infrastructure and the ones at the LEFT are whatever the
 * client claimed. We therefore count back from the right, `TRUSTED_PROXY_HOPS`
 * places (default 1 = the single edge in front of Next: Caddy / an ALB /
 * nginx), and take that entry as the real peer.
 *
 * That default is the reviewed-and-verified behaviour: the reviewer executed a
 * spoofing matrix against it (forged prefixes, a spoofed X-Real-IP, a four-hop
 * chain) and the backend — which reads the LEFTMOST XFF entry — always saw the
 * edge-observed address. So the default stays exactly as verified; the knob
 * exists because a deployment that fronts Next with MORE than one trusted proxy
 * (say a CDN plus an ALB) currently cannot say so, and would otherwise have to
 * hand the backend the CDN's address as the client.
 *
 * `DIGBY_TRUSTED_PROXY_HOPS` is read per request via `trustedProxyHops()` so a
 * process-global env change is picked up without a rebuild of this module, and
 * an absent/invalid value falls back to 1 — never to "trust everything", which
 * is the failure mode that matters. A setting of 0 means "there is no proxy;
 * the chain is entirely client-supplied", which disables forwarding rather
 * than forwarding a guess.
 *
 * ── VALIDATION ─────────────────────────────────────────────────────────────
 * The candidate must actually BE an address before it is forwarded. The
 * reviewer executed the gap: `unknown`, `not-an-ip`, and `203.0.113.9:1234`
 * (port retained) all passed straight through, and a per-port split of one
 * client produced distinct identity keys. Values are now normalized — the
 * `::ffff:` mapped prefix and a trailing `:port` are stripped — and anything
 * that is not an IPv4/IPv6 literal is DROPPED rather than forwarded. Dropping
 * degrades to the pre-PR status quo (backend sees the container); forwarding
 * garbage makes an attacker-controlled string a rate-limit identity.
 *
 * Pure (takes a Headers-like) so it is unit-testable in the node environment.
 */

/** The address family a candidate parses as, or null when it is not an IP. */
function ipKind(value: string): 'v4' | 'v6' | null {
  // IPv4: four decimal octets, each 0-255, no leading-zero games.
  const v4 = value.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const ok = v4.slice(1).every((o) => {
      if (o.length > 1 && o.startsWith('0')) return false;
      const n = Number(o);
      return n >= 0 && n <= 255;
    });
    return ok ? 'v4' : null;
  }
  // IPv6: deliberately shape-based, not a full grammar. It must contain a ':',
  // use only hex digits/':'/'.', and carry at most one '::'. Brackets and zone
  // ids are stripped by normalizeIp before this runs.
  if (!value.includes(':')) return null;
  if (!/^[0-9a-fA-F:.]+$/.test(value)) return null;
  if ((value.match(/::/g) ?? []).length > 1) return null;
  if (value.startsWith(':') && !value.startsWith('::')) return null;
  if (value.endsWith(':') && !value.endsWith('::')) return null;
  return 'v6';
}

/**
 * Normalize one chain entry to a bare IP literal, or null when it is not one.
 *
 * Handles the shapes a real chain actually contains: `1.2.3.4`,
 * `203.0.113.9:1234`, `[2001:db8::2]:443`, `[2001:db8::2]`, `::ffff:203.0.113.9`
 * and a bracketed/zoned IPv6. A leading/trailing space is already trimmed by
 * the caller.
 */
export function normalizeIp(raw: string): string | null {
  let value = String(raw ?? '').trim();
  if (!value) return null;

  // Bracketed IPv6, optionally with a port:  [v6]  /  [v6]:443
  const bracketed = value.match(/^\[([^\]]+)\](?::\d{1,5})?$/);
  if (bracketed) value = bracketed[1];
  else {
    // A bare IPv4 with a port. Only split when the part before the LAST colon
    // is a valid v4 — otherwise this is an IPv6 literal and the colons are its
    // own.
    const withPort = value.match(/^([^:]+):(\d{1,5})$/);
    if (withPort && ipKind(withPort[1]) === 'v4') value = withPort[1];
  }

  // Zone id (fe80::1%eth0) is not part of the address identity.
  const zoned = value.indexOf('%');
  if (zoned > 0) value = value.slice(0, zoned);

  // IPv4-mapped IPv6 — the same client must not get two identity keys.
  const mapped = value.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i);
  if (mapped) value = mapped[1];

  const kind = ipKind(value);
  if (!kind) return null;
  return kind === 'v4' ? value : value.toLowerCase();
}

/**
 * How many right-hand XFF entries were appended by proxies we trust.
 *
 * 1 (default) is the verified posture: one edge in front of Next. Invalid or
 * absent values fall back to 1 rather than to an unbounded trust. 0 disables
 * IP forwarding entirely (there is no proxy, so nothing in the chain is
 * trustworthy).
 */
export function trustedProxyHops(env: Record<string, string | undefined> = process.env): number {
  const raw = env.DIGBY_TRUSTED_PROXY_HOPS;
  if (raw === undefined || raw === '') return 1;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 16) return 1;
  return n;
}

/**
 * The real peer: counting back `hops` entries from the right.
 *
 * Returns null when nothing trustworthy is present — the caller then forwards
 * no identity rather than a guess.
 */
export function forwardedClientIp(
  inboundXff: string | null | undefined,
  inboundRealIp?: string | null,
  hops: number = 1,
): string | null {
  if (hops <= 0) return null;
  const chain = String(inboundXff ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (chain.length) {
    // With N trusted proxies the peer sits N places from the right; a chain
    // shorter than that is entirely client-supplied, so the only safe answer
    // is "no usable identity".
    const idx = chain.length - hops;
    return idx >= 0 ? normalizeIp(chain[idx]) : null;
  }
  // No XFF at all: X-Real-IP is the proxy's own header, used only when we trust
  // at least one proxy.
  return normalizeIp(String(inboundRealIp ?? ''));
}

/** Headers (beyond auth/body/cookies) the proxy must forward. */
export function forwardedHeaders(
  inbound: Pick<Headers, 'get'>,
  hops: number = trustedProxyHops(),
): Record<string, string> {
  const out: Record<string, string> = {};
  const peer = forwardedClientIp(inbound.get('x-forwarded-for'), inbound.get('x-real-ip'), hops);
  if (peer) {
    out['x-forwarded-for'] = peer;
    out['x-real-ip'] = peer;
  }
  // The visitor id is the documented fallback when the dg_vid cookie is
  // blocked (lib/api-client.ts sets it on every call; the backend's
  // visitorIdFromRequest reads this header first, then the cookie).
  for (const name of ['user-agent', 'accept', 'x-digby-visitor']) {
    const value = inbound.get(name);
    if (value) out[name] = value;
  }
  return out;
}

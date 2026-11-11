/**
 * Client-identity headers the `/api` proxy forwards to the backend
 * (audit 2026-11-10, frontend-chat-ux #4).
 *
 * Before this, app/api/[...path]/route.ts forwarded only authorization,
 * content-type, content-length and cookie. The backend therefore saw the
 * frontend container as every caller: guest geolocation collapsed to the
 * datacenter (plain-session.ts's "approximate IP lookup"), every per-IP rate
 * limit shared one bucket, and the X-Digby-Visitor fallback (for browsers
 * that block the dg_vid cookie) never arrived.
 *
 * TRUST RULE — the only thing trusted here is the LAST inbound
 * X-Forwarded-For entry.
 *   · Every proxy APPENDS the address it saw, so the edge in front of Next
 *     (Caddy / an ALB / nginx) leaves the real peer last. Anything BEFORE it
 *     was supplied by the client and can be forged.
 *   · Next itself fills an absent X-Forwarded-For with the socket address
 *     (next/dist/server/base-server), so a direct connection still yields the
 *     real peer.
 *   · The backend reads the FIRST entry (getClientIp), and also honours
 *     X-Real-IP — so the forged prefix must not survive. We rebuild the
 *     outbound chain from the observed peer alone and mirror it into
 *     X-Real-IP.
 *   · If Next is ever exposed with no proxy at all, the last inbound entry is
 *     whatever the client claimed — the edge proxy is part of the contract.
 *
 * Pure (takes a Headers-like) so it is unit-testable in the node environment.
 */

/** The real peer: the last hop the edge proxy appended. */
export function forwardedClientIp(
  inboundXff: string | null | undefined,
  inboundRealIp?: string | null,
): string | null {
  const chain = String(inboundXff ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (chain.length) return chain[chain.length - 1];
  const realIp = String(inboundRealIp ?? '').trim();
  return realIp || null;
}

/** Headers (beyond auth/body/cookies) the proxy must forward. */
export function forwardedHeaders(inbound: Pick<Headers, 'get'>): Record<string, string> {
  const out: Record<string, string> = {};
  const peer = forwardedClientIp(inbound.get('x-forwarded-for'), inbound.get('x-real-ip'));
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

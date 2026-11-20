/**
 * Request / session identity helpers shared by the crossmodel controller's handler groups — split out of
 * crossmodel.controller.ts (SEC-10, 2026-11-20; a pure move). crossmodel.controller.ts re-exports the public ones.
 */

import { Request } from 'express';
// 2026-06-15: IP normalization to fix IPv4-mapped IPv6 mismatches in stream token verification
import { normalizeIp } from './langgraph/pipeline-utils';

/**
 * Extract and normalize the client IP from a request.
 * Handles x-forwarded-for header (first IP in chain) with normalizeIp()
 * to strip the ::ffff: IPv4-mapped IPv6 prefix.
 *
 * 2026-06-17: Extracted from 2 inline duplicate patterns to prevent divergence.
 */
export function getClientIp(req: Request): string {
  return normalizeIp(
    (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.ip || 'unknown'
  );
}

/**
 * The client IP for the GUEST DEEP-RESEARCH QUOTA KEY ONLY (patience plan 1a
 * §3.4, 2026-09-25). Behind ALB → nginx → Express with `trust proxy 1`
 * (app.ts) `req.ip` is the ALB node, and getClientIp's FIRST X-Forwarded-For
 * hop is header-writable — neither is a trustworthy per-client key. Once the
 * Phase 0 hop-count probe records the real number of trusted proxies, set
 * QUOTA_TRUSTED_PROXY_HOPS=<n> (expected 2: ALB + nginx) and this takes the
 * XFF entry the LAST trusted proxy appended — the entry `n` from the right
 * (the socket peer itself never appears in XFF), which a client cannot forge
 * by prepending hops. Unset (today) ⇒ byte-identical to getClientIp, which
 * itself stays UNTOUCHED: it also keys registration slots and the anon
 * stream-token binding, and switching those to a shared ALB address would
 * collapse every guest onto a handful of keys. Exported for tests.
 */
export function quotaClientIp(req: Request): string {
  const hops = Number(process.env.QUOTA_TRUSTED_PROXY_HOPS);
  if (!Number.isInteger(hops) || hops < 1) return getClientIp(req);
  const raw = req.headers['x-forwarded-for'];
  const chain = (Array.isArray(raw) ? raw.join(',') : String(raw ?? '')).split(',').map(s => s.trim()).filter(Boolean);
  if (chain.length < hops) return getClientIp(req);
  return normalizeIp(chain[chain.length - hops]);
}

/** Cookie name for anonymous session identity */
export const SESSION_COOKIE = 'cm_session';
/** How long the anonymous session cookie lasts (24 h) */
export const SESSION_COOKIE_MAX_AGE = 86400 * 1000;
/** Guest sessions (ticket 63bb607f): the explicit ?sessionId an anonymous
    client may use to NAME its own ephemeral context — UUID-shaped only. */
export const GUEST_SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** ms since an epoch stamp, or undefined when unknown (stream-drop telemetry). */
export const elapsedSince = (startedAt: number | null | undefined): number | undefined =>
  typeof startedAt === 'number' ? Date.now() - startedAt : undefined;

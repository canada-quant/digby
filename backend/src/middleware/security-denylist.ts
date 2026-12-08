/**
 * Denylist enforcement middleware (goal 6c5459d9, todo 055b00d4, 2026-11-09).
 *
 * TWO middlewares, because the two halves of a ban become answerable at
 * different moments in the request lifecycle:
 *
 *  • `denylistIpGuard` — an UNIDENTIFIED subject (an IP or a CIDR). It must run
 *    BEFORE the open routers, because the traffic it exists to stop is exactly
 *    the traffic that never authenticates: an unauthenticated attacker
 *    hammering login or spraying guest sessions. Nothing downstream has seen
 *    the request yet, so this is the only place it can be refused cheaply.
 *
 *  • `denylistIdentityGuard` — an ACCOUNT or EMAIL. It must run AFTER
 *    `authenticate` (app.ts's single guard), because until then there is no
 *    `req.user` to check. Mounted once, right after the guard.
 *
 * ── WHY THE IP GUARD IS SAFE TO PUT IN FRONT OF EVERYTHING ────────────────
 * Three properties keep it from becoming a self-inflicted outage:
 *   1. It only ever DENIES. For every request whose subject is not banned it
 *      calls `next()` and the request is byte-identical to today's.
 *   2. `peelClientIp` returns `undefined` for private/loopback addresses and
 *      when the trusted-hop count is unset (client-ip.ts), so an ALB health
 *      probe or an in-VPC caller is NEVER a bannable subject — a bad ban
 *      cannot take the load balancer's own health check down with it.
 *   3. Internal paths are skipped outright (`isInternalPath`) — health,
 *      readiness, metrics — so even a deliberate operator mistake cannot make
 *      the box report unhealthy to the ALB and get itself drained.
 * And the underlying `isDenied` fails OPEN on a lookup error, so a database
 * blip degrades to "bans unenforced", never to "everyone is refused".
 *
 * ── WHAT THE CLIENT IS TOLD ───────────────────────────────────────────────
 * A flat 403 with a stable code and NO detail: not the ban id, not the subject
 * that matched, not the reason, not the expiry. A banned actor learns nothing
 * they could use to probe which of their identities or addresses is the one
 * caught, and an ordinary user who somehow trips it gets a support-usable code
 * rather than an accusation. The full match is logged server-side (see
 * `logMatch`) where an operator can correlate it with `security_denylists`
 * without it ever reaching a response body.
 */

import { Request, Response, NextFunction } from 'express';
import { peelClientIp } from './client-ip';
import { isDenied, DENIED_403, type DenylistMatch } from '../modules/auth/security-denylist.service';
import { isRegisterAttempt, recordRegistrationBlocked } from './registration-signal';
import logger from '../utils/logger';

// ONE refusal body for every enforcement point. The constant is defined in the
// service (so the chat controller can reuse it without importing middleware)
// and re-exported here for the existing importers.
export { DENIED_403 };

/**
 * Paths that are never subject to the IP guard: the ALB's own health probes and
 * the metrics surface behind them. `startsWith` on each prefix, matched against
 * the path WITHOUT its API prefix (Express strips the mount path).
 */
const INTERNAL_PATH_PREFIXES = ['/health', '/metrics', '/ready', '/liveness'];

export function isInternalPath(path: string): boolean {
  const p = String(path || '/');
  return INTERNAL_PATH_PREFIXES.some((prefix) => p === prefix || p.startsWith(`${prefix}/`));
}

/**
 * Server-side record of a denial. Logs the MATCH (subject type + ban id) and
 * never the banned VALUE in full — an IP is a personal identifier and this log
 * is widely readable; the ban id is the join key an operator needs.
 */
function logMatch(scope: 'ip' | 'identity', match: DenylistMatch, req: Request): void {
  logger.warn(
    `security-denylist: refused ${scope} request ${req.method} ${String(req.originalUrl || '').slice(0, 160)} ` +
      `(matched ${match.matchedOn ?? 'unknown'}, ban ${String(match.entry?.id ?? '').slice(0, 8)})`,
  );
}

/** Shared refusal. Kept one function so the two guards can never drift. */
function refuse(scope: 'ip' | 'identity', match: DenylistMatch, req: Request, res: Response): void {
  logMatch(scope, match, req);
  res.status(403).json(DENIED_403);
}

/**
 * IP / CIDR guard. Mount BEFORE the open routers (see app.ts's mount-order
 * contract). Never throws: a middleware that rejects becomes a 500 for every
 * request, which would be an outage caused by the guard itself.
 */
export const denylistIpGuard = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    if (isInternalPath(req.path)) return next();
    const ip = peelClientIp(req as any);
    // No trustworthy client address ⇒ nothing to match. See client-ip.ts: this
    // is the private-address / unset-hops / short-chain case, and guessing a
    // subject here would ban the wrong party.
    if (!ip) return next();
    const match = await isDenied({ ip });
    if (match.denied) {
      if (isRegisterAttempt(req)) recordRegistrationBlocked(req, 'denylist_ip', (req.body as any)?.email);
      return refuse('ip', match, req, res);
    }
    return next();
  } catch (err: any) {
    logger.warn(`security-denylist: ip guard errored, allowing through (${err?.message ?? 'unknown'})`);
    return next();
  }
};

/**
 * The `req.user` shape this guard reads — mirrors AuthRequest's populated half.
 *
 * A type ALIAS, not `interface … extends Request`: Express's `Request` is a
 * generic with five defaulted parameters, and an interface extending it must
 * redeclare them exactly or TS2430 fires (it did — the first draft of this file
 * failed typecheck on precisely that). An intersection sidesteps the reparse
 * entirely and is assignable both ways.
 */
type MaybeAuthed = Request & { user?: { id?: string; userId?: string; email?: string } };

/**
 * ACCOUNT / EMAIL guard. Mount AFTER the single `authenticate` guard.
 *
 * Deliberately does NOT re-check the IP: `denylistIpGuard` already ran for this
 * request at the top of the stack, and repeating the lookup would double the
 * work for no additional coverage.
 */
export const denylistIdentityGuard = async (req: MaybeAuthed, res: Response, next: NextFunction): Promise<void> => {
  try {
    const userId = req.user?.id ?? req.user?.userId;
    const email = req.user?.email;
    if (!userId && !email) return next();
    const match = await isDenied({ userId, email });
    if (match.denied) return refuse('identity', match, req, res);
    return next();
  } catch (err: any) {
    logger.warn(`security-denylist: identity guard errored, allowing through (${err?.message ?? 'unknown'})`);
    return next();
  }
};
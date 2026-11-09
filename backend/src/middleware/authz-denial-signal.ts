/**
 * The PRODUCTION feeder for `authenticated_burst` (goal 6c5459d9, todo 44de011d).
 *
 * WHY THIS FILE EXISTS. The attack-breadth detector, its containment policy and
 * the service that executes it all shipped before this file — and the arm was
 * DORMANT. Both self-containment predicates accept only `authenticated_burst`,
 * and no production path emitted it: the two existing feeders feed
 * `account_enumeration` (error-handler, failed logins) and `forged_token`
 * (auth-signal, rejected JWTs), and BOTH are deliberately never containable,
 * because the identity they name is attacker-typed. So the machinery was
 * correct, tested and unreachable. This module is the missing emitter.
 *
 * ── WHY THE HTTP BOUNDARY AND NOT THE SERVICE LAYER ──────────────────────────
 *
 * The natural-looking seam is the authorization primitive itself
 * (`crossmodel.service.ts getChatAccess` / the 403-404 throw in `getChatById`),
 * which sees every denial in the product. It is REFUTED, and the reason is the
 * single most important fact in this file:
 *
 *   An in-loop agent tool call reaches that primitive carrying the CHAT OWNER's
 *   user id — byte-identical to that owner's own HTTP request
 *   (`chat-agent.service.ts` builds `ToolContext.userId` from the run's owner;
 *   `coding/tools.ts` threads it; tool executors call `getChatAccess`
 *   directly).
 *
 * So a supervisor dispatching its 13-lane roster, or any agent working through
 * many chats on the owner's behalf, is indistinguishable at that layer from a
 * sweep — and would trip `authenticated_burst` against the OWNER. Containment on
 * that signal is `revoke_sessions` + `cancel_runs`, i.e. the platform would log
 * the fleet owner out and kill every run they own, on ordinary fleet work. That
 * is a self-inflicted outage, not security.
 *
 * No request-scoped flag rescues it either: an SSE send runs the whole agent
 * turn INSIDE the originating request's async context, so an "am I in an HTTP
 * request?" marker is still true during that run's tool calls.
 *
 * What DOES separate them is presence of a VERIFIED session on an Express
 * request: `req.user` is written only by the `authenticate` /
 * `optionalAuthenticate` / `authenticatePlatform` middleware, each of which
 * signature-verifies a JWT (`middleware/auth.ts`). Tool executors have no
 * Express request at all, and `executePlatformTool` converts its AppErrors into
 * tool-result strings, so a tool-leg denial can never reach this function. The
 * gate is therefore structural, not a convention: NO `req.user` ⇒ NO signal.
 *
 * ── WHAT IS COUNTED, AND WHAT IS DELIBERATELY NOT ────────────────────────────
 *
 * Only a denial on a resource that EXISTS and to which the actor has NO
 * relationship (`access === 'none'`). That is the probe shape: a verified
 * identity walking real resource ids it has nothing to do with.
 *
 * NOT counted: the `access !== 'none'` 403 (a signed-in viewer attempting a
 * write on a chat in their own project). That is ordinary member overreach with
 * an innocent explanation, and counting it would let a normal afternoon of
 * permission fumbling contain a working user. Also NOT counted: `exists:false`
 * (a phantom id carries no information — random UUIDs are the common case and
 * would inflate breadth for anyone).
 *
 * ── THE GUEST ARM IS *NOT* WIRED, ON PURPOSE ─────────────────────────────────
 *
 * `observeSecurityAttackSignal` accepts `guestSessionId` and the detector has a
 * guest containment set, but this feeder never passes it. The guest session id
 * is NOT a verified identity: `crossmodel.controller.ts` resolves it as
 * `?sessionId query || registered body || cookie || randomUUID()` — the cookie is
 * LAST, so it is consultable only when the attacker-nameable channels are both
 * absent — and `GUEST_SESSION_ID_RE` is shape-only (8-4-4-4-12 hex, no
 * signature, no registry row), which `rate-limit.service.ts` states outright
 * when it declines to key a quota on it ("the cm_session cookie is
 * client-controlled and trivially rotated"). Attesting "cookie possession" from
 * a value the same request may have supplied in its query string would hand an
 * attacker the guest-cancel lever the detector's guest docs forbid. The gap is
 * recorded in docs/SECURITY_CONTAINMENT_ROLLOUT_2026-11-09.md rather than
 * papered over: wiring it needs a server-side session row or a signed cookie
 * first.
 *
 * NEVER THROWS, NEVER DELAYS, NEVER CHANGES THE RESPONSE. This runs inside the
 * error middleware, on a request that is already being denied; a detector defect
 * must not turn a 404 into a 500. The service is fire-and-forget by contract;
 * the import is dynamic so this leaf stays loadable in a hermetic jest worker
 * (config/redis validates env at import and exits the process without it).
 */

import type { Request } from 'express';
import type { DeniedResource } from './app-error';

/**
 * Report one authorization denial to the attack-breadth detector.
 *
 * Call ONLY from an HTTP boundary, on a denial that is genuinely "real resource,
 * no relationship", and only when the request carries a verified session.
 *
 * @param req      the Express request; `req.user.id` must be a token-verified id
 * @param resource the denied resource, opaque id only
 */
export function reportAuthzDenial(req: Request, resource: DeniedResource | null | undefined): void {
  try {
    if (!resource || resource.kind !== 'chat') return;
    const targetKey = typeof resource.id === 'string' ? resource.id.trim() : '';
    if (!targetKey) return;

    // THE GATE. `req.user` is set only by the authenticate middleware after a
    // signature-verified JWT. An in-loop agent tool call has no Express request
    // and therefore cannot arrive here carrying an owner id.
    const userId = (req as any)?.user?.id;
    if (typeof userId !== 'string' || !userId.trim()) return;

    void import('../modules/crossmodel/platform/security-incident.service')
      .then(({ observeSecurityAttackSignal }) => observeSecurityAttackSignal({
        signal: 'authenticated_burst',
        // The denied resource id — the "what was worked through" axis. The
        // detector hashes set members before storing them; an id is already
        // opaque and is all that is passed.
        targetKey: targetKey.slice(0, 64),
        // PROVEN actor: this id came off a verification, not off the wire.
        actorUserId: userId.trim(),
        // No guestSessionId — see the header. No ipHash either: this signal is
        // keyed on the actor, and pooling on a NAT address would undo that.
        source: 'http-authz',
      }))
      .catch(() => undefined);
  } catch { /* best-effort — a denial must still be a denial */ }
}
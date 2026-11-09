/**
 * Security-incident OBSERVATION and (gated) SELF-CONTAINMENT — goal 6c5459d9,
 * todo d40084f6, slice 2. The operational half; the POLICY lives in the pure leaf
 * `security-attack-detector.ts` (counts, keys, caps, kill switch, what may be
 * contained). Read that module's header first — this one only executes it.
 *
 * WHAT IT DOES, in order, for one observed signal:
 *   1. adds the TARGET key to a per-source Redis SET for the current FIXED window
 *      (a set, not an INCR — repeated work on ONE target must not accumulate);
 *   2. if the distinct count has crossed the cap, claims a per-window NX trip
 *      marker so ONE window produces exactly ONE incident (not one per request);
 *   3. writes ONE `security_attack_observe` loop_metrics row (hashes + counts only)
 *      and ONE redacted error-level line — the pattern auth-signal.ts established
 *      for making a signal visible to the ops scanners, which read level='error';
 *   4. if the leaf's policy says so, contains the ACTING identity by calling
 *      `revokeAllUserAccess` — which already deletes refresh rows, takes the
 *      access-token cutoff and cancels that user's live runs. This module does not
 *      re-implement any of that; it is the same primitive the admin controls use.
 *
 * WHAT IT WILL NEVER DO: deactivate an account, block an IP, or touch a user who is
 * not the proven actor of the signal. Those are manual admin actions. See the
 * leaf's containment-posture section for why that line exists.
 *
 * NEVER THROWS AND NEVER DELAYS ITS CALLER. Every caller is on an auth error path
 * where a detector defect must not turn a 401 into a 500. All entry points are
 * `void`-returning and internally `catch`-all; Redis is imported lazily because
 * config/redis validates env at import time and exits the process in a bare Jest
 * worker.
 */

import { createHash } from 'crypto';
import logger from '../../../utils/logger';
import {
  SECURITY_ATTACK_WINDOW_SEC,
  SECURITY_ATTACK_SIGNALS,
  securityAttackBucket,
  securityAttackWindowKey,
  securityAttackTripKey,
  securityAttackSourceKey,
  securityAttackMaxDistinctTargets,
  securityAttackTripped,
  securityAttackReason,
  securityAutoContainmentDisabled,
  securityContainmentActions,
  securitySignalMaySelfContain,
  securitySignalMaySelfContainGuest,
  renderSecurityAttackAlert,
  type SecurityAttackSignal,
  type SecurityContainmentAction,
} from './security-attack-detector';

/** Hex SHA-256 prefix. Hashes only — never a raw address, email or token. */
function shortHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

/** Is this a signal this build knows how to measure? Guards a bad dynamic string. */
function isKnownSignal(signal: string): signal is SecurityAttackSignal {
  return (SECURITY_ATTACK_SIGNALS as readonly string[]).includes(signal);
}

/**
 * Contain one identity: revoke credentials + cancel live runs.
 *
 * Delegates to account-security.revokeAllUserAccess, whose own docblock documents
 * why the order (refresh rows → token cutoff → runs) is load-bearing. Dynamically
 * imported so this module stays loadable in a hermetic test without the coding
 * registry's import graph, and so a partial failure degrades to "not contained"
 * instead of propagating.
 */
async function containIdentity(userId: string): Promise<{ refreshTokensRevoked: number; accessTokensCutOff: boolean; runsCancelled: number } | null> {
  try {
    const { revokeAllUserAccess } = await import('../../auth/account-security.service');
    return await revokeAllUserAccess(userId);
  } catch (err: any) {
    logger.error(`security-incident: containment failed for ${userId.slice(0, 8)}: ${err?.message}`);
    return null;
  }
}

/**
 * Contain one GUEST session: stop its live agent run, and nothing else.
 *
 * Deliberately NOT routed through `revokeAllUserAccess`: an anonymous session has
 * no refresh-token rows and no access-token cutoff, so asking that primitive to
 * contain one would delete nothing and report `refreshTokensRevoked: 0` — an alert
 * that claims containment where none happened. A guest's only live foothold IS
 * the run, so the run is what this cancels.
 *
 * BOTH halves of the cancel are attempted, in the order account-security.cancelUserRuns
 * documents: the in-process flag stops a run hosted HERE, and the Redis request
 * stops one hosted on the other blue/green colour (the ALB has no stickiness).
 *
 * The returned count is the TRUTH, not an intention: `runsCancelled` is 1 only
 * when a run was actually live. A guest with no active run is still contained in
 * the only sense available (there is nothing executing), but it is reported as 0
 * so the telemetry row cannot overstate what happened.
 */
async function containGuestSession(guestSessionId: string): Promise<{ runsCancelled: number } | null> {
  try {
    const guestSessionRun = await import('../chat-agent/guest-session-run');
    const { cancelRun } = await import('../coding/live-runs');
    const runKey = guestSessionRun.chatSessionRunKey(guestSessionId);
    // Read liveness BEFORE cancelling so the reported count reflects the run that
    // existed, not the flag this call is about to set.
    const wasActive = await guestSessionRun.isGuestSessionRunActive(guestSessionId);
    cancelRun(runKey);
    try {
      const { requestRunCancel } = await import('../coding/session-run-lock');
      await requestRunCancel(runKey, { runId: null, actorChatId: null });
    } catch { /* Redis unavailable — the in-memory flag still stops this process's run */ }
    return { runsCancelled: wasActive ? 1 : 0 };
  } catch (err: any) {
    logger.error(`security-incident: guest containment failed for ${guestSessionId.slice(0, 8)}: ${err?.message}`);
    return null;
  }
}

/**
 * Observe one security signal and, when policy allows, contain the actor.
 *
 * `actorUserId` MUST be the id of an AUTHENTICATED identity whose session was
 * verified by the caller — this function cannot verify it and takes it on trust,
 * which is exactly why auto-containment is additionally gated by
 * `securitySignalMaySelfContain` and by the leaf's `actorAuthenticated` argument.
 * Pass `null`/undefined when the caller has no proven identity: the signal is then
 * measured and alerted, and nothing can be contained.
 *
 * `targetKey` identifies WHAT was worked through (a hashed email, a chat id, …).
 * It must already be opaque — never pass an email address, an IP or a token.
 */
export function observeSecurityAttackSignal(input: {
  signal: SecurityAttackSignal;
  /** Opaque target key for the distinct-set member (hashed email, chat id…). */
  targetKey: string;
  /** Proven authenticated actor, when the caller has one. */
  actorUserId?: string | null;
  /** Hash of the source IP, when the signal is anonymous. */
  ipHash?: string | null;
  /** Forged-token subject, when the signal is a forgery (never contained on). */
  subjectId?: string | null;
  /**
   * A GUEST session id the caller PROVED it holds by cookie possession — never one
   * merely read off the query string or the request body (both are
   * attacker-nameable, so an unproven id would be a lockout lever against any
   * visitor whose id an attacker can guess or observe). Pass null when the id
   * arrived any other way: the signal is still measured and alerted, and no guest
   * is contained.
   */
  guestSessionId?: string | null;
  /** Short provenance tag for the log line, e.g. 'error-handler'. */
  source: string;
}): void {
  void (async () => {
    try {
      if (!input || !isKnownSignal(String(input.signal))) return;
      const targetKey = String(input.targetKey || '').trim();
      // No target to count means nothing to measure — bail before touching Redis.
      if (!targetKey) return;

      const signal = input.signal;
      const actorUserId = typeof input.actorUserId === 'string' && input.actorUserId.trim()
        ? input.actorUserId.trim()
        : null;
      // The actor is "authenticated" only when the caller supplied a real id for
      // the identity that produced this request. Never inferred, never defaulted.
      const actorAuthenticated = !!actorUserId;
      // A guest session counts as PROVEN only because the caller chose to pass it
      // and the contract says that is a cookie-possession attestation. Nothing here
      // can verify it, which is why the guest arm acts on the RUN only (no ban, no
      // credential delete) — a false positive costs one interrupted answer.
      const guestSessionId = typeof input.guestSessionId === 'string' && input.guestSessionId.trim()
        ? input.guestSessionId.trim()
        : null;
      const guestProven = !!guestSessionId && !actorAuthenticated;

      const sourceKey = securityAttackSourceKey({
        // For an authenticated burst the ACTOR is the source; an anonymous sweep
        // is keyed on the IP; forged tokens on the subject (the axis a human reads);
        // a PROVEN guest on its own session id, so the window's breadth is that
        // guest's own and containment can never land on a NAT neighbour.
        ipHash: actorAuthenticated ? null : (input.ipHash ?? null),
        subjectId: actorAuthenticated ? null : (input.subjectId ?? null),
        userId: actorUserId,
        guestSessionId: actorAuthenticated ? null : (guestProven ? guestSessionId : null),
      });

      // Lazy import: config/redis validates env at import and process.exit(1)s in
      // a bare Jest worker (documented on config/redis.ts itself).
      const redis = (await import('../../../config/redis')).default;

      const bucket = securityAttackBucket();
      const winKey = securityAttackWindowKey(signal, sourceKey, bucket);
      await redis.sAdd(winKey, targetKey.slice(0, 64));
      // Slack past the window so the key still resolves at its own edges; it can
      // never outlive the bucket's relevance (a later observation lands in a
      // DIFFERENT key), so no immortal-counter class.
      await redis.expire(winKey, SECURITY_ATTACK_WINDOW_SEC * 2);

      const distinctTargets = Number(await redis.sCard(winKey)) || 0;
      const cap = securityAttackMaxDistinctTargets();
      if (!securityAttackTripped(distinctTargets, cap)) return;

      // ONE incident per source per WINDOW. Without this a 200-account sweep would
      // emit ~190 near-identical rows and run containment 190 times.
      const claimed = await redis.set(
        securityAttackTripKey(signal, sourceKey, bucket),
        '1',
        { NX: true, EX: SECURITY_ATTACK_WINDOW_SEC * 2 },
      );
      if (claimed !== 'OK') return;

      const autoDisabled = securityAutoContainmentDisabled();
      const reason = securityAttackReason(signal);
      // Belt and braces: the policy takes both the signal and the authenticated
      // fact, and maySelfSelfContain refuses any signal whose named identity is
      // attacker-typed. Containment therefore cannot fire on a forged `sub`.
      const mayContain = actorAuthenticated && securitySignalMaySelfContain(signal);
      // The guest arm is the OTHER disjoint proof: an anonymous session id the
      // caller attested by cookie possession. Same one-signal rule, smaller action
      // set (the run only), so a false positive costs one interrupted answer.
      const mayContainGuest = guestProven && securitySignalMaySelfContainGuest(signal);
      const actions: SecurityContainmentAction[] = mayContain
        ? securityContainmentActions(signal, autoDisabled, actorAuthenticated)
        : mayContainGuest
          ? securityContainmentActions(signal, autoDisabled, false, true)
          : [];

      // ALERT FIRST — before the containment awaits — so a slow revocation cannot
      // suppress the evidence that the incident happened. `contained` is EMPTY at
      // this point BY DESIGN: nothing has been contained yet, and an alert that
      // claims an action that later fails is worse than no alert at all.
      const sourceHash = sourceKey.split(':').slice(-1)[0];
      const alertLine = renderSecurityAttackAlert(
        { signal, reason, distinctTargets, cap },
        { sourceHash, contained: [], pending: !autoDisabled && (mayContain || mayContainGuest), autoDisabled },
      );
      logger.error(`${alertLine} (${input.source})`, {
        source: 'security-incident',
        signal,
        reason,
        distinctTargets,
        cap,
        windowSec: SECURITY_ATTACK_WINDOW_SEC,
        actorHash: actorUserId ? shortHash(actorUserId) : null,
      });

      // CONTAINMENT — only ever the proven actor, and only actions the leaf allows.
      // Runs BEFORE the telemetry row so the row reports what was actually done
      // rather than what was intended (a failed revocation must not read as success).
      let contained: SecurityContainmentAction[] = [];
      let containment: { refreshTokensRevoked: number; accessTokensCutOff: boolean; runsCancelled: number } | null = null;
      let guestContainment: { runsCancelled: number } | null = null;
      if (mayContain && actions.length && actorUserId) {
        containment = await containIdentity(actorUserId);
        if (containment) {
          contained = actions;
          logger.error(
            `security-incident: CONTAINED actor ${shortHash(actorUserId)} after ${signal} — ` +
            `refreshTokensRevoked=${containment.refreshTokensRevoked} accessTokensCutOff=${containment.accessTokensCutOff} ` +
            `runsCancelled=${containment.runsCancelled}`,
            { source: 'security-incident', signal, runsCancelled: containment.runsCancelled },
          );
        }
      } else if (mayContainGuest && actions.length && guestSessionId) {
        // The guest arm. `contained` reports an action only when the cancel actually
        // ran — the run-stop is the whole action set, and a guest with no live run
        // is honestly reported as 0 cancelled rather than as "contained".
        guestContainment = await containGuestSession(guestSessionId);
        if (guestContainment) {
          contained = actions;
          logger.error(
            `security-incident: CONTAINED guest session ${shortHash(guestSessionId)} after ${signal} — ` +
            `runsCancelled=${guestContainment.runsCancelled}`,
            { source: 'security-incident', signal, guest: true, runsCancelled: guestContainment.runsCancelled },
          );
        }
      } else if (autoDisabled) {
        logger.warn(
          `security-incident: auto-containment is DISABLED by kill switch — ${signal} from ${sourceHash} recorded and alerted only`,
          { source: 'security-incident', signal, autoDisabled: true },
        );
      }

      // Telemetry row LAST, reporting the OUTCOME. Hashes and counts ONLY: this row
      // is readable by every admin on the metrics page, so it must not carry an
      // email, an IP in the clear, a token, or the target keys themselves (targets8
      // is a screen of HASH prefixes only).
      try {
        const { recordLoopMetric, LOOP_METRIC_KINDS } = await import('./loop-metrics.service');
        const members: string[] = await redis.sMembers(winKey).catch(() => []);
        recordLoopMetric({
          kind: (LOOP_METRIC_KINDS as any).SECURITY_ATTACK_OBSERVE,
          value: distinctTargets,
          unit: 'distinct_targets',
          meta: {
            signal,
            reason,
            distinctTargets,
            cap,
            windowSec: SECURITY_ATTACK_WINDOW_SEC,
            sourceHash,
            actorHash: actorUserId ? shortHash(actorUserId) : null,
            actorAuthenticated,
            guest: guestProven,
            autoDisabled,
            contained,
            intended: actions,
            ...(containment ? {
              refreshTokensRevoked: containment.refreshTokensRevoked,
              accessTokensCutOff: containment.accessTokensCutOff,
              runsCancelled: containment.runsCancelled,
            } : {}),
            ...(guestContainment ? {
              runsCancelled: guestContainment.runsCancelled,
            } : {}),
            targets8: (Array.isArray(members) ? members : []).filter((m) => typeof m === 'string').slice(0, 8).map((m) => m.slice(0, 8)),
          },
        });
      } catch { /* telemetry must never break the incident path */ }
    } catch { /* the detector must never break the path that reported to it */ }
  })();
}
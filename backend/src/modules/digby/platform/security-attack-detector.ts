/**
 * Security-attack DETECTION and containment POLICY (goal 6c5459d9, todo d40084f6).
 *
 * WHY THIS EXISTS. The platform already records attack-ish signals, but every one
 * of them is a PER-EVENT row or a per-source counter that alerts on VOLUME from
 * ONE key: `AUTH_LOGIN_FAILED` loop_metrics rows, the `auth:invalid_token:<ip>`
 * spike counter (auth-signal.ts), the `rl:auth:` rate limiter. None of them
 * answers the question this slice exists for: "is one actor working through MANY
 * targets right now?" A password spray sweeping 200 accounts files 200 honest
 * failure rows and trips a per-IP volume threshold never, because rate limiting
 * is per-IP-per-route and it is SUPPOSED to allow a burst. The 2026-11-08 fan-out
 * incident (ticket 19322520) was the same blindness in the agent-send channel:
 * many distinct targets, invisible at every seam, because every guard bounded
 * length or per-key volume and none bounded BREADTH.
 *
 * WHAT THIS IS. The fan-out detector's skeleton applied to authentication: count
 * DISTINCT TARGETS per SOURCE per FIXED window, and trip ONE marker per window
 * when the distinct count crosses the cap. Distinguishing breadth from volume is
 * the whole point — one confused user failing ten times on their OWN account is
 * volume (one target); a spray is breadth (many targets). So the counter is a SET
 * of target keys, never an INCR.
 *
 * WHY FIXED BUCKETS AND NOT A SLIDING TTL (inherited from agent-send-fanout.ts,
 * which paid for this lesson in review): expiring the set on every write pushes
 * the TTL out continuously, so while a source stays active the set never dies and
 * members added hours ago still count — the window silently becomes "since this
 * source last acted", and a slow sweep of one new account every 9 minutes
 * accumulates past the cap over hours while filing a row that claims a 15-minute
 * window. A bucketed key makes the window exactly what the row says it is.
 *
 * ── THE CONTAINMENT POSTURE (the load-bearing safety decision of this slice) ──
 *
 * Automatic containment is allowed ONLY where the actor and the containment
 * TARGET are the same identity, and that identity is proven by a VALID credential.
 * Call this SELF-containment. It is the one shape whose cost is bounded in both
 * directions:
 *   - false positive → the person re-authenticates and carries on. Nothing is
 *     deleted, nothing is deactivated, no data is touched.
 *   - true positive → the attacker's own foothold dies within seconds, and every
 *     agent run still executing under it is cancelled.
 *
 * Everything else is ALERT-ONLY, and the reasons are structural, not timid:
 *
 *   - `account_enumeration` (an anonymous address probing many DISTINCT accounts).
 *     Nobody is authenticated, so there is no session of the offender's to revoke;
 *     the accounts being probed are VICTIMS. Auto-revoking them would punish the
 *     people under attack AND hand the attacker a free denial-of-service lever:
 *     failed logins are forgeable by construction (anyone can POST a wrong
 *     password for any address), so "trip the detector against my victim" would
 *     log the victim out on demand. We may not refuse the source address either —
 *     NAT means one address is a school, an office or a carrier gateway, so
 *     blocking it punishes everyone behind it. An ADMIN decides that by hand.
 *
 *   - `forged_token` (signed-with-a-bogus-key JWTs). The `sub` in a forged token
 *     is ATTESTED BY NOBODY — the attacker types it. Revoking on that signal would
 *     let anyone log out any user they can name, which is the same lockout lever
 *     wearing a different hat. Alert-only; a human reads the subject and decides.
 *
 * A word on what is NOT offered at all: this module has no "deactivate account"
 * and no "block the ip" action, and adding one must be a conscious edit to the
 * action type plus its test rather than a string a caller can invent at runtime.
 * Account deactivation stays a MANUAL admin action (account-security.deactivateUser)
 * where a human is in the loop and the last-admin guard applies.
 *
 * KILL SWITCH. `SECURITY_AUTO_CONTAINMENT_DISABLED=1` stops the AUTOMATIC
 * containment only: detection, telemetry and alerting continue, and every MANUAL
 * admin control still works. That asymmetry is deliberate — a kill switch must
 * never be able to leave an operator powerless, only to stop the machine acting
 * on its own judgement.
 *
 * Pure leaf: no imports, total functions, no I/O and no clock of its own — the
 * agent-send-fanout.ts / agent-send-header.ts discipline, so the policy is
 * unit-testable without the platform import graph (which drags in config/env and
 * hard-exits without env vars).
 */

/** Fixed window the distinct-target count is measured over (15 minutes). */
export const SECURITY_ATTACK_WINDOW_SEC = 900;

/**
 * Distinct targets one source may work through inside the window before a row is
 * written. 12 sits well above an ordinary shared address (a household or small
 * office mistyping their own passwords realistically stays under half a dozen
 * distinct addresses) and far below a spray, which is hundreds within minutes.
 * Read at CALL time so a long-lived worker honours a box-env change without a
 * restart.
 */
export const SECURITY_ATTACK_DEFAULT_MAX_DISTINCT_TARGETS = 12;

/**
 * The attack classes this detector recognises.
 *
 * `authenticated_burst` is the only AUTO-CONTAINED one, and only against the
 * acting identity itself (see the module header). The other two are alert-only.
 */
export type SecurityAttackSignal =
  /** Many DISTINCT accounts probed from one source address — a password spray / enumeration sweep. Alert-only. */
  | 'account_enumeration'
  /** Repeated forged/tampered-JWT rejections naming one subject — credential forgery. Alert-only. */
  | 'forged_token'
  /** ONE authenticated identity driving an abnormal BREADTH of activity (the 19322520 sweep shape). Self-contained. */
  | 'authenticated_burst';

export const SECURITY_ATTACK_SIGNALS: readonly SecurityAttackSignal[] = [
  'account_enumeration',
  'forged_token',
  'authenticated_burst',
] as const;

/** One containment action the policy is willing to take, and on WHAT. */
export interface ContainmentDecision {
  /** The signal that produced this decision. */
  signal: SecurityAttackSignal;
  /** Short, non-secret reason code — safe to store and render in an alert. */
  reason: string;
  /** How many distinct targets the source was seen working through this window. */
  distinctTargets: number;
  /** The cap that was crossed. */
  cap: number;
}

/**
 * The FIXED window bucket a timestamp falls in (`floor(now / window)`).
 *
 * WHY FIXED AND NOT A SLIDING TTL: see the module header. Total: junk time or a
 * junk width falls back rather than throwing, so a caller passing `NaN` gets a
 * real bucket instead of a literal "NaN" key that every caller would share —
 * which would silently pool unrelated sources into one window.
 */
export function securityAttackBucket(
  nowMs: number = Date.now(),
  windowSec: number = SECURITY_ATTACK_WINDOW_SEC,
): number {
  const w = Number.isFinite(windowSec) && windowSec > 0 ? Math.floor(windowSec) : SECURITY_ATTACK_WINDOW_SEC;
  const t = Number.isFinite(nowMs) ? nowMs : Date.now();
  return Math.floor(t / (w * 1000));
}

/**
 * Redis key of the per-source distinct-TARGET set for ONE fixed window.
 * `sourceKey` is who is acting; the set members are what they are working through.
 * Both are hashes or opaque ids by convention — never a raw address or email.
 */
export function securityAttackWindowKey(
  signal: SecurityAttackSignal,
  sourceKey: string,
  bucket: number = securityAttackBucket(),
): string {
  return `secatk:win:${signal}:${sourceKey}:${bucket}`;
}

/**
 * Redis key of the trip marker — set with NX + TTL so ONE window writes ONE row
 * and takes ONE containment action per source, however many further requests
 * arrive. Without it a 200-account spray would emit ~190 near-identical rows and
 * re-run containment 190 times, drowning the very signal it reports.
 */
export function securityAttackTripKey(
  signal: SecurityAttackSignal,
  sourceKey: string,
  bucket: number = securityAttackBucket(),
): string {
  return `secatk:trip:${signal}:${sourceKey}:${bucket}`;
}

/**
 * The source identity a window is counted against:
 *   - an IP hash for an anonymous sweep (the only thing an anonymous spray
 *     reliably shares),
 *   - the SUBJECT id for forged tokens (the axis a human would inspect),
 *   - the USER id for an authenticated burst (the identity we may contain).
 * Total: a blank id degrades to `unknown` rather than throwing, so a caller with
 * a missing field writes into a visible bucket instead of crashing the auth path.
 */
export function securityAttackSourceKey(input: {
  ipHash?: string | null;
  subjectId?: string | null;
  userId?: string | null;
  guestSessionId?: string | null;
}): string {
  // A PROVEN guest session outranks the IP, and the ordering is load-bearing: an
  // IP is shared (NAT means one address is a school, an office or a carrier
  // gateway), so keying a guest burst on the IP would pool unrelated visitors
  // into one window AND make the containment target stop being the actor —
  // tripping on a neighbour's activity and cancelling the wrong tab. The guest
  // session id is server-issued and per-session, so it is the only axis on which
  // "this guest is the actor" stays true. Callers pass this ONLY for a session
  // they proved by cookie possession.
  const guest = typeof input.guestSessionId === 'string' ? input.guestSessionId.trim() : '';
  if (guest) return `guest:${guest}`;
  const ip = typeof input.ipHash === 'string' ? input.ipHash.trim() : '';
  if (ip) return `ip:${ip}`;
  const subject = typeof input.subjectId === 'string' ? input.subjectId.trim() : '';
  if (subject) return `sub:${subject}`;
  const user = typeof input.userId === 'string' ? input.userId.trim() : '';
  return user ? `user:${user}` : 'unknown';
}

/**
 * The cap for the current window, floored at 3 so a misconfigured `1` or `2`
 * cannot turn one person retrying their own password into an incident, and
 * falling back to the default on anything non-numeric. Injectable `env` for
 * tests; production passes nothing.
 */
export function securityAttackMaxDistinctTargets(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env?.SECURITY_ATTACK_MAX_DISTINCT_TARGETS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 3) return SECURITY_ATTACK_DEFAULT_MAX_DISTINCT_TARGETS;
  return Math.floor(n);
}

/**
 * Has this window crossed the cap? STRICT `>`, deliberately: exactly `cap`
 * distinct targets is at the limit, not over it. An off-by-one here either alarms
 * on ordinary traffic or lets a sweep of exactly `cap` accounts through. NaN-safe
 * — a garbage count is NOT a trip, because a detector that fires on unknown input
 * is a generator of false incidents.
 */
export function securityAttackTripped(distinctTargets: number, cap: number): boolean {
  if (!Number.isFinite(distinctTargets) || !Number.isFinite(cap)) return false;
  return distinctTargets > cap;
}

/**
 * Is AUTOMATIC containment switched off? `1` (or `true`) disables the automatic
 * action ONLY — detection, telemetry and every MANUAL admin control are
 * unaffected (see the module header). Read at CALL time, never captured at import.
 */
export function securityAutoContainmentDisabled(env: Record<string, string | undefined> = process.env): boolean {
  const raw = String(env?.SECURITY_AUTO_CONTAINMENT_DISABLED ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

/**
 * The containment actions the policy may take AUTOMATICALLY. Deliberately a
 * closed, tiny set — there is no "deactivate" and no "block the ip" member.
 *
 *   `revoke_sessions` — delete every refresh row + take the access-token cutoff,
 *                      so the holder of a live credential must re-authenticate.
 *   `cancel_runs`    — stop every live agent run the identity owns (in-process
 *                      flag AND the cross-process Redis request).
 */
export type SecurityContainmentAction = 'revoke_sessions' | 'cancel_runs';

export const SECURITY_AUTOMATIC_CONTAINMENT_ACTIONS: readonly SecurityContainmentAction[] = [
  'revoke_sessions',
  'cancel_runs',
] as const;

/**
 * The containment actions that may be taken automatically against a GUEST
 * (anonymous session) identity — a DIFFERENT, deliberately smaller closed set
 * than the account one above, and separate from it on purpose.
 *
 * Why `cancel_runs` and NOT `revoke_sessions`: a guest holds no refresh-token
 * rows and no access-token cutoff to take — the session is a bare UUID cookie,
 * not a credential family. Asking the containment primitive to revoke sessions
 * for a guest would delete nothing and return `refreshTokensRevoked: 0`, and an
 * alert that reports an action which did nothing is worse than no alert: it
 * tells an operator the foothold is dead when it is not. So the guest set
 * contains the ONE action that genuinely bites — stopping the live run.
 *
 * Why the guest set is this SMALL even though it is bounded cheaply: a guest run
 * is cancelled at most once, the tab sees the run end, and the guest resends and
 * carries on. The false-positive cost is one interrupted answer, no credentials,
 * no data, no lockout. That is precisely why no guest BAN belongs here — the
 * denylist service documents "It never auto-bans" as a standing invariant
 * (automatic permanent containment needs a measured false-positive rate first),
 * and this arm does not overturn it: it stops the RUN, it does not deny the
 * identity. A human admin bans; the machine only cancels.
 */
export const SECURITY_GUEST_CONTAINMENT_ACTIONS: readonly SecurityContainmentAction[] = [
  'cancel_runs',
] as const;

/**
 * Decide the containment actions for a tripped window — SIGNAL-AWARE, because the
 * three classes have different actors and therefore different safe responses.
 *
 * Returns [] when the kill switch is on, regardless of signal: detection and
 * alerting continue, only the automatic action stops.
 *
 * Pure: the kill-switch read and env access stay in the caller, so this is
 * testable without touching process state.
 */
export function securityContainmentActions(
  signal: SecurityAttackSignal,
  autoDisabled: boolean,
  actorAuthenticated: boolean = false,
  guestSessionProven: boolean = false,
): SecurityContainmentAction[] {
  if (autoDisabled) return [];
  // THE GATE: containment is self-containment. An identity we cannot PROVE is the
  // actor (no valid session) is never contained automatically, whatever the
  // signal — that is the single rule that keeps this from being a DoS lever.
  //
  // Two disjoint proofs, because an account and a guest hold different things:
  //   • `actorAuthenticated` — a signed-in user id verified by the caller.
  //   • `guestSessionProven`  — an anonymous session id the caller established by
  //     COOKIE POSSESSION. Never an id merely read off the query string or body:
  //     those are attacker-nameable, so an unproven id is the same lockout lever
  //     the forged-token arm refuses (read the module header).
  // An authenticated actor takes the account arm; the guest arm is what is left
  // when there is no account to act on.
  if (actorAuthenticated) {
    switch (signal) {
      case 'authenticated_burst':
      case 'account_enumeration':
        // An AUTHENTICATED identity sweeping distinct accounts is a breach in
        // progress: the actor has a real session (so the signal is not forgeable by
        // an outsider naming a victim) and is enumerating other people's accounts.
        // Containing the actor is both safe and correct.
        return [...SECURITY_AUTOMATIC_CONTAINMENT_ACTIONS];
      case 'forged_token':
      default:
        // Alert-only: a forged token's `sub` is attacker-typed, so revoking it would
        // log out anyone the attacker cares to name. Read the module header.
        return [];
    }
  }
  // THE GUEST ARM — smaller set, same one-signal rule, and only on a PROVEN session.
  // A guest has no credentials to revoke, so the action is stopping the live run.
  if (guestSessionProven && securitySignalMaySelfContainGuest(signal)) {
    return [...SECURITY_GUEST_CONTAINMENT_ACTIONS];
  }
  return [];
}

/**
 * May this signal contain the identity it names WITHOUT containing someone else?
 *
 * This is the guard the service must call before touching credentials: containment
 * is only ever applied to the acting identity, so a `forged_token` (whose subject
 * is attacker-typed) or an `account_enumeration` (whose targets are victims) can
 * never reach a revoke call even if a future caller gets the signal wrong.
 */
export function securitySignalMaySelfContain(signal: SecurityAttackSignal): boolean {
  return signal === 'authenticated_burst';
}

/**
 * May this signal contain a GUEST session — and only the guest session that is
 * PROVEN to be the actor?
 *
 * Same one-signal answer as the account rule above, for the same reason: only
 * `authenticated_burst` describes ONE identity working through breadth. The
 * other two name somebody else — `account_enumeration` is keyed on a source
 * address and its targets are VICTIMS, and `forged_token`'s subject is
 * attacker-typed — so cancelling a guest run on either would be acting against
 * a person the attacker named.
 *
 * "Proven" is the whole gate and lives in the CALLER: a guest session id can
 * arrive in a query string or a request body (`crossmodel.controller.ts` accepts
 * `?sessionId=` and a body `sessionId`), so an id the caller merely READ OFF THE
 * REQUEST is attacker-nameable and must never be contained. Only an id the
 * caller established by cookie possession may be. The service requires that
 * proof to be passed explicitly (`guestSessionProven`), never inferred from the
 * presence of an id.
 */
export function securitySignalMaySelfContainGuest(signal: SecurityAttackSignal): boolean {
  return signal === 'authenticated_burst';
}

/**
 * A short, human-readable reason code for the audit row and the alert. Kept to a
 * closed set of literals rather than free text so a log/alert can be grouped
 * without parsing prose, and so nothing user-controlled ever reaches the alert
 * body (redaction by construction, not by sanitizer).
 */
export function securityAttackReason(signal: SecurityAttackSignal): string {
  switch (signal) {
    case 'account_enumeration':
      return 'distinct_accounts_from_one_source';
    case 'forged_token':
      return 'forged_jwt_rejections_for_subject';
    case 'authenticated_burst':
      return 'distinct_targets_from_one_identity';
    default:
      return 'unknown_signal';
  }
}

/**
 * Render a redacted, content-free alert line for the admin. This is the ONLY shape
 * a security alert may take: the signal, counts, an opaque source hash and the
 * reason code — no email, no IP in the clear, no token, no request body, no
 * message prose. Hashes pass through unchanged (already one-way and truncated by
 * the caller) and every absent field is DROPPED rather than stringified, so an
 * unexpected value cannot leak by being `${...}`-interpolated into the message.
 */
export function renderSecurityAttackAlert(decision: ContainmentDecision, extras?: {
  sourceHash?: string | null;
  contained?: readonly SecurityContainmentAction[];
  /** True when the alert is emitted BEFORE containment is attempted. */
  pending?: boolean;
  autoDisabled?: boolean;
}): string {
  // The alert is emitted at DETECTION time, before containment runs, so it must
  // never render a final verdict it cannot yet know. Saying "contained=none" while
  // about to contain would read to an operator as "the platform let this pass".
  const contained = extras?.pending
    ? 'pending'
    : extras?.contained?.length
      ? extras.contained.join('+')
      : 'none';
  const parts = [
    `security:${decision.signal}`,
    `reason=${decision.reason}`,
    `distinct_targets=${decision.distinctTargets}`,
    `cap=${decision.cap}`,
    extras?.sourceHash ? `source=${extras.sourceHash}` : null,
    `contained=${contained}`,
    extras?.autoDisabled ? 'auto-containment DISABLED (kill switch) — alert only' : null,
  ];
  return parts.filter(Boolean).join(' ');
}
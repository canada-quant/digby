/**
 * PROVIDER QUOTA / USAGE-LIMIT rejections are TRANSIENT (2026-09-29).
 *
 * Owner: "i thought the api optimize rotates through both coding plans and pay
 * per use we should never run out of token budgets". The owner's LiteLLM
 * gateway (llm.example.test `api-optimize-*` model groups) rotates each group across
 * coding-plan keys and pay-per-use keys, but a deployment that hits its plan
 * window answers HTTP 403 "You've reached your weekly (7-day) usage limit …"
 * and LiteLLM passes that 403 through instead of failing over (its router
 * fails over on 429 / 5xx; the deployment is cooled down only after repeated
 * failures). Digby then classified the 403 as a SIZE/MALFORMED rejection:
 * clip + compact, retry, and give up — prod 2026-09-29 23:xxZ, the
 * `api-optimize-moonshot-kimi-k3` group (Project Supervisor + Triple Checker
 * seats): 148 rejections, 100 needless shrinks, 48 runs given up, all inside
 * one hour; the next calls a minute later were served by a healthy key.
 *
 * Rule: a 402 / 403 / 429 whose text names a usage limit / quota / balance /
 * rate limit is TRANSIENT — back off and retry the SAME request (never shrink),
 * and on a lead seat it fails over exactly like a 429. A 403 without that
 * wording (bad key, forbidden model) is untouched. Pure leaf, no imports.
 */

/** Usage-limit / quota / balance / rate-limit wording (LiteLLM, OpenAI, Anthropic, DashScope, ZAI, Moonshot phrasings). */
export const PROVIDER_QUOTA_RE = /usage limit|reached your (?:weekly|daily|monthly|hourly|\d+[- ]?(?:day|hour))|quota (?:(?:has been |is )?(?:exceeded|reached|exhausted)|will reset)|exceeded (?:your )?(?:current )?quota|exceeded_current_quota|insufficient[_ ](?:balance|quota|credits?)|credits? (?:exhausted|depleted)|rate[_ ]limit|too many requests|limit reached|plan limit|limit exhausted|(?:weekly|monthly|daily)(?:\/(?:weekly|monthly|daily))? limit/i;

/** Billing-suspension wording (insufficient balance / suspended account etc.)
 * — the single source for helper-seat's lead classifier AND the serving-plans
 * ladder's flip classification (was duplicated verbatim in three places and
 * drifting; ticket 255b8910 review MINOR-9). Pure leaf, no imports. */
export const LEAD_BILLING_RE = /insufficient balance|exceeded_current_quota|suspended due to|billing details|account\b.{0,40}\bsuspended/i;

/**
 * PLAN-WINDOW / ACCOUNT-BUDGET wording only — the vendor saying "your plan's
 * window is spent", NOT a per-minute rate limit (996a3e2c review B1). Built
 * from LEAD_BILLING_RE plus the usage/quota/credits arms of
 * PROVIDER_QUOTA_RE; the per-minute arms (`rate limit`, `too many requests`)
 * and the bare `limit reached` tail are deliberately OUT — note the substring
 * hazard: "Rate limit reached for requests" CONTAINS "limit reached", so that
 * arm can never be admitted here. A sustained per-minute 429 storm is a real,
 * sweep-worthy load signal (ticket 6d633649 pinned exactly that storm); only
 * the plan-window verdict is dependency-side capacity we fully absorb.
 */
export const PROVIDER_PLAN_WINDOW_QUOTA_RE = new RegExp(
  `${LEAD_BILLING_RE.source}|usage limit|reached your (?:weekly|daily|monthly|hourly|\\d+[- ]?(?:day|hour))|quota (?:(?:has been |is )?(?:exceeded|reached|exhausted)|will reset)|exceeded (?:your )?(?:current )?quota|insufficient[_ ](?:balance|quota|credits?)|credits? (?:exhausted|depleted)|plan limit|limit exhausted|(?:weekly|monthly|daily)(?:\\/(?:weekly|monthly|daily))? limit`,
  'i',
);

/**
 * Pure: is this failed turn a PLAN-WINDOW / ACCOUNT-BUDGET rejection
 * (402/403/429 + plan-window wording)? The LOG-CLASS tag at the agent.ts
 * turn-failure emit is keyed on THIS — not on isProviderQuotaRejection —
 * because the transient/failover lanes absorb BOTH kinds of 429, and that
 * absorption is not evidence that a per-minute storm is a non-event.
 */
export function isProviderPlanWindowQuota(turn: { errorStatus?: number; errorMessage?: string; providerError?: string }): boolean {
  const st = turn?.errorStatus;
  if (st !== 402 && st !== 403 && st !== 429) return false;
  return PROVIDER_PLAN_WINDOW_QUOTA_RE.test(`${turn?.providerError ?? ''} ${turn?.errorMessage ?? ''}`);
}

/** Pure: is this failed turn a provider quota / usage-limit rejection (402 / 403 / 429 + quota wording)? */
export function isProviderQuotaRejection(turn: { errorStatus?: number; errorMessage?: string; providerError?: string }): boolean {
  const st = turn?.errorStatus;
  if (st !== 402 && st !== 403 && st !== 429) return false;
  return PROVIDER_QUOTA_RE.test(`${turn?.providerError ?? ''} ${turn?.errorMessage ?? ''}`);
}

/**
 * The provider's own "resets at …" wording, verbatim (2026-11-17). Z.AI's
 * coding plan answers `{"code":"1310","message":"Weekly/Monthly Limit
 * Exhausted. Your limit will reset at 2026-11-19 02:33:09"}` — a 429 whose
 * text matched NEITHER classifier above (no "usage limit" / "quota" wording),
 * so the serving-plans ladder never flipped on it and the admin panel kept
 * saying "serving: plan key" beside a seat failing with that exact body. The
 * two `limit exhausted` / `weekly|monthly|daily limit` arms close the
 * classification gap; this extracts the reset stamp so the UI can show it.
 * The stamp is returned AS THE PROVIDER WROTE IT — it carries no zone, and we
 * do not guess one. Pure leaf.
 */
export function parseQuotaResetText(text: string | undefined | null): string | null {
  const m = /reset(?:s)?\s+(?:at|on|in)\s+((?:\d{4}-)?\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2})?)?(?:Z|[+-]\d{2}:?\d{2}|\s+UTC)?)/i.exec(String(text ?? ''));
  return m ? (m[1]?.trim() ?? null) : null;
}

/**
 * The provider's reset stamp as an epoch-ms hold end (ticket fed575f9,
 * 2026-11-18). `parseQuotaResetText` returns the stamp AS THE PROVIDER WROTE
 * IT — it carries no zone, and we do not guess one — so the runtime read of
 * that stamp is the SAME conservative UTC interpretation planQuotaActive
 * (serving-plans.service.ts) already documents: a zone-less stamp is read as
 * UTC, a date-only stamp holds until the END of that UTC day. Providers that
 * actually mean local time will run a few hours long or short — against a
 * 7-DAY window that error is noise, and the alternative (never honoring the
 * provider's own reset because the zone is unknowable) is the exact
 * minute-scale-hold-vs-day-scale-outage mismatch this helper exists to close.
 * Returns null when the stamp is unparseable or not in the future (a past or
 * bogus stamp must never park a seat; the caller falls back to the TTL).
 * Pure leaf.
 */
export const PROVIDER_QUOTA_HOLD_NO_RESET_MS = 24 * 60 * 60_000;
/** Ceiling on a stamp-backed hold — a stamp must never park a seat for months. */
export const PROVIDER_QUOTA_HOLD_MAX_MS = 7 * 24 * 60 * 60_000;

/** The stamp as an epoch (UTC read; date-only stamps mean end-of-day UTC), or
 *  null when unparseable. Also handles yearless `MM-DD HH:MM(:SS)?( UTC)?`
 *  stamps (Alibaba DashScope token-plan: `12-23 16:00:00 UTC`), resolving them
 *  against `now`'s UTC year (rolling to `year + 1` across Dec→Jan when >24 h
 *  in the past). Pure leaf. */
export function quotaResetEpochMs(resetText: string | undefined | null, now: number = Date.now()): number | null {
  let t = String(resetText ?? '').trim();
  if (!t) return null;
  // Normalize trailing " UTC" to ISO "Z" (e.g. "12-23 16:00:00 UTC").
  t = t.replace(/\s+UTC$/i, 'Z');
  if (/^\d{2}-\d{2}(?:$|[ T])/.test(t)) {
    const baseYear = new Date(now).getUTCFullYear();
    const parseForYear = (yr: number): number => {
      const full = `${yr}-${t}`;
      const iso = /Z|[+-]\d{2}:?\d{2}$/.test(full) ? full.replace(' ', 'T') : `${full.replace(' ', 'T')}${full.length <= 10 ? 'T23:59:59' : ''}Z`;
      return Date.parse(iso);
    };
    const sameYear = parseForYear(baseYear);
    if (!Number.isFinite(sameYear)) return null;
    if (sameYear < now - 24 * 60 * 60_000) {
      const nextYear = parseForYear(baseYear + 1);
      return Number.isFinite(nextYear) ? nextYear : null;
    }
    return sameYear;
  }
  const iso = /Z|[+-]\d{2}:?\d{2}$/.test(t) ? t.replace(' ', 'T') : `${t.replace(' ', 'T')}${t.length <= 10 ? 'T23:59:59' : ''}Z`;
  const at = Date.parse(iso);
  return Number.isFinite(at) ? at : null;
}

/**
 * An observation's hold end (epoch ms): its reset stamp when that names a
 * future instant (UTC read, capped at seen + MAX where `seen` is the
 * observation's OWN timestamp — ticket 70fe57a5: anchoring the ceiling to
 * the sighting, never the sliding read time, keeps a capped hold end
 * CONSTANT while the observation stands, and lets the cap actually LAPSE
 * instead of rolling forward forever), else the time it was seen plus the
 * no-stamp TTL. Null when neither is in the future — an expired or bogus
 * observation must never park a seat. This is the ONE runtime read of a
 * provider reset stamp shared by the process-local breaker (provider-cooldown)
 * and the cross-process serving-plans state row, so the two can never
 * disagree about what a stamp means. Pure leaf.
 */
export function quotaObservationHoldUntil(obs: { at: string; resetText?: string } | null | undefined, now: number = Date.now()): number | null {
  if (!obs) return null;
  const seen = Date.parse(String(obs.at ?? ''));
  const stamp = obs.resetText ? quotaResetEpochMs(obs.resetText, now) : null;
  if (stamp !== null && stamp > now) {
    // 70fe57a5: a monthly stamp 20 days out must cap to a CONSTANT end
    // (seen + MAX), not `now + MAX` on every read — the sliding cap moved
    // the hold end in lockstep with the clock (crossing every materiality
    // threshold downstream ~hourly) and never let the cap lapse until the
    // stamp itself passed. An unparseable `at` falls back to the read time.
    const ceiling = (Number.isFinite(seen) ? seen : now) + PROVIDER_QUOTA_HOLD_MAX_MS;
    return ceiling > now ? Math.min(stamp, ceiling) : null;
  }
  if (Number.isFinite(seen) && seen + PROVIDER_QUOTA_HOLD_NO_RESET_MS > now) return seen + PROVIDER_QUOTA_HOLD_NO_RESET_MS;
  return null;
}

// ── TFS-3 (ticket 0275a0e6, 2026-11-29): quota-window holds are not seat
// failures ──────────────────────────────────────────────────────────────────
//
// Backlog row TFS-3 (docs/FRAMEWORK_BACKLOG.md; 167f559a adjudication): a
// seat pinned to a `-plan:` registry row that holds for the whole quota
// window fails over to the same key's pay-as-you-go leg — the DESIGNED
// failover — but every hold was counted by two failure accountings as a
// broken seat: the provider-watch seat_fallback storm bar (an INFRA ALERT
// fired on a 6h window of 14 plan_row_quota_hold rows + 1 real HTTP 400) and
// the derail breaker's failure streak (ticket 167f559a: a probe lane's quota
// verdict + 2 local spec refusals filed a tool-failure family mishap). The
// helpers below classify the SAME plan-window class those writers already
// used isProviderPlanWindowQuota for, at the READ side, over the exact shapes
// the two accountings hold. Both surfaces keep counting every other verdict
// (a per-minute 429 storm — ticket 6d633649 — an HTTP 400 content-filter
// refusal, a 5xx) as the real failure it is. Billing-worded 402/403s share
// the plan-window class here exactly as they do at the write side
// (LEAD_BILLING_RE is inside PROVIDER_PLAN_WINDOW_QUOTA_RE): the
// owner-action billing ticket, the serving-plans panel flip and the
// seat_fallback rows all still record.

/**
 * TFS-3 kill switch (SEAT_QUOTA_HOLD_EXEMPT_DISABLED=1): restore the
 * pre-TFS-3 failure accounting byte-for-byte — plan-window quota verdicts
 * count toward the seat_fallback storm bar and the derail-breaker failure
 * streak again. A switch — not just a unit test — because both accountings
 * are alerting surfaces a supervisor may need to silence by hand while a
 * suspected mis-classification is investigated (the registry doctrine).
 */
export function planQuotaHoldExemptDisabled(): boolean {
  return process.env.SEAT_QUOTA_HOLD_EXEMPT_DISABLED === '1';
}

/**
 * TEXT-shaped plan-window verdict (TFS-3): is a rendered string the
 * provider's plan-window rejection? Surfaces that only hold a string — a
 * tool result the derail breaker is about to count, a seat_fallback row's
 * reason — cannot call isProviderPlanWindowQuota (no errorStatus), so the
 * text itself must carry BOTH signals: the plan-window wording (the same
 * PROVIDER_PLAN_WINDOW_QUOTA_RE) AND a corroborating 402/403/429 status
 * token. The corroboration is what keeps prose ABOUT quotas (a doc, a
 * narration quoting "usage limit") from reading as a verdict: the provider's
 * answer always states its status, and the two signals must co-occur in the
 * first 4,000 chars. Per-minute wording (`rate limit`, `limit reached`,
 * `too many requests`) is deliberately outside the wording RE, so a
 * per-minute 429 storm result NEVER matches (ticket 6d633649). Pure leaf.
 */
export function isProviderPlanWindowQuotaText(text: string): boolean {
  const t = String(text ?? '').slice(0, 4000);
  if (!PROVIDER_PLAN_WINDOW_QUOTA_RE.test(t)) return false;
  return /\b(?:HTTP\s*)?(?:402|403|429)\b/.test(t);
}

/**
 * Every reason marker a seat_fallback row can carry that was WRITTEN only
 * after an isProviderPlanWindowQuota verdict (the write-side is the
 * classification, the read-side marker is its echo):
 *   - helper-seat consult skip / quota-hold state row
 *     (`plan-window quota hold until …`);
 *   - the worker lane's plan-row verdict
 *     (`plan quota exhausted (HTTP 4xx) — <provider body>`);
 *   - the lead seat's quota cooldown (`HTTP 429 (provider cooldown — plan
 *     quota)` — agent.ts writes it at the reason's START, so the marker is
 *     ^-anchored; a provider body ECHOING the phrase mid-string does not
 *     classify, which the 0275a0e6 pin asserts).
 * None of these shapes is emitted for a per-minute 429 (the marker words are
 * gated on the verdict at the write site). Pure leaf.
 */
const SEAT_FALLBACK_QUOTA_HOLD_MARKER_RE = /^(?:plan-window quota hold until|plan quota exhausted \(HTTP (?:402|403|429)|HTTP 429 \(provider cooldown — plan quota\))/;

/**
 * Is this seat_fallback row a plan-window quota hold (TFS-3)? Reads the row
 * meta noteSeatFallback writes ({ role, from, to, reason, status, httpStatus,
 * detail, … }) — no schema change, no writer change: rows ALREADY in the
 * window classify. Two tiers, either sufficient:
 *   (1) an authored quota-hold reason marker (above);
 *   (2) the provider's own verdict surviving in the row — the status gate
 *       (meta.httpStatus 402/403/429) plus the plan-window wording in the
 *       reason/detail text (isProviderPlanWindowQuota over the row).
 * Everything else — `rate_limit_429`, an HTTP 400 content filter, a 5xx —
 * stays a real failure. Billing-worded 402/403 rows classify (they share the
 * plan-window class with the write side — LEAD_BILLING_RE is inside
 * PROVIDER_PLAN_WINDOW_QUOTA_RE), with the owner-action billing ticket and
 * the serving-plans panel flip still recording them. Pure leaf.
 */
export function isSeatFallbackPlanQuotaHold(meta: { httpStatus?: unknown; reason?: unknown; detail?: unknown } | null | undefined): boolean {
  if (planQuotaHoldExemptDisabled()) return false;
  const reason = String(meta?.reason ?? '').slice(0, 400);
  if (SEAT_FALLBACK_QUOTA_HOLD_MARKER_RE.test(reason)) return true;
  return isProviderPlanWindowQuota({
    errorStatus: typeof meta?.httpStatus === 'number' ? meta.httpStatus : undefined,
    errorMessage: reason,
    providerError: String(meta?.detail ?? '').slice(0, 2000),
  });
}

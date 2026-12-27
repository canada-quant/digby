/**
 * Helper-SEAT health fallback (owner 2026-09-14: "I switched the helper model
 * in coding sessions over to our local cql spark qwen4b so im concerned that
 * is not working").
 *
 * The coding_helper seat is admin-overridable to a CUSTOM endpoint. When that
 * endpoint is unhealthy the seat's consumers used to fail HONESTLY but
 * UNHELPFULLY: the web/youtube digests came back "index only" (the owner saw
 * "banked memory is just raw search JSON"), and a helper-tier worker whose
 * tool-bearing turn the gateway 400'd burned the whole recovery budget on
 * backoff + shrink retries of a request the server would never accept.
 *
 * This module gives the seat ONE bounded fallback to the BUILT-IN helper (the
 * hardcoded default the seat would have with no override — HELPER_MODEL):
 *   - runHelperSeatCompletion: the non-streaming digest path (web_pipe,
 *     youtube_pipe). Resolves the seat, tries it, and on a fallbackable
 *     failure retries ONCE on the built-in, returning an honest attribution
 *     line the model/owner reads.
 *   - workerSeatFailureReason: the pure decision for the streaming worker
 *     path (agent.ts): a custom helper seat that 4xx's a turn (tool-bearing or
 *     not) or is unreachable moves the worker to the built-in for the rest of
 *     its run — never a tool-less retry on the same seat (a worker that cannot
 *     call tools would narrate work it did not do).
 *
 * Fallbackable = the seat is UNHEALTHY, not misconfigured: HTTP 4xx/5xx except
 * 401/403 (auth = a config error to surface), a timeout, a connection-level
 * failure (ECONNREFUSED/ENOTFOUND/…), or an empty answer. Built-in seats never
 * fall back (there is nothing further to fall to — the callers' own honest
 * fallbacks fire). Every fallback records loop_metrics seat_fallback
 * {role, from, to, reason, status} and warns once with the endpoint label.
 *
 * Kill switch: HELPER_SEAT_FALLBACK_DISABLED=1 (default ON).
 */

import { isProviderQuotaRejection, isProviderPlanWindowQuota, parseQuotaResetText, quotaObservationHoldUntil, LEAD_BILLING_RE } from './provider-quota';
import { noteProviderQuotaHoldUntil, providerCooldownUntil, providerCooldownIsQuotaHold } from './provider-cooldown';
import { servingPlanNoteRegistryQuota, servingPlanRegistryQuotaHoldUntil, servingPlanNoteRowDirectFailure, servingPlanNoteRowDirectRefusal } from './serving-plans-hook';
import logger from '../../../utils/logger';
import { logExternal } from '../../../utils/log-level';
import { isExternalTransportFailure } from './turn-failure-classification';
import {
  HELPER_MODEL, ProviderConfig, CodingModelId, extractProviderErrorDetail, normalizeCodingModel, resolveProviderForRun, resolveRoleModelForRun, resolveRoleFallbackForRun,
} from './coding-model';
import { HelperEmptyAnswerError, NonStreamingAnswer, isCustomEndpoint, runHelperCompletion } from './helper-completion';
import { seatInvalidRequestLatch } from './seat-invalid-request';
import type { ModelRoleKey } from '../model-endpoints/model-roles.service';
import { isExternalThirdPartyVendorUrl, sovereignStrictMode } from '../platform/sovereign-strict';

export const HELPER_SEAT_ROLE = 'coding_helper' as const;
/** The LEAD coding seat (the orchestrator's own model) — see leadSeatConnectionFailure. */
export const LEAD_SEAT_ROLE = 'coding_default' as const;
/** The Auto Quick lane's lead seat (model-roles.service 'chat_quick'). */
export const QUICK_SEAT_ROLE = 'chat_quick';

/** Read per call so ops can flip it live. */
export function helperSeatFallbackDisabled(): boolean {
  const v = String(process.env.HELPER_SEAT_FALLBACK_DISABLED ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'on';
}

/**
 * The consult-side verdict (log-signal 8b807b02): the seat's provider is
 * under a plan-window quota hold (shared cross-process latch or this
 * process's breaker), so the probe is skipped and the fallback serves. NOT a
 * seat error anyone retried into — the hold IS the verdict — but it flows
 * through the same classify/fallback/attribution path so the digest is served
 * honestly with a seat_fallback row.
 */
export class HelperPlanQuotaHoldError extends Error {}

/** Kill switch for the LEAD-seat immediate fallback lanes (unreachable endpoint; 429/5xx/billing) — default ON.
 *  CODING_SEAT_FALLBACK_DISABLED (the budget-exhaustion failover's switch, ticket fe6f0b0b) turns them off too:
 *  an operator who disables seat fallback means ALL of it. */
export function leadSeatFallbackDisabled(): boolean {
  const on = (k: string) => { const v = String(process.env[k] ?? '').trim().toLowerCase(); return v === '1' || v === 'true' || v === 'on'; };
  return on('LEAD_SEAT_FALLBACK_DISABLED') || on('CODING_SEAT_FALLBACK_DISABLED');
}

const LEAD_HARD_UNREACHABLE = /\b(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH)\b/;
const LEAD_SOFT_UNREACHABLE = /\b(ETIMEDOUT|ECONNRESET)\b|socket hang up/i;
/**
 * FIRST-BYTE expiry raised by coding-model.ts (`EFIRSTBYTE`) — a custom endpoint
 * that never sent response headers inside the harness's own pre-header bound.
 * 2026-11-12 (Cloudflare-524 burst, measured on prod): the edge's 120 s Proxy Read
 * Timeout was cutting these turns with an opaque `HTTP 524` AFTER the whole window
 * had been burned (one coding lane paid 22 of them in an hour). The bound makes the
 * harness own that deadline; this class makes it FAIL THE SEAT OVER immediately,
 * exactly like a 5xx — it must NOT reach the transient lane, whose recovery is
 * "back off and re-send to the SAME seat" (that would double a 90 s silence).
 */
const LEAD_FIRST_BYTE_TIMEOUT = /\bEFIRSTBYTE\b/;
/**
 * fdd7796f (2026-12-04): a CLAMPED first-byte cut — the caller passed an explicit
 * per-turn bound (coding-model.ts opts.firstByteMs; the chat foreground budget's
 * clamp since 8e81002f) and the budget ran out before the provider STARTED. That is
 * NOT the same evidence as a seat that never answered its own operator default: a
 * healthy-but-slow seat (documented 7–36 s TTFT) is cut at 10–20 s late in a budgeted
 * turn. leadSeatHttpFailure words it as its own class so the seat breaker
 * (isSeatBreakerHardFailure, exact-match) never counts it toward cross-process
 * quarantine — the failover still fires (any non-null class does) and the provider
 * cooldown still counts the strike (agent.ts slowClass matches the FBTIMEOUT family
 * prefix). The marker phrase is kept in lockstep with coding-model.ts
 * FIRST_BYTE_CALLER_CLAMP_MARKER — pinned by the contract test in
 * helper-seat.first-byte.test.ts (a real firstByteTimeoutError message).
 */
const LEAD_FIRST_BYTE_CLAMPED = /EFIRSTBYTE: .*sent no response headers within (\d+) ms.*cut at the caller's first-byte clamp/;

/**
 * LEAD seat on a CUSTOM endpoint that cannot be REACHED (spark-cluster audit
 * 2026-09-17: child session 1d39d145 was pinned to a project coding model on
 * 89.124.37.178:4000, the host timed out at connect, the loop burned five
 * backoffs twice and finalized with an error note — zero tool calls, and the
 * parent found out by polling). A connection-level failure is the network
 * answering, not the model: hard codes (refused / no such host / unreachable)
 * fall back at once, a timeout / reset after ONE ordinary backoff already
 * burned (a single blip still gets its retry). HTTP rejections (400/429/5xx)
 * are the provider answering and stay with the loop's own lanes — the
 * orchestrator on a custom endpoint that 400s is deliberately NOT re-seated.
 * Built-in seats have nothing further to fall to here (their own fallbacks
 * fire). Returns the short cause, or null.
 */
/** Built-in lead candidates, in preference order; the failed model is skipped. */
export const LEAD_BUILTIN_FALLBACK_ORDER: CodingModelId[] = ['deepseek-flash', 'glm-5.3', 'kimi-k3'];
// LEAD_BILLING_RE now lives in provider-quota.ts (single source, MINOR-9).
export type LeadHttpFailure = 'billing' | 'FBTIMEOUT (no first byte)' | `FBTIMEOUT (clamped at ${number} ms)` | `HTTP ${number}`;

/**
 * LEAD seat rejected by the PROVIDER (owner 2026-09-17, ZAI glm-5.3 suspended
 * for balance then rate-limited for hours while every seat in production —
 * coding default, chat orchestrator, fleet + project supervisors — was pinned
 * to it with no fallback: "why isn't the fallback working so it just auto uses
 * the fallback and then retries the chosen model the next turn"). A 429, a
 * 5xx, or a billing suspension is the provider answering "not now": five
 * 70-second backoffs of the same request buy nothing a servable sibling seat
 * would not buy at once. Returns the cause class, or null for anything else
 * (400/401/403 and network errors keep their own lanes).
 */
export function leadSeatHttpFailure(turn: { errorStatus?: number; errorMessage?: string; providerError?: string }): LeadHttpFailure | null {
  if (LEAD_BILLING_RE.test(turn.errorMessage || '') || LEAD_BILLING_RE.test(turn.providerError || '')) return 'billing';
  // FIRST-BYTE expiry (2026-11-12): the custom endpoint never started the turn
  // inside our own bound. Fail over at once — same lane as a 5xx — instead of
  // letting the transient lane re-send to the gateway that is already silent.
  // fdd7796f (2026-12-04): the CLAMPED cut classifies BEFORE the family match — a
  // spent budget is not dead-primary evidence and must not feed the seat breaker.
  const clampCut = LEAD_FIRST_BYTE_CLAMPED.exec(turn.errorMessage || '');
  if (clampCut) return `FBTIMEOUT (clamped at ${Number(clampCut[1])} ms)`;
  if (LEAD_FIRST_BYTE_TIMEOUT.test(turn.errorMessage || '')) return 'FBTIMEOUT (no first byte)';
  if (turn.errorStatus === 429) return 'HTTP 429';
  // 2026-09-29: a 402/403 usage-limit / quota rejection fails the lead seat
  // over exactly like a 429 (provider-quota.ts).
  if (isProviderQuotaRejection(turn) && turn.errorStatus) return `HTTP ${turn.errorStatus}`;
  if (turn.errorStatus && turn.errorStatus >= 500) return `HTTP ${turn.errorStatus}`;
  return null;
}

/**
 * The seat a failing LEAD turn moves to: the admin's custom fallback for
 * coding_default when configured (owner 2026-09-15), else the first servable
 * built-in that is not the failed model. Null when nothing else is servable
 * here (keyless Edge — the loop's honest lanes stand).
 */
export interface LeadFallbackPick {
  model: string; provider: ProviderConfig; custom: boolean; skipped: Array<{ to: string; reason: string }>;
  /** audit 2026-10-06 T1-6: same-endpoint candidates moved behind the off-endpoint ones (gateway 5xx). */
  sameEndpointDeferred?: string[];
  /** 2026-11-25: the pick is the FAILED spec itself on its plan row's
   *  pay-as-you-go leg — same seat, same model, the vendor's direct endpoint. */
  planRowDirect?: boolean;
  /** 2026-11-25: the pick resolves to the model the caller asked to avoid (a
   *  reviewer landing on its lane's own coding model) — nothing else was
   *  servable. Never silent: the worker's report says so. */
  sameAsAvoided?: boolean;
}

// ── 2026-11-25: the seat-fallback gaps ──────────────────────────────────────
// (owner, after two coding plans ran out: "is the custom fallback not setup
// for all agents" → "fix all the remaining gaps too")
//
// SAME MODEL, ANOTHER PROVIDER. The picker skipped any candidate whose model
// id equalled the failed one ("no-op hop") — so `dashscope-plan:glm-5.3`
// behind `zai-plan:glm-5.3`, or the built-in glm-5.3 on the vendor's direct
// key, was passed over and the run landed on a DIFFERENT model. A hop is a
// no-op only when it reaches the SAME endpoint with the same model. Kill
// switch SEAT_FALLBACK_SAME_MODEL_HOP_DISABLED=1 (the model-id-only rule).
export function seatFallbackSameModelHopDisabled(): boolean {
  const v = String(process.env.SEAT_FALLBACK_SAME_MODEL_HOP_DISABLED ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'on';
}
// A WORKER'S OWN SEAT. A reviewer / architect / explorer worker failed over on
// its LANE's fallback chain: the Reviewer seat had no fallback of its own and
// the worker could land on the very model it was reviewing. A worker routed by
// a seat now consults that seat's custom fallback first (the Reviewer, which
// follows the Double Checker, then the Double Checker's), then the lane's, then
// the built-ins — and a candidate that is the lane's own model goes LAST.
// Kill switch WORKER_SEAT_FAILOVER_DISABLED=1 (the lane's chain only).
export function workerSeatFailoverDisabled(): boolean {
  const v = String(process.env.WORKER_SEAT_FAILOVER_DISABLED ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'on';
}
/** Worker seats (model-roles) and the seat each one inherits a fallback from. */
export const WORKER_SEAT_FALLBACK_PARENT: Readonly<Record<string, string | null>> = {
  coding_reviewer: 'double_checker',
  coding_architect: null,
  coding_explorer: null,
};
/** The seat names an owner reads on the Model roles page. */
export const WORKER_SEAT_LABELS: Readonly<Record<string, string>> = {
  coding_reviewer: 'Reviewer', coding_architect: 'Architect', coding_explorer: 'Explorer',
};
export function workerSeatLabel(seatKey: string | undefined | null): string | undefined {
  return seatKey ? WORKER_SEAT_LABELS[seatKey] : undefined;
}
const endpointOf = (url: string | undefined | null): string => String(url ?? '').trim().replace(/\/+$/, '').toLowerCase();

// ── Off-endpoint first on a GATEWAY 5xx (audit 2026-10-06 T1-6) ─────────────
// A 502/503/504 from a custom endpoint is the GATEWAY failing (LiteLLM down /
// redeploying / its upstream pool dead), and every other model behind the same
// endpoint label shares that gateway: the fleet audit saw
// `exampleorg-litellm:…glm-5.3` 502 → `exampleorg-litellm:…kimi-k3` (502 again, same second)
// → built-in glm-5.3 on every episode — a wasted same-host hop, and the
// fallback's 160k budget flipped compaction mid-run. On those statuses the
// candidates on the FAILED spec's endpoint label are tried LAST (never
// dropped — when nothing off-endpoint is servable they still run). Other
// failures (429, 500, billing, unreachable) keep the admin's order. Kill
// switch SEAT_FALLBACK_SAME_ENDPOINT_LAST_DISABLED=1.
//
// ticket 46e12ad6 (2026-12-05): a CONTENT-FILTER failover defers the same
// endpoint label the same way — sibling models on one endpoint label share
// the vendor's moderation middleware (proven live: DashScope
// data_inspection_failed on dashscope-plan:deepseek-v4.1-flash-1017 fell
// back to dashscope-plan:glm-5.3 — same label, same Alibaba filter — and the
// Cross-checker paid the same dance twice on anon-371). Off-endpoint
// candidates go first, same-endpoint stays the last resort; the caller
// signals the class with failure.contentFilter (an HTTP status alone cannot
// say it — data_inspection_failed arrives as 400, which is NOT a gateway
// class). Same kill switch.
export const GATEWAY_LEVEL_5XX: ReadonlySet<number> = new Set([502, 503, 504]);
export function seatFallbackSameEndpointLastDisabled(): boolean {
  const v = String(process.env.SEAT_FALLBACK_SAME_ENDPOINT_LAST_DISABLED ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'on';
}
/** '<label>:<modelId>' → label; built-in ids (no ':') → null. Pure. */
export function endpointLabelOfSpec(spec: string | undefined | null): string | null {
  const s = String(spec ?? '');
  const i = s.indexOf(':');
  return i > 0 ? s.slice(0, i) : null;
}
/**
 * Stable partition: on a gateway-level 5xx from a custom spec, candidates on the
 * same endpoint label go after every other candidate. Returns the new order and
 * the deferred specs (empty = order unchanged). Pure (reads the env per call).
 */
export function orderFallbackCandidates(
  candidates: readonly string[],
  failedSpec: string | undefined | null,
  httpStatus: number | undefined | null,
  opts?: { contentFilter?: boolean },
): { order: string[]; deferred: string[] } {
  const label = endpointLabelOfSpec(failedSpec);
  const defer = (typeof httpStatus === 'number' && GATEWAY_LEVEL_5XX.has(httpStatus)) || opts?.contentFilter === true;
  if (!label || !defer || seatFallbackSameEndpointLastDisabled()) {
    return { order: [...candidates], deferred: [] };
  }
  const same = candidates.filter((c) => endpointLabelOfSpec(c) === label);
  if (!same.length) return { order: [...candidates], deferred: [] };
  return { order: [...candidates.filter((c) => endpointLabelOfSpec(c) !== label), ...same], deferred: same };
}
/**
 * `seatRole` (2026-09-27): the model-roles seat the run is actually on — a
 * supervisor chat runs the 'supervisor' / 'project_supervisor' seat, a plain
 * chat 'chat_orchestrator' — so the ADMIN'S CUSTOM FALLBACK consulted is that
 * seat's, not always coding_default's. Omitted = coding_default (the coding
 * lanes; byte-identical to before). Candidates that are LATCHED off by a
 * deterministic invalid-request rejection (seat-invalid-request.ts) are
 * skipped like an unservable one — a fallback that 400s deterministically
 * is no fallback.
 */
export async function pickLeadFallback(
  currentModel: string | undefined,
  currentProviderModel: string,
  userId?: string,
  seatRole?: string,
  /** audit 2026-10-06 T1-6: the failing spec + HTTP status — a gateway 5xx
   *  tries off-endpoint candidates first (orderFallbackCandidates).
   *  2026-11-25: `url` = the endpoint that just failed (a hop is a no-op only
   *  on the same endpoint); `planQuotaHoldUntil` = the failing turn carried a
   *  plan-window quota verdict (the same spec's pay-as-you-go leg is tried
   *  first); `laneSeatRole` + `avoidModel` = the caller is a WORKER on its own
   *  seat (`seatRole`) inside a lane on `laneSeatRole` whose model is
   *  `avoidModel`; `contentFilter` = the failure was a provider content-filter
   *  refusal (46e12ad6) — same-endpoint candidates go last (the vendor's
   *  moderation middleware is shared by the endpoint label). */
  failure?: { spec?: string; httpStatus?: number; url?: string; planQuotaHoldUntil?: number | null; laneSeatRole?: string; avoidModel?: string; contentFilter?: boolean; excludeSpecs?: ReadonlySet<string> },
): Promise<LeadFallbackPick | null> {
  const role = (seatRole && seatRole.trim()) || LEAD_SEAT_ROLE;
  const failedSpec = failure?.spec ?? currentModel;
  const excludeSpecs = failure?.excludeSpecs;
  const excludedBuiltIns = excludeSpecs
    ? new Set([...excludeSpecs].filter((s) => !s.includes(':')).map((s) => normalizeCodingModel(s)))
    : null;
  const isExcludedCandidate = (spec: string): boolean =>
    Boolean(excludeSpecs?.has(spec)) || (!spec.includes(':') && Boolean(excludedBuiltIns?.has(normalizeCodingModel(spec))));
  // ── The failed plan row's own pay-as-you-go leg FIRST (2026-11-25). A turn
  //    that just hit its plan's quota — or a spec whose plan is already held —
  //    continues on the SAME model at the vendor's direct endpoint, instead of
  //    spending the rest of the run on another model. Only when the resolver
  //    really returns that leg, and never back onto the endpoint that failed.
  //    ONLY for a provider REJECTION — the caller says so by passing
  //    `planQuotaHoldUntil` (a number, or null when the turn carried no quota
  //    verdict). The content-filter and bad-request lanes pass nothing: the
  //    same model on another key would be refused the same way, and their one
  //    fallback must go to a different model.
  if (
    failedSpec && failedSpec.includes(':') && failure?.url && failure.planQuotaHoldUntil !== undefined
    && !excludeSpecs?.has(`${failedSpec}#payg`)
  ) {
    const again = await resolveProviderForRun(failedSpec, userId, { planRowHoldUntil: failure.planQuotaHoldUntil ?? null }).catch(() => null);
    if (again?.planRowDirectLeg && again.apiKey && endpointOf(again.url) !== endpointOf(failure.url)) {
      return { model: failedSpec, provider: again, custom: false, skipped: [], planRowDirect: true };
    }
  }
  const custom = (await resolveRoleFallbackForRun(role).catch(() => '')) || '';
  // A worker on its own seat: the seat it inherits from, then the lane's chain.
  const workerSeat = !workerSeatFailoverDisabled() && Object.prototype.hasOwnProperty.call(WORKER_SEAT_FALLBACK_PARENT, role);
  const parentRole = workerSeat ? WORKER_SEAT_FALLBACK_PARENT[role] : null;
  const inherited = parentRole ? ((await resolveRoleFallbackForRun(parentRole).catch(() => '')) || '') : '';
  const laneRole = workerSeat ? ((failure?.laneSeatRole && failure.laneSeatRole.trim()) || LEAD_SEAT_ROLE) : '';
  const laneCustom = laneRole && laneRole !== role ? ((await resolveRoleFallbackForRun(laneRole).catch(() => '')) || '') : '';
  // The Quick answers seat (dynamic roster 2026-10-03) with no custom fallback
  // of its own hands a failed turn to the Digby seat — the normal lead — before
  // the built-in order: a failed quick lookup is still answered by the model the
  // user would have had without the Quick lane. Not a CUSTOM fallback (custom:false).
  const quickHandoff = !custom && role === QUICK_SEAT_ROLE ? ((await resolveRoleModelForRun('chat_orchestrator', '').catch(() => '')) || '') : '';
  // A CUSTOM spec ("label:model") is not a built-in — every built-in is a
  // candidate for it; a built-in skips itself (normalizeCodingModel folds
  // legacy aliases onto the live id). Multi-hop failover also skips every spec
  // already tried on the current failing turn (`failure.excludeSpecs`).
  const current = currentModel && currentModel.includes(':') ? null : normalizeCodingModel(currentModel);
  const strict = sovereignStrictMode();
  const baseCandidates = [...new Set([
    ...(custom && custom !== currentModel && !isExcludedCandidate(custom) ? [custom] : []),
    ...(inherited && inherited !== currentModel && !isExcludedCandidate(inherited) ? [inherited] : []),
    ...(laneCustom && laneCustom !== currentModel && !isExcludedCandidate(laneCustom) ? [laneCustom] : []),
    ...(quickHandoff && quickHandoff !== currentModel && !isExcludedCandidate(quickHandoff) ? [quickHandoff] : []),
    ...(strict ? [] : LEAD_BUILTIN_FALLBACK_ORDER.filter((m) => m !== current && m !== currentModel && m !== quickHandoff && !isExcludedCandidate(m))),
  ])];
  const { order: candidates, deferred } = orderFallbackCandidates(baseCandidates, failure?.spec ?? currentModel, failure?.httpStatus, failure?.contentFilter ? { contentFilter: true } : undefined);
  const skipped: Array<{ to: string; reason: string }> = [];
  const failedEndpoint = endpointOf(failure?.url);
  const avoid = workerSeat && failure?.avoidModel ? String(failure.avoidModel) : '';
  /** Servable candidates resolving to the model the caller asked to avoid: deferred BEFORE
   *  cooldown/breaker checks so we never claim/leak half-open probe leases on them and always
   *  preserve `sameAsAvoided: true` if we fall back to them. */
  const avoidedCandidates: LeadFallbackPick[] = [];
  /** First non-avoided servable candidate currently under storm cooldown or open-circuit
   *  seat-breaker quarantine: skipped while any healthy candidate exists, preferred over
   *  an avoided degraded candidate when every leg is degraded. */
  let degraded: LeadFallbackPick | null = null;
  for (const m of candidates) {
    if (isExcludedCandidate(m)) continue;
    const latch = m.includes(':') ? seatInvalidRequestLatch(m) : null;
    if (latch) { skipped.push({ to: m, reason: `latched off until ${new Date(latch.until).toISOString().slice(11, 19)}Z (${latch.kind})` }); continue; }
    const p = await resolveProviderForRun(m, userId).catch(() => null);
    const sovereignKeylessCustom = strict && !!p && p.label.endsWith('(custom endpoint)') && !isExternalThirdPartyVendorUrl(p.url);
    if (!p || (!p.apiKey && !sovereignKeylessCustom)) { skipped.push({ to: m, reason: 'not servable here (no key / no endpoint)' }); continue; }
    // fe6f0b0b nit 2: a colon spec whose registry row is DEAD falls through to
    // a built-in (fail-open) — serving it under the dead NAME is the silent
    // mislabel this feature forbids. Skip it; the built-in leg is offered
    // properly labeled.
    if (m.includes(':') && !p.label.endsWith('(custom endpoint)')) { skipped.push({ to: m, reason: 'fallback spec unresolved (registry fell through to a built-in)' }); continue; }
    if (strict && (!p.label.endsWith('(custom endpoint)') || isExternalThirdPartyVendorUrl(p.url))) {
      skipped.push({ to: m, reason: 'blocked by SOVEREIGN_STRICT_MODE=1 (external provider)' });
      continue;
    }
    // Plan-row candidate that is not on its pay-as-you-go leg whose plan quota
    // is already known spent is skipped with no probe against the spent plan row.
    if (m.includes(':') && !p.planRowDirectLeg) {
      const sharedQuotaUntil = await servingPlanRegistryQuotaHoldUntil(m).catch(() => null);
      if (sharedQuotaUntil) noteProviderQuotaHoldUntil(p.label, sharedQuotaUntil);
      const localPlanHold = providerCooldownIsQuotaHold(p.label) ? providerCooldownUntil(p.label) : null;
      const planHold = localPlanHold ?? ((sharedQuotaUntil ?? 0) > Date.now() ? sharedQuotaUntil : null);
      if (planHold) { skipped.push({ to: m, reason: `plan-window quota hold until ${new Date(planHold).toISOString()}` }); continue; }
    }
    // A no-op hop reaches the SAME endpoint with the same model. The same
    // model on ANOTHER provider (the admin's cross-vendor fallback, the
    // built-in on the vendor's direct key) is a real hop — 2026-11-25. With no
    // endpoint to compare (an older caller) the model-id rule stands.
    const sameModel = p.model === currentProviderModel;
    const sameEndpoint = !failedEndpoint || seatFallbackSameModelHopDisabled() ? true : endpointOf(p.url) === failedEndpoint;
    if (sameModel && sameEndpoint) continue; // no-op hop
    const pick: LeadFallbackPick = { model: m, provider: p, custom: m === custom || (!!inherited && m === inherited), skipped, ...(deferred.length ? { sameEndpointDeferred: deferred } : {}) };
    if (avoid && p.model === avoid) {
      // The lane's own model: an independent second opinion it is not. Defer
      // BEFORE consulting cooldown / seat-breaker so we never claim/leak a
      // half-open probe lease on a candidate we immediately skip, and so
      // sameAsAvoided stays true even if every leg is degraded.
      avoidedCandidates.push({ ...pick, sameAsAvoided: true });
      skipped.push({ to: m, reason: `the lane's own model (${avoid}) — tried last so the review stays independent` });
      continue;
    }
    // Non-quota storm cooldown (provider-cooldown.ts) and open-circuit seat
    // breaker quarantine (seat-breaker.ts): skip degraded candidates while a
    // healthy fallback exists; keep the first degraded leg as a last resort so
    // a simultaneous multi-provider blip never leaves the run without a leg.
    const stormCooldown = !providerCooldownIsQuotaHold(p.label) ? providerCooldownUntil(p.label) : null;
    if (stormCooldown) {
      if (!degraded) degraded = pick;
      skipped.push({ to: m, reason: `provider cooldown until ${new Date(stormCooldown).toISOString()}` });
      continue;
    }
    const breakerHold = await import('./seat-breaker')
      .then((sb) => sb.seatBreakerConsult(role, m))
      .catch(() => null);
    if (breakerHold) {
      if (!degraded) degraded = pick;
      skipped.push({ to: m, reason: `seat breaker quarantined until ${new Date(breakerHold.until).toISOString()}${breakerHold.lastHardReason ? ` (${breakerHold.lastHardReason})` : ''}` });
      continue;
    }
    return pick;
  }
  // No healthy non-avoided candidate exists. Fall back in priority order:
  //   1. healthy avoided candidate (with sameAsAvoided: true)
  //   2. non-avoided degraded candidate (keeps independence over degraded self-check)
  //   3. avoided degraded candidate (with sameAsAvoided: true)
  let avoidedDegraded: LeadFallbackPick | null = null;
  for (const av of avoidedCandidates) {
    const stormCooldown = !providerCooldownIsQuotaHold(av.provider.label) ? providerCooldownUntil(av.provider.label) : null;
    if (stormCooldown) {
      if (!avoidedDegraded) avoidedDegraded = av;
      continue;
    }
    const breakerHold = await import('./seat-breaker')
      .then((sb) => sb.seatBreakerConsult(role, av.model))
      .catch(() => null);
    if (breakerHold) {
      if (!avoidedDegraded) avoidedDegraded = av;
      continue;
    }
    return av;
  }
  return degraded ?? avoidedDegraded;
}

export function leadSeatConnectionFailure(
  model: string | undefined,
  turn: { errorStatus?: number; errorMessage?: string },
  priorTransientRetries: number,
): string | null {
  if (!model || !model.includes(':')) return null;
  if (turn.errorStatus) return null;
  const msg = String(turn.errorMessage ?? '');
  const hard = LEAD_HARD_UNREACHABLE.exec(msg);
  if (hard) return hard[1];
  const soft = LEAD_SOFT_UNREACHABLE.exec(msg);
  if (soft && priorTransientRetries >= 1) return soft[1] ?? soft[0].trim();
  return null;
}

export interface HelperSeatFailure {
  /** Short, log-safe cause ('HTTP 400', 'timeout', 'ECONNREFUSED', 'empty answer', …). */
  reason: string;
  httpStatus?: number;
  /** False for config errors (401/403) and unclassified errors — surface, never fall back. */
  fallbackable: boolean;
  /**
   * True when the cause is TRANSPORT-level degradation of the endpoint we do
   * not control (a socket/timeout code, no status) — the class the log
   * taxonomy calls `logClass:'external'`. Absent for an HTTP status (the
   * vendor answered), an empty answer (our budget/model shape) or an
   * unclassified error: those stay untagged warns so a genuine fault still
   * reaches the sweep (ticket f4e7c8a0 dispatch 2).
   */
  transport?: boolean;
  /**
   * True when the class is a PLAN-WINDOW quota verdict (log-signal 8b807b02):
   * the vendor's own plan window is spent — dependency-side capacity fully
   * absorbed by the fallback, so like `transport` it is tagged logClass
   * 'external' at the emit. Absent for every other class: a bare or
   * per-minute 429 stays UNTAGGED (a real, sweep-worthy load signal —
   * ticket 6d633649 pinned exactly that storm).
   */
  planQuota?: boolean;
}

const CONNECTION_CODES = /\b(ECONNREFUSED|ENOTFOUND|ECONNRESET|ETIMEDOUT|EAI_AGAIN|EHOSTUNREACH|EPIPE)\b/;
const REASON_CAP = 200;

/** The provider's own reason from a NON-streaming axios error body (JSON or text), clipped. */
function providerDetail(err: any): string {
  const d = err?.response?.data;
  if (d === undefined || d === null) return '';
  let body = '';
  if (typeof d === 'string') body = d;
  else { try { body = JSON.stringify(d); } catch { body = ''; } }
  return extractProviderErrorDetail(body, 160);
}

/**
 * Pure: classify ONE helper-seat call failure. HTTP 401/403 are configuration
 * errors (wrong key / forbidden model) the admin must see — never masked by a
 * fallback. Every other HTTP status ≥ 400 (a 400 on a tool-bearing or
 * oversized request, a 404 on a renamed model, a 5xx from a gateway whose
 * backend is down), an axios timeout, a connection-level code, or an empty
 * answer means the seat is unhealthy right now and the built-in should serve.
 */
export function classifyHelperSeatFailure(err: any): HelperSeatFailure {
  if (err instanceof HelperEmptyAnswerError) return { reason: 'empty answer', fallbackable: true };
  // The consult-side synthetic verdict (8b807b02): a plan-window quota hold
  // is dependency-side capacity, not a seat fault — fallbackable (the digest
  // is still served) and planQuota-tagged (logClass 'external' at the emit,
  // so the sweep's isNonFaultLogRow exclusion applies).
  if (err instanceof HelperPlanQuotaHoldError) {
    return { reason: err.message.slice(0, REASON_CAP), fallbackable: true, planQuota: true };
  }
  const status = err?.response?.status;
  if (typeof status === 'number' && status >= 400) {
    if (status === 401 || status === 403) {
      return { reason: `HTTP ${status} (auth/config — fix the endpoint, not retried)`, httpStatus: status, fallbackable: false };
    }
    const detail = providerDetail(err);
    return { reason: `HTTP ${status}${detail ? ` — ${detail}` : ''}`.slice(0, REASON_CAP), httpStatus: status, fallbackable: true };
  }
  const message = String(err?.message || '');
  const code = typeof err?.code === 'string' ? err.code : '';
  // TRANSPORT TAG (f4e7c8a0 dispatch 2): gated on the repo's CANONICAL
  // external-transport predicate (turn-failure-classification.ts
  // EXTERNAL_TRANSPORT_CODES) — never a wider local derivation. That canon
  // deliberately EXCLUDES ECONNREFUSED / ENOTFOUND / EAI_AGAIN / EHOSTUNREACH:
  // an unambiguous "the provider is dead" signal must keep reaching the sweep
  // at full volume (nothing retries it — tagging it would make a permanently
  // dead admin endpoint sweep-blind forever). Those codes still FALL BACK but
  // stay UNTAGGED. The axios code is folded into the message because the
  // predicate reads only message text (an axios timeout's ECONNABORTED rides
  // on err.code, not the message).
  const externalTransport = isExternalTransportFailure({ message: `${code} ${message}`.trim() });
  // `transport` is present ONLY when true (the interface contract: absent =
  // untagged class), so the object shape itself distinguishes the classes.
  const tag = externalTransport ? { transport: true as const } : {};
  if (code === 'ECONNABORTED' || /\btimeout\b/i.test(message)) return { reason: 'timeout', fallbackable: true, ...tag };
  const conn = CONNECTION_CODES.exec(code) || CONNECTION_CODES.exec(message);
  if (conn) return { reason: conn[1], fallbackable: true, ...tag };
  return { reason: (message || 'unknown error').slice(0, REASON_CAP), fallbackable: false };
}

export interface HelperSeatFallback {
  /** The model-roles seat key whose fallback ran: 'coding_helper', 'coding_default'
   *  (the main-seat transient failover — ticket fe6f0b0b — and the lead-seat
   *  unreachable-endpoint re-seat, LEAD_SEAT_ROLE) or the lead seat a chat lane
   *  passed (`AgentRunInput.seatRole`, e.g. 'supervisor'). Typed as the seat-key
   *  union (a free string used to be accepted here — nothing needed the widening). */
  role: ModelRoleKey;
  /** The failed seat spec (the admin's override). */
  from: string;
  /** Its provider label (names the endpoint for the owner). */
  fromLabel: string;
  /** The model that served instead — the admin's custom fallback (owner
   *  2026-09-15) or the built-in helper. */
  to: string;
  reason: string;
  httpStatus?: number;
  status: 'recovered' | 'failed' | 'unavailable';
  /** True when `to` is the admin's custom fallback rather than the built-in. */
  customFallback?: boolean;
  /** 2026-11-25: the run stayed on the SAME seat spec and model — only the plan
   *  key was swapped for the provider's pay-as-you-go key (`toLabel` names it). */
  sameModelPayg?: boolean;
  toLabel?: string;
  /** 2026-11-25: a worker on its own seat finished on its LANE's own model —
   *  nothing else was servable. The report says so; it is not independent. */
  sameAsLane?: boolean;
}

/**
 * The harness line a delegated worker's report ends with when the worker ran
 * on its own seat or left it (2026-11-25). Three facts only: the model that
 * SERVED the worker, why it was not the seat's (when it was not), and whether
 * the result is still an independent second opinion. Pure.
 */
export function workerServedLine(a: {
  roleLabel: string;
  seatLabel?: string;
  served?: { spec: string; model: string; label: string; payg?: boolean } | null;
  startedOn: string;
  fallback?: Pick<HelperSeatFallback, 'from' | 'fromLabel' | 'to' | 'reason' | 'sameModelPayg' | 'sameAsLane' | 'customFallback'> | null;
  laneModel?: string;
}): string {
  const servedSpec = a.served?.spec || a.fallback?.to || a.startedOn;
  const servedModel = a.served?.model || servedSpec;
  const who = a.seatLabel ? `the ${a.seatLabel} seat` : `the ${a.roleLabel} worker`;
  const f = a.fallback;
  if (!f) {
    return `[HARNESS: ${who} ran on ${servedSpec}${a.served?.payg ? " (the plan is spent — served on the provider's pay-as-you-go key, same model)" : ''}.]`;
  }
  if (f.sameModelPayg) {
    return `[HARNESS: ${who} ran on ${servedSpec} — its plan ran out mid-run (${f.reason}) and the worker finished on the SAME model on the provider's pay-as-you-go key. No change of model.]`;
  }
  const sameAsLane = f.sameAsLane === true || (!!a.laneModel && servedModel === a.laneModel);
  const tail = sameAsLane
    ? ` That is the SAME model this session's own work runs on — treat the result as a self-check, NOT an independent review, and say so if you report it.`
    : '';
  return `[HARNESS: ${who} (${f.from}) could not serve this worker — ${f.reason} — so it finished on ${servedSpec}${f.customFallback ? " (the admin's fallback for that seat)" : ''}.${tail} Tell the user that seat is unhealthy (Account → Admin → Endpoints → Model roles).]`;
}

/** The honest attribution the model/owner reads, e.g.
 *  "digest via qwen3.6-27b — custom helper seat cql (custom endpoint) failed: HTTP 400". */
export function helperSeatAttributionLine(f: Pick<HelperSeatFallback, 'from' | 'fromLabel' | 'to' | 'reason'>, noun = 'digest'): string {
  return `${noun} via ${f.to} — ${f.from.includes(':') ? 'custom helper seat' : 'helper seat'} ${f.fromLabel} (${f.from}) failed: ${f.reason}`;
}

export interface HelperSeatCompletion extends NonStreamingAnswer {
  /** The spec that ACTUALLY produced the answer (the seat, or the built-in on fallback). */
  model: string;
  /** Its provider label. */
  label: string;
  /** Present only when the custom seat failed and the built-in served. */
  fallback?: HelperSeatFallback;
  /** helperSeatAttributionLine(fallback) — present only on fallback. */
  attribution?: string;
}

/** Fire-and-forget seat_fallback telemetry. Dynamic import + fail-open keeps
 *  loop-metrics (prisma) off this module's load-time graph — the pipes are
 *  unit-tested without a database. */
async function recordSeatFallback(input: {
  fallback: Omit<HelperSeatFallback, 'fromLabel'> & { fromLabel?: string };
  caller: string;
  sessionId?: string;
  runId?: string;
}): Promise<void> {
  try {
    const { noteSeatFallback } = await import('../platform/loop-metrics.service');
    noteSeatFallback({
      role: input.fallback.role, from: input.fallback.from, to: input.fallback.to,
      reason: input.fallback.reason, status: input.fallback.status,
      caller: input.caller, httpStatus: input.fallback.httpStatus,
      sessionId: input.sessionId, runId: input.runId,
    });
  } catch { /* telemetry never takes the seat down */ }
}

/**
 * ONE non-streaming helper-seat completion with the health fallback. Resolves
 * the coding_helper seat (override or `builtIn`), runs it through
 * helper-completion (thinking-off directive, <think> stripping, empty answer
 * throws), and on a fallbackable CUSTOM-seat failure retries exactly once on
 * the built-in. Throws when: the seat is a built-in that failed (callers keep
 * their own honest fallback), the failure is a config error (401/403 / a colon
 * spec that no longer resolves / a keyless built-in), the kill switch is set,
 * the built-in is unservable on this instance, or the built-in fails too.
 */
export async function runHelperSeatCompletion(opts: {
  messages: Array<{ role: string; content: string }>;
  maxTokens: number;
  temperature?: number;
  timeoutMs: number;
  /** Log/telemetry label for the consumer ('web_pipe', 'youtube_pipe', …). */
  caller: string;
  /** The seat's hardcoded default (defaults to HELPER_MODEL). */
  builtIn?: string;
  userId?: string;
  sessionId?: string;
  runId?: string;
}): Promise<HelperSeatCompletion> {
  const builtIn = opts.builtIn ?? HELPER_MODEL;
  const spec = await resolveRoleModelForRun(HELPER_SEAT_ROLE, builtIn);
  const p = await resolveProviderForRun(spec, opts.userId, { fastSeat: true });
  // A colon spec that silently fell back to built-ins is a config error to
  // surface, not mask (that silent fallback IS the Edge 401 bug class).
  if (spec.includes(':') && !isCustomEndpoint(p)) {
    throw new Error(`coding_helper model "${spec}" no longer resolves to an enabled, [coding]-flagged endpoint model — fix or clear the role (Account → Admin → Endpoints)`);
  }
  // Built-in providers require their key (the old precise error); custom
  // endpoints may be keyless (Ollama/llama.cpp) — then send no auth header.
  if (!p.apiKey && !spec.includes(':')) throw new Error(`${p.envKey ?? 'API key'} not configured`);
  // ── PLAN-QUOTA HOLD, CONSULT (log-signal 8b807b02, 2026-11-18) ─────────────
  // The helper tier (web_pipe digests and friends) re-probed a spent plan key
  // PER CALL, all day (zai-plan 2026-11-17: 68 helper-seat warns / 794
  // quota-class rows in 24 h, sub-minute apart) because — unlike the lead
  // path (agent.ts fed575f9 consult + 9994a827 arm) — it never consulted the
  // holds. A registry seat spec ('zai-plan:glm-5.3-flash') whose plan window
  // any process already discovered spent is served by the FALLBACK below
  // WITHOUT a probe: the shared cross-process latch first (fail-open), then
  // this process's breaker. Both are quota-class holds (never the strike
  // ladder), so the first call after they lapse probes the plan again.
  // 2026-11-25: a provider already on its plan row's PAY-AS-YOU-GO leg
  // (coding-model.ts resolveProviderForRun) is NOT skipped — the hold is why
  // it was routed there, and the digest runs on the same model.
  let skipProbeReason: string | null = null;
  if (isCustomEndpoint(p) && spec.includes(':') && !p.planRowDirectLeg) {
    const sharedQuotaUntil = await servingPlanRegistryQuotaHoldUntil(spec).catch(() => null);
    if (sharedQuotaUntil) noteProviderQuotaHoldUntil(p.label, sharedQuotaUntil);
    const hold = providerCooldownUntil(p.label);
    if (hold) skipProbeReason = `plan-window quota hold until ${new Date(hold).toISOString()}`;
  }
  const call = { maxTokens: opts.maxTokens, temperature: opts.temperature, timeoutMs: opts.timeoutMs };
  let seatError: any;
  if (skipProbeReason) {
    // Not an error anyone retried into — the hold IS the verdict. Flows into
    // the SAME fallback path below (attribution + seat_fallback row + one
    // bounded retry on the fallback) so the digest is still served honestly;
    // only the probe against the spent key is removed.
    seatError = new HelperPlanQuotaHoldError(skipProbeReason);
  } else {
    try {
      const answer = await runHelperCompletion(p, opts.messages, call);
      return { ...answer, model: spec, label: p.label };
    } catch (err: any) {
      seatError = err;
    }
  }
  if (helperSeatFallbackDisabled()) throw seatError;
  // Owner 2026-09-15 ("add custom fallback"): the admin's fallback for the
  // Helper seat is tried FIRST — it also covers a failing BUILT-IN seat, which
  // has no other fallback (callers keep their own honest index-only digest).
  // Then the built-in, only when the seat itself was a custom endpoint. At
  // most two attempts after the seat; never a loop.
  const customFallback = await resolveRoleFallbackForRun(HELPER_SEAT_ROLE);
  const chain: string[] = [];
  if (customFallback && customFallback !== spec) chain.push(customFallback);
  if (!sovereignStrictMode() && isCustomEndpoint(p) && builtIn !== spec && !chain.includes(builtIn)) chain.push(builtIn);
  if (!chain.length) throw seatError;
  const failure = classifyHelperSeatFailure(seatError);
  if (!failure.fallbackable) throw seatError;
  // ── PLAN-QUOTA HOLD, ARM (log-signal 8b807b02) ────────────────────────────
  // A plan-window quota verdict on the helper seat (the zai-plan 1310 body
  // "Weekly/Monthly Limit Exhausted … will reset at …") arms BOTH holds,
  // exactly like the lead path (agent.ts fed575f9/9994a827): the shared
  // cross-process serving-plans state row (so the fleet's OTHER processes —
  // including every lead seat on the same provider — never pay their own
  // discovery 429) and this process's breaker (held to the provider's own
  // reset stamp via quotaObservationHoldUntil: UTC read, capped 7 d, else a
  // 24 h TTL). NARROW (996a3e2c review B1 axis): isProviderPlanWindowQuota —
  // plan-window wording only; a bare or per-minute 429 never arms anything
  // (ticket 6d633649 pinned that storm keeps its strike ladder).
  // 2026-11-25: a failure on the pay-as-you-go leg latches that leg off for
  // this spec (process-local) and is never recorded as the PLAN's verdict.
  // dcb7f66e: an entitlement-shaped refusal (401/402/403) is additionally
  // shared cross-process, so every other process skips this spec's
  // pay-as-you-go leg instead of paying its own 403 against a key that
  // cannot serve the model.
  if (p.planRowDirectLeg) {
    servingPlanNoteRowDirectFailure(spec);
    void servingPlanNoteRowDirectRefusal(spec, { errorStatus: failure.httpStatus, providerError: providerDetail(seatError), errorMessage: String(seatError?.message ?? '') }, 'helper seat');
  }
  let quotaUntilArmed: number | null = null;
  if (!p.planRowDirectLeg && spec.includes(':') && failure.httpStatus && (failure.httpStatus === 402 || failure.httpStatus === 403 || failure.httpStatus === 429)) {
    const quotaVerdict = isProviderPlanWindowQuota({
      errorStatus: failure.httpStatus,
      errorMessage: String(seatError?.message ?? ''),
      providerError: providerDetail(seatError),
    });
    if (quotaVerdict) {
      const quotaReset = parseQuotaResetText(`${providerDetail(seatError)} ${String(seatError?.message ?? '')}`);
      const quotaUntil = quotaObservationHoldUntil({ at: new Date().toISOString(), ...(quotaReset ? { resetText: quotaReset } : {}) });
      quotaUntilArmed = quotaUntil;
      if (quotaUntil !== null) noteProviderQuotaHoldUntil(p.label, quotaUntil);
      servingPlanNoteRegistryQuota(spec, {
        errorStatus: failure.httpStatus,
        errorMessage: String(seatError?.message ?? ''),
        providerError: providerDetail(seatError),
      }, `helper seat (${opts.caller})`);
    }
  }
  let lastError: any = seatError;
  // Same-model pay-as-you-go leg FIRST on a plan-window quota verdict
  // (parity with pickLeadFallback: a spent plan row like dashscope-plan:qwen3.8-flash
  // continues on the exact same model at the vendor's direct endpoint before
  // dropping to the fallback model chain).
  if (!sovereignStrictMode() && !p.planRowDirectLeg && spec.includes(':') && (quotaUntilArmed !== null || skipProbeReason)) {
    const payg = await resolveProviderForRun(spec, opts.userId, { fastSeat: true, planRowHoldUntil: quotaUntilArmed }).catch(() => null);
    if (payg?.planRowDirectLeg && payg.apiKey && endpointOf(payg.url) !== endpointOf(p.url)) {
      const paygTo = `${spec} (pay-as-you-go)`;
      const base = { role: HELPER_SEAT_ROLE, from: spec, fromLabel: p.label, to: paygTo, reason: failure.reason, httpStatus: failure.httpStatus, customFallback: false };
      logExternal(
        `helper-seat [${opts.caller}]: custom helper seat ${p.label} (${spec}) hit its plan quota (${failure.reason}) — retrying once on ${paygTo}`,
        { source: 'helper-seat', caller: opts.caller, sessionId: opts.sessionId, runId: opts.runId, userId: opts.userId, from: spec, to: paygTo },
      );
      try {
        const answer = await runHelperCompletion(payg, opts.messages, call);
        const fallback: HelperSeatFallback = { ...base, status: 'recovered' };
        await recordSeatFallback({ fallback, caller: opts.caller, sessionId: opts.sessionId, runId: opts.runId });
        return { ...answer, model: spec, label: payg.label, fallback, attribution: helperSeatAttributionLine(fallback) };
      } catch (errPayg: any) {
        servingPlanNoteRowDirectFailure(spec);
        void servingPlanNoteRowDirectRefusal(spec, { errorStatus: errPayg?.response?.status, providerError: providerDetail(errPayg), errorMessage: String(errPayg?.message ?? '') }, `helper seat (${opts.caller})`);
        await recordSeatFallback({ fallback: { ...base, status: 'failed' }, caller: opts.caller, sessionId: opts.sessionId, runId: opts.runId });
        lastError = errPayg;
      }
    }
  }
  for (const to of chain) {
    const isCustomTo = to.includes(':');
    const base = { role: HELPER_SEAT_ROLE, from: spec, fromLabel: p.label, to, reason: failure.reason, httpStatus: failure.httpStatus, customFallback: isCustomTo };
    const pb = await resolveProviderForRun(to, opts.userId, { fastSeat: true });
    if (isCustomTo && !isCustomEndpoint(pb)) {
      logger.warn(`helper-seat [${opts.caller}]: helper seat ${p.label} (${spec}) failed (${failure.reason}) and its custom fallback ${to} no longer resolves — skipping it`, { source: 'helper-seat', caller: opts.caller, sessionId: opts.sessionId, runId: opts.runId, userId: opts.userId, from: spec, to });
      await recordSeatFallback({ fallback: { ...base, status: 'unavailable' }, caller: opts.caller, sessionId: opts.sessionId, runId: opts.runId });
      continue;
    }
    if (!pb.apiKey && !isCustomEndpoint(pb)) {
      logger.warn(`helper-seat [${opts.caller}]: helper seat ${p.label} (${spec}) failed (${failure.reason}) and the built-in ${to} cannot serve here (${pb.envKey ?? 'its API key'} not set) — no fallback`, { source: 'helper-seat', caller: opts.caller, sessionId: opts.sessionId, runId: opts.runId, userId: opts.userId, from: spec, to });
      await recordSeatFallback({ fallback: { ...base, status: 'unavailable' }, caller: opts.caller, sessionId: opts.sessionId, runId: opts.runId });
      continue;
    }
    // TAXONOMY (utils/log-level.ts): a transport death (timeout / socket code,
    // no HTTP status) is the endpoint we do NOT control degrading — external,
    // tagged. The message text is byte-identical either way so the fingerprint
    // and the audit greps keep matching; only the tag differs. An HTTP status,
    // an empty answer or an unclassified error stays an UNTAGGED warn so a
    // genuine fault still reaches the sweep (f4e7c8a0 dispatch 2).
    //
    // NOTE the meta object is written INLINE in each call: the attribution
    // audit (warn-attribution.firing50.test.ts) asserts every logger.warn span
    // in this file carries `source: 'helper-seat'`, so hoisting it into a
    // shared const would blind that guard on this site.
    const fallbackWarn = `helper-seat [${opts.caller}]: ${spec.includes(':') ? 'custom helper seat' : 'helper seat'} ${p.label} (${spec}) failed (${failure.reason}) — retrying once on ${isCustomTo ? 'the admin\'s custom fallback' : 'the built-in'} ${to}`;
    if (failure.transport) {
      logExternal(fallbackWarn, { source: 'helper-seat', caller: opts.caller, sessionId: opts.sessionId, runId: opts.runId, userId: opts.userId, from: spec, to });
    } else if (failure.planQuota) {
      // 8b807b02: the vendor's plan window is spent — dependency-side capacity
      // the fallback fully absorbs (and now a hold prevents the per-call
      // re-probe), so it is external-class exactly like transport. The message
      // text stays byte-identical so the fingerprint and audit greps keep
      // matching; only the logClass tag differs.
      logExternal(fallbackWarn, { source: 'helper-seat', caller: opts.caller, sessionId: opts.sessionId, runId: opts.runId, userId: opts.userId, from: spec, to });
    } else {
      logger.warn(fallbackWarn, { source: 'helper-seat', caller: opts.caller, sessionId: opts.sessionId, runId: opts.runId, userId: opts.userId, from: spec, to });
    }
    try {
      const answer = await runHelperCompletion(pb, opts.messages, call);
      const fallback: HelperSeatFallback = { ...base, status: 'recovered' };
      await recordSeatFallback({ fallback, caller: opts.caller, sessionId: opts.sessionId, runId: opts.runId });
      return { ...answer, model: to, label: pb.label, fallback, attribution: helperSeatAttributionLine(fallback) };
    } catch (err2: any) {
      await recordSeatFallback({ fallback: { ...base, status: 'failed' }, caller: opts.caller, sessionId: opts.sessionId, runId: opts.runId });
      lastError = new Error(`${spec.includes(':') ? 'custom helper seat' : 'helper seat'} ${p.label} (${spec}) failed: ${failure.reason}; the ${isCustomTo ? `custom fallback ${to}` : `built-in ${to} fallback`} also failed: ${String(err2?.message || err2).slice(0, REASON_CAP)}`);
    }
  }
  throw lastError;
}

/**
 * Pure: should a helper-tier WORKER whose model turn the provider rejected
 * move to the built-in helper for the rest of its run? Returns the reason, or
 * null to leave the turn to the loop's normal recovery lanes.
 *
 * Only CUSTOM endpoints: a 4xx other than 401/403 (the prod 2026-09-14 shape —
 * "runModelTurn 400 fingerprint [spark-qwen3-4b-helper] tools=14": the gateway
 * rejects tool-bearing turns / the prompt shape outright, and no amount of
 * backoff or shrinking changes that), or a connection-level failure (the
 * server is not there). 429/5xx stay on the transient lane — a live server
 * that is momentarily busy needs TIME, not a different model. The worker's
 * turn is never retried tool-less on the same seat: a worker exists to run
 * tools, and a prose-only answer would narrate work it did not do.
 */
export function workerSeatFailureReason(
  provider: ProviderConfig,
  turn: { errorStatus?: number; errorMessage?: string; providerError?: string },
): string | null {
  if (!isCustomEndpoint(provider)) return null;
  // FIRST-BYTE expiry (2026-11-12, reviewer finding on the 524 fix): this lane's
  // whole doctrine is "a dead gateway moves the worker to a different model". A
  // silent custom endpoint is that case with no status code, and without this line
  // it matched NOTHING here, nothing in the transient predicate, and fell into the
  // SIZE lane — shrink the transcript and re-send to the same silent seat twice.
  // That is the "shrank a payload whose size was never the problem" anti-pattern
  // this repo's own tickets (4251dcb3, 8ab53d07) record, so name the class here.
  if (/\bEFIRSTBYTE\b/.test(turn.errorMessage || '')) return 'no first byte (gateway silent)';
  const st = turn.errorStatus;
  // PLAN-WINDOW quota (ticket 80b51e0b, 2026-11-17): "429/5xx need TIME" holds
  // for a busy server, not for a plan whose weekly window is spent — prod: the
  // Quick answers seat on `zai-plan:glm-5.3-flash` answered 429 "Weekly/Monthly
  // Limit Exhausted. Your limit will reset at 2026-11-19" to every turn, the
  // transient lane backed off five times against a limit two days away, and
  // the user's brand-new chat ended in an error. A registry plan row has no
  // pay-as-you-go leg of its own, so the worker moves to the built-in helper.
  // Only the plan-window class — a per-minute rate limit still waits.
  if (isProviderPlanWindowQuota(turn)) {
    const detail = turn.providerError ? ` — ${String(turn.providerError).slice(0, 160)}` : '';
    return `plan quota exhausted (HTTP ${st})${detail}`.slice(0, REASON_CAP);
  }
  if (typeof st === 'number') {
    if (st === 401 || st === 403) return null;
    if (st >= 400 && st < 500 && st !== 429) {
      const detail = turn.providerError ? ` — ${String(turn.providerError).slice(0, 160)}` : '';
      return `HTTP ${st}${detail}`.slice(0, REASON_CAP);
    }
    return null;
  }
  const conn = /\b(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH)\b/.exec(turn.errorMessage || '');
  return conn ? conn[1] : null;
}

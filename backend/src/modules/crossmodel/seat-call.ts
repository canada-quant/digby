/**
 * Seat runtime — the ONE way to call a model that a named SEAT resolves to,
 * NON-STREAMING, with optional inline images and function tools.
 *
 * 2026-09-22 (owner: "the user can fully configure and edit ALL models for the
 * entire app"): every model call that used to be a hardcoded vendor constant —
 * the image describer, PDF OCR, the browser agent, computer-use vision, Digby
 * Kids, the profile interview — now resolves its model through the admin's
 * model roles (model-roles.service.ts) and calls it through this module, so a
 * seat can be moved between built-ins and registered custom endpoints without
 * a code change, exactly like the chat / coding seats.
 *
 * Contract:
 *   - resolveSeat(role, builtInDefault) → the seat's ProviderConfig (override
 *     or built-in; fail-open to the built-in default like every other seam).
 *   - seatCompletion(provider, messages, opts) → one chat.completions call in
 *     the provider's payload contract: provider extras first, the CALLER's
 *     output budget wins (a provider's agent-seat max_tokens "thinking room"
 *     must not override a 4k description budget), omitParams stripped, Kimi's
 *     max_completion_tokens honored, DeepSeek built-ins thinking-OFF unless
 *     the caller keeps it (bounded per-step seats want speed), custom
 *     endpoints get the no-think directive try-then-latch, and a leading
 *     <think> block is stripped from the answer (helper-completion.ts).
 *   - Tool calls come back in the OpenAI function shape the callers already
 *     speak (browser-agent/glm-loop.ts, computer-agent/computer-loop.ts).
 */

import logger from '../../utils/logger';
import {
  ProviderConfig,
  resolveProviderForRun,
  resolveRoleModelForRun,
  resolveRoleFallbackForRun,
  seatServability,
} from '../digby/coding/coding-model';
import { postNonStreamingCompletion, stripLeadingThink, isCustomEndpoint } from '../digby/coding/helper-completion';
import { isProviderPlanWindowQuota } from '../digby/coding/provider-quota';
import { servingPlanNoteFailure, servingPlanNoteRegistryQuota } from '../digby/coding/serving-plans-hook';
import { isExternalThirdPartyVendorUrl, sovereignStrictMode, sovereignStrictRefusalMessage } from '../digby/platform/sovereign-strict';

export interface ResolvedSeat {
  role: string;
  /** The spec the seat resolved to — a built-in id or '<label>:<modelId>'. */
  spec: string;
  provider: ProviderConfig;
  isCustom: boolean;
}

/** True when a provider accepts image_url content parts. Built-ins carry the
 *  flag on their provider entry (glm-5.3 is deliberately TEXT-ONLY — vision is
 *  glm-5.3-flash, coding-model.ts); custom endpoints carry the registry
 *  entry's boolean (supportsVision = entry.vision === true, resolved in
 *  model-endpoints.service — only an admin-flagged [vision] model passes, and
 *  the seat save-guard refuses unflagged customs on image-bearing seats). */
export function providerAcceptsImages(p: ProviderConfig): boolean {
  return p.supportsVision === true;
}

/** Ticket 06d2886a (2026-10-12): a vision seat whose stored override no longer
 *  resolves (endpoint deleted/disabled — e.g. the CQL-Public breach retirements)
 *  used to fail open through normalizeCodingModel's UNKNOWN-id default to
 *  glm-5.3 — a TEXT-ONLY model — so the first image_url part earned a provider
 *  400 and every computer_task dispatch died at step 1. The admin save-guard
 *  (model-roles.service assertAssignable VISION_ROLES check) refuses exactly
 *  this assignment; the RUNTIME path must refuse it too: when a seat that
 *  sends images resolves to a KNOWN text-only provider, skip it (warn, the
 *  dead spec named) and fall back to the admin's custom fallback, then the
 *  seat's built-in vision default. NEVER falls back when the resolved provider
 *  is the seat's own configured built-in (that is the admin's explicit choice,
 *  already refused at save time if wrong) — only the accidental
 *  unresolvable-spec → unknown-default path is intercepted. */
export async function resolveVisionSeat(
  role: string,
  builtInDefault: string,
  opts?: { userId?: string },
): Promise<ResolvedSeat> {
  const seat = await resolveSeat(role, builtInDefault, opts);
  if (providerAcceptsImages(seat.provider) || seat.spec === builtInDefault) return seat;
  // The resolved provider is (or fails open to) a known text-only model while
  // the seat's own spec is something else — try the admin's custom fallback,
  // then the built-in default, both through the same vision check.
  const candidates: Array<{ spec: string; via: string }> = [];
  const fbSpec = await resolveRoleFallbackForRun(role);
  if (fbSpec && fbSpec !== seat.spec) candidates.push({ spec: fbSpec, via: 'the seat\'s custom fallback' });
  if (!sovereignStrictMode() && seat.spec !== builtInDefault) candidates.push({ spec: builtInDefault, via: 'the seat\'s built-in default' });
  for (const c of candidates) {
    let provider: ProviderConfig;
    try {
      provider = await resolveProviderForRun(c.spec, opts?.userId);
    } catch {
      continue;
    }
    if (!providerAcceptsImages(provider)) continue;
    logger.warn(
      `seat-call: ${role} seat spec "${seat.spec}" resolved to ${seat.provider.model} (${seat.provider.label}), which does not accept inline images — serving ${provider.model} via ${c.via} instead. Fix the seat under Account → Admin → Endpoints → Model roles → ${role} (the stored spec no longer resolves).`,
      { source: 'seat-call' },
    );
    return { role, spec: c.spec, provider, isCustom: isCustomEndpoint(provider) };
  }
  // Nothing vision-capable behind the seat: return the ORIGINAL resolution —
  // the callers' text-only refusal (seatCompletion's guard below) gives the
  // admin an actionable message instead of a provider 400.
  return seat;
}

/** The seat's provider: admin override, else `builtInDefault` (fail-open). */
export async function resolveSeat(role: string, builtInDefault: string, opts?: { userId?: string; fastSeat?: boolean }): Promise<ResolvedSeat> {
  const spec = await resolveRoleModelForRun(role, builtInDefault);
  const provider = await resolveProviderForRun(spec, opts?.userId, opts?.fastSeat ? { fastSeat: true } : undefined);
  return { role, spec, provider, isCustom: isCustomEndpoint(provider) };
}

/**
 * Why the seat cannot be served on this instance (a keyless built-in), or null
 * when it can. Same honesty rule as the chat lane's seat pre-flight.
 */
export async function seatUnservableReasonFor(role: string, builtInDefault: string, userId?: string): Promise<string | null> {
  const spec = await resolveRoleModelForRun(role, builtInDefault);
  return (await seatServability(spec, userId)).reason;
}

/**
 * The providers to try for a seat, in order: the seat's own model, the admin's
 * custom fallback (when set and different), then the built-in default (when the
 * seat runs something else) — deduplicated by url+model. Callers walk the list
 * and stop at the first usable answer.
 *
 * Ticket 06d2886a: `requiresVision: true` (image-bearing seats — the Image
 * reader, the PDF reader) SKIPS providers that are KNOWN text-only, with the
 * same warn resolveVisionSeat emits, so a dead stored override cannot put a
 * text-only model at the head of the chain. The seat's own configured built-in
 * is never skipped (the admin's explicit choice, refused at save time when
 * wrong) — only the accidental unresolvable-spec → unknown-default path.
 */
export async function seatProviderChain(role: string, builtInDefault: string, opts?: { userId?: string; requiresVision?: boolean }): Promise<ProviderConfig[]> {
  const seat = await resolveSeat(role, builtInDefault, opts);
  const chain: ProviderConfig[] = [];
  const skipIfTextOnly = (p: ProviderConfig, via: string): boolean => {
    if (!opts?.requiresVision || providerAcceptsImages(p) || seat.spec === builtInDefault) return false;
    logger.warn(
      `seat-call: ${role} seat spec "${seat.spec}" resolved to ${p.model} (${p.label}), which does not accept inline images — serving the ${via} instead. Fix the seat under Account → Admin → Endpoints → Model roles → ${role} (the stored spec no longer resolves).`,
      { source: 'seat-call' },
    );
    return true;
  };
  if (!skipIfTextOnly(seat.provider, 'next vision-capable provider in the seat chain')) chain.push(seat.provider);
  const fb = await resolveRoleFallbackForRun(role);
  if (fb && fb !== seat.spec) {
    try {
      const p = await resolveProviderForRun(fb, opts?.userId);
      if (!skipIfTextOnly(p, 'seat custom fallback')) chain.push(p);
    } catch { /* unresolvable fallback — skipped */ }
  }
  if (!sovereignStrictMode() && seat.spec !== builtInDefault) {
    try {
      const p = await resolveProviderForRun(builtInDefault, opts?.userId);
      if (!skipIfTextOnly(p, `built-in default (${builtInDefault})`)) chain.push(p);
    } catch { /* built-in always resolves */ }
  }
  const strict = sovereignStrictMode();
  const seen = new Set<string>();
  return chain.filter(p => {
    if (strict && (!isCustomEndpoint(p) || isExternalThirdPartyVendorUrl(p.url))) return false;
    const k = `${p.url}::${p.model}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

// ── Capability seats walk their chain (2026-11-25) ──────────────────────────
// (owner: "is the custom fallback not setup for all agents" → "fix all the
// remaining gaps too".) The Browser agent and Digby Kids seats called ONE
// provider: a spent plan or a provider outage ended the browser task / the
// child's turn with an error although the seat's built-in default was healthy.
// They now try the seat, then the admin's custom fallback, then the built-in
// default — the same chain the Image reader, PDF reader and Computer-use
// vision seats already walk. Kill switch CAPABILITY_SEAT_CHAIN_DISABLED=1
// (the seat's own provider only).
export function capabilitySeatChainDisabled(): boolean {
  const v = String(process.env.CAPABILITY_SEAT_CHAIN_DISABLED ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'on';
}

/**
 * A failure another provider can plausibly serve: the provider ANSWERED with a
 * rejection (a spent quota, a bad key, a 5xx, an unknown model) or the
 * connection never opened. A timeout is not one — the caller's time budget is
 * already spent, and a second slow attempt would only double the wait.
 */
export function seatFailureMovesOn(err: any): boolean {
  const status = err?.response?.status ?? err?.status;
  if (typeof status === 'number' && status >= 400) return true;
  const code = String(err?.code ?? err?.cause?.code ?? '');
  return /^(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|EHOSTUNREACH|ENETUNREACH)$/.test(code);
}

/** The providers AFTER `primary` in the seat's chain (custom fallback, built-in
 *  default), servable ones only. Never throws; [] under the kill switch. */
export async function seatChainAfter(role: string, builtInDefault: string, primary: ProviderConfig, opts?: { userId?: string; requiresVision?: boolean }): Promise<ProviderConfig[]> {
  if (capabilitySeatChainDisabled()) return [];
  try {
    const chain = await seatProviderChain(role, builtInDefault, opts);
    return chain.filter(p => !(p.url === primary.url && p.model === primary.model) && !providerKeyMissing(p));
  } catch { return []; }
}

/** Key-material scrub for failure text that reaches the serving-plans state
 *  row (PR #183 review finding 4, comment 7491000392): the
 *  ServingPlanQuotaObservation contract requires the provider message
 *  "key-scrubbed by the caller" — every probe path in serving-plans.service.ts
 *  honors it via safeBodySlice(body, key); this is the seat-call side of that
 *  contract. Local copy of scrubError's redact (model-roles.service cannot be
 *  statically imported — same idiom as image-generate.ts redactKeyMaterial).
 *  Redaction runs BEFORE any truncation: a slice could otherwise cut the key
 *  mid-string and leak a prefix. */
export function redactKeyMaterial(s: string, apiKey?: string | null): string {
  let out = s.replace(/Bearer\s+[^\s"'\\)]+/gi, 'Bearer •••');
  if (apiKey) {
    out = out.split(apiKey).join('•••');
    const escaped = JSON.stringify(apiKey).slice(1, -1);
    if (escaped !== apiKey) out = out.split(escaped).join('•••');
    // Z.AI keys are `id.secret` — scrub each half too (an echo may quote one side).
    for (const part of apiKey.split('.')) if (part.length >= 8) out = out.split(part).join('•••');
  }
  return out;
}

/** A provider's failure, in the shape the plan-quota classifier reads. The
 *  message surfaces are key-scrubbed with the seat provider's key BEFORE the
 *  500-char clip (redactKeyMaterial). Exported for the scrub pin test. */
export function seatFailureReport(err: any, apiKey?: string | null): { errorStatus?: number; errorMessage?: string; providerError?: string } {
  const status = err?.response?.status ?? err?.status;
  const body = err?.response?.data;
  const providerMsg = typeof body === 'string' ? body : (body?.error?.message || body?.message || '');
  return {
    ...(typeof status === 'number' ? { errorStatus: status } : {}),
    errorMessage: redactKeyMaterial(String(err?.message ?? ''), apiKey).slice(0, 500),
    ...(providerMsg ? { providerError: redactKeyMaterial(String(providerMsg), apiKey).slice(0, 500) } : {}),
  };
}

/**
 * A capability seat's call was refused with a PLAN-WINDOW quota verdict by a
 * plan row: share it (serving-plans state), so the next resolve of any spec on
 * that plan goes straight to its pay-as-you-go leg instead of paying the same
 * rejection again. Before 2026-11-25 only the chat / coding loops recorded a
 * spent plan — the Image reader, PDF reader, Computer-use vision, Browser agent
 * and Kids seats each re-discovered it on every call. Never the pay-as-you-go
 * leg's own failure (that says nothing about the plan). Never throws.
 */
export function noteSeatPlanQuota(role: string, p: ProviderConfig, err: any): void {
  try {
    const spec = p.spec ?? '';
    const report = seatFailureReport(err, p.apiKey);
    if (spec.includes(':')) {
      if (!p.planRowDirectLeg && isProviderPlanWindowQuota(report)) servingPlanNoteRegistryQuota(spec, report, `${role} seat`);
      return;
    }
    // cac38620 (2026-12-07): a BUILT-IN (env-keyed) provider the ladder
    // re-pointed at the plan endpoint answered the provider's plan-window
    // quota verdict — the same flip the coding agent's lead lane performs
    // (agent.ts servingPlanRetry). Share it so the NEXT resolution of any
    // seat on this provider goes straight to its pay-as-you-go leg: the
    // Kids / capability seats each re-discovered the spent plan on every
    // call (prod 07:17-07:18Z: two built-in qwen3.6-flash 429s, the leg
    // never flipped). Only a re-pointed (servingPlanOrig) provider speaks
    // for the PLAN leg — a direct-leg failure says nothing about the plan
    // (same rule as the registry branch above).
    if (p.servingPlanOrig && typeof p.envKey === 'string' && isProviderPlanWindowQuota(report)) {
      servingPlanNoteFailure(p.envKey, report);
    }
  } catch { /* telemetry only */ }
}

/**
 * Run `call` on the seat's provider; on a failure another provider can serve
 * (`mayMoveOn`, default seatFailureMovesOn) walk the rest of the seat's chain.
 * The happy path costs nothing extra — the chain is resolved only after a
 * failure. A plan row that answers with a plan-window quota verdict is shared
 * (serving-plans state), so the NEXT call resolves straight to that model's
 * pay-as-you-go leg instead of paying the rejection again. Throws the LAST
 * error when nothing serves.
 */
export async function seatCallWithChain<T>(
  seat: ResolvedSeat,
  builtInDefault: string,
  call: (p: ProviderConfig) => Promise<T>,
  opts?: { userId?: string; requiresVision?: boolean; caller?: string; mayMoveOn?: (err: any) => boolean },
): Promise<{ value: T; provider: ProviderConfig; movedFrom?: { model: string; label: string; reason: string } }> {
  const mayMoveOn = opts?.mayMoveOn ?? seatFailureMovesOn;
  const noteQuota = (p: ProviderConfig, err: any): void => noteSeatPlanQuota(seat.role, p, err);
  try {
    return { value: await call(seat.provider), provider: seat.provider };
  } catch (firstErr) {
    const first: any = firstErr;
    noteQuota(seat.provider, first);
    if (!mayMoveOn(first)) throw first;
    const rest = await seatChainAfter(seat.role, builtInDefault, seat.provider, opts);
    if (!rest.length) throw first;
    const reason = describeSeatError(first);
    let last: any = first;
    let from = seat.provider;
    for (const p of rest) {
      logger.warn(`${seat.role} seat: ${from.model} (${from.label}) failed — ${describeSeatError(last)} — trying ${p.model} (${p.label})`, { source: 'seat-call' });
      try {
        const value = await call(p);
        void import('../digby/platform/loop-metrics.service')
          .then(m => m.noteSeatFallback({ role: seat.role, from: seat.spec, to: p.spec ?? p.model, reason: reason.slice(0, 200), status: 'recovered', caller: opts?.caller ?? seat.role, ...(typeof first?.response?.status === 'number' ? { httpStatus: first.response.status } : {}) }))
          .catch(() => { /* telemetry only */ });
        return { value, provider: p, movedFrom: { model: seat.provider.model, label: seat.provider.label, reason } };
      } catch (e) {
        noteQuota(p, e);
        last = e;
        from = p;
        if (!mayMoveOn(e)) break;
      }
    }
    throw last;
  }
}

/** A provider that cannot be called at all on this instance (keyless built-in or strict-mode external vendor). */
export function providerKeyMissing(p: ProviderConfig): string | null {
  if (sovereignStrictMode() && (!isCustomEndpoint(p) || isExternalThirdPartyVendorUrl(p.url))) {
    return sovereignStrictRefusalMessage('seat', `${p.model} (${p.label})`);
  }
  if (p.apiKey || isCustomEndpoint(p)) return null;
  return p.envKey
    ? `${p.model} needs the ${p.envKey} environment variable (${p.label}), which is not set on this instance`
    : `${p.model} needs a ${p.label} API key that is not set on this instance`;
}

export interface SeatToolCall {
  id: string;
  name: string;
  /** Raw JSON arguments string from the model. */
  arguments: string;
}

export interface SeatCompletionResult {
  /** Answer prose (leading <think> stripped, trimmed) — '' when the model only reasoned or only called tools. */
  text: string;
  /** reasoning_content when the provider returns it separately. */
  reasoning: string;
  toolCalls: SeatToolCall[];
  finishReason: string | null;
  hadReasoning: boolean;
}

export interface SeatCompletionOpts {
  maxTokens: number;
  temperature?: number;
  timeoutMs: number;
  /** OpenAI function tools ({type:'function', function:{name, description, parameters}}). */
  tools?: any[];
  toolChoice?: 'auto' | 'none';
  /** Keep a DeepSeek built-in's thinking on (default OFF on these bounded seats — speed). */
  keepThinking?: boolean;
  /** Override the provider's reasoning_effort when its contract has one (GLM low|high|max, DeepSeek). */
  reasoningEffort?: 'low' | 'high' | 'max';
}

/** `{type:'image_url', image_url:{url:'data:…'}}` for an inline image. */
export function imageUrlPart(mimeType: string, base64: string): { type: 'image_url'; image_url: { url: string } } {
  return { type: 'image_url', image_url: { url: `data:${mimeType};base64,${base64}` } };
}

/** One non-streaming chat completion in the provider's payload contract. */
export async function seatCompletion(provider: ProviderConfig, messages: any[], opts: SeatCompletionOpts): Promise<SeatCompletionResult> {
  // Ticket 06d2886a: never PUT image parts on the wire to a provider that is
  // KNOWN text-only — the provider's 400 is unactionable ("Request failed with
  // status code 400"); this names the seat, the model and the fix. Callers
  // whose seat resolved vision-capable (or unknown) are untouched.
  if (provider.supportsVision !== true && messages.some(m => Array.isArray(m.content) && m.content.some((p: any) => p?.type === 'image_url'))) {
    throw new Error(
      `${provider.model} (${provider.label}) cannot serve this call: it does not accept inline images, but the request carries image_url parts. Assign a vision model to the seat under Account → Admin → Endpoints → Model roles (this seat sends images inline) — the same rule the seat picker enforces.`,
    );
  }
  const extra: Record<string, any> = { ...(provider.extra ?? {}) };
  // The caller owns the output budget on these seats.
  delete extra.max_tokens;
  delete extra.max_completion_tokens;
  if (opts.reasoningEffort && 'reasoning_effort' in extra) extra.reasoning_effort = opts.reasoningEffort;
  // Kimi K3 accepts reasoning_effort low|high|max (default max) but its provider
  // entry omits the key so agent seats run the default — a bounded seat that
  // asks for an effort gets it here (verified live 2026-09-22).
  if (opts.reasoningEffort && !('reasoning_effort' in extra) && /^https:\/\/api\.moonshot\.ai\//i.test(provider.url) && /^kimi-k3/i.test(provider.model)) {
    extra.reasoning_effort = opts.reasoningEffort;
  }
  const payload: Record<string, any> = {
    ...extra,
    model: provider.model,
    messages,
    max_tokens: opts.maxTokens,
    ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
  };
  // Kimi's contract: output cap via max_completion_tokens, max_tokens rejected.
  if ((provider.omitParams ?? []).includes('max_tokens')) payload.max_completion_tokens = opts.maxTokens;
  for (const k of provider.omitParams ?? []) delete payload[k];
  if (opts.tools && opts.tools.length) {
    payload.tools = opts.tools;
    payload.tool_choice = opts.toolChoice ?? 'auto';
  }
  const r = await postNonStreamingCompletion(provider, payload, { timeout: opts.timeoutMs, keepThinking: opts.keepThinking });
  const choice = r.data?.choices?.[0];
  const msg = choice?.message ?? {};
  const raw = typeof msg.content === 'string'
    ? msg.content
    : Array.isArray(msg.content) ? msg.content.map((p: any) => (typeof p?.text === 'string' ? p.text : '')).join('') : '';
  const stripped = stripLeadingThink(raw);
  const reasoning = typeof msg.reasoning_content === 'string' ? msg.reasoning_content : '';
  const toolCalls: SeatToolCall[] = Array.isArray(msg.tool_calls)
    ? msg.tool_calls.map((tc: any) => ({
        id: String(tc?.id || ''),
        name: String(tc?.function?.name || ''),
        arguments: typeof tc?.function?.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc?.function?.arguments ?? {}),
      }))
    : [];
  return {
    text: stripped.text.trim(),
    reasoning,
    toolCalls,
    finishReason: typeof choice?.finish_reason === 'string' ? choice.finish_reason : null,
    hadReasoning: reasoning.length > 0 || stripped.hadThink,
  };
}

/** Log-friendly one-liner for a failed seat call (status + provider message, bounded). */
export function describeSeatError(err: any): string {
  const status = err?.response?.status;
  const body = err?.response?.data;
  const providerMsg = body?.error?.message || body?.message || (typeof body === 'string' ? body : '');
  const msg = String(providerMsg || err?.message || err || '').replace(/\s+/g, ' ').trim().slice(0, 240);
  return status ? `HTTP ${status}${msg ? ` — ${msg}` : ''}` : msg || 'request failed';
}

/** Warn once per (role, provider) about a seat call failure — bounded noise. */
export function warnSeatFailure(role: string, p: ProviderConfig, err: any): void {
  noteSeatPlanQuota(role, p, err);
  logger.warn(`${role} seat: ${p.model} (${p.label}) failed — ${describeSeatError(err)}`);
}

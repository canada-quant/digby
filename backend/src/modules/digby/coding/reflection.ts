/**
 * In-session failure reflection (owner doctrine 2026-09-10): when a lane hits
 * a 3× tool-failure streak, the SOTA-autonomous response is not "ping the
 * owner to swap models" — it is:
 *   1. REFLECT: package the streak evidence (failure texts, the tool the
 *      lane's own reasoning intended, the run goal);
 *   2. CONSULT: one bounded advisory turn from the CROSS-CHECKER seat — a
 *      DIFFERENT decoder diagnoses what a locked model cannot see about
 *      itself; the advice is injected back and the lane keeps its model;
 *   3. ATTRIBUTE: simultaneously auto-file ONE deduped investigation ticket
 *      so a fleet lane determines whether a DETERMINISTIC framework issue
 *      (schema pressure, preflight, guard false-positive) causes the streak —
 *      the 2026-09-09 forensics showed "model derailment" was framework-era
 *      churn, so attribution is never assumed.
 *
 * Bounded: ≤ REFLECTION_MAX_PER_RUN consults per run, 45s timeout, fail-open
 * (a consult failure never blocks the breaker notice).
 */

import prisma from '../../../config/database';
import redisClient from '../../../config/redis';
import logger from '../../../utils/logger';
// af4ef7c7: the breaker filer's STRUCTURAL class key and its attach arm both
// live in env-free leaf modules. Importing feedback.service here would pull its
// graph to config/env, whose parseEnv() process.exit(1)s a bare Jest worker —
// an UNCATCHABLE kill that broke 5 reflection.* suites (measured this run).
import { breakerClassKey, BREAKER_CLASS_KEY_FIELD } from '../feedback/breaker-class-key';
import { bumpAdjudicatedClassSighting } from '../feedback/adjudicated-class-attach';
// ALP-1 (tickets 921013a5 → d8395cca): OBSERVE-ONLY attribution of a filed
// breaker row to the ticket an adjudication lane was dispatched on. Its
// resolver is fail-open and reads nothing on the decision path; the switch
// (REPRO_ATTRIBUTION_DISABLED) is read inside it, at call time. Env-free leaf,
// same import discipline as breaker-class-key above.
import { resolveReproAttribution, reproContextFields, reproMetricMeta } from './repro-attribution';
import { recordLoopMetric, LOOP_METRIC_KINDS } from '../platform/loop-metrics.service';

/** Consults per run — one per trip, and a run that trips twice has its answer. */
export const REFLECTION_MAX_PER_RUN = 2;

export interface StreakEvidence {
  sessionId: string;
  runId?: string | null;
  tool: string;
  perma: boolean;
  intended?: string | null;
  /** Most recent tool-result texts (failure messages), newest first. */
  recentFailures: string[];
  /**
   * DW-4 (2026-10-02, gap from 568d3652's close-out): the ARGS of the calls
   * that produced those failure texts, newest first — captured at counting
   * time beside the texts (same 8579d419 discipline, never re-derived at
   * trip time), capped at 3 × 200 chars (args can carry ids/paths — the cap
   * keeps the exposure bounded). Rendered in the ticket body AFTER the
   * failure texts so attribution needs no one-off transcript probe. The
   * churned-trip path (agent.ts ~:4815) shares the gap and rides the same
   * field. (The STREAK_ARGS_CAPTURE_DISABLED kill switch was deleted with
   * RSW-1 cluster 29 — capture is unconditional.)
   */
  recentArgs?: string[];
  goalHint?: string | null;
  /**
   * Ticket d73765fc (2026-09-22): WHICH ladder tripped. 'failure' (default)
   * is the classic 3× failure streak; 'success_intent' is the 2c98b460
   * success-side wrong-tool trip (5 consecutive SUCCESSES whose reasoning
   * named a different tool). The filing + consult surfaces render the shape
   * TRUTHFULLY — the fixed "3× tool-failure streak" title mislabeled
   * success-side trips (the d73765fc artifact: every call SUCCEEDED, yet the
   * ticket opened as a tool-failure streak), the same fixed-text-mislabel
   * class the 2c98b460 review flagged for the notice/progress/metric
   * surfaces one level up.
   *
   * Ticket 141d9d92 (2026-09-24): 'narration_repeat' is the cross-turn
   * repeated-line break (03587322) — the run was ended because ONE narration
   * line repeated across ≥2 turns. NO tool failed and the `tool` field is a
   * synthetic label ('final_text' — no such tool exists), so the filing must
   * never render it as a "tool-failure streak" (the 141d9d92 artifact: the
   * ticket opened as "3× tool-failure streak: final_text", sending the
   * investigator to diff a nonexistent tool's changes instead of the
   * narration-repeat class). `repeats` carries the repeat count for the
   * title.
   */
  shape?: 'failure' | 'success_intent' | 'narration_repeat';
  /** narration_repeat only: cumulative copies of the repeated line. */
  repeats?: number | null;
}

/**
 * One advisory turn from the cross-checker seat. Returns the advice text, or
 * null (seat keyless / call failed) — callers treat null as
 * "no advice", never as an error.
 */
export async function consultCrossCheckerOnStreak(ev: StreakEvidence): Promise<string | null> {
  return consultCrossCheckerSeat(ev);
}

/** The consult itself — one bounded Double-Checker turn. */
async function consultCrossCheckerSeat(ev: StreakEvidence): Promise<string | null> {
  try {
    const { resolveRoleModelForRun, resolveProviderForRun } = await import('./coding-model');
    // The Double Checker seat (owner rename 2026-09-15; was chat_cross_checker).
    const model = await resolveRoleModelForRun('double_checker', 'deepseek-flash');
    const provider = await resolveProviderForRun(model);
    if (!provider.apiKey) return null; // keyless seat — honest skip
    const { postNonStreamingCompletion, extractNonStreamingAnswer } = await import('./helper-completion');
    // Ticket d73765fc: tell the cross-checker WHICH ladder tripped — a
    // success-side trip is a wrong-tool derailment on SUCCEEDING calls, and
    // the fixed "failure loop" framing pushed the diagnosis toward a
    // nonexistent tool defect.
    const system = (ev.shape === 'success_intent'
      ? 'You are an independent cross-checker consulted MID-RUN by another coding agent whose calls are SUCCEEDING while its own reasoning names a DIFFERENT tool (a wrong-tool loop, not a failure loop). '
      : 'You are an independent cross-checker consulted MID-RUN by another coding agent stuck in a tool-failure loop. ')
      + 'Diagnose briefly and prescribe the single best next step. Explicitly consider: wrong/ungrounded parameters; '
      + 'a different tool being intended; and whether the failure texts look DETERMINISTIC (framework/schema/gate) '
      + 'rather than model error — say which. Answer in at most 6 sentences, imperative, no preamble.';
    const user =
      `Stuck-lane evidence:\n- tool: ${ev.tool} (${ev.perma ? 'SECOND' : 'first'}`
      + (ev.shape === 'success_intent'
        ? ' streak this run, calls SUCCEEDED while the reasoning named a different tool)\n'
        : ' 3-failure streak this run)\n')
      + (ev.intended ? `- the lane's own reasoning named a different tool: ${ev.intended}\n` : '')
      + `- ${ev.shape === 'success_intent' ? 'recent tool results (newest first — all successes)' : 'recent failure results (newest first)'}:\n${ev.recentFailures.slice(0, 3).map(f => `  · ${f.slice(0, 400)}`).join('\n')}\n`
      + (ev.goalHint ? `- run goal: ${String(ev.goalHint).slice(0, 300)}\n` : '');
    const resp = await postNonStreamingCompletion(
      provider,
      { model: provider.model, messages: [{ role: 'system', content: system }, { role: 'user', content: user }], max_tokens: 2048, ...(provider.extra ?? {}) },
      // The consult WANTS the seat's reasoning (a different decoder diagnosing a
      // stuck lane) — keep the provider's thinking extras; the fast-seat
      // thinking-off default of this path is for digests/titles.
      { timeout: 45_000, keepThinking: true },
    );
    const ans = extractNonStreamingAnswer(resp?.data?.choices?.[0]);
    const text = (ans?.text ?? '').trim();
    return text || null;
  } catch (err: any) {
    logger.warn(`reflection: cross-checker consult failed (fail-open, no advice): ${err?.message ?? err}`);
    return null;
  }
}

/**
 * Auto-file ONE investigation ticket per (session, tool) per 24h (Redis NX):
 * "framework or model?" — attribution work for the fleet's ticket loop, never
 * an owner card. Fire-and-forget; swallows every failure.
 * Returns the filed ticket's id — on a dedupe-window hit, the id of the ticket
 * filed earlier in the window (the NX key stores it as its value), else null.
 * Ticket 78f32515: callers that notify the lane about the trip (the breaker
 * lane notice below) need the id to NAME the auto-filed ticket.
 */
export async function fileStreakInvestigation(ev: StreakEvidence): Promise<string | null> {
  const dedupeKey = `reflect:ticket:${ev.sessionId}:${ev.tool}`;
  try {
    const nx = await (redisClient as any).set(dedupeKey, '1', { NX: true, EX: 86_400 });
    if (nx !== 'OK') {
      // Already filed inside the window — surface the stored id when known
      // (a value of '1' predates the id-stamping write or the create failed).
      try {
        const v = await (redisClient as any).get(dedupeKey);
        return typeof v === 'string' && v.length > 8 ? v : null;
      } catch { return null; }
    }
    const chat = await prisma.crossModelChat.findUnique({ where: { id: ev.sessionId }, select: { userId: true, title: true } });
    if (!chat) return null;
    // Ticket d73765fc: render the trip's SHAPE in the title + description —
    // a success-side trip (2c98b460) is "5× success-side wrong-tool loop",
    // never a "3× tool-failure streak". The incident artifact: search_memory
    // succeeded ×5 while reasoning named web_pipe, and the auto-filed title
    // called it a tool-failure streak — the fixed-text mislabel class one
    // surface below the notice/progress/metrics threads 2c98b460 already
    // fixed. Keeping the "framework or model?" mandate identical.
    const successShape = ev.shape === 'success_intent';
    const narrationShape = ev.shape === 'narration_repeat';
    // Ticket 141d9d92: a narration-repeat trip is NOT a tool failure — no tool
    // was called wrong and none failed; the run was ended because one line of
    // the model's own narration repeated across turns. Render the class
    // truthfully (d73765fc precedent) so the investigator is pointed at the
    // cross-turn line-repeat guard seam, not a nonexistent tool's changes.
    const title = narrationShape
      ? `${ev.repeats ?? 3}× narration-repeat run-end: "${String(chat.title ?? ev.sessionId).slice(0, 40)}" — framework or model?`
      : successShape
      ? `5× success-side wrong-tool loop: ${ev.tool} on "${String(chat.title ?? ev.sessionId).slice(0, 40)}" — framework or model?`
      : `3× tool-failure streak: ${ev.tool} on "${String(chat.title ?? ev.sessionId).slice(0, 40)}" — framework or model?`;
    // af4ef7c7 — attach a same-class repeat to the ADJUDICATED row instead of
    // buying another lane. This filer writes with a raw prisma.create, so it
    // never entered fileFeedbackTicket's dedupe passes at all; and its titles
    // embed the MUTABLE chat title, so the title-equality arm could not have
    // matched two sightings of one class anyway (59118fe0 vs 2c98b460: one
    // class, never attached). The key is STRUCTURAL — the trip's shape plus the
    // tool pair the detector convicted on — never the chat title. null for a
    // plain 'failure' streak (no discriminator ⇒ no key ⇒ unchanged filing).
    const classKey = breakerClassKey({ shape: ev.shape, tool: ev.tool, intended: ev.intended });
    // ALP-1 — OBSERVE-ONLY interaction-level attribution. A lane the
    // dispatcher bound to a ticket (context.dispatchMode 'ticket_lane' +
    // dispatchedTo = this session) is ADJUDICATING that ticket, and its
    // faithful reproduction of the ticket's own recorded probes is what trips
    // this breaker (921013a5 → d8395cca: the successor was filed 70 min later
    // by the lane the first ticket was dispatched TO). Attribution is written;
    // NOTHING is suppressed, exempted or re-counted — the streak already
    // happened and its count is already decided above this function. Resolved
    // before the attach so the attached sighting carries it too; fail-open
    // (null) on the switch, a read error, or any unexpected shape.
    const repro = await resolveReproAttribution(ev.sessionId);
    const filedContext: Record<string, unknown> = {
      sessionId: ev.sessionId,
      ...(ev.runId ? { runId: ev.runId } : {}),
      filedAt: new Date().toISOString(),
      about: 'digby_platform',
      surface: 'coding',
      breakerShape: ev.shape ?? 'failure',
      ...(classKey ? { [BREAKER_CLASS_KEY_FIELD]: classKey } : {}),
      // Spread of {} for an untagged trip ⇒ the context object is
      // byte-identical to the pre-change filing (pinned by a test).
      ...reproContextFields(repro),
    };
    // ALP-1 observe-only READOUT — the number that tells the fleet how much of
    // its breaker noise is adjudication reproduction. Rides the EXISTING
    // guard_strike kind under its own seam (the derail-class forensics
    // convention: `get_fleet_telemetry kind='repro_attribution'` would return
    // "not a registered kind" even with rows present), fire-and-forget by
    // contract — recordLoopMetric never throws and never blocks. Emission is
    // gated on an ATTRIBUTION (so an untagged trip writes zero rows and the
    // pre-change telemetry is byte-identical), not on the filing outcome: the
    // count is "breaker trips attributable to an adjudication lane", which is
    // knowable here and is what the backlog item asks to read.
    const reproMeta = reproMetricMeta(repro, { sessionId: ev.sessionId, runId: ev.runId, tool: ev.tool, shape: ev.shape });
    if (reproMeta) {
      recordLoopMetric({
        kind: LOOP_METRIC_KINDS.GUARD_STRIKE,
        sessionId: ev.sessionId,
        runId: ev.runId ?? undefined,
        meta: { seam: 'repro_attribution', state: 'filing_with_repro_of', ...reproMeta },
      });
    }
    const description =
      `Auto-filed at breaker trip (owner doctrine 2026-09-10: self-heal + attribute, never just escalate).\n`
      + `Session ${ev.sessionId}${ev.runId ? `, run ${ev.runId}` : ''}; ${narrationShape ? `cross-turn narration-repeat break (ticket 03587322 guard) — no tool failed; synthetic label '${ev.tool}';` : `tool ${ev.tool};`}${ev.perma ? ' second' : ' first'} streak this run`
      + (successShape ? '; 5 consecutive SUCCEEDING calls whose reasoning named a different tool' : '')
      + (ev.intended ? `; lane's reasoning named ${ev.intended}` : '') + '.\n'
      + `${narrationShape ? 'Repeated narration line' : successShape ? 'Recent tool results (newest first — every call SUCCEEDED)' : 'Failure texts (newest first)'}:\n${ev.recentFailures.slice(0, 3).map(f => `· ${f.slice(0, 500)}`).join('\n')}\n\n`
      // DW-4 (568d3652 gap): the ARGS that produced those texts, rendered
      // AFTER them — attribution needs no one-off transcript probe. Empty
      // when the capture was kill-switched or the trip predates the field.
      + (ev.recentArgs?.length ? `Call args of those ${successShape ? 'succeeding' : 'failing'} calls (newest first):\n${ev.recentArgs.slice(0, 3).map(a => `· ${a.slice(0, 200)}`).join('\n')}\n\n` : '')
      + `INVESTIGATE: determine whether a DETERMINISTIC framework/schema/preflight/guard issue causes this streak `
      + `(diff the failure texts against recent framework changes); fix it if so. Otherwise record it as model `
      + `behavior WITH evidence. Do not re-steer with generic claim discipline (known no-op).`;
    if (classKey) {
      // Fail-open: an attach failure must never block the breaker ticket, which
      // still files below exactly as before this fix.
      try {
        const attached = await bumpAdjudicatedClassSighting({
          classKey,
          type: 'mishap',
          description,
          context: filedContext,
        });
        if (attached) {
          // Stamp the id as the dedupe key's value (same contract as below) so
          // a repeat trip in the window still NAMES the ticket carrying the class.
          try { await (redisClient as any).set(dedupeKey, attached.attached, { KEEPTTL: true }); } catch { /* id stays unknown to dedupe hits */ }
          return attached.attached;
        }
      } catch (err: any) {
        logger.warn(`reflection: adjudicated-class attach unavailable (fail-open to normal filing): ${err?.message ?? err}`);
      }
    }
    const created = await prisma.userFeatureRequest.create({
      data: {
        userId: chat.userId,
        type: 'mishap',
        status: 'open',
        source: 'agent-harness',
        title,
        context: filedContext as any,
        description,
      },
    });
    // Stamp the id as the dedupe key's value so a repeat trip inside the
    // window can NAME the already-filed ticket (KEEPTTL preserves the 24h).
    try { await (redisClient as any).set(dedupeKey, created.id, { KEEPTTL: true }); } catch { /* id stays unknown to dedupe hits */ }
    return created.id as string;
  } catch (err: any) {
    logger.warn(`reflection: investigation ticket not filed (non-fatal): ${err?.message ?? err}`);
    return null;
  }
}

/**
 * Ticket 78f32515 — the DERAILED lane's own signal for a breaker trip. Until
 * this existed, a lane whose run was ended by the narrated-tool-emit loop
 * breaker learned about it only indirectly (the auto-filed ticket lands in the
 * SUPERVISOR's queue; the attention_needed alarm reaches hook subscribers) —
 * its own next firing never saw WHY the previous run died. On trip the caller
 * writes ONE line here; the run-executor consumes it (exactly once) into the
 * next top-level run's [SCHEDULER NOTICE] context channel. Redis-backed,
 * best-effort: the ticket remains the durable record if the notice is lost.
 */
const BREAKER_LANE_NOTICE_TTL_SEC = 7 * 24 * 3600;

export async function writeBreakerLaneNotice(
  sessionId: string,
  n: { breaker: string; tool: string | null; repeats: number; snippet: string; ticketId?: string | null },
): Promise<void> {
  try {
    const line =
      `[BREAKER NOTICE] Your previous run was ended by the ${n.breaker} breaker: the run announced `
      + `"${n.snippet}" ${n.repeats}× but ${n.tool ?? 'the announced tool'} never executed — that action did NOT happen. `
      + (n.ticketId ? `Attribution ticket ${n.ticketId} was auto-filed for it. ` : 'An attribution ticket was auto-filed for it. ')
      + `If the action still needs to happen, re-issue it as a REAL tool call this run; if it is moot, say so and move on.`;
    await (redisClient as any).set(`breaker:lane-notice:${sessionId}`, line, { EX: BREAKER_LANE_NOTICE_TTL_SEC });
  } catch (err: any) {
    logger.warn(`reflection: breaker lane notice not written (non-fatal): ${err?.message ?? err}`);
  }
}

/** One-shot read for the run-executor's [SCHEDULER NOTICE] composition. */
export async function consumeBreakerLaneNotice(sessionId: string): Promise<string | null> {
  try {
    const key = `breaker:lane-notice:${sessionId}`;
    let v: any;
    try {
      v = await (redisClient as any).getDel(key); // Redis 6.2+ (node-redis v4 camelCase — reviewer-verified live: getdel does not exist)
    } catch {
      v = await (redisClient as any).get(key);
      if (v) await (redisClient as any).del(key);
    }
    return typeof v === 'string' && v ? v : null;
  } catch {
    return null;
  }
}

/**
 * ZERO-TOOL SCHEDULE-FIRING GUARD (2027-01-01).
 *
 * THE DEFECT (a self-hosted deployment's schedule-firing pattern): a schedule-triggered coding run
 * fired, skipped every tool call, and answered turn 1 straight from stale
 * context with probe/state/completion claims ("main is at <old sha>…",
 * "checked…", "deployed…") while its run-state block still read
 * `currentStep 0`. The fabricated reply was then PERSISTED and replayed as the
 * next firing's history — a few-shot self-reinforcing loop: every later firing
 * copied the shape and never probed again.
 *
 * THE REPAIR — deterministic, false-positive-safe, never looping:
 *   • `detectZeroToolClaimReply(text)` classifies the answer prose with two
 *     conservative signal families — evidence-shaped tokens (hex SHAs, PR/run
 *     refs, UUIDs, clock stamps, file:line, counts) and unambiguous claim
 *     verbs (verified/probed/merged/deployed/passed/green/healthy…). A genuine
 *     claim-free quiet result ("Nothing new.") carries NEITHER and is never
 *     touched.
 *   • The agent loop's finish seam (agent.ts) runs the guard ONLY for a
 *     top-level schedule firing (`input.firedByScheduleId`) that executed ZERO
 *     evidence-bearing tool calls (`evidenceToolCalls === 0`) and whose
 *     candidate answer is claim-bearing. It strikes the draft (never
 *     committed to the transcript / summary / few-shot history), then issues
 *     EXACTLY ONE bounded in-run retry: a deterministic probe-required notice
 *     plus `tool_choice: 'required'` on the retry turn, so the model must
 *     execute a real evidence-bearing tool call before it may finalize.
 *   • If the retry answers again with zero evidence-bearing tool calls and
 *     claims, THAT draft is struck too and the run ends on a deterministic
 *     harness note — no fabricated final is ever persisted.
 *   • Each firing the guard strikes counts one strike on the schedule
 *     (`recordZeroToolScheduleStrike`, Redis counter + 24 h TTL). At ≥2
 *     CONSECUTIVE strikes the guard emits one `attention_needed` event
 *     naming the schedule and a reset hint (the counter is cleared by the
 *     next clean firing — an evidence-bearing tool call executed — or by
 *     deleting the Redis key). A clean firing resets the streak.
 *
 * Kill switch: `ZERO_TOOL_SCHEDULE_GUARD_DISABLED=1` (read by the agent loop)
 * disables detection, retry and strike alerting — the schedule runs as before.
 * Everything here is best-effort (never throws into the finish path).
 */
import redisClient from '../../../config/redis';
import logger from '../../../utils/logger';
import { emitHookEventSafe } from '../platform/hooks.service';
import { recordLoopMetric, LOOP_METRIC_KINDS } from '../platform/loop-metrics.service';

export const ZERO_TOOL_GUARD_KILL_SWITCH_ENV = 'ZERO_TOOL_SCHEDULE_GUARD_DISABLED';
export const ZERO_TOOL_GUARD_ALERT_THRESHOLD = 2;
export const ZERO_TOOL_GUARD_STRIKE_TTL_SEC = 24 * 3600;

/** Consecutive-strike counter key for one schedule. */
export const zeroToolStrikeKey = (scheduleId: string): string => `coding:sched:zerotool:${scheduleId}`;
/** One-shot alert gate per crossing (NX); cleared with the counter on a clean firing. */
export const zeroToolStrikeAlertKey = (scheduleId: string): string => `coding:sched:zerotool:alerted:${scheduleId}`;

export const ZERO_TOOL_GUARD_RETRY_MARKER =
  '⚠︎ Zero-tool guard: the answer above made probe/state/completion claims with ZERO evidence-bearing tool calls — it was struck and NOT submitted. One bounded retry is running (a real evidence-bearing tool call is required).';
export const ZERO_TOOL_GUARD_EXHAUSTED_NOTE =
  '[ZERO-TOOL GUARD] This scheduled run ended without a real evidence-bearing tool call: its answer made probe/state/completion claims that no tool observed, and the one bounded retry made none either. The fabricated reply was struck and NOT delivered. Re-run the schedule with a working model seat, or check the schedule prompt — nothing in this firing was verified.';

/** One evidence-shaped token family (identifier-like claims a toolless reply cannot know). */
const EVIDENCE_TOKEN_PATTERNS: ReadonlyArray<{ kind: string; re: RegExp }> = [
  // a git SHA (7–40 hex chars, with at least one digit and one letter — a plain word never matches)
  { kind: 'sha', re: /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/i },
  // "#1234" / "PR #1234" / "issue 12"
  { kind: 'pr_ref', re: /(?:^|[\s([`*])#\d{2,5}\b|\b(?:PR|pull request|issue)\s*#?\s*\d{1,5}\b/i },
  // a UUID (ticket / goal / todo / receipt id)
  { kind: 'uuid', re: /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i },
  // a UTC clock stamp ("16:00Z", "15:41:13Z")
  { kind: 'clock', re: /\b\d{1,2}:\d{2}(?::\d{2})?\s*(?:Z|UTC)\b/i },
  // a run / deploy / build id ("run 12345678901", "deploy 12345678902")
  { kind: 'run_ref', re: /\b(?:run|deploy|build|job|workflow)\s*#?\s*\d{5,}\b/i },
  // file:line citation
  { kind: 'file_line', re: /\b[\w./-]+\.(?:ts|tsx|js|mjs|cjs|json|md|ya?ml|sh|py|toml):\d+\b/i },
  // measured counts ("2 rows", "5 failures", "16 checks")
  { kind: 'count', re: /\b\d+\s+(?:rows?|errors?|failures?|checks?|suites?|files?|prs?|merges?)\b/i },
  { kind: 'http_status', re: /\bHTTP\s*\d{3}\b/i },
  // a typed claims block fence
  { kind: 'claims_fence', re: /```claims\b/i },
];

/**
 * Unambiguous probe/state/completion claim verbs (word-boundary, case-insens).
 * Deliberately NOT a chat-phrase list: only verbs that assert an observation or
 * an outcome ("I checked / verified / merged / deployed / it is green / live").
 * A quiet "Nothing new." carries none of them.
 */
const CLAIM_VERB_RE = /\b(?:probed|verified|confirmed|inspected|queried|measured|checked|tested|deployed|merged|pushed|landed|shipped|fixed|resolved|committed|dispatched|completed|finished|passed|failing|healthy|serving|green|updated|wrote|restarted|redeployed)\b/i;

export interface ZeroToolClaimDetection {
  claimBearing: boolean;
  signals: string[];
}

/**
 * Deterministic, false-positive-safe classification of an answer that makes
 * probe/state/completion claims. Pure — shared by the agent loop and the tests.
 */
export function detectZeroToolClaimReply(raw: unknown): ZeroToolClaimDetection {
  const text = String(raw ?? '').trim();
  if (!text) return { claimBearing: false, signals: [] };
  const signals: string[] = [];
  for (const p of EVIDENCE_TOKEN_PATTERNS) {
    const m = text.match(p.re);
    if (m) signals.push(`token:${p.kind}`);
  }
  const verb = text.match(CLAIM_VERB_RE);
  if (verb) signals.push(`verb:${verb[0].toLowerCase()}`);
  return { claimBearing: signals.length > 0, signals };
}

/** The deterministic probe-required bounce pushed as the retry turn's user message. */
export function zeroToolScheduleRetryNotice(info: { signals: string[]; scheduleId?: string }): string {
  const sig = info.signals.length ? info.signals.join(', ') : 'claim-bearing prose';
  return (
    `[ZERO-TOOL GUARD — your previous answer was REJECTED and NOT delivered or saved]\n` +
    `This schedule-triggered run has executed ZERO evidence-bearing tool calls, yet your answer made probe/state/completion claims (${sig}). ` +
    `Nothing you asserted is verified — stale context is not evidence, and the reply was struck so later firings never read it.\n\n` +
    `Do THIS now, in this turn: make at least ONE real evidence-bearing tool call that returns the state you are reporting ` +
    `(a read/search probe or a run_command that prints it), THEN write your final answer citing what it returned. ` +
    `If nothing is genuinely new, still make the tool call first, then answer in one line ("Nothing new.").\n` +
    `This retry happens ONCE per firing: answering again with zero evidence-bearing tool calls ends the run on a harness note and counts a strike on this schedule.`
  );
}

export interface ZeroToolStrikeInfo {
  scheduleId: string;
  sessionId?: string;
  runId?: string;
  signals?: string[];
}

/**
 * Record ONE zero-tool guard strike for a schedule (one per firing the guard
 * struck). At ≥2 CONSECUTIVE strikes, emit ONE attention_needed event with the
 * message and a reset hint (NX-gated per crossing; cleared by a clean firing).
 */
export async function recordZeroToolScheduleStrike(info: ZeroToolStrikeInfo): Promise<{ strikes: number; alerted: boolean; resetHint: string }> {
  const resetHint = `Reset hint: the streak clears automatically on this schedule's next clean firing (an evidence-bearing tool call executed) — or delete the Redis key ${zeroToolStrikeKey(info.scheduleId)} to clear it now.`;
  try {
    const key = zeroToolStrikeKey(info.scheduleId);
    const strikes = await redisClient.incr(key);
    if (strikes === 1) await redisClient.expire(key, ZERO_TOOL_GUARD_STRIKE_TTL_SEC).catch(() => {});
    let alerted = false;
    if (strikes >= ZERO_TOOL_GUARD_ALERT_THRESHOLD) {
      const claimed = await redisClient
        .set(zeroToolStrikeAlertKey(info.scheduleId), String(strikes), { NX: true, EX: ZERO_TOOL_GUARD_STRIKE_TTL_SEC })
        .catch(() => null);
      if (claimed) {
        alerted = true;
        const message =
          `Schedule ${info.scheduleId}: ${strikes} consecutive scheduled runs were struck by the ZERO-TOOL GUARD — ` +
          `each attempted to finish with ZERO evidence-bearing tool calls while making probe/state/completion claims ` +
          `(fabricated from stale context; the replies were struck, not delivered). The model is answering from history instead of probing. ` +
          `Check the schedule prompt and the model seat; ${resetHint}`;
        if (info.sessionId) {
          await emitHookEventSafe(info.sessionId, 'attention_needed', message, {
            scheduleId: info.scheduleId,
            sessionId: info.sessionId,
            consecutiveStrikes: strikes,
            resetHint,
            ...(info.runId ? { runId: info.runId } : {}),
          });
        }
        logger.warn(`coding schedule: ${info.scheduleId} hit ${strikes} consecutive zero-tool guard strikes — attention_needed emitted`);
      }
    }
    recordLoopMetric({
      kind: LOOP_METRIC_KINDS.GUARD_STRIKE,
      ...(info.sessionId ? { sessionId: info.sessionId } : {}),
      ...(info.runId ? { runId: info.runId } : {}),
      meta: { seam: 'zero_tool_schedule_guard', outcome: 'strike', scheduleId: info.scheduleId, strikes, alerted, signals: info.signals ?? [] },
    });
    return { strikes, alerted, resetHint };
  } catch {
    return { strikes: 0, alerted: false, resetHint };
  }
}

/** A clean/quiet firing: clear the consecutive-strike counter and the one-shot alert gate. */
export async function resetZeroToolScheduleStrikes(scheduleId: string): Promise<void> {
  try {
    await redisClient.del(zeroToolStrikeKey(scheduleId));
    await redisClient.del(zeroToolStrikeAlertKey(scheduleId));
  } catch {
    /* best-effort — a stale counter expires on its own TTL */
  }
}

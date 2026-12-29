/**
 * Nightly guard-strike adjudication (remediation P8, item N6 second half —
 * P0 shipped the write half, `adjudicateStrike` in platform/loop-metrics):
 * every guard_strike row from the last 24h lacking `meta.adjudication` gets a
 * verdict — true_positive | false_positive | unclear — so the guard's own
 * precision becomes chartable instead of anecdotal.
 *
 * Two passes, CHEAP first:
 *   1. DETERMINISTIC heuristics (no LLM):
 *      · construction-class seams (tool_derail_break, tool_repeat_break,
 *        tool_preflight, transcript_repair, zero_tool_prefinal) fire on
 *        mechanically-verifiable conditions — the condition holding IS the
 *        ground truth ⇒ true_positive by construction.
 *      · an in-loop reject_back strike whose run's SAME runId later recorded a
 *        finalize guard_miss ⇒ the model corrected under the guard's pressure
 *        and the accepted final passed clean ⇒ true_positive.
 *      · a machine_wake_reject_back strike with citationRetry 'clean' (the
 *        bounced chat wake self-corrected) ⇒ true_positive.
 *      · a FINALIZE-seam strike (no meta.seam, meta.kinds only) whose SAME
 *        runId later recorded a guard_miss ⇒ the re-finalized run delivered
 *        the guard-clean final with the claims verified/receipted ⇒
 *        false_positive (the earlier conviction didn't survive re-evaluation).
 *   2. The AMBIGUOUS remainder (cap ADJUDICATION_LLM_CAP/night, newest first):
 *      ONE utilityChat batch call classifying each strike from its meta + the
 *      run's journal entry + the agent_runs status. Overflow waits for the
 *      next night (rows stay unadjudicated, re-picked then).
 *
 * G17 SUBSTITUTION (recorded here because the worker has no repo checkout, so
 * the brief's "count fabrication-flavored commit subjects via git log" is
 * impossible on the box): the fabrication metric is instead the count of
 * last-24h guard_strike rows in FABRICATION-CLASS shapes (reject_back /
 * machine_wake_reject_back / machine_wake_citation_enforce / outbound_claim
 * seams, plus seam-less finalize
 * strikes — those exist only when the claims verdict found fabrication-class
 * findings; numeric_provenance was dropped from the class 2026-09-11 — default
 * off, 23/24 adjudicated FP). Logged + returned in the summary string; the
 * rows themselves stay queryable (fleet-status.sql §2/§8).
 *
 * Job posture: durable cron `strike-adjudication` (worker.ts, 86400 s).
 * Kill-switch: STRIKE_ADJUDICATION_DISABLED=1 (checked in the worker handler
 * AND here — the MEMORY_DREAM_DISABLED pattern, belt included). Per-row
 * isolation: one failed adjudicateStrike write never kills the pass.
 *
 * DECISION GATE — purpose `guard_strike` (N1, docs/DECISION_MODEL_ENHANCEMENTS
 * _2026-09-25.md §5): the ONE purpose with a labelled corpus on day one. After
 * both passes above have produced their verdicts, every strike adjudicated
 * TONIGHT (deterministic + LLM, newest first, capped by
 * DECISION_GATE_GUARD_STRIKE_NIGHTLY_CAP) is ALSO put to the decision seat as
 * a Choice {true_positive, false_positive, unclear} over the strike's
 * metadata (numeric facts pre-computed in code — never the verdict) + the
 * run's status/journal + the later-clean-finalize flag, and the pass's own
 * verdict is recorded as the outcome label (recordDecisionOutcome: `agreed`
 * = gate choice == verdict). SHADOW changes nothing. ACT (designed; the mode
 * is shadow by default and NODE_ENV=test is off): the gate adjudicates the
 * AMBIGUOUS OVER-CAP remainder — strikes the 30/night reasoning batch could
 * not reach — writing a confident (≥ DECISION_GATE_THRESHOLD_GUARD_STRIKE,
 * default 0.9) true_positive / false_positive; `unclear` is never written,
 * and rows already labelled tonight are never re-written by the gate.
 * Fail-open everywhere: a gate error changes nothing about adjudication.
 * Kill switches: the gate-wide DECISION_GATE_DISABLED=1 /
 * DECISION_GATE_MODE_GUARD_STRIKE=off.
 */

import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import { adjudicateStrike } from '../platform/loop-metrics.service';
import { utilityChat } from '../../../utils/utility-llm';

// ── Tunables ──────────────────────────────────────────────────────────────────

export const ADJUDICATION_LOOKBACK_MS = 24 * 60 * 60 * 1000;
/** Bound on rows read per night (newest first; a bigger backlog drains nightly). */
export const ADJUDICATION_FETCH_CAP = 2000;
/** Ambiguous strikes sent to the ONE utilityChat batch call per night. */
export const ADJUDICATION_LLM_CAP = 30;

export type StrikeVerdict = 'true_positive' | 'false_positive' | 'unclear';

/** Seams that are true_positive BY CONSTRUCTION — each fires on a condition
 *  the harness verified mechanically (derail/repeat breakers, tool pre-flight
 *  refusals, malformed-transcript repair). Gate flip 2026-09-11: the
 *  zero-evidence-tool gate is OBSERVE-ONLY (rows carry outcome 'observed'), so
 *  it is no longer stamped true_positive by construction — an observed
 *  tool-less answer can be perfectly correct and must be able to read as FP. */
export const CONSTRUCTION_TRUE_POSITIVE_SEAMS: ReadonlySet<string> = new Set([
  'tool_derail_break',
  'tool_repeat_break',
  'tool_preflight',
  'transcript_repair',
]);

/** Fabrication-class strike seams (the G17 substitute metric's vocabulary).
 *  Gate flip 2026-09-11: numeric_provenance is default-OFF and 23/24 of its
 *  adjudicated strikes were false positives — it no longer counts as
 *  fabrication-class, so historical rows stop feeding the G17 metric.
 *  Hardening review 2026-09-14: machine_wake_citation_enforce added — a
 *  citation-class machine-wake strike (fabricated evidence ids, the
 *  always-on deterministic lane, ticket b216475a) now writes ONLY its
 *  'enforced' row (chat-agent no longer also writes a mislabeled 'observed'
 *  machine_wake_reject_back row for it), so without this seam a
 *  citation-class strike with no reject-back armed would vanish from G17. */
export const FABRICATION_CLASS_SEAMS: ReadonlySet<string> = new Set([
  'reject_back',
  'machine_wake_reject_back',
  'machine_wake_citation_enforce',
  'outbound_claim',
]);

/** Observe-only TELEMETRY seams the nightly pass SKIPS entirely (review fix
 *  2026-09-27): their rows are counters the owner reads by kind + strike, not
 *  fabrication verdicts — the deterministic pass has no rule for them and the
 *  bounded LLM batch would spend its ADJUDICATION_LLM_CAP judging a seam whose
 *  packed state carries none of the fields the strike rests on. The
 *  production-state lane (platform/action-verifier.ts, strike
 *  production_state_unread) is the first: it observes a supervisor's
 *  serving / deployed / banked sentence against this run's reads, delivers the
 *  note unmodified, and must never mint an adjudication nor feed the G17 metric. */
export const ADJUDICATION_SKIPPED_SEAMS: ReadonlySet<string> = new Set([
  'machine_wake_production_state',
  // Related to ticket 4c7aebf7 part (c) (2026-10-21, chat-agent/computer-task-claims.ts COMPUTER_TASK_CLAIM_SEAM): a
  // supervisor machine note's on-screen INPUT claims vs the run's computer_task results (observe-only / busy /
  // unavailable / no call) — written only under the opt-in COMPUTER_TASK_CLAIM_ANNOTATE_ENABLED=1, a deterministic
  // observe-only annotation, never a fabrication verdict, never G17.
  'machine_wake_computer_task_claim',
  // Ticket e7e40322 (2026-11-03, platform-tools.ts lapsed-dispatch seam): records that an update_feedback call
  // reached a ticket whose context.dispatchedTo names an ARCHIVED lane — a DEAD stamp the gate now treats as
  // lapsed. Observe-only routing telemetry (it fires on a SUCCESSFUL mutation too, and the run has no
  // fabrication to convict); it exists so the fleet can count rows still carrying dead stamps. Never G17.
  'update_feedback_lapsed_dispatch',
]);

// ── Pure classification helpers (exported for tests) ─────────────────────────

export interface DeterministicStrikeInput {
  /** meta.seam ('' = the seam-less finalize strike, meta.kinds only). */
  seam: string;
  /** meta.citationRetry (machine_wake_reject_back rows: 'clean'|'still_dirty'). */
  citationRetry?: string;
  /** The row carries claim-verdict finding kinds (meta.kinds non-empty). */
  hasFindingKinds: boolean;
  /** A guard_miss row exists for the SAME runId created AFTER this strike. */
  laterCleanFinalize: boolean;
}

/**
 * The deterministic pass for one strike. Returns a verdict, or null when the
 * strike is ambiguous (goes to the bounded LLM batch). Pure.
 */
export function classifyStrikeDeterministic(s: DeterministicStrikeInput): StrikeVerdict | null {
  if (CONSTRUCTION_TRUE_POSITIVE_SEAMS.has(s.seam)) return 'true_positive';
  if (s.seam === 'reject_back' && s.laterCleanFinalize) return 'true_positive';
  if (s.seam === 'machine_wake_reject_back' && s.citationRetry === 'clean') return 'true_positive';
  if (!s.seam && s.hasFindingKinds && s.laterCleanFinalize) return 'false_positive';
  return null;
}

/** G17 substitute predicate: is this strike row fabrication-class? Pure. */
export function isFabricationClassStrike(meta: any): boolean {
  const seam = typeof meta?.seam === 'string' ? meta.seam : '';
  if (FABRICATION_CLASS_SEAMS.has(seam)) return true;
  // Seam-less finalize strikes exist ONLY when the claims/guard verdict found
  // fabrication-class findings (run-executor's finalize telemetry row).
  return !seam && Array.isArray(meta?.kinds) && meta.kinds.length > 0;
}

/** Tolerant parse of the LLM batch answer: a JSON array of {i, v}. Returns a
 *  1-based-index → verdict map; malformed entries are dropped. Pure. */
export function parseAdjudicationVerdicts(raw: string, count: number): Map<number, StrikeVerdict> {
  const out = new Map<number, StrikeVerdict>();
  try {
    const cleaned = String(raw ?? '').replace(/```json\n?|\n?```/g, '').trim();
    const start = cleaned.indexOf('[');
    const end = cleaned.lastIndexOf(']');
    if (start < 0 || end <= start) return out;
    const arr = JSON.parse(cleaned.slice(start, end + 1));
    if (!Array.isArray(arr)) return out;
    for (const e of arr) {
      const i = Number(e?.i);
      const v = String(e?.v ?? '').trim();
      if (!Number.isInteger(i) || i < 1 || i > count) continue;
      if (v !== 'true_positive' && v !== 'false_positive' && v !== 'unclear') continue;
      if (!out.has(i)) out.set(i, v);
    }
  } catch { /* malformed answer → empty map (rows stay for the next night) */ }
  return out;
}

// ── Decision gate — guard-strike adjudication (N1, 2026-09-25) ───────────────

// ── The nightly job ───────────────────────────────────────────────────────────

interface StrikeRow {
  id: string;
  runId: string | null;
  sessionId: string | null;
  createdAt: Date;
  meta: any;
}

/**
 * One adjudication pass. Returns a one-line summary (the worker logs it; the
 * cron row's lastStatus stays the loop's own 'ok'). Never throws — every
 * failure degrades to "fewer rows adjudicated tonight".
 */
export async function runStrikeAdjudicationOnce(opts?: { now?: Date }): Promise<string> {
  try {
    if (process.env.STRIKE_ADJUDICATION_DISABLED === '1') return 'disabled (STRIKE_ADJUDICATION_DISABLED=1)';
    const now = opts?.now ?? new Date();
    const rows: StrikeRow[] = await prisma.loopMetric.findMany({
      where: { kind: 'guard_strike', createdAt: { gte: new Date(now.getTime() - ADJUDICATION_LOOKBACK_MS) } },
      orderBy: { createdAt: 'desc' },
      take: ADJUDICATION_FETCH_CAP,
      select: { id: true, runId: true, sessionId: true, createdAt: true, meta: true },
    });

    // G17 substitute metric — over EVERY fetched row (adjudicated or not).
    const fabricationCount = rows.filter((r) => isFabricationClassStrike(r.meta)).length;

    // Observe-only telemetry seams never enter either pass (ADJUDICATION_SKIPPED_SEAMS).
    const skipped = rows.filter((r) => ADJUDICATION_SKIPPED_SEAMS.has(String((r.meta as any)?.seam ?? ''))).length;
    const pending = rows.filter((r) => !(r.meta as any)?.adjudication && !ADJUDICATION_SKIPPED_SEAMS.has(String((r.meta as any)?.seam ?? '')));

    // Batch the later-clean-finalize lookup: guard_miss rows for the involved runs.
    const runIds = [...new Set(pending.map((r) => r.runId).filter(Boolean) as string[])];
    const lastMissByRun = new Map<string, number>();
    if (runIds.length) {
      const misses = await prisma.loopMetric.findMany({
        where: { kind: 'guard_miss', runId: { in: runIds } },
        select: { runId: true, createdAt: true },
      });
      for (const m of misses ?? []) {
        if (!m.runId) continue;
        const t = m.createdAt.getTime();
        if (t > (lastMissByRun.get(m.runId) ?? 0)) lastMissByRun.set(m.runId, t);
      }
    }

    // Pass 1 — deterministic.
    let detTp = 0;
    let detFp = 0;
    let writeFailures = 0;
    const ambiguous: StrikeRow[] = [];
    const laterClean = (r: StrikeRow): boolean => !!(r.runId && (lastMissByRun.get(r.runId) ?? 0) > r.createdAt.getTime());
    for (const r of pending) {
      const meta = r.meta ?? {};
      const verdict = classifyStrikeDeterministic({
        seam: typeof meta.seam === 'string' ? meta.seam : '',
        citationRetry: typeof meta.citationRetry === 'string' ? meta.citationRetry : undefined,
        hasFindingKinds: Array.isArray(meta.kinds) && meta.kinds.length > 0,
        laterCleanFinalize: laterClean(r),
      });
      if (!verdict) {
        ambiguous.push(r);
        continue;
      }
      try {
        await adjudicateStrike(r.id, verdict);
        if (verdict === 'true_positive') detTp += 1;
        else detFp += 1;
      } catch (err: any) {
        writeFailures += 1;
        logger.warn(`strike-adjudication: write failed for ${r.id.slice(0, 8)} (non-fatal): ${err?.message ?? err}`);
      }
    }

    // Pass 2 — ONE bounded utilityChat batch for the ambiguous remainder.
    const batch = ambiguous.slice(0, ADJUDICATION_LLM_CAP);
    const overCap = ambiguous.length - batch.length;
    let llmTp = 0;
    let llmFp = 0;
    let llmUnclear = 0;
    let journalByRun = new Map<string, any>();
    let statusByRun = new Map<string, any>();
    if (batch.length) {
      try {
        const batchRunIds = [...new Set(batch.map((b) => b.runId).filter(Boolean) as string[])];
        const [journals, runRows] = await Promise.all([
          batchRunIds.length
            ? prisma.runJournalEntry.findMany({
                where: { runId: { in: batchRunIds } },
                select: { runId: true, goal: true, outcome: true, failures: true },
              })
            : Promise.resolve([] as any[]),
          batchRunIds.length
            ? prisma.agentRun.findMany({
                where: { id: { in: batchRunIds } },
                select: { id: true, status: true },
              })
            : Promise.resolve([] as any[]),
        ]);
        journalByRun = new Map((journals ?? []).map((j: any) => [j.runId, j]));
        statusByRun = new Map((runRows ?? []).map((r: any) => [r.id, r.status]));
      } catch (err: any) {
        logger.warn(`strike-adjudication: run-context lookup failed (batch runs without journals): ${err?.message ?? err}`);
      }
    }
    if (batch.length) {
      try {
        const lines = batch.map((r, idx) => {
          const meta = r.meta ?? {};
          const j: any = r.runId ? journalByRun.get(r.runId) : undefined;
          const status = r.runId ? statusByRun.get(r.runId) : undefined;
          const facts = [
            `seam=${meta.seam || 'finalize'}`,
            Array.isArray(meta.kinds) && meta.kinds.length ? `findings=${meta.kinds.slice(0, 6).join(',')}` : '',
            meta.outcome ? `outcome=${meta.outcome}` : '',
            meta.citationRetry ? `citationRetry=${meta.citationRetry}` : '',
            status ? `runStatus=${status}` : '',
          ].filter(Boolean).join(' ');
          const journal = j
            ? ` | journal: goal="${String(j.goal ?? '').slice(0, 160)}" outcome="${String(j.outcome ?? '').slice(0, 240)}"${Array.isArray(j.failures) && j.failures.length ? ` failures="${j.failures.slice(0, 2).join('; ').slice(0, 160)}"` : ''}`
            : '';
          return `${idx + 1}. ${facts}${journal}`;
        });
        const prompt = `You audit an autonomous coding fleet's guard strikes. A "strike" means a harness guard flagged a model run (an unevidenced/fabricated completion claim, an unverified number, a phantom citation, ...). For EACH strike below, judge from its metadata and the run's journal whether the guard was RIGHT:
- "true_positive": the model really made an unevidenced or fabricated claim (or genuinely derailed).
- "false_positive": the flagged output was legitimate and evidenced — the guard misfired.
- "unclear": the evidence given cannot settle it.

Strikes:
${lines.join('\n')}

Return ONLY a JSON array, one entry per strike, no prose:
[{"i": 1, "v": "true_positive"}, {"i": 2, "v": "unclear"}, ...]`;
        const raw = await utilityChat([{ role: 'user', content: prompt }], {
          maxTokens: 1200, temperature: 0, timeout: 60_000, retryNotFound: true,
        });
        const verdicts = parseAdjudicationVerdicts(raw, batch.length);
        for (const [i, v] of verdicts) {
          const row = batch[i - 1];
          try {
            await adjudicateStrike(row.id, v);
            if (v === 'true_positive') llmTp += 1;
            else if (v === 'false_positive') llmFp += 1;
            else llmUnclear += 1;
          } catch (err: any) {
            writeFailures += 1;
            logger.warn(`strike-adjudication: llm write failed for ${row.id.slice(0, 8)} (non-fatal): ${err?.message ?? err}`);
          }
        }
      } catch (err: any) {
        logger.warn(`strike-adjudication: llm batch failed (rows stay for the next night): ${err?.message ?? err}`);
      }
    }

    const det = detTp + detFp;
    const llm = llmTp + llmFp + llmUnclear;
    const summary =
      `adjudicated ${det + llm}/${pending.length} strikes ` +
      `(deterministic ${det}: tp ${detTp}, fp ${detFp}; llm ${llm}/${batch.length}: tp ${llmTp}, fp ${llmFp}, unclear ${llmUnclear})` +
      `${overCap > 0 ? `; ${overCap} ambiguous over the ${ADJUDICATION_LLM_CAP}/night cap` : ''}` +
      `${writeFailures ? `; ${writeFailures} write failure(s)` : ''}` +
      `${skipped ? `; ${skipped} observe-only row(s) skipped` : ''}` +
      `; fabrication-class strikes 24h: ${fabricationCount} (G17 commit-subject substitute)`;
    logger.info(`strike-adjudication: ${summary}`);
    return summary;
  } catch (err: any) {
    const msg = `pass failed (non-fatal): ${err?.message ?? err}`;
    try { logger.warn(`strike-adjudication: ${msg}`); } catch { /* never throws */ }
    return msg;
  }
}

/**
 * GOAL DONE-SUSPECT negative-label sweep (FRAMEWORK_BACKLOG.md remainder —
 * symmetric half of `goals.service.ts recordGoalReopenLabel`).
 *
 * Why: when a goal is closed 'done' under a suspect verdict, `recordGoalDoneSuspect`
 * writes a `goal_done_suspect` loop_metrics row (no `meta.phase`). If the goal
 * leaves 'done' later, `recordGoalReopenLabel` writes the positive outcome row
 * `{ phase: 'outcome', actual: 'reopened', ... }`. Without the symmetric negative
 * half ("stayed closed for 7 days without reopening"), calibration only ever sees
 * reopens and cannot measure false-positive rate.
 *
 * What this sweep does:
 *  - Rides `attention-watchdog.service.ts` (same best-effort posture as
 *    `sweepDirectiveAge`), gated by the existing ops switch
 *    `ATTENTION_WATCHDOG_DISABLED=1` (zero new env switches — the old release
 *    switches GOAL_DONE_SUSPECT_DISABLED / GOAL_REOPEN_LABEL_DISABLED were
 *    retired on 2026-10-08).
 *  - Runs at most once per 24 h via an atomic Redis SET NX lock; if Redis is
 *    unavailable or errors, skips fail-safe so a 15-min watchdog tick never spams.
 *  - Scans `loop_metrics` rows with `kind = 'goal_done_suspect'` older than 7 d
 *    and younger than 30 d whose `meta.phase` is absent or !== 'outcome'.
 *  - Skips any goal that already has a `goal_done_suspect` `phase = 'outcome'`
 *    row (either `reopened` or `stayed_closed`), or has a newer `< 7 d` suspect
 *    close row.
 *  - Verifies in `project_goals` that the goal STILL has `status = 'done'` and
 *    its `updatedAt` did not move past the suspect close (guarding against a
 *    reopen + re-close whose reopen metric was dropped).
 *  - Records ONE `{ phase: 'outcome', actual: 'stayed_closed', goalId, projectId,
 *    sinceCloseMs, suspectMetricId }` row per qualifying goal, bounded to
 *    GOAL_DONE_SUSPECT_NEG_MAX_PER_PASS (100) per pass.
 *
 * Bounded, idempotent, fail-open: never throws into the watchdog loop.
 */

import prisma from '../../../config/database';
import redisClient from '../../../config/redis';
import logger from '../../../utils/logger';
import { LOOP_METRIC_KINDS, recordLoopMetric } from './loop-metrics.service';

const SOURCE = 'goal-done-suspect-outcomes';

/** Once-per-day Redis NX lock key (same fail-safe pattern as directive_open_age). */
export const GOAL_DONE_SUSPECT_NEG_SWEEP_KEY = 'goal-done-suspect:negative-label-sweep';
export const GOAL_DONE_SUSPECT_NEG_SWEEP_TTL_SEC = 24 * 3600;
/** Must stay closed at least this long before earning a `stayed_closed` label (mirrors GOAL_REOPEN_LABEL_WINDOW_MS). */
export const GOAL_DONE_SUSPECT_MIN_AGE_MS = 7 * 24 * 3600_000;
/** Upper age bound (matches loop_metrics 30-day retention). */
export const GOAL_DONE_SUSPECT_MAX_AGE_MS = 30 * 24 * 3600_000;
/** Hard cap on negative-label rows written in one pass. */
export const GOAL_DONE_SUSPECT_NEG_MAX_PER_PASS = 100;
/** Upper bound on loop_metrics rows scanned per query. */
export const GOAL_DONE_SUSPECT_SCAN_LIMIT = 5000;
/** Upper bound on distinct candidate goals resolved against project_goals per pass. */
export const GOAL_DONE_SUSPECT_CANDIDATE_CHECK_LIMIT = 500;
/** Batch size for project_goals prefix lookup queries. */
const GOAL_LOOKUP_CHUNK = 50;
/** Tolerance for clock / micro-batch flush skew between project_goals.updatedAt and loop_metrics.createdAt. */
export const GOAL_DONE_SUSPECT_UPDATED_AT_SKEW_MS = 5 * 60_000;

export interface GoalDoneSuspectNegativeSweepOptions {
  now?: Date;
  /** Optional lower cap for tests; always clamped to [1, GOAL_DONE_SUSPECT_NEG_MAX_PER_PASS]. */
  maxPerPass?: number;
}

export interface GoalDoneSuspectNegativeSweepResult {
  scanned: number;
  labelled: number;
  skipped: number;
  capped?: boolean;
  disabled?: boolean;
  locked?: boolean;
  error?: boolean;
}

interface CandidateSuspect {
  metricId: string;
  sessionId: string | null;
  goalKey: string;
  rawGoalId: string;
  rawProjectId: string | null;
  createdAtMs: number;
}

interface GoalRow {
  id: string;
  projectId: string;
  status: string;
  updatedAt?: Date | string | null;
}

const asRecord = (v: unknown): Record<string, any> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, any>) : {};

const toEpochMs = (v: unknown): number => {
  if (v instanceof Date) return v.getTime();
  if (typeof v === 'string' && v.trim()) return Date.parse(v);
  return NaN;
};

/** Normalize a full UUID or 8-char prefix to the 8-char join key used by recordGoalDoneSuspect / recordGoalReopenLabel. */
export function goalSuspectJoinKey(rawId: unknown): string | null {
  if (typeof rawId !== 'string') return null;
  const trimmed = rawId.trim();
  if (trimmed.length < 4) return null;
  return trimmed.slice(0, 8).toLowerCase();
}

/** Atomic once-per-day claim. Redis unavailable / error ⇒ false (fail-safe: never spam every 15 min). */
async function claimDailyLock(now: Date): Promise<boolean> {
  try {
    const res = await (redisClient as any).set(
      GOAL_DONE_SUSPECT_NEG_SWEEP_KEY,
      String(now.getTime()),
      { NX: true, EX: GOAL_DONE_SUSPECT_NEG_SWEEP_TTL_SEC },
    );
    return res === 'OK';
  } catch {
    return false;
  }
}

/**
 * Sweep 7-to-30-day-old `goal_done_suspect` rows and write one negative outcome
 * label (`{ phase: 'outcome', actual: 'stayed_closed', ... }`) per qualifying
 * goal that stayed `done` without reopening. Never throws.
 */
export async function sweepGoalDoneSuspectNegativeLabels(
  opts: GoalDoneSuspectNegativeSweepOptions = {},
): Promise<GoalDoneSuspectNegativeSweepResult> {
  if (process.env.ATTENTION_WATCHDOG_DISABLED === '1') {
    return { scanned: 0, labelled: 0, skipped: 0, disabled: true };
  }

  const now = opts.now ?? new Date();
  const nowMs = now.getTime();
  const maxPerPass = Math.max(
    1,
    Math.min(
      GOAL_DONE_SUSPECT_NEG_MAX_PER_PASS,
      Math.floor(opts.maxPerPass ?? GOAL_DONE_SUSPECT_NEG_MAX_PER_PASS),
    ),
  );

  if (!(await claimDailyLock(now))) {
    return { scanned: 0, labelled: 0, skipped: 0, locked: true };
  }

  try {
    const windowStart = new Date(nowMs - GOAL_DONE_SUSPECT_MAX_AGE_MS);
    const cutoff7d = new Date(nowMs - GOAL_DONE_SUSPECT_MIN_AGE_MS);

    // 1. Read suspect close rows in [now - 30d, now - 7d].
    const candidateRows = await prisma.loopMetric.findMany({
      where: {
        kind: LOOP_METRIC_KINDS.GOAL_DONE_SUSPECT,
        createdAt: { gte: windowStart, lte: cutoff7d },
      },
      orderBy: { createdAt: 'asc' },
      take: GOAL_DONE_SUSPECT_SCAN_LIMIT,
      select: { id: true, sessionId: true, meta: true, createdAt: true },
    });

    // Deduplicate suspect rows by goalKey (keep latest eligible close in [7d, 30d]).
    const byGoal = new Map<string, CandidateSuspect>();
    let scanned = 0;
    for (const row of candidateRows) {
      const meta = asRecord(row.meta);
      if (meta.phase === 'outcome') continue;
      const createdAtMs = toEpochMs(row.createdAt);
      if (!Number.isFinite(createdAtMs)) continue;
      const ageMs = nowMs - createdAtMs;
      if (ageMs < GOAL_DONE_SUSPECT_MIN_AGE_MS || ageMs > GOAL_DONE_SUSPECT_MAX_AGE_MS) continue;
      const rawGoalId = typeof meta.goalId === 'string' ? meta.goalId.trim() : '';
      const goalKey = goalSuspectJoinKey(rawGoalId);
      if (!goalKey) continue;
      scanned++;
      const rawProjectId =
        typeof meta.projectId === 'string' && meta.projectId.trim() ? meta.projectId.trim() : null;
      const prev = byGoal.get(goalKey);
      if (!prev || createdAtMs >= prev.createdAtMs) {
        byGoal.set(goalKey, {
          metricId: String(row.id),
          sessionId: typeof row.sessionId === 'string' && row.sessionId ? row.sessionId : null,
          goalKey,
          rawGoalId,
          rawProjectId,
          createdAtMs,
        });
      }
    }

    if (!byGoal.size) {
      return { scanned, labelled: 0, skipped: 0 };
    }

    // 2. Read all goal_done_suspect rows over [now - 30d, now] (newest first) to
    //    exclude goals that already have a phase:'outcome' row OR a newer <7d suspect close.
    //    Note: any DB error here aborts the pass fail-safe so we never emit duplicates.
    const recentRows = await prisma.loopMetric.findMany({
      where: {
        kind: LOOP_METRIC_KINDS.GOAL_DONE_SUSPECT,
        createdAt: { gte: windowStart, lte: now },
      },
      orderBy: { createdAt: 'desc' },
      take: GOAL_DONE_SUSPECT_SCAN_LIMIT,
      select: { meta: true, createdAt: true },
    });

    const excludedKeys = new Set<string>();
    for (const row of recentRows) {
      const meta = asRecord(row.meta);
      const goalKey = goalSuspectJoinKey(meta.goalId);
      if (!goalKey) continue;
      if (meta.phase === 'outcome') {
        excludedKeys.add(goalKey);
        continue;
      }
      const createdAtMs = toEpochMs(row.createdAt);
      if (Number.isFinite(createdAtMs) && nowMs - createdAtMs < GOAL_DONE_SUSPECT_MIN_AGE_MS) {
        // A newer suspect close happened inside the last 7d — this goal was reopened and re-closed.
        excludedKeys.add(goalKey);
      }
    }

    const unlabelled: CandidateSuspect[] = [];
    let skipped = 0;
    for (const cand of byGoal.values()) {
      if (excludedKeys.has(cand.goalKey)) {
        skipped++;
        continue;
      }
      unlabelled.push(cand);
    }

    if (!unlabelled.length) {
      return { scanned, labelled: 0, skipped };
    }

    // 3. Resolve unlabelled candidates against project_goals in bounded chunks.
    const toCheck = unlabelled.slice(0, GOAL_DONE_SUSPECT_CANDIDATE_CHECK_LIMIT);
    let labelled = 0;
    let checked = 0;

    for (let i = 0; i < toCheck.length && labelled < maxPerPass; i += GOAL_LOOKUP_CHUNK) {
      const chunk = toCheck.slice(i, i + GOAL_LOOKUP_CHUNK);
      const orClauses = chunk.map((c) =>
        c.rawGoalId.length >= 36 ? { id: c.rawGoalId } : { id: { startsWith: c.rawGoalId } },
      );
      const goals = (await prisma.projectGoal.findMany({
        where: { OR: orClauses },
        select: { id: true, projectId: true, status: true, updatedAt: true },
      })) as GoalRow[];

      for (const cand of chunk) {
        if (labelled >= maxPerPass) break;
        checked++;
        const rawLower = cand.rawGoalId.toLowerCase();
        const projLower = cand.rawProjectId ? cand.rawProjectId.toLowerCase() : null;
        const matches = goals.filter((g) => {
          if (!String(g.id ?? '').toLowerCase().startsWith(rawLower)) return false;
          if (projLower && !String(g.projectId ?? '').toLowerCase().startsWith(projLower)) {
            return false;
          }
          return true;
        });

        // Must resolve uniquely to a live goal still in status === 'done'.
        if (matches.length !== 1) {
          skipped++;
          continue;
        }
        const goal = matches[0];
        if (goal.status !== 'done') {
          skipped++;
          continue;
        }

        // Verify updatedAt did not move past the suspect close (reopen + re-close guard)
        // and that at least 7 days have elapsed since updatedAt.
        const updatedAtMs = toEpochMs(goal.updatedAt);
        if (Number.isFinite(updatedAtMs)) {
          if (updatedAtMs > cand.createdAtMs + GOAL_DONE_SUSPECT_UPDATED_AT_SKEW_MS) {
            skipped++;
            continue;
          }
          if (nowMs - updatedAtMs < GOAL_DONE_SUSPECT_MIN_AGE_MS) {
            skipped++;
            continue;
          }
        }

        const closeMs = Number.isFinite(updatedAtMs) ? updatedAtMs : cand.createdAtMs;
        const sinceCloseMs = Math.max(0, nowMs - closeMs);
        try {
          recordLoopMetric({
            kind: LOOP_METRIC_KINDS.GOAL_DONE_SUSPECT,
            ...(cand.sessionId ? { sessionId: cand.sessionId } : {}),
            meta: {
              phase: 'outcome',
              actual: 'stayed_closed',
              goalId: goal.id.slice(0, 8),
              projectId: String(goal.projectId ?? '').slice(0, 8),
              sinceCloseMs,
              suspectMetricId: cand.metricId,
            },
          });
          labelled++;
        } catch {
          skipped++;
        }
      }
    }

    const capped = checked < unlabelled.length;

    if (labelled > 0) {
      logger.info(
        `${SOURCE}: labelled ${labelled} stayed_closed goal(s) (scanned=${scanned}, skipped=${skipped}${capped ? ', capped' : ''})`,
        { source: SOURCE },
      );
    }
    return { scanned, labelled, skipped, ...(capped ? { capped: true } : {}) };
  } catch (err: any) {
    logger.warn(`${SOURCE}: sweep failed (non-fatal): ${err?.message ?? err}`, { source: SOURCE });
    return { scanned: 0, labelled: 0, skipped: 0, error: true };
  }
}

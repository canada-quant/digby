/**
 * Perpetual-schedule provenance rule (owner directive 2026-12-31, P0).
 *
 * A recurring schedule with NO deliberate finite run cap is perpetual:
 * createSchedule now stores maxRuns NULL when maxRuns is omitted. Before this,
 * every recurring row stored the inherited default MAX_RUNS = 500, so a legacy
 * row's 500 may be either an inherited default or a deliberate stop.
 *
 * The post-deploy backfill (backend/src/scripts/backfill-perpetual-schedules.ts)
 * clears maxRuns ONLY on rows that QUALIFY as perpetual-by-intent:
 *   kind = 'recurring' AND maxRuns = 500 AND the row renews at exhaustion
 *   (renewOnExhaustion true, or the derived TRUE for machine/system-authored
 *   rows — renewOnExhaustion NULL with promptSetBy machine/system).
 * Never qualifying: explicit finite caps (50 / 84 / 90 / 180 …), a 500 that
 * STOPS (renewOnExhaustion false, or a user-authored row whose derived renewal
 * is false), one-shot rows (maxRuns 1), and already-NULL rows.
 *
 * This mirrors frontend/lib/schedule-run-count.ts and
 * apps/mobile/lib/schedule-run-count.ts exactly — the UI hides the "/500"
 * suffix on the SAME qualifying rows the backfill clears.
 */

export const LEGACY_DEFAULT_MAX_RUNS = 500;

export interface SchedulePerpetualShape {
  kind: string;
  maxRuns?: number | null;
  renewOnExhaustion?: boolean | null;
  promptSetBy?: string | null;
}

/** Renewal-at-exhaustion derivation, identical to schedule.service's
 *  `s.renewOnExhaustion ?? (s.promptSetBy === 'machine' || s.promptSetBy === 'system')`. */
export function renewsAtExhaustion(
  s: Pick<SchedulePerpetualShape, 'renewOnExhaustion' | 'promptSetBy'>,
): boolean {
  if (s.renewOnExhaustion === true) return true;
  if (s.renewOnExhaustion === false) return false;
  return s.promptSetBy === 'machine' || s.promptSetBy === 'system';
}

/** TRUE for a legacy recurring row whose cap is the inherited default 500 and
 *  which renews at exhaustion — perpetual by intent before maxRuns went nullable. */
export function isLegacyDefaultCapRow(s: SchedulePerpetualShape): boolean {
  return (
    s.kind === 'recurring' &&
    s.maxRuns === LEGACY_DEFAULT_MAX_RUNS &&
    renewsAtExhaustion(s)
  );
}

/** Remaining run budget for the cap-cadence guard: a finite cap gives
 *  max(0, cap - runsCount); a PERPETUAL row (maxRuns NULL) is unbounded — never
 *  0, which would make the guard silently pass (effectiveDaily = min(proj, 0)). */
export function remainingRunBudget(s: { maxRuns?: number | null; runsCount?: number | null }): number {
  if (s.maxRuns == null) return Number.MAX_SAFE_INTEGER;
  return Math.max(0, s.maxRuns - (s.runsCount ?? 0));
}

/** "N" when the cap should not be shown (NULL or legacy default-500 renewing),
 *  "N/M" for a deliberate finite cap — the model-facing twin of the UI label. */
export function scheduleRunCountText(s: SchedulePerpetualShape & { runsCount: number }): string {
  const showCap = s.maxRuns != null && !isLegacyDefaultCapRow(s);
  return `${s.runsCount}${showCap ? `/${s.maxRuns}` : ''}`;
}

/** Prisma where-clause selecting exactly the qualifying legacy rows. ONE
 *  definition for the dry-run count, the guarded apply, and the report. */
export const LEGACY_PERPETUAL_WHERE = {
  kind: 'recurring',
  maxRuns: LEGACY_DEFAULT_MAX_RUNS,
  OR: [
    { renewOnExhaustion: true },
    { renewOnExhaustion: null, promptSetBy: { in: ['machine', 'system'] } },
  ],
} as const;

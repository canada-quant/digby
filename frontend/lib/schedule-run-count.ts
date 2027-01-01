/**
 * Schedule run-count rendering rule (owner directive 2026-12-31, P0 clean
 * Schedules UI). ONE pure predicate shared by the Web Schedules panel, the
 * management Schedules tab and their tests.
 *
 * A recurring schedule is PERPETUAL when it has no deliberate finite cap:
 *  - maxRuns == null — the true-perpetual default (runs until it expires or is
 *    cancelled);
 *  - a LEGACY row whose cap is the inherited default 500 and that renews at
 *    exhaustion (explicit renewOnExhaustion true, or the derived default TRUE
 *    for machine/system-authored rows) — its 500 was the old runaway default,
 *    not a planned stop.
 * Deliberate finite caps (explicit 50 / 84 / 90 / 180, or a 500 that STOPS —
 * renewOnExhaustion false / user-authored) keep their "X/Y" cap display.
 *
 * This is the SAME qualifying predicate the post-deploy backfill script
 * (backend/src/scripts/backfill-perpetual-schedules.ts) applies, so the UI and
 * the backfill agree on which legacy rows are perpetual.
 */

/** The old hard-coded recurring default cap (createSchedule used `?? MAX_RUNS`). */
export const LEGACY_DEFAULT_MAX_RUNS = 500;

export interface ScheduleRunCapShape {
  kind: 'once' | 'recurring' | string;
  runsCount: number;
  maxRuns: number | null | undefined;
  renewOnExhaustion?: boolean | null;
  promptSetBy?: string | null;
}

/** TRUE when the schedule renews at its run cap: explicit true, or the
 *  derived default TRUE for machine/system-authored rows (renewOnExhaustion
 *  null). Mirrors schedule.service's renewOnExhaustion derivation. */
export function renewsAtExhaustion(
  s: Pick<ScheduleRunCapShape, 'renewOnExhaustion' | 'promptSetBy'>,
): boolean {
  if (s.renewOnExhaustion === true) return true;
  if (s.renewOnExhaustion === false) return false;
  return s.promptSetBy === 'machine' || s.promptSetBy === 'system';
}

/** TRUE for a legacy recurring row whose cap is the inherited default 500 and
 *  which renews at exhaustion — perpetual by intent before maxRuns went nullable. */
export function isLegacyDefaultCapRow(s: ScheduleRunCapShape): boolean {
  return (
    s.kind === 'recurring' &&
    s.maxRuns === LEGACY_DEFAULT_MAX_RUNS &&
    renewsAtExhaustion(s)
  );
}

/** TRUE when the UI should show an explicit "X/Y" run cap. Deliberate finite
 *  caps show; null (perpetual) and legacy default-500 renewing rows do not. */
export function showsRunCap(s: ScheduleRunCapShape): boolean {
  if (s.maxRuns == null) return false;
  if (isLegacyDefaultCapRow(s)) return false;
  return true;
}

/** "12 runs" for a perpetual schedule, "12/84 runs" for a deliberate finite cap. */
export function scheduleRunCountLabel(s: ScheduleRunCapShape): string {
  const total = showsRunCap(s) ? s.maxRuns : null;
  const singular = (total ?? s.runsCount) === 1;
  return `${s.runsCount}${total != null ? `/${total}` : ''} run${singular ? '' : 's'}`;
}

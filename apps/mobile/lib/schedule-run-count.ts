/**
 * Schedule run-count rendering rule (owner directive 2026-12-31, P0 clean
 * Schedules UI) — native mobile parity with frontend/lib/schedule-run-count.ts.
 *
 * A recurring schedule is PERPETUAL when it has no deliberate finite cap:
 *  - maxRuns == null — the true-perpetual default (runs until it expires or is
 *    cancelled);
 *  - a LEGACY row whose cap is the inherited default 500 and that renews at
 *    exhaustion (explicit renewOnExhaustion true, or the derived default TRUE
 *    for machine/system-authored rows).
 * Deliberate finite caps (explicit 50 / 84 / 90 / 180, or a 500 that STOPS)
 * keep their "X/Y" cap display. Same predicate as the backfill script.
 */

export const LEGACY_DEFAULT_MAX_RUNS = 500;

export interface ScheduleRunCapShape {
  kind: 'once' | 'recurring' | string;
  runsCount: number;
  maxRuns: number | null | undefined;
  renewOnExhaustion?: boolean | null;
  promptSetBy?: string | null;
}

export function renewsAtExhaustion(
  s: Pick<ScheduleRunCapShape, 'renewOnExhaustion' | 'promptSetBy'>,
): boolean {
  if (s.renewOnExhaustion === true) return true;
  if (s.renewOnExhaustion === false) return false;
  return s.promptSetBy === 'machine' || s.promptSetBy === 'system';
}

export function isLegacyDefaultCapRow(s: ScheduleRunCapShape): boolean {
  return (
    s.kind === 'recurring' &&
    s.maxRuns === LEGACY_DEFAULT_MAX_RUNS &&
    renewsAtExhaustion(s)
  );
}

export function showsRunCap(s: ScheduleRunCapShape): boolean {
  if (s.maxRuns == null) return false;
  if (isLegacyDefaultCapRow(s)) return false;
  return true;
}

export function scheduleRunCountLabel(s: ScheduleRunCapShape): string {
  const total = showsRunCap(s) ? s.maxRuns : null;
  const singular = (total ?? s.runsCount) === 1;
  return `${s.runsCount}${total != null ? `/${total}` : ''} run${singular ? '' : 's'}`;
}

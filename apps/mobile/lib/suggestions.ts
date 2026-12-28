/**
 * "Your suggestions" (ticket 9fb40fc7) — pure helpers for /suggestions.
 * Status → i18n label key + chip tone, counts summary, and filtering.
 * Labels live in the `suggestions` i18n namespace; nothing here renders.
 */

import type { FeatureRequest, FeatureRequestCounts } from '@digby/api';

/** Label keys inside the `suggestions` namespace. */
export type SuggestionStatusLabelKey =
  | 'statusSubmitted'
  | 'statusQueued'
  | 'statusInProgress'
  | 'statusAlmostLive'
  | 'statusShipped'
  | 'statusDone'
  | 'statusReopened';

export type SuggestionStatusTone = 'neutral' | 'active' | 'pending' | 'success' | 'reopened';

const STATUS_MAP: Record<string, { key: SuggestionStatusLabelKey; tone: SuggestionStatusTone }> = {
  open: { key: 'statusSubmitted', tone: 'neutral' },
  queued: { key: 'statusQueued', tone: 'pending' },
  in_progress: { key: 'statusInProgress', tone: 'active' },
  awaiting_verification: { key: 'statusAlmostLive', tone: 'pending' },
  deployed_verified: { key: 'statusShipped', tone: 'success' },
  done: { key: 'statusDone', tone: 'success' },
  reopened: { key: 'statusReopened', tone: 'reopened' },
};

/** Unknown / legacy spellings fall back to the "Submitted" label so a row never renders blank. */
export function suggestionStatus(status: string | null | undefined): { key: SuggestionStatusLabelKey; tone: SuggestionStatusTone } {
  if (typeof status === 'string') {
    const hit = STATUS_MAP[status.trim().toLowerCase()];
    if (hit) return hit;
  }
  return STATUS_MAP.open;
}

export type SuggestionFilter = 'all' | 'active' | 'done';

const DONE_STATUSES = new Set(['done', 'deployed_verified']);

/** `active` = anything not done/shipped (incl. reopened); `done` = done + shipped. */
export function filterSuggestions(
  requests: ReadonlyArray<FeatureRequest> | null | undefined,
  filter: SuggestionFilter
): FeatureRequest[] {
  const list = requests ?? [];
  if (filter === 'all') return [...list];
  if (filter === 'done') {
    return list.filter((r) => DONE_STATUSES.has(String(r.status ?? '').toLowerCase()));
  }
  return list.filter((r) => !DONE_STATUSES.has(String(r.status ?? '').toLowerCase()));
}

/**
 * Build the "3 open · 2 in progress · 5 done" summary from server counts.
 * `fmt` renders one segment; zero segments are skipped. Returns null when there is nothing to show.
 */
export function suggestionCountsSummary(
  counts: FeatureRequestCounts | null | undefined,
  fmt: { open: (n: number) => string; inProgress: (n: number) => string; done: (n: number) => string }
): string | null {
  if (!counts || typeof counts !== 'object') return null;
  const num = (n: unknown) => (typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : 0);
  // Shipped tickets are finished work, so they count toward "done".
  const done = num(counts.done) + num(counts.deployed_verified);
  // Queued and reopened tickets are still waiting on Digby, so they count as open;
  // tickets awaiting a deploy check are work in progress.
  const open = num(counts.open) + num(counts.queued) + num(counts.reopened);
  const inProgress = num(counts.in_progress) + num(counts.awaiting_verification);
  const parts: string[] = [];
  if (open > 0) parts.push(fmt.open(open));
  if (inProgress > 0) parts.push(fmt.inProgress(inProgress));
  if (done > 0) parts.push(fmt.done(done));
  return parts.length ? parts.join(' · ') : null;
}

/** The admin's reply on a ticket, or null when absent / whitespace-only. */
export function suggestionAdminNote(note: string | null | undefined): string | null {
  if (typeof note !== 'string') return null;
  const trimmed = note.trim();
  return trimmed ? trimmed : null;
}

/** Newest first by createdAt (server already sorts; this keeps it true for any page merge). */
export function sortSuggestionsNewestFirst(
  requests: ReadonlyArray<FeatureRequest> | null | undefined
): FeatureRequest[] {
  const list = [...(requests ?? [])];
  list.sort((a, b) => {
    const ta = Date.parse(a?.createdAt ?? '');
    const tb = Date.parse(b?.createdAt ?? '');
    return (Number.isNaN(tb) ? 0 : tb) - (Number.isNaN(ta) ? 0 : ta);
  });
  return list;
}

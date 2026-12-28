/**
 * Pure helpers for the native Mobile Memory Studio screen (`app/memory.tsx`).
 */

import type { StudioProceduralLearning } from '@digby/api';

const HIDDEN_FACT_KEYS = new Set(['persona', 'persona_label', '__contextState']);

/** Filter out internal bookkeeping keys (`__`-prefixed and hidden profile keys), matching web MemoryTab. */
export function filterVisibleMemoryFacts(raw: Record<string, unknown> | null | undefined): Array<[string, string]> {
  if (!raw || typeof raw !== 'object') return [];
  const entries: Array<[string, string]> = [];
  for (const [k, v] of Object.entries(raw)) {
    if (k.startsWith('__') || HIDDEN_FACT_KEYS.has(k)) continue;
    if (v === null || v === undefined) continue;
    const text = typeof v === 'object' ? JSON.stringify(v) : String(v);
    entries.push([k, text]);
  }
  return entries.sort(([a], [b]) => a.localeCompare(b));
}

/** Group procedural learnings into proposed / active / archived buckets for native sections. */
export function groupStudioLearnings(items: ReadonlyArray<StudioProceduralLearning>): {
  proposed: StudioProceduralLearning[];
  active: StudioProceduralLearning[];
  archived: StudioProceduralLearning[];
} {
  const proposed: StudioProceduralLearning[] = [];
  const active: StudioProceduralLearning[] = [];
  const archived: StudioProceduralLearning[] = [];
  for (const item of items) {
    if (item.status === 'proposed') proposed.push(item);
    else if (item.status === 'active') active.push(item);
    else archived.push(item);
  }
  return { proposed, active, archived };
}

/** Format an ISO timestamp as YYYY-MM-DD, or empty string when missing. */
export function shortMemoryDate(iso: string | null | undefined): string {
  if (!iso || typeof iso !== 'string') return '';
  return iso.slice(0, 10);
}

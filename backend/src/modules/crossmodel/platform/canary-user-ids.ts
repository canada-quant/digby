/**
 * CANARY USER IDS — the ONE parser for the act-path canary lists (audit 2026-11-10).
 *
 * Three act paths ship in shadow / canary mode and act only for a configured list of user ids:
 * lane depth (`LANE_CANARY_USER_IDS`), the chat context-clearing fast path
 * (`CONTEXT_GAUGE_CANARY_USER_IDS`) and the tool diet (`TOOL_DIET_CANARY_USER_IDS`). The
 * default is EMPTY: a fresh install names no account, so the feature records what it would do
 * and acts for nobody until the operator configures one (a comma-separated env list, or the
 * feature's store row — which wins over the env). `warnCanaryEmptyOnce` is how that silent
 * no-op becomes visible: ONE line per process, from the resolution seam, never per turn.
 */

import logger from '../../../utils/logger';

/** Trim each entry, drop the empties, de-duplicate (first spelling wins). Pure. */
export function parseCanaryUserIds(raw: string | null | undefined): string[] {
  if (typeof raw !== 'string' || !raw) return [];
  const out = new Set<string>();
  for (const part of raw.split(',')) {
    const id = part.trim();
    if (id) out.add(id);
  }
  return [...out];
}

const warned = new Set<string>();

/** ONE warn per process per `key` (the seams call this on every turn; only the first speaks). */
export function warnCanaryEmptyOnce(key: string, line: string): void {
  if (warned.has(key)) return;
  warned.add(key);
  try { logger.warn(line); } catch { /* logging never breaks a turn */ }
}

export function __resetCanaryWarningsForTests(): void { warned.clear(); }

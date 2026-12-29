/**
 * Quick-lane live-lookup guard.
 *
 * Decides, from the finished first pass, whether a Quick-lane turn routed for a
 * live lookup skipped web search entirely: Quick lane ran, the turn plan says
 * the answer needs live web (needs_live_web at or above the pure-lookup floor),
 * the instance has web search configured, and no web tool fired.
 */
import { webToolClassOf } from '../coding/web-tool-cap';
import { QUICK_LANE_LOOKUP_WEB_FLOOR, traitRound } from '../platform/quick-lane-guards';

export interface QuickLaneLiveWebInput {
  /** True only on a turn the Quick lane led. */
  quickLane: boolean;
  /** turn_plan's needs_live_web trait (null when unavailable). */
  needsLiveWeb: number | null | undefined;
  /** The first pass's parts (tool_call entries carry `name`). */
  parts: unknown[] | null | undefined;
  /** False on an instance with no search backend — nothing to order. */
  webSearchConfigured: boolean;
}

/** True when any tool call in the parts is a web search or page fetch. */
export function firedWebTool(parts: unknown[] | null | undefined): boolean {
  return (parts || []).some((p: any) => p?.type === 'tool_call' && webToolClassOf(String(p?.name ?? '')) !== null);
}

export function quickLaneSkippedLiveLookup(i: QuickLaneLiveWebInput): boolean {
  if (!i.quickLane || !i.webSearchConfigured) return false;
  const n = i.needsLiveWeb;
  if (typeof n !== 'number' || !Number.isFinite(n)) return false;
  if (traitRound(n) < QUICK_LANE_LOOKUP_WEB_FLOOR - 1e-9) return false;
  return !firedWebTool(i.parts);
}

/** The notice the re-run carries: order the one search, forbid deferring. */
export const QUICK_LANE_LIVE_WEB_NOTICE =
  '[HARNESS NOTE — LIVE LOOKUP NOT DONE: your previous attempt at this question made NO web search and told the reader to look it up themselves. '
  + 'This answer depends on current facts. Call search_engine ONCE now, then answer the question from its results (name the source). '
  + 'Do not tell the reader to check a website or call a phone line instead of answering.]';

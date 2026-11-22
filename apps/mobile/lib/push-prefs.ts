/**
 * Notification settings helpers (SUP-8) — pure, unit-tested
 * (push-prefs.test.ts). The backend is the source of truth and applies these
 * before it sends (push/mobile-push.ts decideMobilePush); this mirrors its
 * rule so the Settings screen shows what will actually happen.
 */

import type { AgentPushCategory, MobilePushCategory, MobilePushPrefs, MobilePushPrefsPatch } from '@digby/api';

export const AGENT_CATEGORIES: readonly AgentPushCategory[] = ['findings', 'decisions', 'approvals', 'handoffs'];
export const ALL_CATEGORIES: readonly MobilePushCategory[] = ['findings', 'decisions', 'approvals', 'handoffs', 'runs'];

export function defaultPrefs(): MobilePushPrefs {
  return {
    showPreviews: false,
    categories: { findings: true, decisions: true, approvals: true, handoffs: true, runs: true },
    agents: {},
    quietHours: null,
    timeZone: null,
  };
}

/** Is this category on for this agent? (the agent's switch wins; absent = the account-wide one) */
export function effective(prefs: MobilePushPrefs, category: AgentPushCategory, agentId?: string | null): boolean {
  const override = agentId ? prefs.agents?.[agentId]?.[category] : undefined;
  return typeof override === 'boolean' ? override : prefs.categories?.[category] !== false;
}

export function hasOverrides(prefs: MobilePushPrefs, agentId: string): boolean {
  return Object.keys(prefs.agents?.[agentId] ?? {}).length > 0;
}

/** The patch that sets one agent's category; a value equal to the default clears that override. */
export function agentTogglePatch(prefs: MobilePushPrefs, agentId: string, category: AgentPushCategory, on: boolean): MobilePushPrefsPatch {
  const current = { ...(prefs.agents?.[agentId] ?? {}) };
  if (on === (prefs.categories?.[category] !== false)) delete current[category];
  else current[category] = on;
  return { agents: { [agentId]: Object.keys(current).length ? current : null } };
}

/** Apply a patch locally (optimistic UI), the same way the server merges it. */
export function applyPatch(prefs: MobilePushPrefs, patch: MobilePushPrefsPatch): MobilePushPrefs {
  const agents = { ...prefs.agents };
  for (const [id, v] of Object.entries(patch.agents ?? {})) {
    if (v === null) delete agents[id];
    else agents[id] = { ...(agents[id] ?? {}), ...v };
  }
  return {
    showPreviews: patch.showPreviews ?? prefs.showPreviews,
    categories: { ...prefs.categories, ...(patch.categories ?? {}) },
    agents,
    quietHours: patch.quietHours === undefined ? prefs.quietHours : patch.quietHours,
    timeZone: patch.timeZone === undefined ? prefs.timeZone : patch.timeZone,
  };
}

/** Step a quiet-hours bound by ±1 hour, wrapping 0–23. */
export function stepHour(hour: number, delta: number): number {
  return (((Math.round(hour) + delta) % 24) + 24) % 24;
}

/** The quiet-hours patch from the UI (start == end turns it off, matching the server). */
export function quietHoursPatch(startHour: number | null, endHour: number | null, timeZone: string | null): MobilePushPrefsPatch {
  if (startHour === null || endHour === null || startHour === endHour) return { quietHours: null, timeZone };
  return { quietHours: { startHour, endHour }, timeZone };
}

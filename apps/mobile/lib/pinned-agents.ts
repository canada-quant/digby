/**
 * Pinned agents → Android launcher shortcuts (SUP-8) — pure, unit-tested
 * (pinned-agents.test.ts).
 *
 * The user pins agents in the app (agent detail → "Pin to shortcuts"). Each
 * pinned agent gets a DYNAMIC launcher shortcut (long-press the app icon) that
 * opens digby://agent/<id>. The two STATIC shortcuts — New chat and Approvals
 * — come from the manifest (plugins/with-android-shortcuts.js). Launchers show
 * about four shortcuts in all, so at most MAX_DYNAMIC_SHORTCUTS agents.
 *
 * Shortcuts only NAVIGATE: no shortcut approves, sends or hands off anything.
 */

import { agentUrl } from './deep-links';

export const MAX_DYNAMIC_SHORTCUTS = 3;
export const PINNED_AGENTS_KEY = 'digby.pinnedAgents';

export interface ShortcutItem {
  id: string;
  shortLabel: string;
  longLabel: string;
  url: string;
}

const ID = /^[A-Za-z0-9_-]{1,128}$/;

export function parsePinned(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === 'string' && ID.test(x)))].slice(0, 20) : [];
  } catch {
    return [];
  }
}

export function togglePinned(pinned: string[], agentId: string): string[] {
  return pinned.includes(agentId) ? pinned.filter((id) => id !== agentId) : [...pinned, agentId].slice(-20);
}

/** Shortcuts for the pinned agents that still exist, in pin order. */
export function shortcutsForPinned(pinned: string[], agents: Array<{ id: string; name: string; emoji?: string | null }>): ShortcutItem[] {
  const byId = new Map(agents.map((a) => [a.id, a]));
  const out: ShortcutItem[] = [];
  for (const id of pinned) {
    const a = byId.get(id);
    if (!a) continue;
    const label = `${a.emoji ? `${a.emoji} ` : ''}${a.name}`.trim();
    out.push({ id: `agent-${a.id}`, shortLabel: label.slice(0, 25), longLabel: label.slice(0, 45), url: agentUrl(a.id) });
    if (out.length >= MAX_DYNAMIC_SHORTCUTS) break;
  }
  return out;
}

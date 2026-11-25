/**
 * SUP-2 named agents — bounds, vocabularies and small pure helpers.
 *
 * LEAF: imports only other leaves (the assistant bounds). The route schemas,
 * the service, the runtime, the activity feed and the frontend's mirror
 * (frontend/lib/named-agents.ts) all read these numbers; nothing here may pull
 * a database or env chain.
 */

import { ASSISTANT_LIMITS } from '../assistants/assistant-limits';

export const NAMED_AGENT_LIMITS = Object.freeze({
  /** Live (non-archived) agents a user may own — the cap a create is counted against. */
  maxPerUser: 10,
  /** Characters in the display name. */
  nameMax: 80,
  /** Characters in the ONE-line description. */
  descriptionMax: 200,
  /** Characters in the responsibilities (the assistant instructions bound). */
  instructionsMax: ASSISTANT_LIMITS.instructionsMax,
  /** Characters in the emoji / avatar glyph. */
  emojiMax: ASSISTANT_LIMITS.emojiMax,
  /** Approval rules on one agent. */
  rulesMax: 30,
  /** Characters in a custom rule (the SUP-1 custom-rule bound). */
  ruleTextMax: 500,
  /** Characters in a rule's note (the SUP-1 note bound). */
  ruleNoteMax: 280,
  /** Facts in one agent's memory. */
  memoryMax: 200,
  /** Characters in a memory key (the remember_fact key bound). */
  memoryKeyMax: 60,
  /** Characters in a memory value (the remember_fact value bound). */
  memoryValueMax: 500,
  /** Characters of the agent's memory a run sees (most recently updated first). */
  memoryPromptChars: 4_000,
  /** Characters in one hand-off (the schedule prompt bound). */
  handoffMax: 8_000,
  /** Schedules on one agent (the per-chat active-schedule cap, coding/schedule.service MAX_ACTIVE_PER_SESSION). */
  schedulesMax: 5,
  /** Activity feed page size: default and ceiling. */
  activityPageDefault: 30,
  activityPageMax: 100,
  /** Characters of an output / task shown on one activity row. */
  activityPreviewChars: 280,
});

export const NAMED_AGENT_STATUSES = ['active', 'paused', 'stopped'] as const;
export type NamedAgentStatus = (typeof NAMED_AGENT_STATUSES)[number];

export function isNamedAgentStatus(v: unknown): v is NamedAgentStatus {
  return typeof v === 'string' && (NAMED_AGENT_STATUSES as readonly string[]).includes(v);
}

/** A stored status read defensively: anything unknown is 'paused' (the safe reading — nothing new starts). */
export function normalizeNamedAgentStatus(v: unknown): NamedAgentStatus {
  return isNamedAgentStatus(v) ? v : 'paused';
}

/**
 * Avatar colours — keys onto the frontend's eight adaptive hues (the CHAT-13
 * speaker tokens, light and dark). Order is the picker's order.
 */
export const NAMED_AGENT_COLORS = ['blue', 'green', 'coral', 'violet', 'amber', 'teal', 'pink', 'olive'] as const;
export type NamedAgentColor = (typeof NAMED_AGENT_COLORS)[number];

export function normalizeNamedAgentColor(v: unknown): NamedAgentColor | null {
  return typeof v === 'string' && (NAMED_AGENT_COLORS as readonly string[]).includes(v) ? (v as NamedAgentColor) : null;
}

/** A default colour for a new agent: stable per name, so a list of fresh agents is not all one hue. */
export function defaultNamedAgentColor(name: string): NamedAgentColor {
  let h = 0;
  for (const ch of String(name ?? '')) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return NAMED_AGENT_COLORS[h % NAMED_AGENT_COLORS.length];
}

/** What the agent's status means, in one line (the UI pill's title and the API's `statusNote`). */
export const NAMED_AGENT_STATUS_NOTE: Readonly<Record<NamedAgentStatus, string>> = Object.freeze({
  active: 'Working: schedules fire and new tasks start.',
  paused: 'Paused: schedules are skipped and new tasks wait until you resume. A run already in progress finishes.',
  stopped: 'Stopped: the run in progress was cancelled; schedules are skipped and new tasks wait until you resume.',
});

/**
 * NAMED_AGENTS_DISABLED=1 — ops lever that takes work away without widening
 * any run: new protected identities cannot be created while set.
 */
export function namedAgentsDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(1|true|on|yes)$/i.test(String(env.NAMED_AGENTS_DISABLED ?? '').trim());
}

/** The sentence the API answers while the ops lever is on. */
export const NAMED_AGENTS_DISABLED_MESSAGE = 'Agents are switched off on this instance right now. Your agents are paused; you can still read, pause, stop or delete them.';

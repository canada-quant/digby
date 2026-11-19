/**
 * Assistants (CHAT-11) — pure helpers for the Assistants page and the builder.
 * The bounds mirror backend assistants/assistant-limits.ts (the server is the
 * authority; these give an instant, field-level answer before a round trip).
 */

import type { Assistant, AssistantInput, AssistantVisibility } from './api/assistants';

export const ASSISTANT_LIMITS = Object.freeze({
  maxPerUser: 50,
  nameMax: 80,
  descriptionMax: 300,
  instructionsMax: 8_000,
  startersMax: 4,
  starterMax: 200,
  knowledgeMax: 20,
  emojiMax: 16,
});

/** The builder's editable state. */
export interface AssistantDraft {
  name: string;
  description: string;
  emoji: string;
  instructions: string;
  /** Always ASSISTANT_LIMITS.startersMax slots in the form (blank = unused). */
  starters: string[];
  knowledgeDocumentIds: string[];
  /** null = all tools (the default); an array = only these groups (+ the always-on basics). */
  toolGroups: string[] | null;
  /** Admin-only; '' = the instance default. */
  model: string;
  visibility: AssistantVisibility;
  organizationId: string | null;
}

export type AssistantDraftErrors = Partial<Record<'name' | 'description' | 'emoji' | 'instructions' | 'starters' | 'knowledge', string>>;

/** A few friendly defaults for the avatar picker. */
export const EMOJI_CHOICES = ['✨', '🧭', '✍️', '📊', '🧪', '🧾', '🎓', '💡', '🛠️', '📣', '🌍', '🤝'] as const;

const padStarters = (s: readonly string[]) => [...s, ...Array(ASSISTANT_LIMITS.startersMax).fill('')].slice(0, ASSISTANT_LIMITS.startersMax);

/** A blank draft for "New assistant". */
export function emptyDraft(): AssistantDraft {
  return {
    name: '', description: '', emoji: '✨', instructions: '', starters: padStarters([]), knowledgeDocumentIds: [],
    toolGroups: null, model: '', visibility: 'private', organizationId: null,
  };
}

/** The draft for editing an existing assistant. */
export function draftFromAssistant(a: Assistant): AssistantDraft {
  return {
    name: a.name,
    description: a.description ?? '',
    emoji: a.emoji ?? '',
    instructions: a.instructions ?? '',
    starters: padStarters(a.starters ?? []),
    knowledgeDocumentIds: (a.knowledge ?? []).map((k) => k.id),
    toolGroups: a.toolGroups ?? null,
    model: typeof a.model === 'string' ? a.model : '',
    visibility: a.visibility,
    organizationId: a.organizationId ?? null,
  };
}

/** Non-blank, trimmed, de-duplicated starters (what the server stores and the chat shows). */
export function cleanStarters(starters: readonly string[]): string[] {
  const out: string[] = [];
  for (const s of starters) {
    const t = s.trim();
    if (t && !out.includes(t)) out.push(t);
  }
  return out.slice(0, ASSISTANT_LIMITS.startersMax);
}

/** Field-level checks before a round trip (the server re-checks everything). */
export function validateAssistantDraft(d: AssistantDraft): AssistantDraftErrors {
  const e: AssistantDraftErrors = {};
  const name = d.name.trim();
  if (!name) e.name = 'Give the assistant a name.';
  else if (name.length > ASSISTANT_LIMITS.nameMax) e.name = `Keep the name to ${ASSISTANT_LIMITS.nameMax} characters.`;
  else if (/[\r\n]/.test(name)) e.name = 'The name must be a single line.';
  if (d.description.trim().length > ASSISTANT_LIMITS.descriptionMax) e.description = `Keep the description to ${ASSISTANT_LIMITS.descriptionMax} characters.`;
  if (d.emoji.trim().length > ASSISTANT_LIMITS.emojiMax) e.emoji = 'Use a single emoji.';
  if (d.instructions.length > ASSISTANT_LIMITS.instructionsMax) {
    e.instructions = `Instructions can be up to ${ASSISTANT_LIMITS.instructionsMax.toLocaleString('en-US')} characters.`;
  }
  if (d.starters.some((s) => s.trim().length > ASSISTANT_LIMITS.starterMax)) e.starters = `Keep each starter to ${ASSISTANT_LIMITS.starterMax} characters.`;
  if (d.knowledgeDocumentIds.length > ASSISTANT_LIMITS.knowledgeMax) e.knowledge = `Pick up to ${ASSISTANT_LIMITS.knowledgeMax} documents.`;
  return e;
}

/**
 * The request body for a draft. `model` is included ONLY for an admin (a
 * non-admin's request never carries it), and `knowledgeDocumentIds` only when
 * the caller owns the assistant (a new one, or `isOwner`).
 */
export function draftToInput(d: AssistantDraft, opts: { isAdmin: boolean; isOwner: boolean }): AssistantInput {
  return {
    name: d.name.trim(),
    description: d.description.trim(),
    emoji: d.emoji.trim() || null,
    instructions: d.instructions,
    starters: cleanStarters(d.starters),
    ...(opts.isOwner ? { knowledgeDocumentIds: d.knowledgeDocumentIds } : {}),
    toolGroups: d.toolGroups,
    ...(opts.isAdmin ? { model: d.model.trim() || null } : {}),
    visibility: d.visibility,
    ...(d.visibility === 'org' && d.organizationId ? { organizationId: d.organizationId } : {}),
  };
}

export const VISIBILITY_LABELS: Record<AssistantVisibility, { label: string; hint: string }> = {
  private: { label: 'Only me', hint: 'Nobody else can see or use it.' },
  shared: { label: 'People and groups I choose', hint: 'Share it from the assistant card.' },
  org: { label: 'My workspace', hint: 'Everyone in the workspace can find it in the gallery and use it.' },
};

/** The one-line tools summary a card / preview shows. */
export function toolsSummary(toolGroups: readonly string[] | null, labels: ReadonlyMap<string, string>): string {
  if (toolGroups === null) return 'All tools';
  if (toolGroups.length === 0) return 'Basics only';
  const names = toolGroups.map((g) => labels.get(g) ?? g);
  return names.length <= 2 ? names.join(', ') : `${names.slice(0, 2).join(', ')} +${names.length - 2}`;
}

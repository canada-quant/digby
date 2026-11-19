/**
 * Assistants (CHAT-11) — bounds and small pure helpers. No imports: the route
 * schemas, the service, the runtime and the frontend's mirror all read these
 * numbers, and nothing here may pull a database or env chain.
 */

export const ASSISTANT_LIMITS = Object.freeze({
  /** Assistants a user may own (duplicates count). */
  maxPerUser: 50,
  /** Characters in the display name. */
  nameMax: 80,
  /** Characters in the one-line description. */
  descriptionMax: 300,
  /** Characters in the standing instructions. */
  instructionsMax: 8_000,
  /** Starter prompts shown in a new chat. */
  startersMax: 4,
  /** Characters in one starter prompt. */
  starterMax: 200,
  /** Knowledge-base documents an assistant may reference. */
  knowledgeMax: 20,
  /** Characters in the emoji / avatar glyph. */
  emojiMax: 16,
  /** Shares (users + groups) on one assistant. */
  sharesMax: 100,
  /** Rows in one org-gallery page. */
  galleryPageMax: 48,
  /** Default org-gallery page size. */
  galleryPageDefault: 24,
  /** Characters in a gallery search. */
  searchMax: 80,
});

export const ASSISTANT_VISIBILITIES = ['private', 'shared', 'org'] as const;
export type AssistantVisibility = (typeof ASSISTANT_VISIBILITIES)[number];

export function isAssistantVisibility(v: unknown): v is AssistantVisibility {
  return typeof v === 'string' && (ASSISTANT_VISIBILITIES as readonly string[]).includes(v);
}

/** A stored visibility read defensively: anything unknown is private (the safe reading). */
export function normalizeVisibility(v: unknown): AssistantVisibility {
  return isAssistantVisibility(v) ? v : 'private';
}

/** Starter prompts as stored: trimmed, non-empty, de-duplicated, at most the cap. */
export function normalizeStarters(starters: readonly unknown[] | null | undefined): string[] {
  const out: string[] = [];
  for (const s of starters ?? []) {
    if (typeof s !== 'string') continue;
    const t = s.trim();
    if (!t || out.includes(t)) continue;
    out.push(t.slice(0, ASSISTANT_LIMITS.starterMax));
    if (out.length >= ASSISTANT_LIMITS.startersMax) break;
  }
  return out;
}

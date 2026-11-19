'use client';

/**
 * Saved prompts (CHAT-9) — one in-memory copy of the signed-in user's prompt
 * library, shared by the composer's slash picker and Account → Prompts.
 *
 * - The picker LOADS LAZILY: nothing is fetched until a composer actually
 *   opens the picker (the user types "/"), and a copy younger than
 *   STALE_AFTER_MS is reused instead of re-fetched. Guests, kids and anyone who
 *   never types "/" cost no request.
 * - The manage page writes its results straight into the store, so a prompt
 *   saved there is in the picker on the next "/" without a refetch.
 * - ACCOUNT SCOPED: the copy is dropped on every account transition (the
 *   draft-store owner change — login, logout, account switch), and a fetch that
 *   was in flight across one is discarded, so one person's prompts can never
 *   appear in the next person's picker on a shared browser.
 */

import { useEffect, useSyncExternalStore } from 'react';
import { onDraftOwnerChange } from './draft-store';
import { promptsApi, type SavedPrompt } from './api/prompts';
import { PROMPT_LIMITS } from './saved-prompts';

export const STALE_AFTER_MS = 30_000;

export interface SavedPromptsState {
  /** null until the first successful load. */
  prompts: SavedPrompt[] | null;
  limit: number;
  /** The last load failed (the picker says so instead of "no prompts"). */
  error: boolean;
}

const EMPTY: SavedPromptsState = Object.freeze({ prompts: null, limit: PROMPT_LIMITS.maxPerUser, error: false }) as SavedPromptsState;

let state: SavedPromptsState = EMPTY;
let loadedAt = 0;
let inflight: Promise<SavedPromptsState> | null = null;
/** Bumped on every reset; a fetch started under an older generation is discarded. */
let generation = 0;
const listeners = new Set<() => void>();

/** Alphabetical by command — the picker's and the manage list's order. */
const byCommand = (list: SavedPrompt[]) => [...list].sort((a, b) => a.command.localeCompare(b.command));

function emit(next: SavedPromptsState): void {
  state = next;
  for (const l of [...listeners]) l();
}

function reset(): void {
  generation += 1;
  inflight = null;
  loadedAt = 0;
  emit(EMPTY);
}

onDraftOwnerChange(() => reset());

export function getSavedPromptsState(): SavedPromptsState {
  return state;
}

export function subscribeSavedPrompts(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Fetch the library unless a fresh copy is held (`force` always fetches). Never rejects. */
export function loadSavedPrompts(opts: { force?: boolean } = {}): Promise<SavedPromptsState> {
  if (!opts.force && state.prompts && Date.now() - loadedAt < STALE_AFTER_MS) return Promise.resolve(state);
  if (inflight) return inflight;
  const gen = generation;
  const p = promptsApi.list().then(
    ({ prompts, limit }) => {
      if (gen !== generation) return state;
      loadedAt = Date.now();
      emit({ prompts: byCommand(Array.isArray(prompts) ? prompts : []), limit: limit || PROMPT_LIMITS.maxPerUser, error: false });
      return state;
    },
    () => {
      if (gen !== generation) return state;
      emit({ ...state, error: true });
      return state;
    },
  ).finally(() => { if (inflight === p) inflight = null; });
  inflight = p;
  return p;
}

/** Replace the held copy (Account → Prompts after a create / edit / delete). */
export function setSavedPrompts(prompts: SavedPrompt[], limit: number = state.limit): void {
  loadedAt = Date.now();
  emit({ prompts: byCommand(prompts), limit, error: false });
}

export function __resetSavedPromptsForTests(): void {
  reset();
}

/**
 * The held library; when `enabled` flips on, loads it (or refreshes a stale
 * copy). Disabled callers subscribe but never fetch.
 */
export function useSavedPrompts(enabled: boolean): SavedPromptsState {
  const snapshot = useSyncExternalStore(subscribeSavedPrompts, getSavedPromptsState, () => EMPTY);
  useEffect(() => {
    if (enabled) void loadSavedPrompts();
  }, [enabled]);
  return snapshot;
}

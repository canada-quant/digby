/**
 * Saved prompts (CHAT-9) — API client for the caller's personal prompt library.
 *
 *   GET    /crossmodel/prompts       → { prompts, limit }
 *   POST   /crossmodel/prompts       → the saved prompt (201)
 *   PATCH  /crossmodel/prompts/:id   → the updated prompt
 *   DELETE /crossmodel/prompts/:id
 *
 * Every route is scoped to the signed-in user server-side; child accounts get
 * 403. Errors: 400 (bounds / the 200-prompt cap), 404 (not yours or gone),
 * 409 (you already use that command).
 */

import apiClient from '../api-client';

export interface SavedPrompt {
  id: string;
  name: string;
  /** The slash command without the "/". */
  command: string;
  body: string;
  createdAt: string;
  updatedAt: string;
}

export interface SavedPromptInput {
  name: string;
  command: string;
  body: string;
}

export interface SavedPromptList {
  prompts: SavedPrompt[];
  /** The per-user cap (200). */
  limit: number;
}

export const promptsApi = {
  list: async (): Promise<SavedPromptList> => {
    const response = await apiClient.get('/crossmodel/prompts');
    return response.data.data;
  },

  create: async (input: SavedPromptInput): Promise<SavedPrompt> => {
    const response = await apiClient.post('/crossmodel/prompts', input);
    return response.data.data;
  },

  update: async (id: string, patch: Partial<SavedPromptInput>): Promise<SavedPrompt> => {
    const response = await apiClient.patch(`/crossmodel/prompts/${encodeURIComponent(id)}`, patch);
    return response.data.data;
  },

  remove: async (id: string): Promise<void> => {
    await apiClient.delete(`/crossmodel/prompts/${encodeURIComponent(id)}`);
  },
};

/**
 * The server's own sentence for a refused request (its `error`, or the first
 * zod issue on a 400 "Validation error"), else the fallback.
 */
export function promptApiErrorMessage(err: unknown, fallback: string): string {
  const data = (err as { response?: { data?: { error?: unknown; details?: Array<{ message?: unknown }> } } })?.response?.data;
  if (data?.error === 'Validation error') {
    const detail = data.details?.find((d) => typeof d?.message === 'string')?.message;
    if (typeof detail === 'string' && detail) return detail;
  }
  if (typeof data?.error === 'string' && data.error) return data.error;
  return fallback;
}

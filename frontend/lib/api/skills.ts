/**
 * Skills (ENG-6) — API client for the caller's user-scope SKILL.md skills.
 *
 *   GET    /crossmodel/skills         → { skills (no bodies), limit }
 *   POST   /crossmodel/skills         → the saved skill (201)
 *   POST   /crossmodel/skills/import  → the saved skill + the front-matter keys Digby ignored (201)
 *   GET    /crossmodel/skills/:id     → one skill, with its body
 *   PATCH  /crossmodel/skills/:id     → the updated skill
 *   DELETE /crossmodel/skills/:id
 *
 * Every route is scoped to the signed-in user server-side; child accounts get
 * 403. Errors: 400 (bounds / an invalid SKILL.md / the 50-skill cap), 404 (not
 * yours or gone), 409 (you already have a skill with that name).
 */

import apiClient from '../api-client';

export interface UserSkillSummary {
  id: string;
  /** The skill name (lowercase letters, digits, hyphens). */
  name: string;
  /** The one line the agent reads to decide when to use the skill. */
  description: string;
  createdAt: string;
  updatedAt: string;
}

export interface UserSkill extends UserSkillSummary {
  /** The Markdown instructions the agent loads on demand. */
  body: string;
}

export interface UserSkillInput {
  name: string;
  description: string;
  body: string;
}

export interface UserSkillList {
  skills: UserSkillSummary[];
  /** The per-user cap (50). */
  limit: number;
}

export const skillsApi = {
  list: async (): Promise<UserSkillList> => {
    const response = await apiClient.get('/crossmodel/skills');
    return response.data.data;
  },

  get: async (id: string): Promise<UserSkill> => {
    const response = await apiClient.get(`/crossmodel/skills/${encodeURIComponent(id)}`);
    return response.data.data;
  },

  create: async (input: UserSkillInput): Promise<UserSkill> => {
    const response = await apiClient.post('/crossmodel/skills', input);
    return response.data.data;
  },

  importSkillMd: async (content: string): Promise<UserSkill & { ignoredKeys: string[] }> => {
    const response = await apiClient.post('/crossmodel/skills/import', { content });
    return response.data.data;
  },

  update: async (id: string, patch: Partial<UserSkillInput>): Promise<UserSkill> => {
    const response = await apiClient.patch(`/crossmodel/skills/${encodeURIComponent(id)}`, patch);
    return response.data.data;
  },

  remove: async (id: string): Promise<void> => {
    await apiClient.delete(`/crossmodel/skills/${encodeURIComponent(id)}`);
  },
};

/** The bounds the server enforces (user-skills.service.ts), mirrored for instant feedback. */
export const SKILL_LIMITS = Object.freeze({
  nameMax: 64,
  descriptionMax: 1024,
  /** UTF-8 bytes in the instructions (and in an imported SKILL.md). */
  bodyMaxBytes: 64 * 1024,
});

export const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** UTF-8 byte length (the unit the 64 KB limit is stated in). */
export function utf8Bytes(s: string): number {
  return new TextEncoder().encode(s).length;
}

/**
 * The server's own sentence for a refused request (its `error`, or the first
 * zod issue on a 400 "Validation error"), else the fallback.
 */
export function skillApiErrorMessage(err: unknown, fallback: string): string {
  const data = (err as { response?: { data?: { error?: unknown; details?: Array<{ message?: unknown }> } } })?.response?.data;
  if (data?.error === 'Validation error') {
    const detail = data.details?.find((d) => typeof d?.message === 'string')?.message;
    if (typeof detail === 'string' && detail) return detail;
  }
  if (typeof data?.error === 'string' && data.error) return data.error;
  return fallback;
}

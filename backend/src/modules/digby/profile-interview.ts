/**
 * Profile interview state + input sanitization helpers.
 *
 * Keeps the /profile interview resumable across page reloads and safe for long
 * multi-turn conversations (POST /profile/stream carries history in JSON body
 * instead of a length-capped GET query string; stored state lives under
 * [userId, 'profile-interview'] in context_store, so account purge removes it
 * automatically via `namespacePath.startsWith(userId + ':')`).
 */

import { stripPgUnsafe } from './memory/text-utils';

export type ProfileInterviewMode = 'setup' | 'continuation';

export interface ProfileInterviewMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface ProfileInterviewState {
  mode: ProfileInterviewMode;
  messages: ProfileInterviewMessage[];
  profileComplete: boolean;
  updatedAt: string;
}

export const PROFILE_INTERVIEW_STORE_KEY = 'state';
export const MAX_STORED_PROFILE_MESSAGES = 80;
export const MAX_PROFILE_MESSAGE_CHARS = 8_000;
export const MAX_MODEL_HISTORY_MESSAGES = 40;
export const MAX_MODEL_HISTORY_CHARS = 48_000;

export function profileInterviewNamespace(userId: string): string[] {
  return [userId, 'profile-interview'];
}

export function normalizeProfileMode(raw: unknown): ProfileInterviewMode {
  return raw === 'continuation' ? 'continuation' : 'setup';
}

export function sanitizeProfileMessageText(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = stripPgUnsafe(raw).trim();
  if (!cleaned) return '';
  return cleaned.length > MAX_PROFILE_MESSAGE_CHARS
    ? cleaned.slice(0, MAX_PROFILE_MESSAGE_CHARS)
    : cleaned;
}

/**
 * Sanitize a raw history array from POST JSON body or parsed GET query.
 * Drops malformed entries, strips Postgres-unsafe NUL/broken surrogates, clamps
 * per-message length, and keeps the tail up to MAX_STORED_PROFILE_MESSAGES.
 */
export function sanitizeProfileHistory(raw: unknown): ProfileInterviewMessage[] {
  if (!Array.isArray(raw)) return [];
  const out: ProfileInterviewMessage[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const role = (item as { role?: unknown }).role;
    if (role !== 'user' && role !== 'assistant') continue;
    const content = sanitizeProfileMessageText((item as { content?: unknown }).content);
    if (!content) continue;
    out.push({ role, content });
  }
  if (out.length > MAX_STORED_PROFILE_MESSAGES) {
    return out.slice(-MAX_STORED_PROFILE_MESSAGES);
  }
  return out;
}

/**
 * Parse legacy GET ?history=... query param safely.
 *
 * Express already percent-decodes req.query values, so JSON.parse(raw) is the
 * primary path — calling decodeURIComponent() unconditionally throws URIError
 * on any literal '%' (e.g. "100%") and silently wipes history. Fall back to
 * decodeURIComponent only for double-encoded legacy callers.
 */
export function parseProfileHistoryQuery(raw: unknown): ProfileInterviewMessage[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    return sanitizeProfileHistory(JSON.parse(raw));
  } catch {
    try {
      return sanitizeProfileHistory(JSON.parse(decodeURIComponent(raw)));
    } catch {
      return [];
    }
  }
}

/**
 * Bound conversation history sent to the LLM so long profile interviews never
 * exceed model context limits while keeping the most recent turns verbatim.
 */
export function windowProfileHistoryForModel(
  messages: ReadonlyArray<ProfileInterviewMessage>,
  maxMessages = MAX_MODEL_HISTORY_MESSAGES,
  maxChars = MAX_MODEL_HISTORY_CHARS,
): ProfileInterviewMessage[] {
  if (!messages.length) return [];
  const out: ProfileInterviewMessage[] = [];
  let chars = 0;
  for (let i = messages.length - 1; i >= 0 && out.length < maxMessages; i -= 1) {
    const m = messages[i];
    if (out.length > 0 && chars + m.content.length > maxChars) break;
    out.push(m);
    chars += m.content.length;
  }
  out.reverse();
  return out;
}

export function buildUpdatedProfileInterviewState(opts: {
  history: ReadonlyArray<ProfileInterviewMessage>;
  userMessage: string;
  assistantMessage: string;
  mode: ProfileInterviewMode;
  profileComplete: boolean;
  previousProfileComplete?: boolean;
  now?: Date;
}): ProfileInterviewState {
  const combined: ProfileInterviewMessage[] = [
    ...sanitizeProfileHistory(opts.history),
    { role: 'user', content: sanitizeProfileMessageText(opts.userMessage) },
  ];
  const cleanAssistant = sanitizeProfileMessageText(opts.assistantMessage);
  if (cleanAssistant) {
    combined.push({ role: 'assistant', content: cleanAssistant });
  }
  const trimmed = combined.length > MAX_STORED_PROFILE_MESSAGES
    ? combined.slice(-MAX_STORED_PROFILE_MESSAGES)
    : combined;
  const completed = Boolean(opts.profileComplete || opts.previousProfileComplete);
  return {
    mode: completed ? 'continuation' : opts.mode,
    messages: trimmed,
    profileComplete: completed,
    updatedAt: (opts.now ?? new Date()).toISOString(),
  };
}

export interface ProfileInterviewStoreDeps {
  storeGet: <T>(namespace: string[], key: string) => Promise<T | null>;
  storePut: (namespace: string[], key: string, value: Record<string, unknown>) => Promise<void>;
  storeDelete: (namespace: string[], key: string) => Promise<void>;
}

async function defaultStoreDeps(): Promise<ProfileInterviewStoreDeps> {
  const mod = await import('./memory/context-store');
  return { storeGet: mod.storeGet, storePut: mod.storePut, storeDelete: mod.storeDelete };
}

export async function loadProfileInterviewState(
  userId: string,
  deps?: ProfileInterviewStoreDeps,
): Promise<ProfileInterviewState | null> {
  try {
    const { storeGet } = deps ?? await defaultStoreDeps();
    const raw = await storeGet<Record<string, unknown>>(
      profileInterviewNamespace(userId),
      PROFILE_INTERVIEW_STORE_KEY,
    );
    if (!raw || typeof raw !== 'object') return null;
    const messages = sanitizeProfileHistory(raw.messages);
    if (messages.length === 0) return null;
    return {
      mode: normalizeProfileMode(raw.mode),
      messages,
      profileComplete: Boolean(raw.profileComplete),
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
    };
  } catch {
    return null;
  }
}

export async function saveProfileInterviewState(
  userId: string,
  state: ProfileInterviewState,
  deps?: ProfileInterviewStoreDeps,
): Promise<void> {
  try {
    const { storePut } = deps ?? await defaultStoreDeps();
    await storePut(
      profileInterviewNamespace(userId),
      PROFILE_INTERVIEW_STORE_KEY,
      state as unknown as Record<string, unknown>,
    );
  } catch {
    /* best-effort persistence — never fail the interview turn */
  }
}

export async function clearProfileInterviewState(
  userId: string,
  deps?: ProfileInterviewStoreDeps,
): Promise<void> {
  const { storeDelete } = deps ?? await defaultStoreDeps();
  await storeDelete(profileInterviewNamespace(userId), PROFILE_INTERVIEW_STORE_KEY);
}

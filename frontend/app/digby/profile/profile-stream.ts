/**
 * Pure helpers for the /profile interview page:
 *   - incremental SSE frame parsing over fetch() ReadableStream (POST /profile/stream)
 *   - initial session hydration from saved transcript or existing memory facts
 *   - memory/complete tag stripping for streamed display text
 */

export interface ProfileChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface SavedProfileInterviewHistory {
  mode: 'setup' | 'continuation';
  messages: ProfileChatMessage[];
  profileComplete: boolean;
  updatedAt: string | null;
}

export type ProfileStreamEvent =
  | { type: 'chunk'; data: { content?: string } }
  | {
      type: 'complete';
      data: {
        message?: string;
        factsExtracted?: Record<string, string>;
        profileComplete?: boolean;
      };
    }
  | { type: 'error'; data: { message?: string } };

/** Strip inline [MEMORY:k=v] and [PROFILE_COMPLETE] markers from display text. */
export function stripProfileStreamTags(raw: string): string {
  return raw
    .replace(/\[MEMORY:[^\]]+\]/g, '')
    .replace(/\[PROFILE_COMPLETE\]/g, '')
    .trim();
}

/**
 * Incrementally parse SSE `data: {...}` lines from a chunked text buffer.
 * Handles CRLF/LF, chunk-boundary splits, and ignores `: keepalive` comments.
 */
export function parseProfileSseChunk(buffer: string): {
  events: ProfileStreamEvent[];
  rest: string;
} {
  const normalized = buffer.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const rest = lines.pop() ?? '';
  const events: ProfileStreamEvent[] = [];

  for (const line of lines) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload) continue;
    try {
      const parsed = JSON.parse(payload);
      if (parsed && typeof parsed === 'object' && typeof parsed.type === 'string') {
        events.push(parsed as ProfileStreamEvent);
      }
    } catch {
      /* ignore malformed frame */
    }
  }

  return { events, rest };
}

export interface InitialProfileSession {
  mode: 'idle' | 'setup' | 'continuation';
  messages: ProfileChatMessage[];
  profileComplete: boolean;
}

/**
 * Decide how /profile opens given the user's saved memory facts and optional
 * persisted interview transcript:
 *   1. If a persisted transcript exists, restore it verbatim so returning or
 *      reloading picks up right where the user left off (even mid-setup).
 *   2. Otherwise, if the user already has profile facts, open in continuation
 *      mode with a warm static greeting.
 *   3. Otherwise, show the idle welcome / "Start Profile Interview" state.
 */
export function resolveInitialProfileSession(opts: {
  loadedFacts: Record<string, string>;
  savedHistory: SavedProfileInterviewHistory | null;
  profileKeys: ReadonlyArray<string>;
  buildReturnGreeting: (facts: Record<string, string>, completionPct: number) => string;
}): InitialProfileSession {
  const { loadedFacts, savedHistory, profileKeys, buildReturnGreeting } = opts;

  if (savedHistory && Array.isArray(savedHistory.messages) && savedHistory.messages.length > 0) {
    const valid = savedHistory.messages.filter(
      (m): m is ProfileChatMessage =>
        Boolean(m) && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim().length > 0,
    );
    if (valid.length > 0) {
      return {
        mode: savedHistory.profileComplete ? 'continuation' : savedHistory.mode,
        messages: valid,
        profileComplete: Boolean(savedHistory.profileComplete),
      };
    }
  }

  const visibleKeys = profileKeys.filter((k) => k !== 'persona');
  const filledCount = visibleKeys.filter((k) => loadedFacts[k]).length;
  const hasName = Boolean(loadedFacts['name']);

  if ((hasName && filledCount >= 3) || filledCount >= 4) {
    const completionPct = Math.min(
      100,
      Math.round((profileKeys.filter((k) => loadedFacts[k]).length / profileKeys.length) * 100),
    );
    return {
      mode: 'continuation',
      messages: [{ role: 'assistant', content: buildReturnGreeting(loadedFacts, completionPct) }],
      profileComplete: false,
    };
  }

  return {
    mode: 'idle',
    messages: [],
    profileComplete: false,
  };
}

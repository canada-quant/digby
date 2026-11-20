/**
 * CHAT-14 — read the chat GET's additive `shared` field (present only for a
 * chat with members). Pure and tolerant: anything malformed reads as "not
 * shared", which is exactly the pre-CHAT-14 behaviour.
 */
import type { SharedChatSummary } from '@/lib/api/shared-chats';

export function sharedSummaryFrom(full: unknown): SharedChatSummary | null {
  const s = (full as { shared?: unknown } | null | undefined)?.shared as Partial<SharedChatSummary> | undefined;
  if (!s || typeof s !== 'object') return null;
  if (s.role !== 'owner' && s.role !== 'participant' && s.role !== 'viewer') return null;
  if (typeof s.ownerId !== 'string' || !s.ownerId) return null;
  return { role: s.role, memberCount: typeof s.memberCount === 'number' ? s.memberCount : 0, ownerId: s.ownerId };
}

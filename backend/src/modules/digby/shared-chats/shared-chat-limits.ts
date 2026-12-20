/**
 * CHAT-14 — live shared conversations: the vocabularies and bounds.
 *
 * Pure leaf (no imports): the service, the routes, the run seam and the tests
 * all read the same constants, so a bound can move in one place.
 */

/** What a member may do. The OWNER is not a member row — it is the chat's userId. */
export const CHAT_MEMBER_ROLES = ['participant', 'viewer'] as const;
export type ChatMemberRole = (typeof CHAT_MEMBER_ROLES)[number];

/** 'pending' grants nothing; only 'active' rows grant access. */
export const CHAT_MEMBER_STATUSES = ['pending', 'active'] as const;
export type ChatMemberStatus = (typeof CHAT_MEMBER_STATUSES)[number];

/** How the viewer relates to a shared chat (the owner included). */
export type SharedChatViewerRole = 'owner' | ChatMemberRole;

export function isChatMemberRole(x: unknown): x is ChatMemberRole {
  return typeof x === 'string' && (CHAT_MEMBER_ROLES as readonly string[]).includes(x);
}

export const SHARED_CHAT_LIMITS = Object.freeze({
  /** Members per chat, pending invites included. */
  membersMax: 25,
  /** An invite identifier (an email address or a username). */
  identifierMax: 320,
  /** Presence: a viewer heartbeat lives this long without a refresh. */
  presenceTtlMs: 35_000,
  /** Presence: "typing" lives this long without a refresh. */
  typingTtlMs: 7_000,
  /** The client heartbeat cadence the TTL above is sized for. */
  heartbeatMs: 15_000,
  /** People listed in one presence snapshot (the rest are counted, not named). */
  presenceMax: 30,
  /** Server keep-alive comment on the live stream. */
  keepaliveMs: 20_000,
});

/**
 * Why a chat cannot be shared with people (null = it can). Checked when the
 * owner invites AND on every member access, so a chat that later becomes
 * ghost (or is handed to an agent) stops being readable by its members at
 * once — without a migration or a sweep.
 */
export type SharedChatBlock = 'ghost' | 'named_agent' | 'supervisor' | 'coding';

/** Pure: the block reason for a chat row's flags. */
export function sharedChatBlockFor(chat: {
  ghostMode?: boolean | null;
  namedAgentId?: string | null;
  isSupervisor?: boolean | null;
  isProjectSupervisor?: boolean | null;
  coding?: boolean;
}): SharedChatBlock | null {
  if (chat.ghostMode === true) return 'ghost';
  if (chat.namedAgentId) return 'named_agent';
  if (chat.isSupervisor === true || chat.isProjectSupervisor === true) return 'supervisor';
  if (chat.coding === true) return 'coding';
  return null;
}

/** A shared chat's VIEWER tried to send (the stream's error frame; the UI shows its own catalog copy). */
export const SHARED_CHAT_VIEWER_CODE = 'SHARED_CHAT_VIEWER';
export const SHARED_CHAT_VIEWER_SEND_MESSAGE = 'You are a viewer in this shared conversation — you can read along but not send messages. Ask the owner to make you a participant.';

/** The refusal sentence for each block (API copy; the UI has its own catalog strings). */
export const SHARED_CHAT_BLOCK_MESSAGES: Record<SharedChatBlock, string> = {
  ghost: "Ghost chats are private and can't be shared with people.",
  // F1 (owner 2026-11-22, "everything is a chat"): named in chat words — a chat others can reach / that watches the inbox / shared with a team.
  named_agent: 'Chats that others can reach, that watch your inbox or that are shared with a team stay owner-only for now.',
  supervisor: "Supervisor chats can't be shared with people.",
  coding: "Coding sessions can't be shared with people.",
};

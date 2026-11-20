/**
 * CHAT-14 — live shared conversations: the REST client.
 *
 * The people of a chat (owner-managed invite / role / remove / settings), the
 * invitee side ("Shared with you": accept / decline / leave) and the presence
 * heartbeat. The live room itself is an EventSource (lib/chat-room.ts).
 */
import apiClient from '../api-client';

export type SharedChatRole = 'participant' | 'viewer';
export type SharedChatViewerRole = 'owner' | SharedChatRole;
export type SharedChatBlock = 'ghost' | 'named_agent' | 'supervisor' | 'coding';

export interface SharedPerson {
  userId: string;
  name: string;
  initials: string;
  avatar: string | null;
  /** Present for the owner's view only. */
  email?: string;
}

export interface ChatMember extends SharedPerson {
  role: SharedChatRole;
  status: 'pending' | 'active';
  invitedAt: string;
  acceptedAt: string | null;
}

export interface ChatPeople {
  chatId: string;
  viewerRole: SharedChatViewerRole;
  owner: SharedPerson;
  members: ChatMember[];
  settings: { participantsUseOwnerTools: boolean };
  block: SharedChatBlock | null;
  canManage: boolean;
  limits: { membersMax: number };
}

export interface SharedChatItem {
  chatId: string;
  title: string;
  owner: SharedPerson;
  role: SharedChatRole;
  status: 'pending' | 'active';
  invitedAt: string;
  updatedAt: string;
}

export interface PresenceViewer {
  userId: string;
  name: string;
  state: 'viewing' | 'typing';
  until: number;
  typingUntil?: number;
}

/** The additive `shared` field of the chat GET (only for a chat with members). */
export interface SharedChatSummary {
  role: SharedChatViewerRole;
  memberCount: number;
  ownerId: string;
}

const enc = encodeURIComponent;

export const sharedChatsApi = {
  people: async (chatId: string): Promise<ChatPeople> => {
    const r = await apiClient.get(`/crossmodel/chats/${enc(chatId)}/people`);
    return r.data.data as ChatPeople;
  },
  invite: async (chatId: string, identifier: string, role: SharedChatRole): Promise<ChatMember> => {
    const r = await apiClient.post(`/crossmodel/chats/${enc(chatId)}/people`, { identifier, role });
    return r.data.data as ChatMember;
  },
  setRole: async (chatId: string, userId: string, role: SharedChatRole): Promise<void> => {
    await apiClient.patch(`/crossmodel/chats/${enc(chatId)}/people/${enc(userId)}`, { role });
  },
  remove: async (chatId: string, userId: string): Promise<void> => {
    await apiClient.delete(`/crossmodel/chats/${enc(chatId)}/people/${enc(userId)}`);
  },
  setParticipantsUseOwnerTools: async (chatId: string, value: boolean): Promise<void> => {
    await apiClient.put(`/crossmodel/chats/${enc(chatId)}/share-settings`, { participantsUseOwnerTools: value });
  },
  sharedWithMe: async (): Promise<{ invites: SharedChatItem[]; chats: SharedChatItem[] }> => {
    const r = await apiClient.get('/crossmodel/shared-chats');
    return r.data.data as { invites: SharedChatItem[]; chats: SharedChatItem[] };
  },
  accept: async (chatId: string): Promise<{ role: SharedChatRole }> => {
    const r = await apiClient.post(`/crossmodel/shared-chats/${enc(chatId)}/accept`);
    return r.data.data as { role: SharedChatRole };
  },
  decline: async (chatId: string): Promise<void> => {
    await apiClient.post(`/crossmodel/shared-chats/${enc(chatId)}/decline`);
  },
  leave: async (chatId: string): Promise<void> => {
    await apiClient.post(`/crossmodel/shared-chats/${enc(chatId)}/leave`);
  },
  presence: async (chatId: string, typing?: boolean): Promise<PresenceViewer[]> => {
    const r = await apiClient.post(`/crossmodel/chats/${enc(chatId)}/presence`, typing === undefined ? {} : { typing });
    return (r.data?.data?.viewers ?? []) as PresenceViewer[];
  },
};

/** The server's message for a refused request (an AppError body), or null. */
export function sharedChatsErrorMessage(err: unknown): string | null {
  const m = (err as { response?: { data?: { error?: unknown } } })?.response?.data?.error;
  return typeof m === 'string' && m ? m : null;
}

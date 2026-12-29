/**
 * MERGE-1 leg (d) — PLAIN → EXPLICIT ATTACH → CODING → ESCALATION (PLAIN) → CODING
 * transcript continuity, pinned against the simplified `resolveSendProfile`.
 *
 * Workspaces are attached explicitly (`ensureChatWorkspaceState`, i.e. ⋯ → Attach
 * workspace / `attach_workspace`), never silently on a keyword. Once attached,
 * one chat alternates between `coding` and `chat` (Dig-deeper escalation) on the
 * same chatId and single `crossmodel_messages` transcript without losing history
 * or dropping its satellite.
 */

interface Msg { id: string; chatId: string; role: string; content: string; createdAt: number }
interface Satellite { id: string; projectId: string; userId: string; worktreePath: string | null }

function mockStore(): {
  messages: Msg[];
  satellites: Map<string, Satellite>;
  reset: () => void;
  append: (chatId: string, role: string, content: string) => Msg;
} {
  const g = globalThis as any;
  if (g.__contStore) return g.__contStore;
  const messages: Msg[] = [];
  const satellites = new Map<string, Satellite>();
  let seq = 0;
  const append = (chatId: string, role: string, content: string): Msg => {
    const m: Msg = { id: `m_${++seq}`, chatId, role, content, createdAt: seq };
    messages.push(m);
    return m;
  };
  const handle = {
    messages,
    satellites,
    append,
    reset: () => { messages.length = 0; satellites.clear(); seq = 0; },
  };
  g.__contStore = handle;
  return handle;
}

jest.mock('../../../config/database', () => {
  const store = mockStore();
  return {
    __esModule: true,
    default: {
      chatCodingState: {
        create: jest.fn(async ({ data }: any) => {
          const row: Satellite = {
            id: data.id, projectId: data.projectId, userId: data.userId,
            worktreePath: data.worktreePath ?? null,
          };
          store.satellites.set(row.id, row);
          return row;
        }),
      },
      crossModelMessage: {
        findMany: jest.fn(async ({ where }: any) =>
          store.messages.filter((m) => m.chatId === where.chatId).sort((a, b) => a.createdAt - b.createdAt)),
      },
    },
  };
});

jest.mock('../coding/coding-data.service', () => {
  const store = mockStore();
  const prismaDb = (require('../../../config/database') as any).default;
  return {
    __esModule: true,
    getChatCapability: jest.fn(async (chat: any) => {
      const s = store.satellites.get(chat.id);
      const hasWorkspaceState = !!s;
      const folderCodeCapable = !hasWorkspaceState && !!chat.projectId;
      return {
        codeCapable: hasWorkspaceState || folderCodeCapable,
        hasWorkspaceState,
        workspaceReady: hasWorkspaceState && !!s?.worktreePath,
      };
    }),
    ensureChatWorkspaceState: jest.fn(async (chat: any) => {
      const existing = store.satellites.get(chat.id);
      if (existing) return existing as any;
      return prismaDb.chatCodingState.create({
        data: {
          id: chat.id, projectId: chat.projectId, userId: chat.userId,
          title: chat.title, branch: `digby/session-${chat.id.slice(0, 8)}`,
          baseBranch: 'main', worktreePath: `/worktrees/${chat.id}`,
        },
      });
    }),
  };
});

import { resolveSendProfile } from './send-profile';
import { ensureChatWorkspaceState } from '../coding/coding-data.service';

const CHAT_ID = 'chat_round_trip';
const OWNER = 'user_owner';
const CODE_MSG = 'fix the bug in agent.ts';

const chat = () => ({ id: CHAT_ID, userId: OWNER, projectId: 'proj_ws', title: 'Round trip' });

beforeEach(() => {
  mockStore().reset();
  jest.clearAllMocks();
});

describe('MERGE-1 (d) plain → explicit attach → coding → plain transcript continuity', () => {
  it('one chat stays plain on code keywords until explicitly attached, then alternates coding ↔ chat without changing id or losing history', async () => {
    const store = mockStore();

    // ── TURN 1: plain chat, even with code keywords -> stays chat (no silent auto-attach) ──
    store.append(CHAT_ID, 'user', 'hello, fix the bug in agent.ts?');
    const t1 = await resolveSendProfile({ chat: chat(), senderUserId: OWNER, message: CODE_MSG });
    store.append(CHAT_ID, 'assistant', 'First answer, as a plain chat.');

    expect(t1.profile).toBe('chat');
    expect(t1.attached).toBe(false);
    expect(t1.declined).toBe('no_workspace');
    expect(store.satellites.has(CHAT_ID)).toBe(false);

    // ── EXPLICIT ATTACH (⋯ → Attach workspace / attach_workspace) ──
    await ensureChatWorkspaceState(chat());
    expect(store.satellites.has(CHAT_ID)).toBe(true);

    // ── TURN 2: satellite present -> routes coding ──
    store.append(CHAT_ID, 'user', 'now fix agent.ts');
    const t2 = await resolveSendProfile({ chat: chat(), senderUserId: OWNER, message: CODE_MSG });
    store.append(CHAT_ID, 'assistant', 'Second answer, from the coding harness.');

    expect(t2.profile).toBe('coding');
    expect(t2.attached).toBe(false);
    expect(t2.declined).toBeNull();
    expect(t2.capability.hasWorkspaceState).toBe(true);
    expect(store.satellites.size).toBe(1);

    // ── TURN 3: Dig-deeper ESCALATION — back to chat profile on the same chat ──
    store.append(CHAT_ID, 'user', 'dig deeper on that fix');
    const t3 = await resolveSendProfile({
      chat: chat(), senderUserId: OWNER, message: 'dig deeper on that fix', escalation: true,
    });
    store.append(CHAT_ID, 'assistant', 'Third answer, back on the chat path.');

    expect(t3.profile).toBe('chat');
    expect(t3.declined).toBe('escalation');
    expect(t3.attached).toBe(false);

    // Satellite survives escalation (per-send routing, never teardown).
    expect(store.satellites.has(CHAT_ID)).toBe(true);

    // Single transcript under one chatId, full ordered history, no duplicates.
    const all = await (require('../../../config/database') as any).default.crossModelMessage.findMany({ where: { chatId: CHAT_ID } });
    expect(new Set(all.map((m: Msg) => m.chatId))).toEqual(new Set([CHAT_ID]));
    expect(all.map((m: Msg) => m.content)).toEqual([
      'hello, fix the bug in agent.ts?',
      'First answer, as a plain chat.',
      'now fix agent.ts',
      'Second answer, from the coding harness.',
      'dig deeper on that fix',
      'Third answer, back on the chat path.',
    ]);
    expect(all).toHaveLength(6);
  });

  it('the chat returns to CODING after escalation — the round trip is reversible', async () => {
    const store = mockStore();
    await ensureChatWorkspaceState(chat());
    await resolveSendProfile({ chat: chat(), senderUserId: OWNER, message: 'dig deeper', escalation: true });

    const back = await resolveSendProfile({ chat: chat(), senderUserId: OWNER, message: CODE_MSG });
    expect(back.profile).toBe('coding');
    expect(back.attached).toBe(false);
    expect(store.satellites.size).toBe(1);
  });

  it('MUTATION PROOF: removing the satellite immediately returns subsequent sends to chat', async () => {
    const store = mockStore();
    await ensureChatWorkspaceState(chat());
    const t1 = await resolveSendProfile({ chat: chat(), senderUserId: OWNER, message: CODE_MSG });
    expect(t1.profile).toBe('coding');

    store.satellites.clear();

    const t2 = await resolveSendProfile({ chat: chat(), senderUserId: OWNER, message: CODE_MSG });
    expect(t2.profile).toBe('chat');
    expect(t2.declined).toBe('no_workspace');
  });

  it('an escalation on a chat that is ALREADY coding never routes to coding', async () => {
    await ensureChatWorkspaceState(chat());
    const esc = await resolveSendProfile({ chat: chat(), senderUserId: OWNER, message: CODE_MSG, escalation: true });
    expect(esc.profile).toBe('chat');
    expect(esc.declined).toBe('escalation');
  });
});

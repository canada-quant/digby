/**
 * CHAT-14 test kit — a small STATEFUL stand-in for the Prisma models the shared
 * conversation paths touch (users, chats, chat_members, chat_share_settings,
 * chat_coding_states), so the suites drive the REAL service / access code over
 * real state instead of call-by-call mocks.
 *
 * Usage (jest.mock factories cannot close over outer variables):
 *   jest.mock('../../../config/database', () => ({ __esModule: true, default: require('./shared-chats.testkit').fakeDb }));
 */

type Row = Record<string, any>;

export interface FakeState {
  users: Row[];
  chats: Row[];
  members: Row[];
  settings: Row[];
  coding: Set<string>;
  messages: Row[];
}

export const state: FakeState = { users: [], chats: [], members: [], settings: [], coding: new Set(), messages: [] };

let seq = 0;
const id = (p: string) => `${p}-${String(++seq).padStart(4, '0')}`;

export function resetFakeDb(): void {
  state.users = [];
  state.chats = [];
  state.members = [];
  state.settings = [];
  state.coding = new Set();
  state.messages = [];
}

export function addUser(u: Partial<Row> & { id: string; email: string }): Row {
  const row = { name: null, firstName: null, lastName: null, avatar: null, isChild: false, isActive: true, deletedAt: null, ...u };
  state.users.push(row);
  return row;
}

export function addChat(c: Partial<Row> & { id: string; userId: string }): Row {
  const row = {
    title: 'Trip planning', projectId: null, ghostMode: false, namedAgentId: null, isSupervisor: false, isProjectSupervisor: false,
    updatedAt: new Date('2026-11-20T10:00:00Z'), createdAt: new Date('2026-11-20T09:00:00Z'), mode: 'auto', ...c,
  };
  state.chats.push(row);
  return row;
}

export function addMember(m: { chatId: string; userId: string; role?: string; status?: string }): Row {
  const row = { id: id('cm'), role: 'participant', status: 'active', invitedById: 'owner', createdAt: new Date(), acceptedAt: null, updatedAt: new Date(), ...m };
  state.members.push(row);
  return row;
}

function pick(row: Row | undefined | null, select?: Row): Row | null {
  if (!row) return null;
  if (!select) return { ...row };
  const out: Row = {};
  for (const [k, v] of Object.entries(select)) {
    if (!v) continue;
    if (k === 'chat' && typeof v === 'object') out.chat = pick(state.chats.find((c) => c.id === row.chatId), (v as any).select);
    else if (k === 'user' && typeof v === 'object') out.user = pick(state.users.find((u) => u.id === (row.userId)), (v as any).select);
    else out[k] = row[k];
  }
  return out;
}

const matchStr = (val: string, cond: any): boolean => {
  if (cond === undefined) return true;
  if (typeof cond === 'string') return val === cond;
  if (cond.equals !== undefined) return cond.mode === 'insensitive' ? val.toLowerCase() === String(cond.equals).toLowerCase() : val === cond.equals;
  if (cond.startsWith !== undefined) return cond.mode === 'insensitive' ? val.toLowerCase().startsWith(String(cond.startsWith).toLowerCase()) : val.startsWith(cond.startsWith);
  if (cond.in) return cond.in.includes(val);
  return true;
};

function memberWhere(m: Row, where: Row = {}): boolean {
  if (where.chatId_userId) return m.chatId === where.chatId_userId.chatId && m.userId === where.chatId_userId.userId;
  if (where.id && m.id !== where.id) return false;
  if (where.chatId && m.chatId !== where.chatId) return false;
  if (where.userId && m.userId !== where.userId) return false;
  if (where.status && m.status !== where.status) return false;
  return true;
}

export const fakeDb: any = {
  user: {
    findUnique: async ({ where, select }: any) => pick(state.users.find((u) => (where.id ? u.id === where.id : u.email === where.email)), select),
    findFirst: async ({ where, select }: any) => pick(state.users.find((u) => matchStr(u.email, where.email)), select),
    findMany: async ({ where, select, take }: any) => state.users
      .filter((u) => (where?.id ? matchStr(u.id, where.id) : true) && (where?.email ? matchStr(u.email, where.email) : true))
      .slice(0, take ?? 1000)
      .map((u) => pick(u, select)),
  },
  crossModelChat: {
    findUnique: async ({ where, select }: any) => pick(state.chats.find((c) => c.id === where.id), select),
    findFirst: async ({ where, select }: any) => pick(state.chats.find((c) => c.id === where.id && (!where.userId || c.userId === where.userId)), select),
  },
  chatCodingState: {
    findUnique: async ({ where }: any) => (state.coding.has(where.id) ? { id: where.id } : null),
  },
  chatMember: {
    findUnique: async ({ where, select }: any) => pick(state.members.find((m) => memberWhere(m, where)), select),
    findUniqueOrThrow: async ({ where }: any) => {
      const r = state.members.find((m) => memberWhere(m, where));
      if (!r) throw new Error('not found');
      return { ...r };
    },
    findMany: async ({ where, select, take }: any) => state.members.filter((m) => memberWhere(m, where)).slice(0, take ?? 1000).map((m) => pick(m, select)),
    count: async ({ where }: any) => state.members.filter((m) => memberWhere(m, where)).length,
    create: async ({ data }: any) => {
      if (state.members.some((m) => m.chatId === data.chatId && m.userId === data.userId)) {
        const err: any = new Error('unique'); err.code = 'P2002'; throw err;
      }
      return addMember({ ...data });
    },
    update: async ({ where, data }: any) => {
      const r = state.members.find((m) => memberWhere(m, where));
      if (!r) throw new Error('not found');
      Object.assign(r, data, { updatedAt: new Date() });
      return { ...r };
    },
    delete: async ({ where }: any) => {
      const i = state.members.findIndex((m) => memberWhere(m, where));
      if (i < 0) throw new Error('not found');
      return state.members.splice(i, 1)[0];
    },
    deleteMany: async ({ where }: any) => {
      const before = state.members.length;
      state.members = state.members.filter((m) => !memberWhere(m, where));
      return { count: before - state.members.length };
    },
  },
  chatShareSettings: {
    findUnique: async ({ where, select }: any) => pick(state.settings.find((s) => s.chatId === where.chatId), select),
    upsert: async ({ where, create, update }: any) => {
      const r = state.settings.find((s) => s.chatId === where.chatId);
      if (r) { Object.assign(r, update); return { ...r }; }
      const row = { ...create };
      state.settings.push(row);
      return row;
    },
  },
  crossModelMessage: {
    findMany: async ({ where, take }: any) => state.messages.filter((m) => m.chatId === where.chatId && (!where.role || m.role === where.role)).slice(0, take ?? 1000),
    findUnique: async ({ where }: any) => state.messages.find((m) => m.id === where.id) ?? null,
  },
  projectMember: {
    findUnique: async () => null,
    findMany: async () => [],
  },
  pendingChatMessage: { findMany: async () => [] },
  chatFile: { findMany: async () => [] },
};

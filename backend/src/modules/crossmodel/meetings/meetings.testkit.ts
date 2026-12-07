/**
 * SUP-4 test fixture — an in-memory Prisma stand-in for the meetings code.
 *
 * WHERE clauses are evaluated by the SUP-2 testkit's `matches` (equals, in,
 * not, comparisons, contains, JSON path equals, OR / AND / NOT, the
 * namedAgent → owner / chats relations), so tenancy tests run against the
 * REAL queries. Adds what the meetings code uses on top: upsert, createMany,
 * `{ increment }` updates, select with the namedAgent.owner relation, P2002 on
 * the unique keys (meetings (agentId, calendarEventKey), transcript (meetingId,
 * seq)), $transaction(fn) and the cascades.
 */

import { matches, type FakeDb as AgentFakeDb } from '../named-agents/named-agents.testkit';

export type Row = Record<string, any>;

export interface MeetingsDb {
  user: Row[];
  namedAgent: Row[];
  crossModelChat: Row[];
  crossModelMessage: Row[];
  activity: Row[];
  meeting: Row[];
  meetingTranscriptLine: Row[];
  namedAgentMeetingSettings: Row[];
  namedAgentFinding: Row[];
  systemSetting: Row[];
}

export function emptyMeetingsDb(): MeetingsDb {
  return { user: [], namedAgent: [], crossModelChat: [], crossModelMessage: [], activity: [], meeting: [], meetingTranscriptLine: [], namedAgentMeetingSettings: [], namedAgentFinding: [], systemSetting: [] };
}

const UNIQUE: Partial<Record<keyof MeetingsDb, string[][]>> = {
  meeting: [['agentId', 'calendarEventKey']],
  meetingTranscriptLine: [['meetingId', 'seq']],
  namedAgentMeetingSettings: [['agentId']],
  namedAgentFinding: [['agentId', 'key']],
  systemSetting: [['key']],
};

const PK: Partial<Record<keyof MeetingsDb, string>> = { namedAgentMeetingSettings: 'agentId', systemSetting: 'key' };

const DEFAULTS: Partial<Record<keyof MeetingsDb, () => Row>> = {
  meeting: () => ({
    chatId: null, title: '', source: 'manual', calendarEventKey: null, scheduledStart: null, state: 'joining', endReason: null, error: null,
    participants: null, actionItems: null, decisions: null, segmentNotes: null, summary: null, summaryPostedAt: null,
    transcriptLineCount: 0, extractedThrough: 0, checkpointThrough: 0, eventCursor: 0, answersCount: 0, captionsSource: 'captions',
    pumpOwner: null, pumpLeaseUntil: null, joinedAt: null, endedAt: null,
  }),
  meetingTranscriptLine: () => ({ source: 'captions' }),
  namedAgent: () => ({ status: 'active', archivedAt: null, homeChatId: null, emoji: null, readsUserMemory: false, toolGroups: null }),
  namedAgentFinding: () => ({ status: 'open', snoozedUntil: null, summary: '', dueAt: null, action: null, escalatedAt: null, seenCount: 1, lastSeenAt: new Date(), resolvedAt: null }),
  crossModelChat: () => ({ namedAgentId: null, archivedAt: null, ghostMode: false, titlePinned: false }),
};

let seq = 0;
export const id = (prefix = 'a') => {
  seq += 1;
  const p = (prefix.charCodeAt(0) % 16).toString(16).repeat(8);
  return `${p}-0000-4000-8000-${seq.toString(16).padStart(12, '0')}`;
};

const prismaError = (code: string) => Object.assign(new Error(`prisma ${code}`), { code });

function project(db: MeetingsDb, model: string, row: Row, select: any): Row {
  if (!select) return { ...row };
  const out: Row = {};
  for (const [k, sel] of Object.entries(select)) {
    if (!sel) continue;
    if (model === 'namedAgent' && k === 'owner') {
      const u = db.user.find((x) => x.id === row.ownerId);
      out.owner = u ? project(db, 'user', u, (sel as any).select) : null;
      continue;
    }
    out[k] = row[k];
  }
  return out;
}

function sortRows(rows: Row[], orderBy: any): Row[] {
  const keys: Array<[string, 'asc' | 'desc']> = (Array.isArray(orderBy) ? orderBy : orderBy ? [orderBy] : [])
    .flatMap((o: any) => Object.entries(o) as Array<[string, 'asc' | 'desc']>);
  if (!keys.length) return rows;
  const v = (x: any) => (x instanceof Date ? x.getTime() : x);
  return [...rows].sort((a, b) => {
    for (const [k, dir] of keys) {
      const av = v(a[k]);
      const bv = v(b[k]);
      if (av === bv) continue;
      const c = av < bv ? -1 : 1;
      return dir === 'desc' ? -c : c;
    }
    return 0;
  });
}

function applyData(row: Row, data: Row): void {
  for (const [k, val] of Object.entries(data)) {
    if (val === undefined) continue;
    if (val && typeof val === 'object' && !Array.isArray(val) && !(val instanceof Date) && 'increment' in val) row[k] = (row[k] ?? 0) + (val as any).increment;
    else row[k] = val;
  }
}

function violates(db: MeetingsDb, model: keyof MeetingsDb, data: Row, self?: Row): boolean {
  for (const keys of UNIQUE[model] ?? []) {
    if (keys.some((k) => data[k] === null || data[k] === undefined)) continue;
    if ((db[model] as Row[]).some((r) => r !== self && keys.every((k) => r[k] === data[k]))) return true;
  }
  return false;
}

const m = (db: MeetingsDb, model: string, row: Row, where: any) => matches(db as unknown as AgentFakeDb, model, row, where);

export function makeMeetingsPrisma(getDb: () => MeetingsDb) {
  const model = (name: keyof MeetingsDb) => {
    const rows = () => getDb()[name] as Row[];
    const create = (data: Row) => {
      const db = getDb();
      const now = new Date(Date.now() + seq);
      const row: Row = { ...(PK[name] ? {} : { id: data.id ?? id(String(name)) }), createdAt: now, updatedAt: now, ...(DEFAULTS[name]?.() ?? {}) };
      applyData(row, data);
      if (violates(db, name, row)) throw prismaError('P2002');
      rows().push(row);
      return row;
    };
    return {
      findMany: async (args: any = {}) => {
        const db = getDb();
        let r = rows().filter((x) => m(db, name, x, args.where));
        r = sortRows(r, args.orderBy);
        if (args.take !== undefined) r = r.slice(0, args.take);
        return r.map((x) => project(db, name, x, args.select));
      },
      findFirst: async (args: any = {}) => {
        const db = getDb();
        const r = sortRows(rows().filter((x) => m(db, name, x, args.where)), args.orderBy)[0];
        return r ? project(db, name, r, args.select) : null;
      },
      findUnique: async (args: any = {}) => {
        const db = getDb();
        const r = rows().find((x) => m(db, name, x, args.where));
        return r ? project(db, name, r, args.select) : null;
      },
      count: async (args: any = {}) => rows().filter((x) => m(getDb(), name, x, args.where)).length,
      create: async (args: any) => project(getDb(), name, create(args.data), args.select),
      createMany: async (args: any) => {
        for (const d of args.data) create(d);
        return { count: args.data.length };
      },
      update: async (args: any) => {
        const db = getDb();
        const r = rows().find((x) => m(db, name, x, args.where));
        if (!r) throw prismaError('P2025');
        applyData(r, args.data);
        r.updatedAt = new Date(Date.now() + ++seq);
        return project(db, name, r, args.select);
      },
      updateMany: async (args: any) => {
        const db = getDb();
        const hit = rows().filter((x) => m(db, name, x, args.where));
        for (const r of hit) { applyData(r, args.data); r.updatedAt = new Date(Date.now() + ++seq); }
        return { count: hit.length };
      },
      upsert: async (args: any) => {
        const db = getDb();
        const r = rows().find((x) => m(db, name, x, args.where));
        if (r) { applyData(r, args.update); return project(db, name, r, args.select); }
        return project(db, name, create(args.create), args.select);
      },
      deleteMany: async (args: any) => {
        const db = getDb();
        const gone = rows().filter((x) => m(db, name, x, args.where));
        (db as any)[name] = rows().filter((x) => !gone.includes(x));
        if (name === 'meeting') {
          const ids = new Set(gone.map((g) => g.id));
          db.meetingTranscriptLine = db.meetingTranscriptLine.filter((l) => !ids.has(l.meetingId));
        }
        return { count: gone.length };
      },
    };
  };
  const client: any = {};
  for (const name of Object.keys(emptyMeetingsDb()) as Array<keyof MeetingsDb>) client[name] = model(name);
  client.$transaction = async (fn: any) => (typeof fn === 'function' ? fn(client) : Promise.all(fn));
  return client;
}

export const ALICE = 'a11ce000-0000-4000-8000-000000000001';
export const BOB = 'b0b00000-0000-4000-8000-000000000002';
export const KID = 'c1d00000-0000-4000-8000-000000000006';
export const ADMIN = 'ad300000-0000-4000-8000-000000000008';

/** Users (Alice, Bob, a kid, an admin) and one active agent for Alice with a home chat. */
export function seedMeetingsDb(): { db: MeetingsDb; agentId: string; homeChatId: string } {
  const db = emptyMeetingsDb();
  db.user.push(
    { id: ALICE, email: 'alice@acme.test', firstName: 'Alice', name: 'Alice Moreau', role: 'USER', isChild: false, isActive: true, deletedAt: null },
    { id: BOB, email: 'bob@other.test', firstName: 'Bob', name: 'Bob Ng', role: 'USER', isChild: false, isActive: true, deletedAt: null },
    { id: KID, email: 'kid@acme.test', firstName: 'Kit', name: 'Kit', role: 'USER', isChild: true, isActive: true, deletedAt: null },
    { id: ADMIN, email: 'admin@acme.test', firstName: 'Ada', name: 'Ada', role: 'ADMIN', isChild: false, isActive: true, deletedAt: null },
  );
  const agentId = 'a9e00000-0000-4000-8000-0000000000a1';
  const homeChatId = 'c4a70000-0000-4000-8000-0000000000c1';
  db.namedAgent.push({ id: agentId, ownerId: ALICE, name: 'Note taker', emoji: '📝', status: 'active', archivedAt: null, homeChatId, toolGroups: null, readsUserMemory: true });
  db.crossModelChat.push({ id: homeChatId, userId: ALICE, namedAgentId: agentId, ghostMode: false, archivedAt: null, title: '📝 Note taker' });
  return { db, agentId, homeChatId };
}

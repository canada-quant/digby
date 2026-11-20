/**
 * CHAT-15 test fixture — an in-memory Prisma stand-in for the notes code.
 *
 * Evaluates the WHERE clauses the notes service and tools actually send
 * (equality, null, { not: null }, { in }, { lt }, { contains, mode:
 * 'insensitive' }, { has }, OR / AND), orderBy (one field or a list), take,
 * select, the (noteId, version) and (noteId, chatId) unique keys (P2002), the
 * conditional updateMany the concurrency check relies on, and the cascades
 * (a note takes its revisions and chat links with it). Tenancy tests run
 * against the REAL queries.
 */

export type Row = Record<string, any>;

export interface NotesDb {
  user: Row[];
  crossModelChat: Row[];
  note: Row[];
  noteRevision: Row[];
  noteChatAttachment: Row[];
}

export function emptyNotesDb(): NotesDb {
  return { user: [], crossModelChat: [], note: [], noteRevision: [], noteChatAttachment: [] };
}

let seq = 0;
/** A uuid-shaped id (the routes validate the shape). */
export const id = (prefix = 'a') => {
  seq += 1;
  const p = (prefix.charCodeAt(0) % 16).toString(16).repeat(8);
  return `${p}-0000-4000-8000-${seq.toString(16).padStart(12, '0')}`;
};

export const ALICE = '11111111-1111-4111-8111-111111111111';
export const BOB = '22222222-2222-4222-8222-222222222222';
export const KID = '33333333-3333-4333-8333-333333333333';

const UNIQUE: Partial<Record<keyof NotesDb, string[][]>> = {
  noteRevision: [['noteId', 'version']],
  noteChatAttachment: [['noteId', 'chatId']],
};

const DEFAULTS: Partial<Record<keyof NotesDb, () => Row>> = {
  note: () => ({ folder: null, tags: [], pinned: false, archivedAt: null, version: 1, createdVia: 'user', createdInChatId: null, createdByAgentId: null }),
  noteRevision: () => ({ chatId: null, summary: null }),
  crossModelChat: () => ({ ghostMode: false, namedAgentId: null, title: 'A chat' }),
  user: () => ({ isChild: false }),
};

const prismaError = (code: string) => Object.assign(new Error(`prisma ${code}`), { code });

function matchValue(v: any, cond: any): boolean {
  if (cond === null) return v === null || v === undefined;
  if (cond instanceof Date) return v instanceof Date && v.getTime() === cond.getTime();
  if (typeof cond !== 'object' || Array.isArray(cond)) return v === cond;
  for (const [op, arg] of Object.entries(cond)) {
    if (arg === undefined) continue;
    switch (op) {
      case 'equals': if (v !== arg) return false; break;
      case 'not': if (arg === null ? v === null || v === undefined : v === arg) return false; break;
      case 'in': if (!(arg as any[]).includes(v)) return false; break;
      case 'lt': if (!(v < (arg as any))) return false; break;
      case 'gt': if (!(v > (arg as any))) return false; break;
      case 'has': if (!Array.isArray(v) || !v.includes(arg)) return false; break;
      case 'contains': {
        const insensitive = (cond as any).mode === 'insensitive';
        const hay = String(v ?? '');
        if (insensitive ? !hay.toLowerCase().includes(String(arg).toLowerCase()) : !hay.includes(String(arg))) return false;
        break;
      }
      case 'mode': break;
      default: throw new Error(`notes testkit: unsupported operator ${op}`);
    }
  }
  return true;
}

export function matches(row: Row, where: any): boolean {
  if (!where) return true;
  for (const [k, cond] of Object.entries(where)) {
    if (cond === undefined) continue;
    if (k === 'OR') { if (!(cond as any[]).some((w) => matches(row, w))) return false; continue; }
    if (k === 'AND') { if (!(Array.isArray(cond) ? cond : [cond]).every((w) => matches(row, w))) return false; continue; }
    if (!matchValue(row[k], cond)) return false;
  }
  return true;
}

function project(row: Row, select: any): Row {
  const copy = (v: any) => (Array.isArray(v) ? [...v] : v);
  if (!select) return Object.fromEntries(Object.entries(row).map(([k, v]) => [k, copy(v)]));
  const out: Row = {};
  for (const [k, sel] of Object.entries(select)) if (sel) out[k] = copy(row[k]);
  return out;
}

function sortRows(rows: Row[], orderBy: any): Row[] {
  const keys: Array<[string, 'asc' | 'desc']> = (Array.isArray(orderBy) ? orderBy : orderBy ? [orderBy] : [])
    .flatMap((o: any) => Object.entries(o) as Array<[string, 'asc' | 'desc']>);
  if (!keys.length) return rows;
  const val = (v: any) => (v instanceof Date ? v.getTime() : typeof v === 'boolean' ? (v ? 1 : 0) : v);
  return [...rows].sort((a, b) => {
    for (const [k, dir] of keys) {
      const x = val(a[k]);
      const y = val(b[k]);
      if (x === y) continue;
      const c = x < y ? -1 : 1;
      return dir === 'desc' ? -c : c;
    }
    return 0;
  });
}

export function makeNotesPrisma(getDb: () => NotesDb, extra: Record<string, unknown> = {}): any {
  const model = (name: keyof NotesDb) => {
    const rows = () => getDb()[name];
    const checkUnique = (row: Row, ignore?: Row) => {
      for (const keys of UNIQUE[name] ?? []) {
        if (rows().some((r) => r !== ignore && keys.every((k) => r[k] === row[k]))) throw prismaError('P2002');
      }
    };
    const cascade = (removed: Row[]) => {
      if (name !== 'note') return;
      const ids = new Set(removed.map((r) => r.id));
      const db = getDb();
      db.noteRevision = db.noteRevision.filter((r) => !ids.has(r.noteId));
      db.noteChatAttachment = db.noteChatAttachment.filter((r) => !ids.has(r.noteId));
    };
    return {
      findFirst: async (args: any = {}) => {
        const hit = sortRows(rows().filter((r) => matches(r, args.where)), args.orderBy)[0];
        return hit ? project(hit, args.select) : null;
      },
      findUnique: async (args: any = {}) => {
        const hit = rows().find((r) => matches(r, args.where));
        return hit ? project(hit, args.select) : null;
      },
      findMany: async (args: any = {}) => {
        let out = sortRows(rows().filter((r) => matches(r, args.where)), args.orderBy);
        if (typeof args.take === 'number') out = out.slice(0, args.take);
        return out.map((r) => project(r, args.select));
      },
      count: async (args: any = {}) => rows().filter((r) => matches(r, args.where)).length,
      create: async (args: any) => {
        const now = new Date();
        const row: Row = { id: id(String(name)), createdAt: now, ...(name === 'note' ? { updatedAt: now } : {}), ...(DEFAULTS[name]?.() ?? {}), ...args.data };
        checkUnique(row);
        rows().push(row);
        return project(row, args.select);
      },
      update: async (args: any) => {
        const row = rows().find((r) => matches(r, args.where));
        if (!row) throw prismaError('P2025');
        Object.assign(row, args.data, name === 'note' ? { updatedAt: new Date() } : {});
        return project(row, args.select);
      },
      updateMany: async (args: any) => {
        const hit = rows().filter((r) => matches(r, args.where));
        for (const row of hit) Object.assign(row, args.data, name === 'note' ? { updatedAt: new Date() } : {});
        return { count: hit.length };
      },
      deleteMany: async (args: any = {}) => {
        const db = getDb();
        const removed = rows().filter((r) => matches(r, args.where));
        (db as any)[name] = rows().filter((r) => !removed.includes(r));
        cascade(removed);
        return { count: removed.length };
      },
    };
  };
  return {
    user: model('user'),
    crossModelChat: model('crossModelChat'),
    note: model('note'),
    noteRevision: model('noteRevision'),
    noteChatAttachment: model('noteChatAttachment'),
    $transaction: async (fn: any) => (typeof fn === 'function' ? fn(makeNotesPrisma(getDb, extra)) : Promise.all(fn)),
    ...extra,
  };
}

/** Alice (adult), Bob (adult), a kid; a chat each for Alice and Bob, plus Alice's ghost chat and an agent chat. */
export function seedNotesDb(db: NotesDb): { aliceChat: string; bobChat: string; ghostChat: string; agentChat: string; agentId: string } {
  db.user.push({ id: ALICE, isChild: false }, { id: BOB, isChild: false }, { id: KID, isChild: true });
  const aliceChat = id('c');
  const bobChat = id('c');
  const ghostChat = id('c');
  const agentChat = id('c');
  const agentId = id('g');
  db.crossModelChat.push(
    { id: aliceChat, userId: ALICE, title: 'Trip planning', ghostMode: false, namedAgentId: null },
    { id: bobChat, userId: BOB, title: 'Bob chat', ghostMode: false, namedAgentId: null },
    { id: ghostChat, userId: ALICE, title: 'Private', ghostMode: true, namedAgentId: null },
    { id: agentChat, userId: ALICE, title: 'Agent home', ghostMode: false, namedAgentId: agentId },
  );
  return { aliceChat, bobChat, ghostChat, agentChat, agentId };
}

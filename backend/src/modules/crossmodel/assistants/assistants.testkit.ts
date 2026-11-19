/**
 * CHAT-11 test fixture — a small in-memory Prisma stand-in that EVALUATES the
 * WHERE clauses the assistants service builds (equals, in, not, contains /
 * equals insensitive, has, OR / AND, relation filters with some / every /
 * none, nested to-one relations, null checks). The access matrix is therefore
 * tested against the real queries, not a re-implementation of them.
 *
 * Supported models: user, membership, organization, scimGroup, assistant,
 * assistantShare, projectDocument. Unique keys raise P2002 like the database;
 * deleting an assistant cascades its shares and NULLs chats' assistantId (the
 * migration's FK behaviour).
 */

export type Row = Record<string, any>;

export interface FakeDb {
  user: Row[];
  membership: Row[];
  organization: Row[];
  scimGroup: Row[];
  assistant: Row[];
  assistantShare: Row[];
  projectDocument: Row[];
  chat: Row[];
}

export function emptyDb(): FakeDb {
  return { user: [], membership: [], organization: [], scimGroup: [], assistant: [], assistantShare: [], projectDocument: [], chat: [] };
}

type RelDef = { model: keyof FakeDb; resolve: (db: FakeDb, row: Row) => Row | Row[] | null };

const RELATIONS: Record<string, Record<string, RelDef>> = {
  assistant: {
    shares: { model: 'assistantShare', resolve: (db, r) => db.assistantShare.filter((s) => s.assistantId === r.id) },
    owner: { model: 'user', resolve: (db, r) => db.user.find((u) => u.id === r.ownerId) ?? null },
  },
  assistantShare: {
    user: { model: 'user', resolve: (db, r) => (r.userId ? db.user.find((u) => u.id === r.userId) ?? null : null) },
    assistant: { model: 'assistant', resolve: (db, r) => db.assistant.find((a) => a.id === r.assistantId) ?? null },
  },
  user: {
    memberships: { model: 'membership', resolve: (db, r) => db.membership.filter((m) => m.userId === r.id) },
  },
  membership: {
    organization: { model: 'organization', resolve: (db, r) => db.organization.find((o) => o.id === r.organizationId) ?? null },
  },
};

const isPlainObject = (v: unknown): v is Record<string, any> =>
  !!v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date);

function matchValue(v: any, cond: any): boolean {
  if (cond === null) return v === null || v === undefined;
  if (!isPlainObject(cond)) return v === cond;
  const insensitive = cond.mode === 'insensitive';
  const norm = (x: any) => (insensitive && typeof x === 'string' ? x.toLowerCase() : x);
  for (const [op, arg] of Object.entries(cond)) {
    switch (op) {
      case 'mode':
        break;
      case 'equals':
        if (norm(v) !== norm(arg)) return false;
        break;
      case 'in':
        if (!(arg as any[]).map(norm).includes(norm(v))) return false;
        break;
      case 'not':
        if (isPlainObject(arg) ? matchValue(v, arg) : arg === null ? v === null || v === undefined : v === arg) return false;
        break;
      case 'contains':
        if (typeof v !== 'string' || !norm(v).includes(norm(arg))) return false;
        break;
      case 'has':
        if (!Array.isArray(v) || !v.includes(arg)) return false;
        break;
      case 'gte':
        if (!(v >= arg)) return false;
        break;
      default:
        throw new Error(`fake-prisma: unsupported operator ${op}`);
    }
  }
  return true;
}

export function matches(db: FakeDb, model: string, row: Row, where: any): boolean {
  if (!where) return true;
  for (const [k, cond] of Object.entries(where)) {
    if (cond === undefined) continue;
    if (k === 'OR') {
      if (!(cond as any[]).some((w) => matches(db, model, row, w))) return false;
      continue;
    }
    if (k === 'AND') {
      if (!(cond as any[]).every((w) => matches(db, model, row, w))) return false;
      continue;
    }
    if (k === 'NOT') {
      if (matches(db, model, row, cond)) return false;
      continue;
    }
    const rel = RELATIONS[model]?.[k];
    if (rel) {
      const val = rel.resolve(db, row);
      if (Array.isArray(val)) {
        const c = cond as any;
        if (c.some && !val.some((r) => matches(db, rel.model, r, c.some))) return false;
        if (c.every && !val.every((r) => matches(db, rel.model, r, c.every))) return false;
        if (c.none && val.some((r) => matches(db, rel.model, r, c.none))) return false;
      } else if (!val || !matches(db, rel.model, val, cond)) {
        return false;
      }
      continue;
    }
    if (!matchValue(row[k], cond)) return false;
  }
  return true;
}

function project(db: FakeDb, model: string, row: Row, select: any): Row {
  if (!select) {
    const out: Row = {};
    for (const [k, v] of Object.entries(row)) out[k] = Array.isArray(v) ? [...v] : v;
    return out;
  }
  const out: Row = {};
  for (const [k, sel] of Object.entries(select)) {
    if (!sel) continue;
    const rel = RELATIONS[model]?.[k];
    if (rel) {
      const val = rel.resolve(db, row);
      const inner = sel === true ? undefined : (sel as any).select;
      out[k] = Array.isArray(val) ? val.map((r) => project(db, rel.model, r, inner)) : val ? project(db, rel.model, val, inner) : null;
    } else {
      out[k] = Array.isArray(row[k]) ? [...row[k]] : row[k];
    }
  }
  return out;
}

function sortRows(rows: Row[], orderBy: any): Row[] {
  const keys: Array<[string, 'asc' | 'desc']> = (Array.isArray(orderBy) ? orderBy : orderBy ? [orderBy] : [])
    .flatMap((o: any) => Object.entries(o) as Array<[string, 'asc' | 'desc']>);
  if (!keys.length) return rows;
  return [...rows].sort((a, b) => {
    for (const [k, dir] of keys) {
      const av = a[k] instanceof Date ? a[k].getTime() : a[k];
      const bv = b[k] instanceof Date ? b[k].getTime() : b[k];
      if (av === bv) continue;
      const cmp = av < bv ? -1 : 1;
      return dir === 'desc' ? -cmp : cmp;
    }
    return 0;
  });
}

const prismaError = (code: string) => Object.assign(new Error(`prisma ${code}`), { code });

let seq = 0;
export const fakeId = (prefix = 'f') => {
  seq += 1;
  const hex = seq.toString(16).padStart(12, '0');
  const p = (prefix.charCodeAt(0) % 16).toString(16).repeat(8);
  return `${p}-0000-4000-8000-${hex}`;
};

const UNIQUE: Record<string, string[][]> = {
  assistantShare: [['assistantId', 'userId'], ['assistantId', 'groupId']],
  user: [['email']],
};

function violatesUnique(db: FakeDb, model: keyof FakeDb, data: Row, self?: Row): boolean {
  for (const keys of UNIQUE[model] ?? []) {
    if (keys.some((k) => data[k] === null || data[k] === undefined)) continue;
    if ((db[model] as Row[]).some((r) => r !== self && keys.every((k) => r[k] === data[k]))) return true;
  }
  return false;
}

/** The Prisma JSON-null sentinel the service writes to clear a Json column (set by makeFakePrisma). */
let dbNullSentinel: unknown = Symbol('unset');

/** Normalize Prisma write values (the DbNull sentinel → null; undefined → untouched). */
function writeValues(data: Row): Row {
  const out: Row = {};
  for (const [k, v] of Object.entries(data)) {
    if (v === undefined) continue;
    out[k] = v === dbNullSentinel ? null : v;
  }
  return out;
}

const DEFAULTS: Partial<Record<keyof FakeDb, () => Row>> = {
  assistant: () => ({ description: '', emoji: null, instructions: '', starters: [], knowledgeDocumentIds: [], toolGroups: null, model: null, modelSetById: null, visibility: 'private', organizationId: null }),
  assistantShare: () => ({ userId: null, groupId: null }),
};

export function makeFakePrisma(getDb: () => FakeDb, opts: { dbNull?: unknown } = {}) {
  if (opts.dbNull !== undefined) dbNullSentinel = opts.dbNull;
  const model = (name: keyof FakeDb) => ({
    findMany: async (args: any = {}) => {
      const db = getDb();
      let rows = (db[name] as Row[]).filter((r) => matches(db, name, r, args.where));
      rows = sortRows(rows, args.orderBy);
      if (args.skip) rows = rows.slice(args.skip);
      if (args.take !== undefined) rows = rows.slice(0, args.take);
      return rows.map((r) => project(db, name, r, args.select));
    },
    findFirst: async (args: any = {}) => {
      const db = getDb();
      const rows = sortRows((db[name] as Row[]).filter((r) => matches(db, name, r, args.where)), args.orderBy);
      return rows[0] ? project(db, name, rows[0], args.select) : null;
    },
    findUnique: async (args: any = {}) => {
      const db = getDb();
      const r = (db[name] as Row[]).find((x) => matches(db, name, x, args.where));
      return r ? project(db, name, r, args.select) : null;
    },
    count: async (args: any = {}) => {
      const db = getDb();
      return (db[name] as Row[]).filter((r) => matches(db, name, r, args.where)).length;
    },
    create: async (args: any) => {
      const db = getDb();
      const now = new Date(Date.now() + seq);
      const data = writeValues(args.data);
      if (violatesUnique(db, name, data)) throw prismaError('P2002');
      const row: Row = { id: fakeId(String(name)), createdAt: now, updatedAt: now, ...(DEFAULTS[name]?.() ?? {}), ...data };
      (db[name] as Row[]).push(row);
      return project(db, name, row, args.select);
    },
    update: async (args: any) => {
      const db = getDb();
      const r = (db[name] as Row[]).find((x) => matches(db, name, x, args.where));
      if (!r) throw prismaError('P2025');
      Object.assign(r, writeValues(args.data), { updatedAt: new Date(Date.now() + ++seq) });
      return project(db, name, r, args.select);
    },
    updateMany: async (args: any) => {
      const db = getDb();
      const rows = (db[name] as Row[]).filter((x) => matches(db, name, x, args.where));
      for (const r of rows) Object.assign(r, writeValues(args.data), { updatedAt: new Date(Date.now() + ++seq) });
      return { count: rows.length };
    },
    deleteMany: async (args: any) => {
      const db = getDb();
      const gone = (db[name] as Row[]).filter((x) => matches(db, name, x, args.where));
      (db as any)[name] = (db[name] as Row[]).filter((x) => !gone.includes(x));
      if (name === 'assistant') {
        const ids = new Set(gone.map((g) => g.id));
        db.assistantShare = db.assistantShare.filter((s) => !ids.has(s.assistantId)); // ON DELETE CASCADE
        for (const c of db.chat) if (ids.has(c.assistantId)) c.assistantId = null; // ON DELETE SET NULL
      }
      return { count: gone.length };
    },
  });
  const client: any = {
    user: model('user'),
    membership: model('membership'),
    organization: model('organization'),
    scimGroup: model('scimGroup'),
    assistant: model('assistant'),
    assistantShare: model('assistantShare'),
    projectDocument: model('projectDocument'),
    $executeRawUnsafe: jest.fn(async () => 1),
  };
  client.$transaction = jest.fn(async (fn: (tx: any) => Promise<unknown>) => fn(client));
  return client;
}

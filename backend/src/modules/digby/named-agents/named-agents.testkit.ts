/**
 * SUP-2 test fixture — a small in-memory Prisma stand-in that EVALUATES the
 * WHERE clauses the named-agents code builds (equals, in, not, gt / gte / lt /
 * lte, contains, JSON path equals, OR / AND / NOT, to-many relation filters
 * with some / every / none, to-one relations, null checks), honours orderBy /
 * skip / take / select (nested relation selects, with a relation `where`),
 * raises P2002 on the unique keys and applies the migration's FK behaviour
 * (an agent's memories cascade; a deleted chat NULLs homeChatId). The tenancy
 * and isolation tests therefore run against the REAL queries.
 *
 * Models: user, namedAgent, namedAgentMemory, crossModelChat, chatSchedule,
 * pendingConfirmation, ownerQuestion, crossModelMessage, runToolReceipt,
 * activity, pendingChatMessage — and, for SUP-3 (agents in channels),
 * inboundThread, inboundMessage, inboundChannelLink (compound unique keys,
 * upsert, `startsWith`, and JSONB `array_contains` containment) — and, for
 * SUP-5 (proactive agents), namedAgentProactive, namedAgentFinding and
 * userMemory (plus Prisma's `{ increment: n }` number update) — and, for
 * SUP-6 (team agents), organization, membership, namedAgentTeam,
 * namedAgentMember, namedAgentLearning and loopMetric.
 */

export type Row = Record<string, any>;

export interface FakeDb {
  user: Row[];
  namedAgent: Row[];
  namedAgentMemory: Row[];
  crossModelChat: Row[];
  chatSchedule: Row[];
  pendingConfirmation: Row[];
  ownerQuestion: Row[];
  crossModelMessage: Row[];
  runToolReceipt: Row[];
  activity: Row[];
  pendingChatMessage: Row[];
  inboundThread: Row[];
  inboundMessage: Row[];
  inboundChannelLink: Row[];
  /** SUP-5: proactive settings and findings. */
  namedAgentProactive: Row[];
  namedAgentFinding: Row[];
  userMemory: Row[];
  /** SUP-6: teams (organizations), memberships, team settings, grants, learnings, spend rows. */
  organization: Row[];
  membership: Row[];
  namedAgentTeam: Row[];
  namedAgentMember: Row[];
  namedAgentLearning: Row[];
  loopMetric: Row[];
}

export function emptyDb(): FakeDb {
  return {
    user: [], namedAgent: [], namedAgentMemory: [], crossModelChat: [], chatSchedule: [], pendingConfirmation: [],
    ownerQuestion: [], crossModelMessage: [], runToolReceipt: [], activity: [], pendingChatMessage: [],
    inboundThread: [], inboundMessage: [], inboundChannelLink: [],
    namedAgentProactive: [], namedAgentFinding: [], userMemory: [],
    organization: [], membership: [], namedAgentTeam: [], namedAgentMember: [], namedAgentLearning: [], loopMetric: [],
  };
}

/** JSONB containment (`@>`): every key of `want` is in `have`, recursively; an array contains each wanted element. */
function jsonContains(have: any, want: any): boolean {
  if (Array.isArray(want)) return Array.isArray(have) && want.every((w) => have.some((h: any) => jsonContains(h, w)));
  if (want && typeof want === 'object') return !!have && typeof have === 'object' && !Array.isArray(have) && Object.entries(want).every(([k, v]) => jsonContains(have[k], v));
  return have === want;
}

type RelDef = { model: keyof FakeDb; many: boolean; resolve: (db: FakeDb, row: Row) => Row | Row[] | null };

const RELATIONS: Record<string, Record<string, RelDef>> = {
  namedAgent: {
    owner: { model: 'user', many: false, resolve: (db, r) => db.user.find((u) => u.id === r.ownerId) ?? null },
    chats: { model: 'crossModelChat', many: true, resolve: (db, r) => db.crossModelChat.filter((c) => c.namedAgentId === r.id) },
    memories: { model: 'namedAgentMemory', many: true, resolve: (db, r) => db.namedAgentMemory.filter((m) => m.agentId === r.id) },
    homeChat: { model: 'crossModelChat', many: false, resolve: (db, r) => db.crossModelChat.find((c) => c.id === r.homeChatId) ?? null },
  },
  crossModelChat: {
    namedAgent: { model: 'namedAgent', many: false, resolve: (db, r) => db.namedAgent.find((a) => a.id === r.namedAgentId) ?? null },
  },
};

const isPlainObject = (v: unknown): v is Record<string, any> =>
  !!v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date);

const cmp = (v: any) => (v instanceof Date ? v.getTime() : v);

function matchValue(v: any, cond: any): boolean {
  if (cond === null) return v === null || v === undefined;
  if (cond instanceof Date) return cmp(v) === cond.getTime();
  if (!isPlainObject(cond)) return v === cond;
  if (Array.isArray(cond.path)) {
    let cur = v;
    for (const p of cond.path) cur = cur && typeof cur === 'object' ? cur[p] : undefined;
    if ('equals' in cond && cur !== cond.equals) return false;
    return true;
  }
  const insensitive = cond.mode === 'insensitive';
  const norm = (x: any) => (insensitive && typeof x === 'string' ? x.toLowerCase() : x);
  for (const [op, arg] of Object.entries(cond)) {
    switch (op) {
      case 'mode':
        break;
      case 'equals':
        if (norm(cmp(v)) !== norm(cmp(arg))) return false;
        break;
      case 'in':
        if (!(arg as any[]).map(norm).includes(norm(v))) return false;
        break;
      case 'notIn':
        if ((arg as any[]).map(norm).includes(norm(v))) return false;
        break;
      case 'not':
        if (isPlainObject(arg) ? matchValue(v, arg) : arg === null ? v === null || v === undefined : cmp(v) === cmp(arg)) return false;
        break;
      case 'contains':
        if (typeof v !== 'string' || !norm(v).includes(norm(arg))) return false;
        break;
      case 'startsWith':
        if (typeof v !== 'string' || !norm(v).startsWith(norm(arg))) return false;
        break;
      case 'array_contains':
        if (!jsonContains(v, arg)) return false;
        break;
      case 'has':
        if (!Array.isArray(v) || !v.includes(arg)) return false;
        break;
      case 'gt':
        if (!(cmp(v) > cmp(arg))) return false;
        break;
      case 'gte':
        if (!(cmp(v) >= cmp(arg))) return false;
        break;
      case 'lt':
        if (!(cmp(v) < cmp(arg))) return false;
        break;
      case 'lte':
        if (!(cmp(v) <= cmp(arg))) return false;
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
      if (!(Array.isArray(cond) ? cond : [cond]).every((w) => matches(db, model, row, w))) return false;
      continue;
    }
    if (k === 'NOT') {
      if (matches(db, model, row, cond)) return false;
      continue;
    }
    // A compound unique selector ({ userId_channel: { userId, channel } }).
    if (k.includes('_') && isPlainObject(cond) && Object.keys(cond).length > 1 && Object.keys(cond).every((f) => k.split('_').includes(f))) {
      if (!matches(db, model, row, cond)) return false;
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
      let val = rel.resolve(db, row);
      const inner = sel === true ? undefined : (sel as any).select;
      if (Array.isArray(val) && sel !== true && (sel as any).where) val = val.filter((r) => matches(db, rel.model, r, (sel as any).where));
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
      const av = cmp(a[k]);
      const bv = cmp(b[k]);
      if (av === bv) continue;
      const c = av < bv ? -1 : 1;
      return dir === 'desc' ? -c : c;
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

const UNIQUE: Partial<Record<keyof FakeDb, string[][]>> = {
  namedAgentMemory: [['agentId', 'key']],
  namedAgent: [['homeChatId']],
  user: [['email']],
  inboundThread: [['userId', 'channel', 'externalThreadId']],
  inboundMessage: [['channel', 'providerMessageId']],
  inboundChannelLink: [['channel', 'externalUserId']],
  namedAgentProactive: [['agentId']],
  namedAgentFinding: [['agentId', 'key']],
  userMemory: [['userId']],
  membership: [['userId', 'organizationId']],
  namedAgentTeam: [['agentId']],
  namedAgentMember: [['agentId', 'userId']],
};

function violatesUnique(db: FakeDb, model: keyof FakeDb, data: Row, self?: Row): boolean {
  for (const keys of UNIQUE[model] ?? []) {
    if (keys.some((k) => data[k] === null || data[k] === undefined)) continue;
    if ((db[model] as Row[]).some((r) => r !== self && keys.every((k) => r[k] === data[k]))) return true;
  }
  return false;
}

let dbNullSentinel: unknown = Symbol('unset');

function writeValues(data: Row, current?: Row): Row {
  const out: Row = {};
  for (const [k, v] of Object.entries(data)) {
    if (v === undefined) continue;
    // Prisma's atomic number operation ({ increment: n }) — SUP-5's seenCount.
    if (isPlainObject(v) && Object.keys(v).length === 1 && typeof v.increment === 'number') {
      out[k] = (Number(current?.[k]) || 0) + v.increment;
      continue;
    }
    out[k] = v === dbNullSentinel ? null : v;
  }
  return out;
}

const DEFAULTS: Partial<Record<keyof FakeDb, () => Row>> = {
  namedAgent: () => ({
    description: '', emoji: null, color: null, instructions: '', toolGroups: null, model: null, modelSetById: null,
    approvalRules: null, readsUserMemory: false, status: 'active', statusChangedAt: null, homeChatId: null,
    lastHandoffAt: null, channelBindings: null, organizationId: null, archivedAt: null,
  }),
  namedAgentMemory: () => ({ source: 'agent', chatId: null, sharedAt: null, channelShareable: false }),
  inboundMessage: () => ({ userId: null, chatId: null, replyTarget: null, repliedAt: null }),
  crossModelChat: () => ({ namedAgentId: null, archivedAt: null, ghostMode: false, titlePinned: false }),
  namedAgentProactive: () => ({ enabled: false, settings: null, scheduleId: null, passStartedAt: null, lastPassAt: null, lastPassStatus: null, lastPassStats: null }),
  namedAgentFinding: () => ({ status: 'open', snoozedUntil: null, summary: '', dueAt: null, action: null, escalatedAt: null, seenCount: 1, resolvedAt: null }),
  organization: () => ({ personal: false, suspended: false }),
  membership: () => ({ role: 'MEMBER', isDefault: false, deactivatedAt: null }),
  namedAgentTeam: () => ({ defaultRole: 'none', appIdentities: null, publishedAt: null, publishedById: null, firstPublishedAt: null, unpublishedAt: null, unpublishReason: null, lastOrganizationId: null }),
  namedAgentMember: () => ({ addedById: null }),
  namedAgentLearning: () => ({ status: 'proposed', proposedById: null, chatId: null, reviewedById: null, reviewedAt: null }),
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
      const row: Row = { id: data.id ?? fakeId(String(name)), createdAt: now, updatedAt: now, ...(DEFAULTS[name]?.() ?? {}), ...data };
      (db[name] as Row[]).push(row);
      return project(db, name, row, args.select);
    },
    update: async (args: any) => {
      const db = getDb();
      const r = (db[name] as Row[]).find((x) => matches(db, name, x, args.where));
      if (!r) throw prismaError('P2025');
      const data = writeValues(args.data, r);
      if (violatesUnique(db, name, { ...r, ...data }, r)) throw prismaError('P2002');
      Object.assign(r, data, { updatedAt: new Date(Date.now() + ++seq) });
      return project(db, name, r, args.select);
    },
    updateMany: async (args: any) => {
      const db = getDb();
      const rows = (db[name] as Row[]).filter((x) => matches(db, name, x, args.where));
      for (const r of rows) Object.assign(r, writeValues(args.data, r), { updatedAt: new Date(Date.now() + ++seq) });
      return { count: rows.length };
    },
    upsert: async (args: any) => {
      const db = getDb();
      const r = (db[name] as Row[]).find((x) => matches(db, name, x, args.where));
      if (r) {
        Object.assign(r, writeValues(args.update), { updatedAt: new Date(Date.now() + ++seq) });
        return project(db, name, r, args.select);
      }
      const now = new Date(Date.now() + seq);
      const data = writeValues(args.create);
      if (violatesUnique(db, name, data)) throw prismaError('P2002');
      const row: Row = { id: data.id ?? fakeId(String(name)), createdAt: now, updatedAt: now, ...(DEFAULTS[name]?.() ?? {}), ...data };
      (db[name] as Row[]).push(row);
      return project(db, name, row, args.select);
    },
    delete: async (args: any) => {
      const db = getDb();
      const r = (db[name] as Row[]).find((x) => matches(db, name, x, args.where));
      if (!r) throw prismaError('P2025');
      (db as any)[name] = (db[name] as Row[]).filter((x) => x !== r);
      return r;
    },
    deleteMany: async (args: any) => {
      const db = getDb();
      const gone = (db[name] as Row[]).filter((x) => matches(db, name, x, args.where));
      (db as any)[name] = (db[name] as Row[]).filter((x) => !gone.includes(x));
      if (name === 'namedAgent') {
        const ids = new Set(gone.map((g) => g.id));
        db.namedAgentMemory = db.namedAgentMemory.filter((m) => !ids.has(m.agentId)); // ON DELETE CASCADE
        for (const c of db.crossModelChat) if (ids.has(c.namedAgentId)) c.namedAgentId = null; // ON DELETE SET NULL
      }
      if (name === 'crossModelChat') {
        const ids = new Set(gone.map((g) => g.id));
        for (const a of db.namedAgent) if (ids.has(a.homeChatId)) a.homeChatId = null; // ON DELETE SET NULL
      }
      return { count: gone.length };
    },
  });
  const client: any = {};
  for (const name of Object.keys(emptyDb()) as Array<keyof FakeDb>) client[name] = model(name);
  client.$executeRawUnsafe = jest.fn(async () => 1);
  client.$transaction = jest.fn(async (fn: (tx: any) => Promise<unknown>) => fn(client));
  return client;
}

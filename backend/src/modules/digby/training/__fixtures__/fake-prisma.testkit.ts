/**
 * ENG-17 — a tiny in-memory stand-in for the Prisma calls the trajectory
 * loader makes (findMany / findUnique / findFirst / count with the where
 * shapes it uses: equality, in, gt/gte/lt/lte, OR, JSON path equals, the
 * message → chat relation and `codingState: { is: null }`). Every call is
 * recorded so a test can assert what was — and was NOT — read.
 */

type Row = Record<string, any>;
export interface FakeTables {
  users: Row[];
  chats: Row[];
  messages: Row[];
  agentRuns: Row[];
  agentEvents: Row[];
  loopMetrics: Row[];
  receipts: Row[];
  feedback: Row[];
  confirmations: Row[];
  store: Row[];
}

export interface FakeCall { model: string; op: string; args: any }

const t = (v: any): number => (v instanceof Date ? v.getTime() : typeof v === 'string' ? Date.parse(v) : Number(v));

function matchValue(actual: any, cond: any, row: Row, db: FakeTables): boolean {
  if (cond === null || typeof cond !== 'object' || cond instanceof Date) {
    if (cond instanceof Date || actual instanceof Date) return t(actual) === t(cond);
    return actual === cond;
  }
  if ('in' in cond) return (cond.in as any[]).includes(actual);
  if ('path' in cond) {
    let v = actual;
    for (const k of cond.path as string[]) v = v?.[k];
    return v === cond.equals;
  }
  if ('startsWith' in cond || 'endsWith' in cond) {
    return (!cond.startsWith || String(actual).startsWith(cond.startsWith)) && (!cond.endsWith || String(actual).endsWith(cond.endsWith));
  }
  if ('gte' in cond || 'gt' in cond || 'lt' in cond || 'lte' in cond) {
    const a = t(actual);
    if ('gte' in cond && !(a >= t(cond.gte))) return false;
    if ('gt' in cond && !(a > t(cond.gt))) return false;
    if ('lt' in cond && !(a < t(cond.lt))) return false;
    if ('lte' in cond && !(a <= t(cond.lte))) return false;
    return true;
  }
  if ('is' in cond) return cond.is === null ? actual == null : actual != null;
  return matches(actual ?? {}, cond, db);
}

export function matches(row: Row, where: any, db: FakeTables): boolean {
  if (!where) return true;
  for (const [k, cond] of Object.entries(where)) {
    if (k === 'OR') { if (!(cond as any[]).some((w) => matches(row, w, db))) return false; continue; }
    if (k === 'chat') {
      const chat = db.chats.find((c) => c.id === row.chatId);
      if (!chat || !matches(chat, cond, db)) return false;
      continue;
    }
    if (k === 'codingState') { if (!matchValue(row.codingState, cond, row, db)) return false; continue; }
    if (!matchValue(row[k], cond, row, db)) return false;
  }
  return true;
}

function order(rows: Row[], orderBy: any): Row[] {
  const keys: Array<[string, 'asc' | 'desc']> = (Array.isArray(orderBy) ? orderBy : orderBy ? [orderBy] : []).flatMap((o: any) => Object.entries(o) as Array<[string, 'asc' | 'desc']>);
  return [...rows].sort((a, b) => {
    for (const [k, dir] of keys) {
      const av = a[k] instanceof Date || typeof a[k] === 'string' && Number.isFinite(Date.parse(a[k])) && k !== 'id' ? t(a[k]) : a[k];
      const bv = b[k] instanceof Date || typeof b[k] === 'string' && Number.isFinite(Date.parse(b[k])) && k !== 'id' ? t(b[k]) : b[k];
      if (av < bv) return dir === 'asc' ? -1 : 1;
      if (av > bv) return dir === 'asc' ? 1 : -1;
    }
    return 0;
  });
}

function project(row: Row, select: any): Row {
  if (!select) return { ...row };
  const out: Row = {};
  for (const [k, v] of Object.entries(select)) {
    if (!v) continue;
    if (k === 'project') { out.project = row.project ?? null; continue; }
    if (k === 'codingState') { out.codingState = row.codingState ?? null; continue; }
    out[k] = row[k];
  }
  return out;
}

export function fakePrisma(db: FakeTables) {
  const calls: FakeCall[] = [];
  const model = (name: string, table: () => Row[]) => ({
    findMany: async (args: any = {}) => {
      calls.push({ model: name, op: 'findMany', args });
      let rows = order(table().filter((r) => matches(r, args.where, db)), args.orderBy);
      if (args.cursor) {
        const i = rows.findIndex((r) => r.id === args.cursor.id);
        rows = rows.slice(i + (args.skip ?? 0));
      }
      if (args.take) rows = rows.slice(0, args.take);
      return rows.map((r) => project(r, args.select));
    },
    findUnique: async (args: any) => {
      calls.push({ model: name, op: 'findUnique', args });
      const r = table().find((x) => matches(x, args.where, db));
      return r ? project(r, args.select) : null;
    },
    findFirst: async (args: any = {}) => {
      calls.push({ model: name, op: 'findFirst', args });
      const r = order(table().filter((x) => matches(x, args.where, db)), args.orderBy)[0];
      return r ? project(r, args.select) : null;
    },
    count: async (args: any = {}) => {
      calls.push({ model: name, op: 'count', args });
      return table().filter((r) => matches(r, args.where, db)).length;
    },
  });
  return {
    calls,
    client: {
      user: model('user', () => db.users),
      crossModelChat: model('crossModelChat', () => db.chats),
      crossModelMessage: model('crossModelMessage', () => db.messages),
      agentRun: model('agentRun', () => db.agentRuns),
      agentEvent: model('agentEvent', () => db.agentEvents),
      loopMetric: model('loopMetric', () => db.loopMetrics),
      runToolReceipt: model('runToolReceipt', () => db.receipts),
      messageFeedback: model('messageFeedback', () => db.feedback),
      pendingConfirmation: model('pendingConfirmation', () => db.confirmations),
      contextStoreEntry: model('contextStoreEntry', () => db.store),
    },
  };
}

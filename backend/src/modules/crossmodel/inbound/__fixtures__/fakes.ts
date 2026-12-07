/**
 * AGT-2 test doubles: an in-memory Prisma subset (the tables the inbound
 * pipeline touches, plus pending_chat_messages for the real busy-chat queue)
 * and an in-memory Redis subset. Test-only — imported from jest.mock
 * factories via require().
 */

import { randomUUID } from 'crypto';

type Row = Record<string, any>;

function matches(row: Row, where: Row | undefined): boolean {
  if (!where) return true;
  for (const [k, v] of Object.entries(where)) {
    if (k === 'OR') { if (!(v as Row[]).some((w) => matches(row, w))) return false; continue; }
    if (v && typeof v === 'object' && !(v instanceof Date) && !Array.isArray(v)) {
      if ('lt' in v) { if (!(row[k] < (v as any).lt)) return false; continue; }
      // compound unique key: { channel_externalUserId: { channel, externalUserId } }
      if (!matches(row, v as Row)) return false;
      continue;
    }
    if (row[k] !== v) return false;
  }
  return true;
}

function uniqueViolation(): Error {
  const e: any = new Error('Unique constraint failed');
  e.code = 'P2002';
  return e;
}

function table(uniques: string[][] = [], defaults: Row = {}) {
  const rows: Row[] = [];
  const conflict = (data: Row, except?: Row) =>
    uniques.some((cols) => rows.some((r) => r !== except && cols.every((c) => r[c] === data[c])));
  const api = {
    rows,
    async create({ data }: { data: Row }) {
      const row: Row = { id: data.id ?? randomUUID(), createdAt: new Date(), updatedAt: new Date(), ...defaults, ...data };
      if (conflict(row)) throw uniqueViolation();
      rows.push(row);
      return { ...row };
    },
    async findUnique({ where }: { where: Row }) {
      const r = rows.find((x) => matches(x, where));
      return r ? { ...r } : null;
    },
    async findFirst({ where }: { where?: Row } = {}) {
      const r = rows.find((x) => matches(x, where));
      return r ? { ...r } : null;
    },
    async findMany({ where }: { where?: Row } = {}) {
      return rows.filter((x) => matches(x, where)).map((r) => ({ ...r }));
    },
    async count({ where }: { where?: Row } = {}) {
      return rows.filter((x) => matches(x, where)).length;
    },
    async update({ where, data }: { where: Row; data: Row }) {
      const r = rows.find((x) => matches(x, where));
      if (!r) { const e: any = new Error('Record not found'); e.code = 'P2025'; throw e; }
      Object.assign(r, data, { updatedAt: new Date() });
      return { ...r };
    },
    async updateMany({ where, data }: { where: Row; data: Row }) {
      const hit = rows.filter((x) => matches(x, where));
      hit.forEach((r) => Object.assign(r, data));
      return { count: hit.length };
    },
    async upsert({ where, create, update }: { where: Row; create: Row; update: Row }) {
      const r = rows.find((x) => matches(x, where));
      if (r) { Object.assign(r, update, { updatedAt: new Date() }); return { ...r }; }
      return api.create({ data: create });
    },
    async deleteMany({ where }: { where?: Row } = {}) {
      let n = 0;
      for (let i = rows.length - 1; i >= 0; i--) if (matches(rows[i], where)) { rows.splice(i, 1); n++; }
      return { count: n };
    },
  };
  return api;
}

export function createFakePrisma() {
  const db = {
    inboundMessage: table([['channel', 'providerMessageId']]),
    inboundChannelLink: table([['channel', 'externalUserId']]),
    inboundChannelSetting: table([['userId', 'channel']], { enabled: true, allowGroups: false, allowlist: null, lastInboundAt: null }),
    inboundThread: table([['userId', 'channel', 'externalThreadId']]),
    crossModelChat: table([], { ghostMode: false, archivedAt: null }),
    user: table(),
    pendingChatMessage: table(),
    iMessageAgent: table(),
    contextStoreEntry: table([['namespacePath', 'key']], { expiresAt: null }),
    async $transaction(ops: Array<Promise<unknown>>) { return Promise.all(ops); },
  };
  return db;
}

export function createFakeRedis() {
  const store = new Map<string, { v: string; exp: number | null }>();
  const live = (k: string) => {
    const e = store.get(k);
    if (!e) return undefined;
    if (e.exp !== null && e.exp <= Date.now()) { store.delete(k); return undefined; }
    return e;
  };
  return {
    store,
    async get(k: string) { return live(k)?.v ?? null; },
    async set(k: string, v: string, opts?: { NX?: boolean; EX?: number }) {
      if (opts?.NX && live(k)) return null;
      store.set(k, { v, exp: opts?.EX ? Date.now() + opts.EX * 1000 : null });
      return 'OK';
    },
    async setEx(k: string, ttl: number, v: string) { store.set(k, { v, exp: Date.now() + ttl * 1000 }); return 'OK'; },
    async del(k: string) { return store.delete(k) ? 1 : 0; },
    async incr(k: string) {
      const e = live(k);
      const n = (e ? Number(e.v) : 0) + 1;
      store.set(k, { v: String(n), exp: e?.exp ?? null });
      return n;
    },
    async expire(k: string, ttl: number) { const e = live(k); if (e) e.exp = Date.now() + ttl * 1000; return e ? 1 : 0; },
    async exists(k: string) { return live(k) ? 1 : 0; },
  };
}

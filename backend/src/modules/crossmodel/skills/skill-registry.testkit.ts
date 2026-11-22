/**
 * ENG-20 — an in-memory Prisma for the skill registry / suggestion / scan
 * tests (not a test file itself). It models exactly the tables and relations
 * those services touch, behaves like the real ones where it matters (unique
 * indexes raise P2002, `select` projects nested relations and `_count`, `where`
 * supports equality, `in`, `not`, null and the relation filters used), and
 * lets a test TAMPER with a stored row directly — the database-edit case the
 * signatures exist for.
 *
 * Usage (jest.mock factories may only reference `mock*` names):
 *   const mockDb = createSkillDb();
 *   jest.mock('../../../config/database', () => ({ __esModule: true, default: mockDb.prisma }));
 */

type Row = Record<string, any>;
type Where = Record<string, any> | undefined;

let seq = 0;
export const testUuid = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;

const prismaError = (code: string) => Object.assign(new Error(`prisma ${code}`), { code });

export interface SkillDb {
  tables: Record<string, Row[]>;
  prisma: any;
  reset(): void;
}

const TABLES = ['user', 'userSkill', 'registrySkill', 'registrySkillVersion', 'registrySkillInstall', 'skillScan', 'skillSuggestion', 'crossModelChat', 'namedAgent'] as const;
type Table = (typeof TABLES)[number];

/** Unique column sets per table (a duplicate raises P2002). */
const UNIQUE: Partial<Record<Table, string[][]>> = {
  userSkill: [['userId', 'name']],
  registrySkill: [['name']],
  registrySkillVersion: [['registrySkillId', 'version']],
  registrySkillInstall: [['userId', 'registrySkillId']],
  skillScan: [['registryVersionId'], ['userSkillId'], ['suggestionId']],
};

export function createSkillDb(): SkillDb {
  const tables: Record<string, Row[]> = Object.fromEntries(TABLES.map((t) => [t, []]));

  /** Relations: table.field → how to resolve it. */
  const rel: Record<string, Record<string, { table: Table; many: boolean; local: string; foreign: string }>> = {
    user: { userSkills: { table: 'userSkill', many: true, local: 'id', foreign: 'userId' } },
    userSkill: { scan: { table: 'skillScan', many: false, local: 'id', foreign: 'userSkillId' }, user: { table: 'user', many: false, local: 'userId', foreign: 'id' } },
    registrySkill: {
      versions: { table: 'registrySkillVersion', many: true, local: 'id', foreign: 'registrySkillId' },
      installs: { table: 'registrySkillInstall', many: true, local: 'id', foreign: 'registrySkillId' },
    },
    registrySkillVersion: {
      scan: { table: 'skillScan', many: false, local: 'id', foreign: 'registryVersionId' },
      installs: { table: 'registrySkillInstall', many: true, local: 'id', foreign: 'versionId' },
      skill: { table: 'registrySkill', many: false, local: 'registrySkillId', foreign: 'id' },
    },
    registrySkillInstall: {
      version: { table: 'registrySkillVersion', many: false, local: 'versionId', foreign: 'id' },
      skill: { table: 'registrySkill', many: false, local: 'registrySkillId', foreign: 'id' },
      user: { table: 'user', many: false, local: 'userId', foreign: 'id' },
    },
    skillSuggestion: { scan: { table: 'skillScan', many: false, local: 'id', foreign: 'suggestionId' } },
    crossModelChat: {},
    namedAgent: {},
    skillScan: {},
  };

  const related = (table: Table, row: Row, field: string): Row[] => {
    const r = rel[table]?.[field];
    if (!r) return [];
    return tables[r.table].filter((x) => x[r.foreign] === row[r.local]);
  };

  function matchValue(v: any, cond: any): boolean {
    if (cond === null) return v === null || v === undefined;
    if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
      if ('in' in cond) return cond.in.includes(v);
      if ('not' in cond) return !matchValue(v, cond.not);
      if ('equals' in cond) return v === cond.equals;
    }
    if (cond instanceof Date) return v instanceof Date && v.getTime() === cond.getTime();
    return v === cond;
  }

  function matches(table: Table, row: Row, where: Where): boolean {
    if (!where) return true;
    for (const [k, cond] of Object.entries(where)) {
      if (cond === undefined) continue;
      const r = rel[table]?.[k];
      if (r) {
        const rows = related(table, row, k);
        if (r.many) {
          if (cond?.some && !rows.some((x) => matches(r.table, x, cond.some))) return false;
        } else if (!rows.some((x) => matches(r.table, x, cond))) return false;
        continue;
      }
      if (!matchValue(row[k], cond)) return false;
    }
    return true;
  }

  function project(table: Table, row: Row, select?: Record<string, any>, include?: Record<string, any>): Row {
    if (!select && !include) return { ...row };
    const out: Row = select ? {} : { ...row };
    const spec = { ...(select ?? {}), ...(include ?? {}) };
    for (const [k, v] of Object.entries(spec)) {
      if (!v) continue;
      if (k === '_count') {
        out._count = Object.fromEntries(Object.keys(v.select ?? {}).map((f) => [f, related(table, row, f).length]));
        continue;
      }
      const r = rel[table]?.[k];
      if (r) {
        let rows = related(table, row, k);
        const sub = v === true ? {} : v;
        if (sub.where) rows = rows.filter((x) => matches(r.table, x, sub.where));
        if (sub.orderBy) rows = sortRows(rows, sub.orderBy);
        if (sub.take !== undefined) rows = rows.slice(0, sub.take);
        const mapped = rows.map((x) => project(r.table, x, sub.select, sub.include));
        out[k] = r.many ? mapped : (mapped[0] ?? null);
        continue;
      }
      out[k] = row[k];
    }
    return out;
  }

  function sortRows(rows: Row[], orderBy: any): Row[] {
    const keys = (Array.isArray(orderBy) ? orderBy : [orderBy]).flatMap((o: Row) => Object.entries(o));
    return [...rows].sort((a, b) => {
      for (const [k, dir] of keys) {
        const av = a[k] instanceof Date ? a[k].getTime() : a[k];
        const bv = b[k] instanceof Date ? b[k].getTime() : b[k];
        if (av === bv) continue;
        if (av === null || av === undefined) return 1;
        if (bv === null || bv === undefined) return -1;
        return (av < bv ? -1 : 1) * (dir === 'desc' ? -1 : 1);
      }
      return 0;
    });
  }

  function checkUnique(table: Table, row: Row, except?: Row) {
    for (const cols of UNIQUE[table] ?? []) {
      if (cols.some((c) => row[c] === null || row[c] === undefined)) continue;
      if (tables[table].some((x) => x !== except && cols.every((c) => x[c] === row[c]))) throw prismaError('P2002');
    }
  }

  const defaults = (table: Table): Row => {
    const now = new Date();
    switch (table) {
      case 'registrySkill': return { createdAt: now, updatedAt: now, createdById: null };
      case 'registrySkillVersion': return { insertedAt: now, source: 'published', importedFrom: null, publishedById: null, revokedAt: null, revokedReason: null, revokedById: null };
      case 'registrySkillInstall': return { installedAt: now, updatedAt: now };
      case 'skillScan': return { createdAt: now, registryVersionId: null, userSkillId: null, suggestionId: null, overriddenById: null, overrideReason: null, overriddenAt: null };
      case 'skillSuggestion': return { createdAt: now, updatedAt: now, status: 'pending', rationale: '', sourceChatId: null, namedAgentId: null, agentName: null, acceptedSkillId: null, decidedAt: null };
      case 'userSkill': return { createdAt: now, updatedAt: now };
      default: return {};
    }
  };

  function model(table: Table) {
    const all = () => tables[table];
    const create = ({ data, select, include }: any) => {
      const row = { id: data.id ?? testUuid(), ...defaults(table), ...data };
      checkUnique(table, row);
      all().push(row);
      return project(table, row, select, include);
    };
    return {
      findMany: async ({ where, select, include, orderBy, take }: any = {}) => {
        let rows = all().filter((r) => matches(table, r, where));
        if (orderBy) rows = sortRows(rows, orderBy);
        if (take !== undefined) rows = rows.slice(0, take);
        return rows.map((r) => project(table, r, select, include));
      },
      findFirst: async ({ where, select, include, orderBy }: any = {}) => {
        let rows = all().filter((r) => matches(table, r, where));
        if (orderBy) rows = sortRows(rows, orderBy);
        return rows[0] ? project(table, rows[0], select, include) : null;
      },
      findUnique: async ({ where, select, include }: any) => {
        const r = all().find((x) => matches(table, x, where));
        return r ? project(table, r, select, include) : null;
      },
      count: async ({ where }: any = {}) => all().filter((r) => matches(table, r, where)).length,
      create: async (args: any) => create(args),
      upsert: async ({ where, create: c, update, select, include }: any) => {
        const r = all().find((x) => matches(table, x, where));
        if (!r) return create({ data: { ...c }, select, include });
        Object.assign(r, update, { updatedAt: new Date() });
        return project(table, r, select, include);
      },
      update: async ({ where, data, select, include }: any) => {
        const r = all().find((x) => matches(table, x, where));
        if (!r) throw prismaError('P2025');
        const next = { ...r, ...data };
        checkUnique(table, next, r);
        Object.assign(r, data, { updatedAt: new Date() });
        return project(table, r, select, include);
      },
      updateMany: async ({ where, data }: any) => {
        const rows = all().filter((r) => matches(table, r, where));
        for (const r of rows) Object.assign(r, data);
        return { count: rows.length };
      },
      deleteMany: async ({ where }: any = {}) => {
        const before = all().length;
        tables[table] = all().filter((r) => !matches(table, r, where));
        // cascade the relations the tests rely on
        if (table === 'registrySkillInstall' || table === 'skillSuggestion' || table === 'userSkill') {
          const ids = new Set(tables[table].map((r) => r.id));
          if (table === 'skillSuggestion') tables.skillScan = tables.skillScan.filter((s) => !s.suggestionId || ids.has(s.suggestionId));
          if (table === 'userSkill') tables.skillScan = tables.skillScan.filter((s) => !s.userSkillId || ids.has(s.userSkillId));
        }
        return { count: before - tables[table].length };
      },
    };
  }

  const prisma: any = Object.fromEntries(TABLES.map((t) => [t, model(t)]));
  prisma.$executeRawUnsafe = async () => 1;
  prisma.$transaction = async (fn: (tx: any) => Promise<unknown>) => fn(prisma);

  return {
    tables,
    prisma,
    reset() { for (const t of TABLES) tables[t] = []; },
  };
}

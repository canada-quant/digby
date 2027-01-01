/**
 * backfill-perpetual-schedules — post-deploy backfill for legacy default-500
 * recurring rows (owner directive 2026-12-31, P0).
 *
 * Pure classification + a mocked Prisma double: DRY RUN counts without any
 * write, --apply clears maxRuns ONLY on qualifying legacy rows (renewing at
 * exhaustion), deliberate finite caps (50 / 84 / 90 / 180), a 500 that STOPS
 * (renewOnExhaustion false, or a user-authored 500 whose derived renewal is
 * false), one-shot rows and already-NULL rows are proved UNTOUCHED, the
 * guarded update never clobbers a row that changed between read and write,
 * and a second --apply is idempotent (0 qualifying, 0 writes).
 */

jest.mock('../config/database', () => ({
  __esModule: true,
  default: { chatSchedule: { findMany: jest.fn(), updateMany: jest.fn() }, $disconnect: jest.fn() },
}));

import {
  classifyRows,
  runPerpetualScheduleBackfill,
} from './backfill-perpetual-schedules';
import {
  isLegacyDefaultCapRow,
  renewsAtExhaustion,
  LEGACY_DEFAULT_MAX_RUNS,
  LEGACY_PERPETUAL_WHERE,
} from '../modules/digby/coding/schedule-perpetual';

type Row = {
  id: string;
  kind: string;
  maxRuns: number | null;
  renewOnExhaustion: boolean | null;
  promptSetBy: string | null;
};

const mkRow = (over: Partial<Row> & { id: string }): Row => ({
  kind: 'recurring',
  maxRuns: 500,
  renewOnExhaustion: null,
  promptSetBy: 'machine',
  ...over,
});

type Db = { state: Row[]; chatSchedule: { findMany: jest.Mock; updateMany: jest.Mock } };

/** In-memory Prisma double: findMany returns snapshots; updateMany honors the
 *  FULL guarded where-clause (id list + kind + maxRuns + OR provenance). */
function makeDb(rows: Row[]): Db {
  const state: Row[] = rows.map((r) => ({ ...r }));
  const db: Db = {
    state,
    chatSchedule: {
      findMany: jest.fn(async () => state.map((r) => ({ ...r }))),
      updateMany: jest.fn(async ({ where, data }: any) => {
        let count = 0;
        for (const r of state) {
          if (!Array.isArray(where?.id?.in) || !where.id.in.includes(r.id)) continue;
          if (where.kind !== undefined && r.kind !== where.kind) continue;
          if (where.maxRuns !== undefined && r.maxRuns !== where.maxRuns) continue;
          const orOk = Array.isArray(where.OR) && where.OR.some((c: any) => {
            if (c?.renewOnExhaustion === true) return r.renewOnExhaustion === true;
            if (c?.renewOnExhaustion === null) {
              return r.renewOnExhaustion === null && Array.isArray(c?.promptSetBy?.in) && c.promptSetBy.in.includes(r.promptSetBy);
            }
            return false;
          });
          if (!orOk) continue;
          r.maxRuns = data.maxRuns ?? null;
          count += 1;
        }
        return { count };
      }),
    },
  };
  return db;
}

/** The canonical fixture covering every boundary the owner named. */
const FIXTURE: Row[] = [
  // Qualifying legacy perpetual rows (the inherited default 500, renewing at exhaustion).
  mkRow({ id: 'q-machine', maxRuns: 500, renewOnExhaustion: null, promptSetBy: 'machine' }),
  mkRow({ id: 'q-system', maxRuns: 500, renewOnExhaustion: null, promptSetBy: 'system' }),
  mkRow({ id: 'q-explicit-renew', maxRuns: 500, renewOnExhaustion: true, promptSetBy: 'user' }),
  // Deliberate 500 that STOPS — kept untouched.
  mkRow({ id: 'd-machine-stop', maxRuns: 500, renewOnExhaustion: false, promptSetBy: 'machine' }),
  mkRow({ id: 'd-user-null-null', maxRuns: 500, renewOnExhaustion: null, promptSetBy: null }),
  mkRow({ id: 'd-user', maxRuns: 500, renewOnExhaustion: null, promptSetBy: 'user' }),
  mkRow({ id: 'd-user-stop', maxRuns: 500, renewOnExhaustion: false, promptSetBy: 'user' }),
  // Deliberate finite caps — kept untouched (even machine-authored).
  mkRow({ id: 'e-50', maxRuns: 50 }),
  mkRow({ id: 'e-84', maxRuns: 84 }),
  mkRow({ id: 'e-90', maxRuns: 90 }),
  mkRow({ id: 'e-180', maxRuns: 180 }),
  // Already perpetual / one-shot — never selected.
  mkRow({ id: 'n-perpetual', maxRuns: null }),
  mkRow({ id: 'once-1', kind: 'once', maxRuns: 1, promptSetBy: null }),
];

const QUALIFYING = ['q-machine', 'q-system', 'q-explicit-renew'];
const KEPT = FIXTURE.filter((r) => !QUALIFYING.includes(r.id)).map((r) => r.id);

describe('schedule-perpetual predicate', () => {
  test('renewsAtExhaustion: explicit true/false wins, NULL derives from promptSetBy', () => {
    expect(renewsAtExhaustion({ renewOnExhaustion: true, promptSetBy: 'user' })).toBe(true);
    expect(renewsAtExhaustion({ renewOnExhaustion: false, promptSetBy: 'machine' })).toBe(false);
    expect(renewsAtExhaustion({ renewOnExhaustion: null, promptSetBy: 'machine' })).toBe(true);
    expect(renewsAtExhaustion({ renewOnExhaustion: null, promptSetBy: 'system' })).toBe(true);
    expect(renewsAtExhaustion({ renewOnExhaustion: null, promptSetBy: 'user' })).toBe(false);
    expect(renewsAtExhaustion({ renewOnExhaustion: null, promptSetBy: null })).toBe(false);
    expect(renewsAtExhaustion({ renewOnExhaustion: undefined, promptSetBy: 'machine' })).toBe(true);
  });

  test('isLegacyDefaultCapRow qualifies ONLY recurring 500 + renewing rows', () => {
    expect(isLegacyDefaultCapRow(mkRow({ id: 'a' }))).toBe(true);
    expect(isLegacyDefaultCapRow(mkRow({ id: 'b', renewOnExhaustion: false }))).toBe(false);
    expect(isLegacyDefaultCapRow(mkRow({ id: 'c', promptSetBy: 'user' }))).toBe(false);
    expect(isLegacyDefaultCapRow(mkRow({ id: 'd', maxRuns: 84 }))).toBe(false);
    expect(isLegacyDefaultCapRow(mkRow({ id: 'e', maxRuns: null }))).toBe(false);
    expect(isLegacyDefaultCapRow(mkRow({ id: 'f', kind: 'once', maxRuns: 500 }))).toBe(false);
  });

  test('LEGACY_PERPETUAL_WHERE selects the same set (kind, default 500, renewal provenance)', () => {
    expect(LEGACY_PERPETUAL_WHERE.kind).toBe('recurring');
    expect(LEGACY_PERPETUAL_WHERE.maxRuns).toBe(LEGACY_DEFAULT_MAX_RUNS);
    expect(LEGACY_PERPETUAL_WHERE.OR).toEqual([
      { renewOnExhaustion: true },
      { renewOnExhaustion: null, promptSetBy: { in: ['machine', 'system'] } },
    ]);
  });
});

describe('classifyRows', () => {
  test('buckets every fixture row and names the qualifying + deliberate-500 ids', () => {
    const { before, candidateIds, deliberate500KeptIds } = classifyRows(FIXTURE);
    expect(candidateIds).toEqual(QUALIFYING);
    expect(deliberate500KeptIds).toEqual(['d-machine-stop', 'd-user-null-null', 'd-user', 'd-user-stop']);
    expect(before).toEqual({
      recurringRows: 12,
      recurringNullMaxRuns: 1,
      recurringDefault500: 7,
      qualifying: 3,
      deliberate500Kept: 4,
      explicitFiniteOtherKept: 4,
      onceRows: 1,
    });
  });
});

describe('runPerpetualScheduleBackfill', () => {
  test('DRY RUN counts + lists candidates but performs NO write', async () => {
    const db = makeDb(FIXTURE);
    const report = await runPerpetualScheduleBackfill(false, db);
    expect(report.dryRun).toBe(true);
    expect(report.before.qualifying).toBe(3);
    expect(report.candidateIds).toEqual(QUALIFYING);
    expect(report.deliberate500KeptIds.length).toBe(4);
    expect(report.changed).toBe(0);
    expect(db.chatSchedule.updateMany).not.toHaveBeenCalled();
    expect(db.state.filter((r) => r.maxRuns === 500).map((r) => r.id)).toEqual(
      FIXTURE.filter((r) => r.maxRuns === 500).map((r) => r.id),
    );
  });

  test('--apply clears maxRuns ONLY on qualifying rows and proves every kept row unchanged', async () => {
    const db = makeDb(FIXTURE);
    const report = await runPerpetualScheduleBackfill(true, db);
    expect(report.changed).toBe(3);
    for (const id of QUALIFYING) {
      expect(db.state.find((r) => r.id === id)!.maxRuns).toBeNull();
    }
    // Deliberate finite caps, deliberate 500s, once rows and already-NULL rows untouched.
    for (const id of KEPT) {
      const beforeRow = FIXTURE.find((r) => r.id === id)!;
      const afterRow = db.state.find((r) => r.id === id)!;
      expect(afterRow.maxRuns).toBe(beforeRow.maxRuns);
    }
    expect(report.after).toEqual({
      qualifying: 0,
      recurringNullMaxRuns: 4, // n-perpetual + 3 backfilled
      recurringDefault500: 4, // the four deliberate 500s
    });
    expect(report.rerunQualifying).toBe(0);
    // The guarded update carried the live predicate + the candidate id list.
    const where = db.chatSchedule.updateMany.mock.calls[0][0].where;
    expect(where.id.in).toEqual(QUALIFYING);
    expect(where.kind).toBe('recurring');
    expect(where.maxRuns).toBe(500);
    expect(Array.isArray(where.OR)).toBe(true);
  });

  test('idempotent: a second --apply writes nothing', async () => {
    const db = makeDb(FIXTURE);
    await runPerpetualScheduleBackfill(true, db);
    const second = await runPerpetualScheduleBackfill(true, db);
    expect(second.candidateIds).toEqual([]);
    expect(second.changed).toBe(0);
    expect(second.before.qualifying).toBe(0);
    expect(db.chatSchedule.updateMany).toHaveBeenCalledTimes(1);
  });

  test('guarded update never clobbers a row whose cap changed between read and write', async () => {
    const db = makeDb(FIXTURE);
    // Simulate a concurrent edit: q-machine is re-capped to 84 after the read.
    db.state.find((r) => r.id === 'q-machine')!.maxRuns = 84;
    const report = await runPerpetualScheduleBackfill(true, db);
    expect(report.changed).toBe(2);
    expect(db.state.find((r) => r.id === 'q-machine')!.maxRuns).toBe(84);
    expect(db.state.find((r) => r.id === 'q-system')!.maxRuns).toBeNull();
    expect(db.state.find((r) => r.id === 'q-explicit-renew')!.maxRuns).toBeNull();
  });
});

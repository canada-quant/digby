/**
 * AGT-7 — the LOCAL connector-demand log (connector-demand.ts): only the app
 * name typed is kept (normalized), aggregated per name with two counters and
 * two calendar days; no user id is ever stored; anything that is not an app
 * name is dropped; the abuse bounds are in memory. The store is an in-memory
 * fake whose $executeRaw applies the same upsert the SQL does.
 */

const mockStore = new Map<string, any>();
const mockPrisma: any = {
  contextStoreEntry: {
    findUnique: jest.fn(async ({ where }: any) => (mockStore.has(where.namespacePath_key.key) && where.namespacePath_key.namespacePath === 'connector-demand' ? { key: where.namespacePath_key.key } : null)),
    count: jest.fn(async () => mockStore.size),
    findMany: jest.fn(async () => [...mockStore.values()].map((value) => ({ value }))),
  },
  // INSERT … VALUES (ns, key, first) ON CONFLICT … name, searches(+s), requests(+r), firstDay, lastDay
  $executeRaw: jest.fn(async (_strings: TemplateStringsArray, ns: string, key: string, first: string, name: string, s: number, r: number, day: string) => {
    expect(ns).toBe('connector-demand');
    const prev = mockStore.get(key);
    if (!prev) { mockStore.set(key, JSON.parse(first)); return 1; }
    mockStore.set(key, { name: prev.name ?? name, searches: prev.searches + s, requests: prev.requests + r, firstDay: prev.firstDay ?? day, lastDay: day });
    return 1;
  }),
};
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));

import { DEMAND_LIMITS, _resetDemandBounds, bumpDemand, listDemand, normalizeAppName, rankDemand, recordDemand } from './connector-demand';

const ALICE = 'aaaaaaaa-0000-4000-8000-000000000001';
const BOB = 'bbbbbbbb-0000-4000-8000-000000000002';
const T0 = Date.parse('2026-11-20T10:00:00Z');

beforeEach(() => { mockStore.clear(); _resetDemandBounds(); jest.clearAllMocks(); });

describe('normalizeAppName — only an app name is ever stored', () => {
  it.each([
    ['Figma', 'figma', 'figma'],
    ['  Quick   Books ', 'quick books', 'quickbooks'],
    ['"Monday.com"', 'monday.com', 'mondaycom'],
    ['Procore!', 'procore', 'procore'],
    ['Épicerie Pro', 'épicerie pro', 'épiceriepro'],
  ])('%p → %p', (raw, name, key) => expect(normalizeAppName(raw)).toEqual({ name, key }));

  it.each([
    'a', 'jane.doe@example.com', 'https://acme.example.com/login', 'my account 1234567', 'please connect my bank so you can pay my rent', 'x'.repeat(41), '<script>', '{"a":1}', '',
  ])('drops %p', (raw) => expect(normalizeAppName(raw)).toBeNull());
});

describe('aggregation', () => {
  it('bumpDemand counts searches and requests per name, keeps the first and last day', () => {
    let row = bumpDemand(null, 'figma', 'search_miss', '2026-11-01');
    row = bumpDemand(row, 'figma', 'request', '2026-11-05');
    row = bumpDemand(row, 'figma', 'search_miss', '2026-11-06');
    expect(row).toEqual({ name: 'figma', searches: 2, requests: 1, firstDay: '2026-11-01', lastDay: '2026-11-06' });
  });

  it('rankDemand: most requests first, then searches, then the most recent', () => {
    const ranked = rankDemand([
      { name: 'a', searches: 9, requests: 0, firstDay: 'x', lastDay: '2026-11-01' },
      { name: 'b', searches: 1, requests: 3, firstDay: 'x', lastDay: '2026-11-01' },
      { name: 'c', searches: 2, requests: 3, firstDay: 'x', lastDay: '2026-11-01' },
    ]);
    expect(ranked.map((r) => r.name)).toEqual(['c', 'b', 'a']);
  });

  it('recordDemand aggregates across users; the stored row has no user id, no free text, day granularity only', async () => {
    expect(await recordDemand(ALICE, 'search_miss', 'Figma', T0)).toBe('recorded');
    expect(await recordDemand(BOB, 'search_miss', 'figma ', T0 + 1000)).toBe('recorded');
    expect(await recordDemand(BOB, 'request', 'FIGMA', T0 + 2000)).toBe('recorded');
    expect(await recordDemand(ALICE, 'request', 'Procore', T0 + 3000)).toBe('recorded');
    const { rows, total } = await listDemand();
    expect(total).toBe(2);
    expect(rows[0]).toEqual({ name: 'figma', searches: 2, requests: 1, firstDay: '2026-11-20', lastDay: '2026-11-20' });
    expect(rows[1]).toEqual({ name: 'procore', searches: 0, requests: 1, firstDay: '2026-11-20', lastDay: '2026-11-20' });
    const everything = JSON.stringify([...mockStore.entries()]);
    expect(everything).not.toContain(ALICE);
    expect(everything).not.toContain(BOB);
    expect(Object.keys(mockStore.get('figma')).sort()).toEqual(['firstDay', 'lastDay', 'name', 'requests', 'searches']);
  });

  it('something that is not an app name is rejected and nothing is written', async () => {
    expect(await recordDemand(ALICE, 'search_miss', 'jane@example.com', T0)).toBe('rejected');
    expect(mockPrisma.$executeRaw).not.toHaveBeenCalled();
  });

  it('bounds (in memory only): the same user + app + kind counts once a day; 30 signals an hour per user; 2,000 names', async () => {
    expect(await recordDemand(ALICE, 'request', 'Figma', T0)).toBe('recorded');
    expect(await recordDemand(ALICE, 'request', 'figma', T0 + 60_000)).toBe('deduped');
    expect(await recordDemand(ALICE, 'request', 'figma', T0 + DEMAND_LIMITS.dedupeMs + 1)).toBe('recorded');
    for (let i = 0; i < DEMAND_LIMITS.perUserPerHour; i++) await recordDemand(BOB, 'search_miss', `app ${String.fromCharCode(97 + (i % 26))}${Math.floor(i / 26)}`, T0 + i);
    expect(await recordDemand(BOB, 'search_miss', 'one more', T0 + 100)).toBe('rate_limited');
    mockPrisma.contextStoreEntry.count.mockResolvedValueOnce(DEMAND_LIMITS.maxNames);
    expect(await recordDemand(ALICE, 'search_miss', 'Brand New App', T0 + 5)).toBe('capped');
  });
});

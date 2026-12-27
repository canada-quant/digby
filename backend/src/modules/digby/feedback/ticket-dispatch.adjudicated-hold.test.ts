/**
 * Unit tests for adjudicated no-defect hold & mandatory Harness-Layer Check
 * in ticket-dispatch.service.ts.
 */
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

type Row = {
  id: string; type: string; title: string; description: string; priority: number; source: string;
  status: string; adminNote: string | null; context: any; createdAt: Date; updatedAt: Date; userId?: string | null;
  user?: { role?: string | null } | null;
};
let tickets: Row[] = [];
let runs: Array<{ sessionId: string; status: string; createdAt: Date; updatedAt: Date }> = [];
const chats = new Map<string, { id: string; userId: string; projectId: string | null; archivedAt: Date | null }>();

function matchesWhere(r: Row, where: any): boolean {
  if (!where) return true;
  if (where.id && typeof where.id === 'string' && r.id !== where.id) return false;
  if (where.id?.in && !where.id.in.includes(r.id)) return false;
  if (typeof where.status === 'string' && r.status !== where.status) return false;
  if (where.status?.in && !where.status.in.includes(r.status)) return false;
  if (where.updatedAt?.gte && r.updatedAt < where.updatedAt.gte) return false;
  return true;
}

const mockPrisma: any = {
  crossModelChat: {
    findUnique: jest.fn(async ({ where }: any) => {
      const c = chats.get(where.id);
      return c ? { ...c } : null;
    }),
    findMany: jest.fn(async ({ where }: any) => (where.id.in as string[]).map((id) => chats.get(id)).filter(Boolean).map((c: any) => ({ id: c.id, archivedAt: c.archivedAt }))),
  },
  crossModelProject: { findUnique: jest.fn(async () => null) },
  userFeatureRequest: {
    findMany: jest.fn(async ({ where, take }: any) => tickets
      .filter((r) => matchesWhere(r, where))
      .sort((a, b) => b.priority - a.priority || +a.createdAt - +b.createdAt)
      .slice(0, typeof take === 'number' ? take : undefined)
      .map((r) => ({ ...r, context: r.context ? JSON.parse(JSON.stringify(r.context)) : r.context }))),
    findUnique: jest.fn(async ({ where }: any) => {
      const r = tickets.find((t) => t.id === where.id);
      if (!r) return null;
      return { id: r.id, context: r.context ? JSON.parse(JSON.stringify(r.context)) : r.context };
    }),
    updateMany: jest.fn(async ({ where, data }: any) => {
      let count = 0;
      for (const r of tickets) {
        if (!matchesWhere(r, where)) continue;
        Object.assign(r, data, { updatedAt: new Date() });
        count++;
      }
      return { count };
    }),
    update: jest.fn(async () => ({})),
  },
  agentRun: {
    findMany: jest.fn(async ({ where }: any) => {
      if (where.sessionId?.in) return runs.filter((r) => (where.sessionId.in as string[]).includes(r.sessionId));
      return runs.filter((r) => r.sessionId === where.sessionId);
    }),
    groupBy: jest.fn(async ({ where }: any) => {
      const ids: string[] = where.sessionId?.in ?? [];
      const by = new Map<string, { sessionId: string; status: string; _count: { _all: number } }>();
      for (const r of runs) {
        if (!ids.includes(r.sessionId)) continue;
        const k = `${r.sessionId}|${r.status}`;
        const cur = by.get(k);
        if (cur) cur._count._all += 1;
        else by.set(k, { sessionId: r.sessionId, status: r.status, _count: { _all: 1 } });
      }
      return [...by.values()];
    }),
    count: jest.fn(async ({ where }: any) => runs.filter((r) => r.sessionId === where.sessionId
      && (!where.status?.in || where.status.in.includes(r.status))
      && (!where.updatedAt?.gte || r.updatedAt >= where.updatedAt.gte)).length),
  },
  chatCodingState: { findMany: jest.fn(async () => []) },
  chatSchedule: { findMany: jest.fn(async () => []) },
  contextStoreEntry: { findUnique: jest.fn(async () => null) },
  ownerQuestion: { findMany: jest.fn(async () => []) },
};
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));

const kv = new Map<string, string>();
const mockRedisSet = jest.fn(async (key: string, value: string, opts?: any) => {
  if (opts?.NX && kv.has(key)) return null;
  kv.set(key, value);
  return 'OK';
});
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: {
    set: (k: string, v: string, o?: any) => mockRedisSet(k, v, o),
    incr: jest.fn(async (k: string) => { const n = Number(kv.get(k) ?? 0) + 1; kv.set(k, String(n)); return n; }),
    expire: jest.fn(async () => 1),
    del: jest.fn(async (k: string | string[]) => { for (const key of Array.isArray(k) ? k : [k]) kv.delete(key); return 1; }),
    decr: jest.fn(async (k: string) => { const n = Number(kv.get(k) ?? 0) - 1; kv.set(k, String(n)); return n; }),
    get: jest.fn(async (k: string) => kv.get(k) ?? null),
  },
}));

jest.mock('../platform/hooks.service', () => ({
  __esModule: true,
  emitHookEventSafe: jest.fn(async () => undefined),
}));

jest.mock('../platform/loop-metrics.service', () => ({
  ...jest.requireActual('../platform/loop-metrics.service'),
  recordLoopMetric: jest.fn(),
}));

let spawnSeq = 0;
const mockStartCodingSession = jest.fn(async (_opts: any) => ({ id: `${String(++spawnSeq).padStart(8, '0')}-a1b2-c3d4-e5f6-112233445566` }));
jest.mock('../platform/platform.service', () => ({
  __esModule: true,
  startCodingSession: (o: any) => mockStartCodingSession(o),
  sendChatMessage: jest.fn(async () => ({ queued: true })),
  archiveChat: jest.fn(async ({ chatId }: any) => ({ id: chatId, archived: true })),
}));

import {
  drainOpenTicketsToLane,
  isAdminDispositionHoldNote,
  adjudicatedNoDefectHold,
  HARNESS_LAYER_CHECK_RULE,
  HARNESS_FAILURE_CONTEXT_SIGNALS,
  detectDeterministicHarnessFailureSignal,
  harnessCheckChallengeNeeded,
  FAMILY_INSTRUCTIONS,
} from './ticket-dispatch.service';

const STANDING = 'aaaa0001-0000-4000-8000-000000000001';
const LANE_1 = 'bbbb0001-0000-4000-8000-000000000001';
const HOUR = 3600_000;
const hoursAgo = (h: number) => new Date(Date.now() - h * HOUR).toISOString();

function baseRow(id: string, over: Partial<Row> = {}): Row {
  return {
    id, type: 'bug_report', title: `Ticket ${id}`, description: `Description of ${id}`,
    priority: 2, source: 'agent', status: 'in_progress', adminNote: null, context: {}, userId: 'owner-1',
    createdAt: new Date(Date.now() - 30 * HOUR), updatedAt: new Date(Date.now() - 30 * HOUR), ...over,
  };
}
const byId = (id: string) => tickets.find((t) => t.id === id)!;

function idleLane(laneId: string): void {
  chats.set(laneId, { id: laneId, userId: 'owner-1', projectId: 'proj-platform', archivedAt: null });
  runs.push({ sessionId: laneId, status: 'completed', createdAt: new Date(Date.now() - 10 * HOUR), updatedAt: new Date(Date.now() - 9 * HOUR) });
}

const ENV = { ...process.env };

beforeEach(() => {
  jest.clearAllMocks();
  process.env = { ...ENV };
  process.env.TICKET_DISPATCH_ENABLED = 'true';
  process.env.PLATFORM_ENGINEER_CHAT_ID = STANDING;
  process.env.TICKET_LANE_NIGHT_HOURS = 'nope';
  process.env.TICKET_RECLAIM_TWO_PROBE_DISABLED = '1';
  delete process.env.TICKET_DISPATCH_FRESH_LANES_DISABLED;
  tickets = [];
  runs = [];
  kv.clear();
  chats.clear();
  spawnSeq = 0;
  chats.set(STANDING, { id: STANDING, userId: 'owner-1', projectId: 'proj-platform', archivedAt: null });
});
afterAll(() => { process.env = ENV; });

describe('ticket-dispatch Harness-Layer Check & adjudicated hold', () => {
  it('exports HARNESS_LAYER_CHECK_RULE covering all 5 harness layers and includes it in FAMILY_INSTRUCTIONS', () => {
    expect(HARNESS_LAYER_CHECK_RULE).toContain('HARNESS-LAYER CHECK');
    expect(HARNESS_LAYER_CHECK_RULE).toContain('Quick-lane routing');
    expect(HARNESS_LAYER_CHECK_RULE).toContain('Tool-round exhaustion');
    expect(HARNESS_LAYER_CHECK_RULE).toContain('Seat fallback');
    expect(HARNESS_LAYER_CHECK_RULE).toContain('tool telemetry');
    expect(HARNESS_LAYER_CHECK_RULE).toContain('Intent');
    expect(FAMILY_INSTRUCTIONS).toContain('HARNESS-LAYER CHECK');
    expect(HARNESS_FAILURE_CONTEXT_SIGNALS).toEqual([
      'quick_lane_dead_end',
      'schedule_delivery_outcome',
      'plain_tool_failure',
      'tool_round_exhausted',
    ]);
  });

  it('holds a standard MODEL BEHAVIOR ticket without harness-failure signals', async () => {
    idleLane(LANE_1);
    const id = 'cccc0001-0000-4000-8000-000000000001';
    tickets = [baseRow(id, {
      adminNote: 'Adjudicated: MODEL BEHAVIOR — no framework defect; no code change.',
      context: {
        dispatchMode: 'ticket_lane',
        dispatchedTo: LANE_1,
        dispatchedAt: hoursAgo(9),
        laneDispatches: 1,
        laneDispatchEpoch: 0,
        about: 'digby_platform',
      },
    })];

    expect(detectDeterministicHarnessFailureSignal(tickets[0])).toBeNull();
    expect(adjudicatedNoDefectHold(tickets[0])).toEqual({ source: 'lane-note', lane: LANE_1 });

    const r = await drainOpenTicketsToLane();
    expect(r.batched).toBe(0);
    expect(mockStartCodingSession).not.toHaveBeenCalled();
    expect(isAdminDispositionHoldNote(byId(id).adminNote)).toBe(true);
  });

  it('rejects a bare MODEL BEHAVIOR hold ONCE when deterministic harness-failure context is present, then holds on pass 2', async () => {
    idleLane(LANE_1);
    const id = 'dddd0001-0000-4000-8000-000000000001';
    tickets = [baseRow(id, {
      title: 'Live-chat audit regression: plain_tool_failure',
      adminNote: 'Adjudicated: MODEL BEHAVIOR — no framework defect.',
      context: {
        dispatchMode: 'ticket_lane',
        dispatchedTo: LANE_1,
        dispatchedAt: hoursAgo(9),
        laneDispatches: 1,
        laneDispatchEpoch: 0,
        harnessFailureKind: 'plain_tool_failure',
        about: 'digby_platform',
      },
    })];

    expect(adjudicatedNoDefectHold(tickets[0])).toBeNull();
    expect(harnessCheckChallengeNeeded(tickets[0])?.signal).toBe('plain_tool_failure');

    const r1 = await drainOpenTicketsToLane();
    expect(r1.batched).toBe(1);
    expect(mockStartCodingSession).toHaveBeenCalledTimes(1);
    const prompt: string = mockStartCodingSession.mock.calls[0][0].prompt;
    expect(prompt).toContain('HARNESS-LAYER CHECK CHALLENGE');
    expect(prompt).toContain('plain_tool_failure');
    expect(prompt).toContain('HARNESS-LAYER CHECK (mandatory BEFORE adjudicating MODEL BEHAVIOR');

    const after1 = byId(id);
    expect(after1.context.harnessCheckRejectedOnce).toBe(true);
    expect(after1.context.harnessCheckSignal).toBe('plain_tool_failure');

    const secondLaneId = after1.context.dispatchedTo;
    idleLane(secondLaneId);
    after1.context.dispatchedAt = hoursAgo(9);
    after1.adminNote = 'Inspected tool-telemetry.ts; confirmed MODEL BEHAVIOR — no framework defect.';
    kv.delete('ticket-dispatch:fresh-drain-lock');

    expect(harnessCheckChallengeNeeded(after1)).toBeNull();
    expect(adjudicatedNoDefectHold(after1)).not.toBeNull();

    const r2 = await drainOpenTicketsToLane();
    expect(r2.batched).toBe(0);
    expect(mockStartCodingSession).toHaveBeenCalledTimes(1);
    expect(isAdminDispositionHoldNote(byId(id).adminNote)).toBe(true);
  });
});

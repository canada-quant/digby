/**
 * Replay pin — ticket 09bb4e1e, the manual-vs-queue dispatch race
 * (ticket-dispatch.service freshLaneDrainLocked).
 *
 * When a supervisor steers a standing lane with send_chat_message, the
 * delegation ledger records a `message_ask` row (state submitted/working)
 * citing the ticket's 8-char id prefix, without writing context.dispatchedTo.
 * freshLaneDrainLocked reads active delegation_tasks rows once per drain and
 * holds any candidate cited by an active non-ticket task until it completes
 * or ages past ACTIVE_DELEGATION_CITE_WINDOW_MS.
 */

type ChatRow = { id: string; userId: string; projectId: string | null; archivedAt: Date | null; createdAt: Date; updatedAt: Date };
const tickets: any[] = [];
const runs: any[] = [];
const schedules: any[] = [];
const conditionWakes: any[] = [];
const kv = new Map<string, string>();
const chats = new Map<string, ChatRow>();

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const matchesWhere = (row: any, where: any): boolean =>
  Object.entries(where ?? {}).every(([k, v]: [string, any]) => {
    if (v === undefined) return true;
    if (k === 'OR') return (v as any[]).some((c) => matchesWhere(row, c));
    if (v === null) return row[k] == null;
    if (v && typeof v === 'object' && 'in' in v) return v.in.includes(row[k]);
    if (v && typeof v === 'object' && 'gte' in v) return new Date(row[k]) >= v.gte;
    if (v && typeof v === 'object' && 'lt' in v) return new Date(row[k]) < v.lt;
    if (v && typeof v === 'object' && 'notIn' in v) return !(v.notIn as any[]).includes(row[k]);
    if (v && typeof v === 'object' && 'path' in v && 'equals' in v) {
      let cur: any = row[k];
      for (const p of v.path as string[]) cur = cur?.[p];
      return cur === v.equals;
    }
    return row[k] === v;
  });

const faithfulScheduleFindMany = async ({ where, select }: any) => schedules
  .filter((s) => (!where?.sessionId?.in || where.sessionId.in.includes(s.sessionId))
    && (where?.enabled === undefined || s.enabled === where.enabled)
    && (where?.kind === undefined || s.kind === where.kind)
    && (!Array.isArray(where?.OR) || where.OR.some((b: any) => Object.entries(b).every(([k, v]: [string, any]) => (v === null
      ? s[k] == null
      : v && typeof v === 'object' && 'gt' in v ? s[k] > v.gt : s[k] === v)))))
  .map((s) => (select ? Object.fromEntries(Object.keys(select).map((k) => [k, s[k]])) : s));

const delegationTasks: any[] = [];
function faithfulDelegationFindMany({ where, select, take }: any) {
  return delegationTasks
    .filter((t) => {
      if (where?.state?.in && !where.state.in.includes(t.state)) return false;
      if (Array.isArray(where?.OR)) {
        const ok = where.OR.some((b: any) => {
          const key = Object.keys(b)[0];
          const gte = b[key]?.gte;
          return new Date(t[key] ?? 0) >= new Date(gte);
        });
        if (!ok) return false;
      }
      return true;
    })
    .sort((a, b) => +new Date(b.createdAt) - +new Date(a.createdAt))
    .slice(0, take ?? Infinity)
    .map((t) => (select ? Object.fromEntries(Object.keys(select).map((k) => [k, t[k]])) : t));
}

const mockPrisma: any = {
  crossModelChat: {
    findUnique: jest.fn(async ({ where }: any) => chats.get(where.id) ?? null),
    update: jest.fn(async ({ where, data }: any) => { const c: any = chats.get(where.id); if (c) Object.assign(c, data); return c; }),
    findMany: jest.fn(async (args: any) => {
      const sel = args?.select ?? {};
      if (args?.where?.id?.in && Object.keys(sel).length === 1 && sel.id) {
        return [...chats.values()].filter((c) => args.where.id.in.includes(c.id) && c.archivedAt == null).map((c) => ({ id: c.id }));
      }
      if (args?.where?.id?.in && sel.id && sel.archivedAt) {
        return [...chats.values()].filter((c) => args.where.id.in.includes(c.id))
          .map((c) => ({ id: c.id, archivedAt: c.archivedAt, createdAt: c.createdAt, updatedAt: c.updatedAt }));
      }
      if (args?.where?.parentChatId?.in || sel.titlePinned || (sel.id && sel.userId && Object.keys(sel).every((k) => ['id', 'userId', 'createdAt'].includes(k)))) return [];
      throw new TypeError('crossModelChat.findMany is not modelled by this suite');
    }),
  },
  userFeatureRequest: {
    findMany: jest.fn(async ({ where }: any) => tickets.filter((t) => matchesWhere(t, where))),
    updateMany: jest.fn(async ({ where, data }: any) => {
      let count = 0;
      for (const t of tickets) {
        if (matchesWhere(t, where)) { Object.assign(t, data, { updatedAt: new Date() }); count++; }
      }
      return { count };
    }),
    update: jest.fn(async ({ where, data }: any) => { const t = tickets.find((x) => x.id === where.id); if (t) Object.assign(t, data, { updatedAt: new Date() }); return t; }),
  },
  agentRun: {
    findMany: jest.fn(async ({ where, select }: any) => runs.filter((r) => matchesWhere(r, where)).map((r: any) => (select ? Object.fromEntries(Object.keys(select).map((k) => [k, r[k]])) : r))),
    count: jest.fn(async ({ where }: any) => runs.filter((r) => r.sessionId === where.sessionId
      && (!where.status?.in || where.status.in.includes(r.status))
      && (!where.updatedAt?.gte || r.updatedAt >= where.updatedAt.gte)).length),
  },
  chatCodingState: { findMany: jest.fn(async () => []), findUnique: jest.fn(async () => null) },
  chatSchedule: { findMany: jest.fn(faithfulScheduleFindMany) },
  delegationTask: { findMany: jest.fn(async (args: any) => faithfulDelegationFindMany(args)) },
  contextStoreEntry: {
    findUnique: jest.fn(async () => null),
    findMany: jest.fn(async (args: any) => {
      const ns = String(args?.where?.namespacePath ?? '');
      if (ns.includes('await-condition')) return conditionWakes.map((r) => ({ ...r }));
      if (ns.includes('lane-lifecycle')) return [];
      throw new TypeError('contextStoreEntry.findMany is not modelled by this suite');
    }),
  },
};
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));

const mockRedisSet = jest.fn(async (key: string, value: string, opts?: any) => {
  if (opts?.NX && kv.has(key)) return null;
  kv.set(key, value);
  return 'OK';
});
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: {
    get: jest.fn(async (k: string) => kv.get(k) ?? null),
    set: (k: string, v: string, o?: any) => mockRedisSet(k, v, o),
    incr: jest.fn(async (k: string) => { const n = Number(kv.get(k) ?? 0) + 1; kv.set(k, String(n)); return n; }),
    expire: jest.fn(async () => 1),
    del: jest.fn(async (k: string) => { kv.delete(k); return 1; }),
    decr: jest.fn(async (k: string) => { const n = Number(kv.get(k) ?? 0) - 1; kv.set(k, String(n)); return n; }),
  },
}));

jest.mock('../platform/hooks.service', () => ({
  __esModule: true,
  emitHookEventSafe: jest.fn(async () => {}),
  depthForChat: jest.fn(async () => 1),
}));

jest.mock('../coding/schedule.service', () => ({
  __esModule: true,
  pauseSchedulesForLaneArchive: async (sessionId: string, opts?: any) => {
    const rows = schedules.filter((s) => s.sessionId === sessionId && s.enabled);
    for (const r of rows) { r.enabled = false; r.pauseReason = opts?.archiveRetire ? 'paused:archived' : 'lane_archive'; }
    return rows.length;
  },
}));

let spawnSeq = 0;
const mockStartCodingSession = jest.fn(async (_o: any) => ({ id: `lane${++spawnSeq}-0000-0000-0000-000000000000` }));
const mockArchiveChat = jest.fn(async ({ chatId }: any) => { const c = chats.get(chatId); if (c) c.archivedAt = new Date(); return { id: chatId, archived: true }; });
jest.mock('../platform/platform.service', () => ({
  __esModule: true,
  startCodingSession: (o: any) => mockStartCodingSession(o),
  sendChatMessage: jest.fn(async () => ({ queued: true })),
  archiveChat: (o: any) => mockArchiveChat(o),
}));

import {
  drainOpenTicketsToLane,
  activeDelegationOwnerFor,
  activeDelegationGuardDisabled,
  ACTIVE_DELEGATION_CITE_WINDOW_MS,
} from './ticket-dispatch.service';
import { withEmptyHouseRuleReads } from './ticket-dispatch.mock.9dacab1a';

withEmptyHouseRuleReads(mockPrisma);

const H = 3600_000;
const LANE_HOME = 'home-lane-0000-0000-0000-000000000000';
const ENV = { ...process.env };

function putChat(id: string, over: Partial<ChatRow> = {}) {
  const row: ChatRow = { id, userId: 'owner-1', projectId: 'proj-digby', archivedAt: null, createdAt: new Date(Date.now() - 72 * H), updatedAt: new Date(Date.now() - 9 * H), ...over };
  chats.set(id, row);
  return row;
}
function laneTicket(id: string, lane: string, over: Record<string, unknown> = {}) {
  return {
    id, type: 'bug_report', title: `Ticket ${id}`, description: 'd', priority: 2, source: 'agent',
    status: 'in_progress', adminNote: null, userId: 'owner-1',
    createdAt: new Date(Date.now() - 48 * H), updatedAt: new Date(Date.now() - 10 * H),
    context: { dispatchMode: 'ticket_lane', dispatchedTo: lane, dispatchedAt: new Date(Date.now() - 10 * H).toISOString(), laneDispatches: 1 },
    ...over,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockPrisma.chatSchedule.findMany.mockImplementation(faithfulScheduleFindMany);
  process.env = { ...ENV };
  process.env.TICKET_DISPATCH_ENABLED = 'true';
  process.env.PLATFORM_ENGINEER_CHAT_ID = LANE_HOME;
  delete process.env.TICKET_DISPATCH_FRESH_LANES_DISABLED;
  for (const k of ['TICKET_ACTIVE_DELEGATION_GUARD_DISABLED', 'TICKET_RECLAIM_TWO_PROBE_DISABLED', 'TICKET_LANE_COHOLD_GUARD_DISABLED', 'TICKET_LANE_ARCHIVE_PAUSE_DISABLED', 'TICKET_LANE_ARCHIVE_GAPS_DISABLED', 'TICKET_LANE_TIME_GATED_WAIT_DISABLED', 'TICKET_LANE_WAKE_RETIRE_GUARD_DISABLED', 'TICKET_LANE_CONCURRENCY', 'TICKET_LANE_NIGHT_HOURS', 'TICKET_LANE_MAX_DISPATCHES', 'TICKET_LANE_SLOT_CAP_HOURS', 'TICKET_LANE_SLOT_RELEASE_DISABLED']) delete process.env[k];
  process.env.TICKET_LANE_NIGHT_HOURS = 'nope';
  tickets.length = 0;
  runs.length = 0;
  delegationTasks.length = 0;
  schedules.length = 0;
  conditionWakes.length = 0;
  kv.clear();
  chats.clear();
  spawnSeq = 0;
  putChat(LANE_HOME, { createdAt: new Date(Date.now() - 720 * H), updatedAt: new Date() });
});
afterAll(() => { process.env = ENV; });

const mockLoggerInfo = jest.requireMock('../../../utils/logger').default.info as jest.Mock;
const mockLoggerWarn = jest.requireMock('../../../utils/logger').default.warn as jest.Mock;

describe('09bb4e1e — an active delegated task owns the ticket it cites (no duplicate fresh lane)', () => {
  const TID = '26c4a160-1111-4222-8333-444455556666';
  const PREFIX = '26c4a160';

  function reopenedOnArchivedLane(id: string, lane: string, over: Record<string, unknown> = {}) {
    putChat(lane, { archivedAt: new Date(Date.now() - 2 * H), updatedAt: new Date(Date.now() - 2 * H) });
    runs.push({ sessionId: lane, status: 'completed', createdAt: new Date(Date.now() - 8 * H), updatedAt: new Date(Date.now() - 7 * H) });
    return laneTicket(id, lane, {
      status: 'reopened',
      updatedAt: new Date(Date.now() - 2 * H),
      context: { dispatchMode: 'ticket_lane', dispatchedTo: lane, dispatchedAt: new Date(Date.now() - 7 * H).toISOString(), laneDispatches: 1 },
      ...over,
    });
  }
  function openTicket(id: string) {
    return {
      id, type: 'bug_report', title: `Ticket ${id} title words here`, description: 'd', priority: 2, source: 'agent',
      status: 'open', adminNote: null, userId: 'owner-1',
      createdAt: new Date(Date.now() - 48 * H), updatedAt: new Date(Date.now() - 3 * H),
      context: {},
    };
  }
  function activeAsk(over: Record<string, unknown> = {}) {
    return {
      id: '4294d026-aaaa-4bbb-8ccc-000000000001',
      kind: 'message_ask', source: 'send_chat_message', state: 'working',
      parentChatId: 'c0e22e36-0000-4000-8000-000000000000',
      childChatId: 'ed2795e4-0000-4000-8000-000000000000',
      childRef: '09654aa7',
      brief: `Fix ticket ${PREFIX} (webhook retry loop) and sibling tickets`,
      createdAt: new Date(Date.now() - 60_000),
      lastEventAt: new Date(Date.now() - 30_000),
      ...over,
    };
  }

  it('REPLAY: a reopened ticket cited in an active working message_ask is skipped and dispatches once the task finishes', async () => {
    tickets.push(reopenedOnArchivedLane(TID, 'shippedlane-0001'));
    delegationTasks.push(activeAsk());

    const first = await drainOpenTicketsToLane();
    expect(first).toEqual({ result: 'deduped', batched: 0 });
    expect(mockStartCodingSession).not.toHaveBeenCalled();
    const t = tickets[0];
    expect(t.status).toBe('reopened');
    expect(t.context.dispatchedTo).toBe('shippedlane-0001');
    expect(t.context.laneDispatches).toBe(1);
    expect(mockPrisma.delegationTask.findMany).toHaveBeenCalledTimes(1);
    expect(mockPrisma.delegationTask.findMany.mock.calls[0][0].where).toMatchObject({ state: { in: ['submitted', 'working'] } });
    expect(mockLoggerInfo.mock.calls.some(([m]: any[]) => String(m).includes(PREFIX) && String(m).includes('4294d026'))).toBe(true);

    delegationTasks[0].state = 'completed';
    delegationTasks[0].completedAt = new Date();
    const second = await drainOpenTicketsToLane();
    expect(second).toEqual({ result: 'sent', batched: 1 });
    expect(mockStartCodingSession).toHaveBeenCalledTimes(1);
    expect(t.context.laneDispatches).toBe(2);
    expect(t.context.dispatchedTo).not.toBe('shippedlane-0001');
  });

  it('an OPEN ticket cited by an active message_ask is held too', async () => {
    tickets.push(openTicket(TID));
    delegationTasks.push(activeAsk());
    const r = await drainOpenTicketsToLane();
    expect(r).toEqual({ result: 'deduped', batched: 0 });
    expect(mockStartCodingSession).not.toHaveBeenCalled();
    expect(tickets[0].status).toBe('open');
    expect(tickets[0].context.dispatchedTo).toBeUndefined();
  });

  it('TICKET_ACTIVE_DELEGATION_GUARD_DISABLED=1 restores the pre-fix dispatch', async () => {
    process.env.TICKET_ACTIVE_DELEGATION_GUARD_DISABLED = '1';
    tickets.push(reopenedOnArchivedLane(TID, 'shippedlane-0002'));
    delegationTasks.push(activeAsk());
    const r = await drainOpenTicketsToLane();
    expect(r).toEqual({ result: 'sent', batched: 1 });
    expect(mockStartCodingSession).toHaveBeenCalledTimes(1);
    expect(mockPrisma.delegationTask.findMany).not.toHaveBeenCalled();
    delete process.env.TICKET_ACTIVE_DELEGATION_GUARD_DISABLED;
  });

  it('a ticket-kind ledger row never holds its own re-dispatch', async () => {
    tickets.push(reopenedOnArchivedLane(TID, 'shippedlane-0003'));
    delegationTasks.push(activeAsk({ id: '95114dbf-aaaa-4bbb-8ccc-000000000001', kind: 'ticket', state: 'working', childRef: TID, brief: TID }));
    const r = await drainOpenTicketsToLane();
    expect(r).toEqual({ result: 'sent', batched: 1 });
    expect(mockStartCodingSession).toHaveBeenCalledTimes(1);
  });

  it('a STALE active row (outside the 2 h cite window) does not hold', async () => {
    tickets.push(reopenedOnArchivedLane(TID, 'shippedlane-0004'));
    delegationTasks.push(activeAsk({
      createdAt: new Date(Date.now() - 3 * H),
      lastEventAt: new Date(Date.now() - 3 * H),
    }));
    const r = await drainOpenTicketsToLane();
    expect(r).toEqual({ result: 'sent', batched: 1 });
    expect(mockStartCodingSession).toHaveBeenCalledTimes(1);
  });

  it('an active task citing a DIFFERENT ticket prefix does not hold this one', async () => {
    tickets.push(reopenedOnArchivedLane(TID, 'shippedlane-0005'));
    delegationTasks.push(activeAsk({ brief: 'Working ticket deadbeef — unrelated retry loop' }));
    const r = await drainOpenTicketsToLane();
    expect(r).toEqual({ result: 'sent', batched: 1 });
    expect(mockStartCodingSession).toHaveBeenCalledTimes(1);
  });

  it('an UNREADABLE delegation ledger fails OPEN and logs a warning', async () => {
    tickets.push(reopenedOnArchivedLane(TID, 'shippedlane-0006'));
    mockPrisma.delegationTask.findMany.mockImplementationOnce(async () => { throw new Error('connection reset'); });
    const r = await drainOpenTicketsToLane();
    expect(r).toEqual({ result: 'sent', batched: 1 });
    expect(mockStartCodingSession).toHaveBeenCalledTimes(1);
    expect(mockLoggerWarn.mock.calls.some(([m]: any[]) => String(m).includes('active-delegation ledger read failed'))).toBe(true);
  });

  it('pure: activeDelegationOwnerFor matches 8-char prefix in brief or ticket id in childRef, ignoring ticket-kind rows', () => {
    const t = { id: TID };
    expect(activeDelegationOwnerFor(t, [{ id: 'a', kind: 'message_ask', state: 'working', childChatId: null, childRef: null, brief: `fix ${PREFIX.toUpperCase()} now` }])?.id).toBe('a');
    expect(activeDelegationOwnerFor(t, [{ id: 'b', kind: 'session', state: 'submitted', childChatId: null, childRef: TID, brief: 'unrelated' }])?.id).toBe('b');
    expect(activeDelegationOwnerFor(t, [{ id: 'c', kind: 'ticket', state: 'working', childChatId: null, childRef: TID, brief: TID }])).toBeNull();
    expect(activeDelegationOwnerFor(t, [{ id: 'd', kind: 'message_ask', state: 'working', childChatId: null, childRef: null, brief: 'fix deadbeef' }])).toBeNull();
    expect(activeDelegationOwnerFor(t, [])).toBeNull();
    expect(activeDelegationGuardDisabled({})).toBe(false);
    expect(activeDelegationGuardDisabled({ TICKET_ACTIVE_DELEGATION_GUARD_DISABLED: '1' })).toBe(true);
    expect(ACTIVE_DELEGATION_CITE_WINDOW_MS).toBe(2 * 3600_000);
  });
});

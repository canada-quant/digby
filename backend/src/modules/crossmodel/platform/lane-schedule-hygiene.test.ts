/**
 * Deterministic lane-schedule hygiene + session health hints (2026-11-25 wave).
 */

const mockPrisma: any = {
  crossModelChat: { findMany: jest.fn(), findUnique: jest.fn() },
  projectTodo: { findMany: jest.fn(), count: jest.fn() },
  userFeatureRequest: { count: jest.fn() },
  chatSchedule: { findMany: jest.fn(), updateMany: jest.fn() },
};

jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
const mockRecordLoopMetric = jest.fn();
jest.mock('./loop-metrics.service', () => ({
  LOOP_METRIC_KINDS: { STALE_WORK_HYGIENE: 'stale_work_hygiene', RUN_SPEND: 'run_spend' },
  recordLoopMetric: (...a: any[]) => mockRecordLoopMetric(...a),
}));
const mockEmitScheduleDisabled = jest.fn(async (..._a: any[]) => {});
jest.mock('../coding/schedule.service', () => ({
  emitScheduleDisabled: (...a: any[]) => mockEmitScheduleDisabled(...a),
}));

import {
  isAutoPausableMachineSchedule,
  pauseSchedulesForClosedGoal,
  pauseSchedulesForClosedTicket,
  PAUSED_CHARTER_DONE_STATUS,
  PAUSED_TICKET_CLOSED_STATUS,
} from './lane-schedule-hygiene';
import { deriveSessionHealthHint, SESSION_STALE_RECEIPT_SEC } from './project-sessions';

const NOW = new Date('2026-11-25T18:00:00.000Z');

beforeEach(() => {
  jest.clearAllMocks();
});

describe('isAutoPausableMachineSchedule', () => {
  it('admits only enabled machine-authored non-subscribed recurring schedules', () => {
    expect(isAutoPausableMachineSchedule({ enabled: true, kind: 'recurring', promptSetBy: 'machine', ownerSubscribed: false })).toBe(true);
    expect(isAutoPausableMachineSchedule({ enabled: true, kind: 'recurring', promptSetBy: 'user', ownerSubscribed: false })).toBe(false);
    expect(isAutoPausableMachineSchedule({ enabled: true, kind: 'recurring', promptSetBy: null, ownerSubscribed: false })).toBe(false);
    expect(isAutoPausableMachineSchedule({ enabled: true, kind: 'recurring', promptSetBy: 'machine', ownerSubscribed: true })).toBe(false);
    expect(isAutoPausableMachineSchedule({ enabled: true, kind: 'once', promptSetBy: 'machine', ownerSubscribed: false })).toBe(false);
    expect(isAutoPausableMachineSchedule({ enabled: false, kind: 'recurring', promptSetBy: 'machine', ownerSubscribed: false })).toBe(false);
  });
});

describe('pauseSchedulesForClosedGoal', () => {
  it('pauses machine recurring schedules on chartered non-supervisor lanes with no other live todos', async () => {
    mockPrisma.crossModelChat.findMany.mockResolvedValue([
      { id: 'lane-1', projectId: 'proj-1' },
      { id: 'lane-busy', projectId: 'proj-1' },
    ]);
    mockPrisma.projectTodo.findMany.mockResolvedValue([{ assigneeChatId: 'lane-busy' }]);
    mockPrisma.chatSchedule.findMany.mockResolvedValue([
      { id: 'sched-mach', sessionId: 'lane-1', kind: 'recurring', enabled: true, promptSetBy: 'machine', ownerSubscribed: false, runsCount: 12 },
      { id: 'sched-owner', sessionId: 'lane-1', kind: 'recurring', enabled: true, promptSetBy: 'user', ownerSubscribed: false, runsCount: 4 },
    ]);
    mockPrisma.chatSchedule.updateMany.mockResolvedValue({ count: 1 });

    const res = await pauseSchedulesForClosedGoal('goal-closed-1', 'user-1', { now: NOW });

    expect(res.lanesChecked).toBe(2);
    expect(res.schedulesPaused).toBe(1);
    expect(res.pausedScheduleIds).toEqual(['sched-mach']);
    expect(res.pausedChatIds).toEqual(['lane-1']);
    expect(mockPrisma.chatSchedule.updateMany).toHaveBeenCalledWith({
      where: { id: 'sched-mach', enabled: true },
      data: { enabled: false, lastStatus: PAUSED_CHARTER_DONE_STATUS, cancelledBy: 'machine', disabledAt: NOW },
    });
    expect(mockEmitScheduleDisabled).toHaveBeenCalledWith(
      { id: 'sched-mach', sessionId: 'lane-1', kind: 'recurring' },
      'charter_done',
      12,
      expect.objectContaining({ detail: expect.stringContaining('goal-clo') }),
    );
    expect(mockRecordLoopMetric).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'stale_work_hygiene', sessionId: 'lane-1' }),
    );
    expect(mockPrisma.chatSchedule.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: [{ ownerSubscribed: null }, { ownerSubscribed: false }],
        }),
      }),
    );
  });

  it('matches machine schedules with NULL ownerSubscribed (SQL NULL trap)', async () => {
    mockPrisma.crossModelChat.findMany.mockResolvedValue([{ id: 'lane-null', projectId: 'proj-1' }]);
    mockPrisma.projectTodo.findMany.mockResolvedValue([]);
    mockPrisma.chatSchedule.findMany.mockResolvedValue([
      { id: 'sched-null', sessionId: 'lane-null', kind: 'recurring', enabled: true, promptSetBy: 'machine', ownerSubscribed: null, runsCount: 5 },
    ]);
    mockPrisma.chatSchedule.updateMany.mockResolvedValue({ count: 1 });

    const res = await pauseSchedulesForClosedGoal('goal-closed-2', 'user-1', { now: NOW });
    expect(res.schedulesPaused).toBe(1);
    expect(res.pausedScheduleIds).toEqual(['sched-null']);
    expect(mockPrisma.chatSchedule.findMany.mock.calls[0][0].where).not.toHaveProperty('ownerSubscribed');
    expect(mockPrisma.chatSchedule.findMany.mock.calls[0][0].where.OR).toEqual([
      { ownerSubscribed: null },
      { ownerSubscribed: false },
    ]);
  });

  it('never throws on DB error (fail-open)', async () => {
    mockPrisma.crossModelChat.findMany.mockRejectedValue(new Error('db down'));
    const res = await pauseSchedulesForClosedGoal('goal-1', 'user-1', { now: NOW });
    expect(res.schedulesPaused).toBe(0);
  });
});

describe('pauseSchedulesForClosedTicket', () => {
  it('pauses machine recurring schedules when lane has no other open tickets or live todos', async () => {
    mockPrisma.crossModelChat.findUnique.mockResolvedValue({
      id: 'lane-t1',
      archivedAt: null,
      isSupervisor: false,
      isProjectSupervisor: false,
    });
    mockPrisma.userFeatureRequest.count.mockResolvedValue(0);
    mockPrisma.projectTodo.count.mockResolvedValue(0);
    mockPrisma.chatSchedule.findMany.mockResolvedValue([
      { id: 'sched-t1', sessionId: 'lane-t1', kind: 'recurring', enabled: true, promptSetBy: 'machine', ownerSubscribed: false, runsCount: 5 },
    ]);
    mockPrisma.chatSchedule.updateMany.mockResolvedValue({ count: 1 });

    const res = await pauseSchedulesForClosedTicket('ticket-1234', 'lane-t1', { now: NOW });
    expect(res.schedulesPaused).toBe(1);
    expect(mockPrisma.chatSchedule.updateMany).toHaveBeenCalledWith({
      where: { id: 'sched-t1', enabled: true },
      data: { enabled: false, lastStatus: PAUSED_TICKET_CLOSED_STATUS, cancelledBy: 'machine', disabledAt: NOW },
    });
  });

  it('skips when another non-closed ticket is still dispatched to the same lane', async () => {
    mockPrisma.crossModelChat.findUnique.mockResolvedValue({
      id: 'lane-t1',
      archivedAt: null,
      isSupervisor: false,
      isProjectSupervisor: false,
    });
    mockPrisma.userFeatureRequest.count.mockResolvedValue(1);

    const res = await pauseSchedulesForClosedTicket('ticket-1234', 'lane-t1', { now: NOW });
    expect(res.schedulesPaused).toBe(0);
    expect(mockPrisma.chatSchedule.updateMany).not.toHaveBeenCalled();
  });

  it('never pauses supervisor chats', async () => {
    mockPrisma.crossModelChat.findUnique.mockResolvedValue({
      id: 'sup-1',
      archivedAt: null,
      isSupervisor: true,
      isProjectSupervisor: false,
    });
    const res = await pauseSchedulesForClosedTicket('ticket-1234', 'sup-1', { now: NOW });
    expect(res.schedulesPaused).toBe(0);
    expect(mockPrisma.chatSchedule.findMany).not.toHaveBeenCalled();
  });
});

describe('deriveSessionHealthHint', () => {
  it('flags closed-goal, all-todos-blocked, and stale scheduled lanes accurately', () => {
    expect(
      deriveSessionHealthHint({
        status: 'scheduled',
        isSupervisor: false,
        goalStatus: 'done',
        goalTitle: '24/7 off-box',
        openTodos: 1,
        blockedTodos: 0,
        lastReceiptAgeSec: 120,
        runs14d: 5,
      }),
    ).toBe('goal_closed');

    expect(
      deriveSessionHealthHint({
        status: 'scheduled',
        isSupervisor: false,
        goalStatus: 'active',
        goalTitle: 'Windows installer',
        openTodos: 2,
        blockedTodos: 2,
        lastReceiptAgeSec: 120,
        runs14d: 5,
      }),
    ).toBe('all_todos_blocked');

    expect(
      deriveSessionHealthHint({
        status: 'scheduled',
        isSupervisor: false,
        goalStatus: 'active',
        goalTitle: 'Normal delivery',
        openTodos: 1,
        blockedTodos: 0,
        lastReceiptAgeSec: SESSION_STALE_RECEIPT_SEC + 60,
        runs14d: 4,
      }),
    ).toBe('stale_scheduled');

    // Monitor goals, supervisors, and running lanes are never flagged.
    expect(
      deriveSessionHealthHint({
        status: 'scheduled',
        isSupervisor: false,
        goalStatus: 'active',
        goalTitle: 'MONITOR — Polk nightly probe',
        openTodos: 1,
        blockedTodos: 0,
        lastReceiptAgeSec: SESSION_STALE_RECEIPT_SEC + 60,
        runs14d: 10,
      }),
    ).toBeNull();

    expect(
      deriveSessionHealthHint({
        status: 'scheduled',
        isSupervisor: true,
        goalStatus: 'done',
        goalTitle: 'Anything',
        openTodos: 2,
        blockedTodos: 2,
        lastReceiptAgeSec: SESSION_STALE_RECEIPT_SEC + 60,
        runs14d: 10,
      }),
    ).toBeNull();
  });
});

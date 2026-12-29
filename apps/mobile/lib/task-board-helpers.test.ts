import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { TaskBoardResponse, TaskBoardScheduledItem } from '@digby/api';
import {
  defaultTaskBoardTab,
  formatScheduleCadence,
  taskBoardBadgeCount,
} from './task-board-helpers';

const EMPTY_BOARD: TaskBoardResponse = {
  running: [],
  waitingOnYou: [],
  scheduled: [],
  done: [],
  counts: { running: 0, waitingOnYou: 0, scheduled: 0, done: 0 },
  generatedAt: '2026-12-23T10:00:00.000Z',
};

const BASE_JOB: TaskBoardScheduledItem = {
  id: 'job-1',
  name: 'Morning brief',
  prompt: 'Summarize unread mail',
  kind: 'recurring',
  intervalSec: null,
  cronExpr: null,
  cronHuman: null,
  timezone: 'America/Edmonton',
  nextRunAt: '2026-12-24T15:00:00.000Z',
  lastFiredAt: null,
  lastStatus: null,
  consecFailures: 0,
  sessionId: 'chat-1',
  chatTitle: 'Briefing',
  enabled: true,
};

const LABELS = {
  once: 'One-time',
  recurring: 'Recurring',
  everyDays: (c: number) => `Every ${c}d`,
  everyHours: (c: number) => `Every ${c}h`,
  everyMinutes: (c: number) => `Every ${c}m`,
};

describe('task-board-helpers (mobile parity with web TaskBoardDrawer)', () => {
  it('picks waitingOnYou -> running -> scheduled -> done in priority order', () => {
    assert.equal(defaultTaskBoardTab(null), 'waitingOnYou');
    assert.equal(defaultTaskBoardTab(EMPTY_BOARD), 'waitingOnYou');
    assert.equal(
      defaultTaskBoardTab({
        ...EMPTY_BOARD,
        done: [{ id: 'd1', itemType: 'run', title: 'Done', summary: '', completedAt: '2026-12-23T09:00:00Z' }],
      }),
      'done'
    );
    assert.equal(
      defaultTaskBoardTab({
        ...EMPTY_BOARD,
        scheduled: [BASE_JOB],
        done: [{ id: 'd1', itemType: 'run', title: 'Done', summary: '', completedAt: '2026-12-23T09:00:00Z' }],
      }),
      'scheduled'
    );
    assert.equal(
      defaultTaskBoardTab({
        ...EMPTY_BOARD,
        running: [{ id: 'r1', chatId: 'c1', title: 'Run', startedAt: '2026-12-23T09:55:00Z', summary: '', source: 'chat' }],
        scheduled: [BASE_JOB],
      }),
      'running'
    );
    assert.equal(
      defaultTaskBoardTab({
        ...EMPTY_BOARD,
        running: [{ id: 'r1', chatId: 'c1', title: 'Run', startedAt: '2026-12-23T09:55:00Z', summary: '', source: 'chat' }],
        waitingOnYou: [
          {
            itemType: 'finding',
            id: 'f1',
            agentId: 'a1',
            kind: 'deadline',
            source: 'gmail',
            title: 'Reply',
            summary: '',
            dueAt: null,
            createdAt: '2026-12-23T09:00:00Z',
            action: null,
          },
        ],
      }),
      'waitingOnYou'
    );
  });

  it('computes badge count as waitingOnYou + running (matching web)', () => {
    assert.equal(taskBoardBadgeCount(null), 0);
    assert.equal(taskBoardBadgeCount(EMPTY_BOARD), 0);
    assert.equal(
      taskBoardBadgeCount({
        ...EMPTY_BOARD,
        running: [{ id: 'r1', chatId: 'c1', title: 'Run', startedAt: '2026-12-23T09:55:00Z', summary: '', source: 'chat' }],
        scheduled: [BASE_JOB],
      }),
      1
    );
  });

  it('humanizes schedule cadence with cronHuman priority and interval fallbacks', () => {
    assert.equal(formatScheduleCadence({ ...BASE_JOB, cronHuman: 'Weekdays at 8 AM' }, LABELS), 'Weekdays at 8 AM');
    assert.equal(formatScheduleCadence({ ...BASE_JOB, kind: 'once' }, LABELS), 'One-time');
    assert.equal(formatScheduleCadence({ ...BASE_JOB, intervalSec: 172_800 }, LABELS), 'Every 2d');
    assert.equal(formatScheduleCadence({ ...BASE_JOB, intervalSec: 7_200 }, LABELS), 'Every 2h');
    assert.equal(formatScheduleCadence({ ...BASE_JOB, intervalSec: 900 }, LABELS), 'Every 15m');
    assert.equal(formatScheduleCadence(BASE_JOB, LABELS), 'Recurring');
  });
});

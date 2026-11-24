/**
 * Owner-blocked recurring follow-through schedule guard tests.
 */

import {
  extractScheduleTodoRefs,
  decideOwnerBlockedSchedule,
  OWNER_BLOCKED_HEARTBEAT_MS,
} from './owner-blocked-schedule';

const NOW = new Date('2026-11-23T23:16:42.000Z');
const ONE_HOUR_AGO = new Date(NOW.getTime() - 3600_000);
const THIRTEEN_HOURS_AGO = new Date(NOW.getTime() - 13 * 3600_000);

describe('extractScheduleTodoRefs', () => {
  it('extracts todo_get / todo 8-hex and UUID refs from follow-through prompts', () => {
    const refs = extractScheduleTodoRefs(
      'Follow-through check for goal aabbccdd. Read todo_get 11223344 and verify status.',
    );
    expect(refs).toEqual(['11223344']);
  });

  it('collapses full UUID and its 8-hex prefix into one ref', () => {
    const refs = extractScheduleTodoRefs(
      'Check todo 11223344-1111-4000-8000-000000000001 and todo_get 11223344.',
    );
    expect(refs).toEqual(['11223344-1111-4000-8000-000000000001']);
  });

  it('returns [] for prompts that name no todo ID', () => {
    expect(extractScheduleTodoRefs('Weekly status report check')).toEqual([]);
  });
});

describe('decideOwnerBlockedSchedule', () => {
  const TODO_BLOCKED = {
    id: '11223344-1111-4000-8000-000000000001',
    status: 'blocked',
    gateQuestionId: 'oq_aa11bb22-4f58-4efb-8af0-b5cc7a4a9ec3',
  };
  const OQ_OPEN = { id: 'oq_aa11bb22-4f58-4efb-8af0-b5cc7a4a9ec3', status: 'open' };

  it('skips when every referenced todo is blocked on an OPEN owner question inside the 12h heartbeat window', () => {
    const v = decideOwnerBlockedSchedule({
      refs: ['11223344'],
      todos: [TODO_BLOCKED],
      openQuestions: [OQ_OPEN],
      lastFiredAt: ONE_HOUR_AGO,
      now: NOW,
    });
    expect(v.skip).toBe(true);
    expect(v.questionIds).toEqual([OQ_OPEN.id]);
  });

  it('fires when the owner question has been answered (not open)', () => {
    const v = decideOwnerBlockedSchedule({
      refs: ['11223344'],
      todos: [TODO_BLOCKED],
      openQuestions: [],
      lastFiredAt: ONE_HOUR_AGO,
      now: NOW,
    });
    expect(v.skip).toBe(false);
  });

  it('fires when any referenced todo is NOT blocked', () => {
    const v = decideOwnerBlockedSchedule({
      refs: ['11223344'],
      todos: [{ ...TODO_BLOCKED, status: 'in_progress', gateQuestionId: null }],
      openQuestions: [OQ_OPEN],
      lastFiredAt: ONE_HOUR_AGO,
      now: NOW,
    });
    expect(v.skip).toBe(false);
  });

  it('fires on the 12h safety heartbeat floor even while still owner-blocked', () => {
    expect(OWNER_BLOCKED_HEARTBEAT_MS).toBe(12 * 3600_000);
    const v = decideOwnerBlockedSchedule({
      refs: ['11223344'],
      todos: [TODO_BLOCKED],
      openQuestions: [OQ_OPEN],
      lastFiredAt: THIRTEEN_HOURS_AGO,
      now: NOW,
    });
    expect(v.skip).toBe(false);
  });

  it('fires on first-ever firing and fails open when any ref is missing', () => {
    expect(decideOwnerBlockedSchedule({
      refs: ['11223344'],
      todos: [TODO_BLOCKED],
      openQuestions: [OQ_OPEN],
      lastFiredAt: null,
      now: NOW,
    }).skip).toBe(false);

    expect(decideOwnerBlockedSchedule({
      refs: ['11223344', 'deadbeef'],
      todos: [TODO_BLOCKED],
      openQuestions: [OQ_OPEN],
      lastFiredAt: ONE_HOUR_AGO,
      now: NOW,
    }).skip).toBe(false);
  });
});

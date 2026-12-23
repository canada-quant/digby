/**
 * Regression suite: late background tool result wake — closes the dead-end
 * silent stop after an orphaned [BACKGROUND TOOL RESULT] row and corrects a
 * racing continuation reply that falsely said the call was still pending.
 */
import {
  armLateToolResultWake,
  decideLateResultWake,
  lateToolResultWakeDisabled,
  LATE_TOOL_RESULT_WAKE_DISABLED_ENV,
  type LateResultMessageRow,
  type LateResultWakeDeps,
} from './late-tool-result-wake';
import { armTurnContinuation, CONTINUATION_PROMPT_PREFIX } from './turn-continuation';

const msg = (over: Partial<LateResultMessageRow> & { id: string; role: string }): LateResultMessageRow => ({
  content: '',
  metadata: null,
  createdAt: '2026-12-22T16:39:37.678Z',
  ...over,
});

const ATT = 'att_2cd488a4cb31';
const lateResultRow = msg({
  id: '1cba8f2f',
  role: 'assistant',
  content: '[BACKGROUND TOOL RESULT — browser_task (id att_2cd488a4cb31), finished after 74s — after the run that started it had ended]',
  metadata: { kind: 'background_tool_result', origin: 'background_tool', correlationId: ATT, tool: 'browser_task', late: true },
});
const staleContinuationReply = msg({
  id: '9d9aafe6',
  role: 'assistant',
  content: 'Not cancelled yet — a second browser pass just started on it. Its result posts to this chat as soon as it finishes.',
  metadata: { kind: 'continuation_result' },
  createdAt: '2026-12-22T16:39:36.829Z',
});
const promiseRow = msg({
  id: '079859b6',
  role: 'assistant',
  content: '[BACKGROUND TOOL RESULT — still running at run end] browser_task (id att_2cd488a4cb31) was still running when the run that started it ended.',
  metadata: { kind: 'background_tool_result', origin: 'background_tool', runningIds: [ATT], correlationIds: [ATT] },
  createdAt: '2026-12-22T16:39:36.809Z',
});
const userAsk = msg({ id: 'b02256df', role: 'user', content: 'cancel my subscription for me', createdAt: '2026-12-22T16:31:34.963Z' });

describe('late background tool result wake', () => {
  it('arms ONE bounded synthesis round when a late result row is the newest message', async () => {
    const enqueued: Array<{ chatId: string; userId: string; content: string; mode: string; source: string; origin: any }> = [];
    const nudges: Array<[string, string]> = [];
    const deps: LateResultWakeDeps = {
      loadChat: async () => ({ userId: 'u1', mode: 'auto', isCoding: false }),
      loadRecentMessages: async () => [lateResultRow, staleContinuationReply, promiseRow, userAsk],
      loadPendingContents: async () => [],
      arm: (inp) => armTurnContinuation(inp, { enqueue: async (a) => { enqueued.push(a as any); return { id: 'p1' }; } }),
      nudge: (chatId, userId) => nudges.push([chatId, userId]),
    };
    const res = await armLateToolResultWake({ chatId: 'chat-1', correlationId: ATT, tool: 'browser_task' }, deps, {});
    expect(res.armed).toBe(true);
    expect(res.reason).toBe('ok');
    expect(res.round?.reason).toBe('late_tool_result');
    expect(res.round?.round).toBe(1);
    expect(res.round?.maxRounds).toBe(1);
    expect(res.round?.ofMessageId).toBe('1cba8f2f');
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0].source).toBe('schedule');
    expect(enqueued[0].origin.continuation.reason).toBe('late_tool_result');
    expect(enqueued[0].content.startsWith(CONTINUATION_PROMPT_PREFIX)).toBe(true);
    expect(enqueued[0].content).toContain('LATE-RESULT FOLLOW-UP');
    expect(enqueued[0].content).toContain(ATT);
    expect(enqueued[0].content).toContain('Original ask: "cancel my subscription for me"');
    expect(enqueued[0].content).toContain('correct that plainly');
    expect(enqueued[0].content).toContain('The promise that was posted');
    expect(enqueued[0].content).toContain('still running at run end');
    expect(nudges).toEqual([['chat-1', 'u1']]);
  });

  it('never wakes when a real answer landed after the result (already answered)', () => {
    const rows = [staleContinuationReply, lateResultRow, promiseRow, userAsk];
    expect(decideLateResultWake({ correlationId: ATT, rows, pendingContents: [] })).toMatchObject({ ok: false, reason: 'already_answered' });
  });

  it('never wakes when the user spoke after the result', () => {
    const rows = [msg({ id: 'u2', role: 'user', content: 'any update?' }), lateResultRow, userAsk];
    expect(decideLateResultWake({ correlationId: ATT, rows, pendingContents: [] })).toMatchObject({ ok: false, reason: 'user_spoke' });
  });

  it('never duplicates a wake when a continuation round is already queued', () => {
    const rows = [lateResultRow, promiseRow, userAsk];
    expect(decideLateResultWake({ correlationId: ATT, rows, pendingContents: [`${CONTINUATION_PROMPT_PREFIX} r2/3] ...`] })).toMatchObject({ ok: false, reason: 'pending_continuation' });
    expect(decideLateResultWake({ correlationId: ATT, rows, pendingContents: ['a normal queued user message'] }).ok).toBe(true);
  });

  it('skips coding sessions and correlations missing from the window', () => {
    expect(decideLateResultWake({ correlationId: ATT, rows: [lateResultRow, userAsk], pendingContents: [], isCoding: true })).toMatchObject({ ok: false, reason: 'coding_chat' });
    expect(decideLateResultWake({ correlationId: 'att_SOMETHING_ELSE', rows: [lateResultRow, userAsk], pendingContents: [] })).toMatchObject({ ok: false, reason: 'no_result_row' });
    expect(decideLateResultWake({ correlationId: ATT, rows: [], pendingContents: [] })).toMatchObject({ ok: false, reason: 'no_result_row' });
    expect(decideLateResultWake({ correlationId: ATT, rows: [staleContinuationReply, lateResultRow], pendingContents: [] })).toMatchObject({ ok: false, reason: 'already_answered' });
  });

  it('respects LATE_BG_TOOL_RESULT_WAKE_DISABLED=1 and never throws on DB errors', async () => {
    expect(lateToolResultWakeDisabled({ [LATE_TOOL_RESULT_WAKE_DISABLED_ENV]: '1' })).toBe(true);
    expect(lateToolResultWakeDisabled({})).toBe(false);
    const loadChat = jest.fn(async () => ({ userId: 'u1', mode: 'auto', isCoding: false }));
    const deps: LateResultWakeDeps = {
      loadChat,
      loadRecentMessages: async () => [lateResultRow, userAsk],
      loadPendingContents: async () => [],
      arm: async () => null,
      nudge: jest.fn(),
    };
    expect(await armLateToolResultWake({ chatId: 'c1', correlationId: ATT, tool: 'browser_task' }, deps, { [LATE_TOOL_RESULT_WAKE_DISABLED_ENV]: '1' })).toEqual({ armed: false, reason: 'disabled' });
    expect(loadChat).not.toHaveBeenCalled();

    const throwingDeps: LateResultWakeDeps = {
      ...deps,
      loadChat: async () => { throw new Error('db down'); },
    };
    expect(await armLateToolResultWake({ chatId: 'c1', correlationId: ATT, tool: 'browser_task' }, throwingDeps, {})).toEqual({ armed: false, reason: 'error' });
  });
});

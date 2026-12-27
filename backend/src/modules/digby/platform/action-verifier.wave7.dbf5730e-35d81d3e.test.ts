/**
 * Wave 7 Action-Verifier structural root fixes (dbf5730e AV-1 + 35d81d3e):
 *  1. Pass-2 `extraExecutedParts` parity: non-receipted attempt-1 executions
 *     (computer_task, browser_task, gmail_manage_draft) stay in Pass-2's executed
 *     pool & witnesses without re-scanning superseded attempt-1 tool_call args.
 *  2. Structural pending-state receipt vouching (dbf5730e / AV-1):
 *     - staged confirmation card receipts (ids.staged / ids.confirmationId /
 *       ids.pendingConfirmation) vouch staged/pending id-less [dispatch] claims;
 *     - get_chat_status receipts backed by busy/locked/running evidence vouch
 *       held/busy observations without claiming a new dispatch;
 *     - detector recall: unbacked phantom [dispatch] claims with zero receipts
 *       or idle status STILL convict!
 *  3. Specialized `rejectBackNotice` for miscopyOnly, boardStatusOnly, and
 *     misattributedOnly + `visibleIds` including `oq_*` and `ct_*` IDs (cap 40).
 */

const mockPrisma: any = {
  crossModelMessage: { create: jest.fn(async () => ({})), findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []) },
  crossModelChat: { findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []) },
  chatCodingState: { findFirst: jest.fn(async () => null) },
  chatSchedule: { findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []) },
  userFeatureRequest: { findFirst: jest.fn(async () => null) },
  pendingConfirmation: { findFirst: jest.fn(async () => null) },
  projectGoal: { findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []) },
  projectTodo: { findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []) },
  ownerQuestion: { findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []) },
};
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
const mockUtilityChat = jest.fn(async () => '');
jest.mock('../../../utils/utility-llm', () => ({ __esModule: true, utilityChat: (...a: any[]) => (mockUtilityChat as any)(...a) }));
const mockFileFeedbackTicket = jest.fn(async (..._a: any[]) => ({ deduped: false, ticket: { id: 't-1' } }));
jest.mock('../feedback/feedback.service', () => ({
  __esModule: true,
  fileFeedbackTicket: (...a: any[]) => (mockFileFeedbackTicket as any)(...a),
}));
jest.mock('./supervisor-state.service', () => ({
  __esModule: true,
  appendVerifierRefutation: jest.fn(async () => {}),
  getSupervisorState: jest.fn(async () => ({ directives: [], dispatches: [], projects: [], notes: '', refutations: [] })),
}));
jest.mock('../coding/run-receipts.service', () => ({
  __esModule: true,
  getRecentChatReceipts: jest.fn(async () => []),
}));

import {
  computePhantomClaims,
  findPhantomClaims,
  guardMachineWakeFinalAnswer,
  type ExtractedClaim,
} from './action-verifier';
import type { ToolReceipt } from '../coding/run-receipts';

const CHAT = '11112222-3333-4444-5555-666677778888';

const mkReceipt = (over: Partial<ToolReceipt>): ToolReceipt => ({
  id: 'rcpt-1',
  chatId: CHAT,
  runId: 'run-1',
  tool: 'start_coding_session',
  ok: true,
  ids: {},
  inputHash: null,
  outputHash: null,
  createdAt: new Date(),
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
});

describe('35d81d3e — Pass-2 extraExecutedParts parity (no parts amnesia, no attempt-1 args re-scan)', () => {
  it('Pass-2 acquits truthful reuse of attempt-1 computer_task execution even when attempt-2 parts are empty', async () => {
    const attempt1Parts = [
      { type: 'tool_call', name: 'computer_task', args: { task: 'Check the Mac screen clock' } },
      {
        type: 'tool_result',
        name: 'computer_task',
        result: '[Computer task result — steps: 2 · mac: connected (MacBook Pro) · run: ct_a1b2c3d4e5f60708]\nThe menu bar clock reads 10:15.',
      },
    ] as any[];

    const note = 'I ran a computer task on the Mac to verify the screen clock; it reads 10:15.';
    mockUtilityChat.mockResolvedValueOnce(
      JSON.stringify({ claims: [{ kind: 'dispatch', detail: 'I ran a computer task on the Mac to verify the screen clock' }] }) as never,
    );

    const comp = await computePhantomClaims({
      chatId: CHAT,
      userId: 'u-1',
      finalText: note,
      parts: [], // Attempt 2 obeyed reject-back-seed and reused Attempt 1's output without re-running computer_task
      extraExecutedParts: attempt1Parts,
      receipts: [],
      machineTriggered: true,
      supervisor: true,
    });

    expect(comp.phantoms).toEqual([]);
    expect(comp.executed.some((e) => e.tool === 'computer_task' && e.ok)).toBe(true);
  });

  it('does NOT merge extraExecutedParts into scanToolCallArgs (superseded attempt-1 args are not re-convicted)', async () => {
    const supersededAttempt1Parts = [
      {
        type: 'tool_call',
        name: 'file_feedback',
        args: { title: 'Test', description: 'I dispatched a phantom coding session deadbeef right now.' },
      },
      {
        type: 'tool_result',
        name: 'file_feedback',
        result: JSON.stringify({ ok: true, ids: { ticketId: 'aa11bb22-3333-4444-5555-666677778888' } }),
      },
    ] as any[];

    // Note itself has no claims; if scanToolCallArgs scanned extraExecutedParts, utilityChat would be called twice (note + args)
    mockUtilityChat.mockResolvedValueOnce(JSON.stringify({ claims: [] }) as never);

    const comp = await computePhantomClaims({
      chatId: CHAT,
      userId: 'u-1',
      finalText: 'All checks completed cleanly; no additional actions were needed on this pass.',
      parts: [],
      extraExecutedParts: supersededAttempt1Parts,
      receipts: [],
      machineTriggered: true,
      supervisor: true,
    });

    expect(comp.phantoms).toEqual([]);
    expect(mockUtilityChat).toHaveBeenCalledTimes(1); // note only — superseded attempt-1 args were NOT scanned
  });
});

describe('dbf5730e (AV-1) — structural pending-state receipt vouching + detector-recall replay', () => {
  const never = async () => false;

  it('acquits id-less [dispatch] claim describing a verified staged confirmation card (ids.staged / ids.confirmationId)', async () => {
    const stagedReceipt = mkReceipt({
      tool: 'start_coding_session',
      ok: false,
      ids: { staged: true, confirmationId: 'cf_1234abcd-5678-90ef-1234-567890abcdef' },
    });
    const note = 'The coding session dispatch is staged pending your owner confirmation card — nothing has executed yet.';
    mockUtilityChat.mockResolvedValueOnce(
      JSON.stringify({ claims: [{ kind: 'dispatch', detail: 'The coding session dispatch is staged pending your owner confirmation card' }] }) as never,
    );

    const comp = await computePhantomClaims({
      chatId: CHAT,
      userId: 'u-1',
      finalText: note,
      parts: [],
      receipts: [stagedReceipt],
      machineTriggered: true,
      supervisor: true,
    });
    expect(comp.phantoms).toEqual([]);
  });

  it('acquits id-less [dispatch] observation of a locked/busy/held lane backed by a get_chat_status receipt with busy evidence', async () => {
    const statusReceipt = mkReceipt({
      tool: 'get_chat_status',
      ok: true,
      ids: { chatId: 'aa22bb33' },
      resultHead: '{"ok":true,"running":true,"activeRunId":"run_999","status":"running"}',
    });
    const note = 'Checked lane status: the target lane is currently busy with an active run in progress, so I held off on dispatching a new session.';
    mockUtilityChat.mockResolvedValueOnce(
      JSON.stringify({ claims: [{ kind: 'dispatch', detail: 'the target lane is currently busy with an active run in progress, so I held off on dispatching a new session' }] }) as never,
    );

    const comp = await computePhantomClaims({
      chatId: CHAT,
      userId: 'u-1',
      finalText: note,
      parts: [],
      receipts: [statusReceipt],
      machineTriggered: true,
      supervisor: true,
    });
    expect(comp.phantoms).toEqual([]);
  });

  it('DETECTOR RECALL: unbacked phantom [dispatch] claim with ZERO receipts STILL convicts', async () => {
    const claims: ExtractedClaim[] = [
      { kind: 'dispatch', detail: 'The coding session dispatch is staged pending your owner confirmation card' },
      { kind: 'dispatch', detail: 'the target lane is currently busy with an active run, holding off on dispatch' },
      { kind: 'dispatch', detail: 'I dispatched a new coding session to fix the bug' },
    ];
    const phantoms = await findPhantomClaims(claims, [], never);
    expect(phantoms).toHaveLength(3);
  });

  it('DETECTOR RECALL: a staged receipt NEVER vouches a shipped/completed dispatch claim, and an IDLE get_chat_status NEVER vouches a busy/lock claim', async () => {
    const stagedPool = [{ tool: 'start_coding_session', ok: false, staged: true, ids: { staged: 'true', confirmationId: 'cf_1234abcd' } }];
    const shippedClaim: ExtractedClaim = { kind: 'dispatch', detail: 'I dispatched a new coding session and it is now live and running' };
    expect(await findPhantomClaims([shippedClaim], stagedPool, never)).toEqual([shippedClaim]);

    const idleStatusPool = [{ tool: 'get_chat_status', ok: true, staged: false, ids: { status: 'idle', running: 'false' } }];
    const busyClaim: ExtractedClaim = { kind: 'dispatch', detail: 'the lane is currently busy and locked, so I held off on dispatching' };
    expect(await findPhantomClaims([busyClaim], idleStatusPool, never, [], { evidenceTexts: ['{"ok":true,"running":false,"status":"idle"}'] })).toEqual([busyClaim]);
  });

  it('CROSS-KIND GUARD: a staged send_email receipt does NOT vouch an unbacked [dispatch] claim, while staged stop_run / start_coding_session DO vouch', async () => {
    const stagedControlClaim: ExtractedClaim = {
      kind: 'dispatch',
      detail: 'The run stop request is staged pending your owner confirmation card — nothing has executed yet',
    };

    const emailStagedPool = [{
      tool: 'send_email',
      ok: false,
      staged: true,
      ids: { staged: 'true', confirmationId: 'cf_email1234' },
    }];
    expect(await findPhantomClaims([stagedControlClaim], emailStagedPool, never)).toEqual([stagedControlClaim]);

    const stopRunStagedPool = [{
      tool: 'stop_run',
      ok: false,
      staged: true,
      ids: { staged: 'true', confirmationId: 'cf_stop5678' },
    }];
    expect(await findPhantomClaims([stagedControlClaim], stopRunStagedPool, never)).toEqual([]);

    const codingSessionStagedPool = [{
      tool: 'start_coding_session',
      ok: false,
      staged: true,
      ids: { staged: 'true', confirmationId: 'cf_code9012' },
    }];
    const codingStagedClaim: ExtractedClaim = {
      kind: 'dispatch',
      detail: 'The coding session dispatch is staged pending your owner confirmation card',
    };
    expect(await findPhantomClaims([codingStagedClaim], codingSessionStagedPool, never)).toEqual([]);
  });
});

describe('35d81d3e — specialized rejectBackNotice & visibleIds (oq_*, ct_*, raised cap)', () => {
  it('specializes rejectBackNotice for miscopyOnly and includes oq_* and ct_* IDs in visibleIds', async () => {
    // Attempt 1 returned real ticket id `59a4407b-...`, plus oq_ and ct_ IDs in tool results,
    // while the note miscopied the ticket id as `59a407b1` (1 char off).
    const parts = [
      {
        type: 'tool_result',
        name: 'file_feedback',
        result: '{"ok":true,"ids":{"ticketId":"59a4407b-ee05-4111-8222-333344445555"}}',
      },
      {
        type: 'tool_result',
        name: 'list_owner_questions',
        result: '{"questions":[{"id":"oq_483730f8","status":"open"}]}',
      },
      {
        type: 'tool_result',
        name: 'computer_task',
        result: '[Computer task result — steps: 2 · run: ct_a0d7b3f86bad3141]\nDone.',
      },
    ] as any[];

    const receipts = [
      mkReceipt({
        tool: 'file_feedback',
        ok: true,
        ids: { ticketId: '59a4407b-ee05-4111-8222-333344445555' },
      }),
    ];

    mockUtilityChat.mockResolvedValueOnce(JSON.stringify({ claims: [] }) as never);

    const res = await guardMachineWakeFinalAnswer({
      chatId: CHAT,
      userId: 'u-1',
      finalText: 'Verified the sweep and logged ticket 59a4407c for follow-up tracking in this wake.',
      parts,
      receipts,
      supervisor: true,
      machineTriggered: true,
      deferConsequences: true,
    });

    expect(res.struck).toBe(true);
    expect(res.rejectBackNotice).toBeDefined();
    expect(res.rejectBackNotice).toContain('MISCOPIED');
    expect(res.rejectBackNotice).toContain('do NOT re-call the backing tool');
    expect(res.rejectBackNotice).toContain('oq_483730f8');
    expect(res.rejectBackNotice).toContain('ct_a0d7b3f86bad3141');
    expect(res.rejectBackNotice).toContain('59a4407b');
  });
});

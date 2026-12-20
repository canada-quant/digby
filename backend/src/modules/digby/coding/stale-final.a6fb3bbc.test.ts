/**
 * REPLAY — ticket a6fb3bbc (mishap, defect family "severed-write").
 *
 * THE INCIDENT. Coding chat 5733cf5f / run 3809dda0 finished `completed` at
 * 2026-11-09T23:13:00Z, but its persisted final assistant row (dc2e7733) held
 * exactly one line:
 *
 *   "Open the fix PR for `8a8764e4` (D1–D4 + the coverage manifest), then merge
 *    it and confirm the final `origin/main` SHA."
 *
 * By then the SAME run's own receipts had already DONE that work: open_pull_request
 * #376 (10a04e0e, 23:12:07Z), merge_pull_request #376 (6a0d6a56, 23:12:22Z,
 * mergeSha cbf26ac7) and goal_update (bcccdcde, 23:12:39Z). The durable final
 * therefore read as a PENDING NEXT STEP, misled the parent supervisor and forced
 * receipt reconstruction to learn what the run had produced.
 *
 * THE MECHANISM (verified by driving the real loop, not assumed).
 * `finalText` is assigned ONLY on a call-free (tools-off) turn, as
 * `cleanText || finalText` (agent.ts). The `|| finalText` retention is deliberate:
 * an empty answer turn keeps the earlier text so the run leaves an honest partial
 * instead of nothing. `finalTextReceiptMark` starts at 0 and advances ONLY when
 * that turn brings non-empty prose — so the incident shape is:
 *
 *   turn 1  CALL-FREE prose = the next step   → finalText = prose, mark = 0
 *   plan still has steps ⇒ GOAL-CONTINUE round (agent.ts goal-continue lane)
 *   turns   ship: open_pull_request, merge_pull_request, goal_update receipts land
 *   answer  CALL-FREE and EMPTY              → `cleanText || finalText` RETAINS
 *                                              the next step, mark stays 0
 *
 * The durable row therefore holds prose authored BEFORE the work, while the
 * anchor still points at the start of the receipt list.
 *
 * THE FIX (coding/stale-final-guard.ts, applied at the ONE persist seam:
 * `result.finalText || deliveredStreamText()` in run-executor.ts). On retention
 * (no fresh prose, positive anchor) with SUCCESSFUL outcome-class receipts after
 * the anchor, a harness-written note naming those receipts LEADS the persisted
 * final and the earlier line is struck as superseded. Nothing is invented (every
 * line is a real receipt of THIS run), the retained text is never deleted, and
 * STALE_FINAL_GUARD_DISABLED=1 restores the pre-fix shape byte-for-byte.
 *
 * This file carries the DETECTOR-RECALL REPLAY marker because the guard sits on
 * the same finalization seam as the final-answer detectors: the "honest partial"
 * true positive — a retained line with NO later work — must still survive
 * verbatim, so the guard cannot be widened into replacing finals wholesale.
 */
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../../../config/env', () => ({ __esModule: true, env: { NODE_ENV: 'test' } }));
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: { set: jest.fn(), get: jest.fn(), del: jest.fn(), publish: jest.fn(), incr: jest.fn(), expire: jest.fn(), decr: jest.fn() },
}));

jest.mock('../../crossmodel/github/github-mcp', () => ({
  searchCode: jest.fn(), listIssues: jest.fn(), getIssue: jest.fn(), listPullRequests: jest.fn(),
}));
jest.mock('../../crossmodel/google/google-mcp', () => ({
  resolveGoogleAccount: jest.fn(), getGmailMessages: jest.fn(), getGmailMessage: jest.fn(),
  getGmailAttachment: jest.fn(), getCalendarEvents: jest.fn(), listDriveFiles: jest.fn(),
  getDocContent: jest.fn(), getSheetData: jest.fn(),
}));
jest.mock('../../crossmodel/slack/slack-mcp', () => ({
  searchMessages: jest.fn(), listChannels: jest.fn(), getChannelHistory: jest.fn(),
}));
jest.mock('../../crossmodel/asana/asana-mcp', () => ({ searchTasks: jest.fn(), listMyTasks: jest.fn(), listProjects: jest.fn() }));
jest.mock('../../crossmodel/x/x-mcp', () => ({ search: jest.fn(), getUserProfile: jest.fn(), getTrends: jest.fn() }));
jest.mock('../../crossmodel/xero/xero-mcp', () => ({ getOrganisation: jest.fn(), getContacts: jest.fn(), getInvoices: jest.fn() }));
jest.mock('../../crossmodel/plaid/plaid-mcp', () => ({ getAccounts: jest.fn(), getBalances: jest.fn(), getTransactions: jest.fn() }));
jest.mock('../../crossmodel/imessage/imessage.service', () => ({ getPrimaryAgent: jest.fn(), isOnline: jest.fn() }));
jest.mock('../../crossmodel/imessage/agent-link', () => ({ agentBroker: { dispatch: jest.fn() } }));

const mockRunModelTurn: jest.Mock = jest.fn();
jest.mock('./coding-model', () => {
  const actual = jest.requireActual('./coding-model');
  return { ...actual, seatUnservableReason: async () => null, runModelTurn: (...a: any[]) => mockRunModelTurn(...a) };
});

const mockExecuteCodingTool: jest.Mock = jest.fn();
jest.mock('./tools', () => {
  const actual = jest.requireActual('./tools');
  return { ...actual, executeCodingTool: (...a: any[]) => mockExecuteCodingTool(...a) };
});

const mockRecordLoopMetric: jest.Mock = jest.fn();
jest.mock('../platform/loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: (...a: any[]) => mockRecordLoopMetric(...a),
  recordRunSpend: jest.fn(),
  LOOP_METRIC_KINDS: { GUARD_STRIKE: 'guard_strike', GOAL_CONTINUE: 'goal_continue', NO_PROGRESS_BRAKE: 'no_progress_brake', CONTEXT_BUDGET: 'context_budget', STALE_FINAL_SUPERSEDED: 'stale_final_superseded' },
}));
jest.mock('./run-receipts.service', () => ({ __esModule: true, recordRunReceiptAsync: jest.fn() }));

const _store = new Map<string, any>();
jest.mock('../../crossmodel/memory/context-store', () => ({
  __esModule: true,
  storeGet: jest.fn(async (ns: string[], key: string) => _store.get(ns.join('/') + '::' + key) ?? null),
  storePut: jest.fn(async (ns: string[], key: string, value: any) => { _store.set(ns.join('/') + '::' + key, value); }),
}));
jest.mock('./run-journal.service', () => ({
  __esModule: true,
  getRecentJournalEntries: jest.fn(async () => []),
  formatJournalBlock: jest.fn(() => ''),
}));
jest.mock('./container.service', () => ({
  __esModule: true,
  ensureSessionContainer: jest.fn(async () => false),
  execInContainer: jest.fn(),
  isContainerMode: jest.fn(() => false),
}));
jest.mock('./session-credentials', () => ({
  __esModule: true,
  gatherSessionCredentialEnv: jest.fn(async () => ({})),
  credentialEnvNote: jest.fn(() => ''),
}));
jest.mock('./code-index.service', () => ({ __esModule: true, kickCodeIndexSync: jest.fn(), buildCodeMatchesBlock: jest.fn(async () => '') }));
jest.mock('../../crossmodel/github/token-manager', () => ({ __esModule: true, getValidToken: jest.fn(async () => null) }));
jest.mock('./datetime-context', () => ({
  __esModule: true,
  loadUserTimezone: jest.fn(async () => 'UTC'),
  buildCodingDateTimeBlock: jest.fn(() => ''),
  buildCodingClockNote: jest.fn(() => ''),
  buildChatWakeClockNote: jest.fn(() => ''),
}));
jest.mock('./coding-retrieval.service', () => ({ __esModule: true, storeFindings: jest.fn(async () => 0), buildSessionMemoryInventory: jest.fn(async () => '') }));
jest.mock('./reflection', () => ({
  __esModule: true,
  reflectionDisabled: jest.fn(() => false),
  REFLECTION_MAX_PER_RUN: 2,
  consultCrossCheckerOnStreak: jest.fn(async () => null),
  fileStreakInvestigation: jest.fn(async () => undefined),
}));
jest.mock('./verify-state', () => ({ __esModule: true, recordVerify: jest.fn(async () => {}) }));

const mockGetPlan: jest.Mock = jest.fn(async () => null);
jest.mock('./plan.service', () => ({
  __esModule: true,
  ...(jest.requireActual('./plan.service')),
  getPlan: (...a: any[]) => mockGetPlan(...a),
}));

import { runCodingAgent } from './agent';
import type { AgentRunInput } from './agent';
import type { AgentProfile } from './agent-profiles';
import {
  applyStaleFinalGuard, staleFinalVerdict, supersedingOutcomes, staleFinalNotice, staleFinalGuardDisabled,
  leadsWithHarnessNotice, STALE_FINAL_MAX_LINES, type OutcomeReceiptLike,
} from './stale-final-guard';

// ── unit: the pure leaf ───────────────────────────────────────────────────────
const rcpt = (tool: string, ok: boolean, ids: Record<string, unknown> = {}): OutcomeReceiptLike => ({ tool, ok, ids });

describe('a6fb3bbc — stale-final guard (pure)', () => {
  it('the incident: an early next-step + later successful PR/merge/goal receipts ⇒ stale, note names them', () => {
    const receipts = [
      rcpt('run_command', true),
      rcpt('git_push', true, { sha: '8a8764e49de0', branch: 'digby/fix-review-defects' }),
      rcpt('open_pull_request', true, { prNumber: 376, url: 'https://github.com/x/y/pull/376' }),
      rcpt('merge_pull_request', true, { prNumber: 376, mergeSha: 'cbf26ac70cf1' }),
      rcpt('goal_update', true, { goalId: 'bc070941-3e65-4151-8027-4fb8a9f72b79' }),
    ];
    const v = staleFinalVerdict({
      freshText: '',
      retainedText: 'Open the fix PR for `8a8764e4` (D1–D4 + the coverage manifest), then merge it and confirm the final `origin/main` SHA.',
      receipts,
      retainedAtReceiptIndex: 1, // authored before the push/PR/merge landed
    });
    expect(v.stale).toBe(true);
    expect(v.notice).toContain('CARRIED OUT');
    expect(v.notice).toContain('open_pull_request → PR #376 opened');
    expect(v.notice).toContain('merge_pull_request → PR #376 merged, sha cbf26ac7');
    expect(v.notice).toContain('goal_update');
    expect(v.notice).toContain('the earlier line is superseded, not a task still to do');
    // The retained text is NEVER deleted — it follows the note.
    expect(v.outcomes).toHaveLength(4);
  });

  it('HONEST PARTIAL (the true positive that must survive): no work landed after the line ⇒ not stale', () => {
    const receipts = [rcpt('run_command', true), rcpt('read_file', true)];
    const v = staleFinalVerdict({
      freshText: '',
      retainedText: 'Partial: the config edit is staged; the migration still needs a run.',
      receipts,
      retainedAtReceiptIndex: receipts.length, // authored AFTER every receipt
    });
    expect(v.stale).toBe(false);
    expect(v.notice).toBe('');
  });

  it('a FRESH answer turn always wins — even with later outcomes, nothing is prepended', () => {
    const v = staleFinalVerdict({
      freshText: 'Merged #376 (cbf26ac7) and closed the goal.',
      retainedText: 'Open the fix PR…',
      receipts: [rcpt('merge_pull_request', true, { prNumber: 376 })],
      retainedAtReceiptIndex: 0,
    });
    expect(v.stale).toBe(false);
  });

  it('a FAILED receipt is not an outcome; an outcome-class call BEFORE the line is not superseding', () => {
    expect(supersedingOutcomes([rcpt('merge_pull_request', false, { prNumber: 1 })], 0)).toEqual([]);
    expect(supersedingOutcomes([rcpt('merge_pull_request', true, { prNumber: 1 })], 1)).toEqual([]);
    // reads never count, whenever they landed
    expect(supersedingOutcomes([rcpt('read_file', true), rcpt('search_engine', true)], 0)).toEqual([]);
  });

  it('the note is bounded and says how many more actions it did not name', () => {
    const many = Array.from({ length: STALE_FINAL_MAX_LINES + 3 }, (_, i) => rcpt('git_commit', true, { sha: `abcdef0${i}` }));
    const notice = staleFinalNotice(many);
    expect(notice).toContain(`…and 3 more completed action(s)`);
    // exactly MAX_LINES outcome rows + the overflow row
    expect(notice.split('\n- ').length).toBe(STALE_FINAL_MAX_LINES + 2);
  });

  it('kill switch STALE_FINAL_GUARD_DISABLED=1 restores the pre-fix retention byte-for-byte', () => {
    expect(staleFinalGuardDisabled()).toBe(false);
    process.env.STALE_FINAL_GUARD_DISABLED = '1';
    try {
      expect(staleFinalGuardDisabled()).toBe(true);
      const v = staleFinalVerdict({
        freshText: '',
        retainedText: 'Open the fix PR…',
        receipts: [rcpt('merge_pull_request', true, { prNumber: 376 })],
        retainedAtReceiptIndex: 0,
        disabled: true,
      });
      expect(v.stale).toBe(false);
    } finally { delete process.env.STALE_FINAL_GUARD_DISABLED; }
  });

  // D2 guards — reviewed 2026-11-10: an unknown anchor and a harness-authored
  // final must never be relabelled as model prose "this run carried out".
  it('D2: an UNKNOWN anchor (undefined / negative) never fires — it is not model prose at a known point', () => {
    const receipts = [rcpt('merge_pull_request', true, { prNumber: 376 })];
    for (const mark of [undefined, null, NaN, -1]) {
      const v = applyStaleFinalGuard({
        finalText: 'Partial: migration still to run.', receipts,
        authoredAtReceiptIndex: mark as any,
      });
      expect(v.stale).toBe(false);
      expect(v.finalText).toBe('Partial: migration still to run.');
    }
  });

  it('D2: harness-authored finals never fire (stop marker, harness notice, error note)', () => {
    const receipts = [rcpt('merge_pull_request', true, { prNumber: 376 })];
    for (const text of ['(Stopped.)', '[HARNESS NOTE] provider error', '⏳ HARNESS NOTE: budget', '🛑 derailed']) {
      expect(leadsWithHarnessNotice(text)).toBe(true);
      const v = applyStaleFinalGuard({ finalText: text, receipts, authoredAtReceiptIndex: 0 });
      expect(v.stale).toBe(false);
    }
    expect(leadsWithHarnessNotice('Open the fix PR next')).toBe(false);
  });
});

// ── the REAL agent loop + the REAL persist seam ─────────────────────────────
const profile = (maxSteps: number): AgentProfile => ({
  kind: 'coding', maxSteps, maxDelegations: 0, contextCharBudget: 100_000,
  workspaceTools: true, planReminders: true, memorySource: 'coding',
});
const makeInput = (sessionId: string, isCancelled?: () => boolean): AgentRunInput => ({
  worktree: '/tmp/a6fb3bbc-does-not-exist',
  sessionId, projectId: 'p1', userId: 'u1', permissionMode: 'auto', model: 'kimi-k3',
  projectName: 'test', branch: 'main', profile: profile(8),
  doctrineOverride: 'You are a test agent.', history: [],
  userMessage: 'finish the fix and ship it', emit: jest.fn(),
  ...(isCancelled ? { isCancelled } : {}),
});

const NEXT_STEP = 'Open the fix PR for `8a8764e4` (D1–D4 + the coverage manifest), then merge it and confirm the final `origin/main` SHA.';
const FRESH_ANSWER = 'Merged #376 as cbf26ac7 and closed the goal.';
// The REAL success shapes run-receipts.ts parses (OPEN_PR_OK_RE / MERGE_PR_OK_RE) —
// a JSON envelope would mint ok:false and hide a broken guard behind a dead fixture.
const OPEN_PR_TXT = 'Opened PR #376: https://github.com/example-org/labnode-ctrlplaneui/pull/376';
const MERGE_PR_TXT = 'MERGED example-org/labnode-ctrlplaneui#376 (squash sha cbf26ac70cf1) — confirmed merged:true';

type Shape = 'incident' | 'fresh' | 'stopped';

/**
 * Drive the REAL loop (runCodingAgent) through each shape and return the REAL
 * finalText / receipts / anchor — no hand-built fixture substitutes for them.
 *
 *  incident : call-free prose (next step) → goal-continue → ship calls → EMPTY answer
 *  fresh    : same, but the answer turn carries its own prose
 *  stopped  : the next step never becomes prose; the run is cancelled mid-ship,
 *             so the harness marker `(Stopped.)` is the final — outcomes DO exist,
 *             which is what makes this pin non-vacuous.
 */
async function drive(sessionId: string, shape: Shape) {
  let call = 0;
  let cancelled = false;
  // An unfinished step is what arms the goal-continue round that makes the
  // incident possible (the retention must survive ACROSS later work).
  mockGetPlan.mockResolvedValue({ goal: 'ship the fix', acceptanceCriteria: [], steps: [{ id: 1, status: 'pending', text: 'ship it' }] } as any);
  mockRunModelTurn.mockReset().mockImplementation(async (_p: any, _m: any, tools: any) => {
    if (tools) {
      call += 1;
      if (call === 1) {
        return shape === 'stopped'
          ? { content: '', reasoning: '', finishReason: 'tool_calls', toolCalls: [{ id: 'c0', name: 'open_pull_request', arguments: JSON.stringify({ title: 'fix' }) }] }
          : { content: NEXT_STEP, reasoning: '', finishReason: 'stop', toolCalls: [] };
      }
      if (call === 2) return { content: '', reasoning: '', finishReason: 'tool_calls', toolCalls: [{ id: 'c1', name: 'open_pull_request', arguments: JSON.stringify({ title: 'fix' }) }] };
      if (call === 3) return { content: '', reasoning: '', finishReason: 'tool_calls', toolCalls: [{ id: 'c2', name: 'merge_pull_request', arguments: JSON.stringify({ pullNumber: 376 }) }] };
      if (shape === 'stopped') { cancelled = true; return { content: '', reasoning: '', finishReason: 'tool_calls', toolCalls: [] }; }
      return { content: '', reasoning: '', finishReason: 'tool_calls', toolCalls: [{ id: 'c3', name: 'goal_update', arguments: JSON.stringify({ goalId: 'bc070941', status: 'done' }) }] };
    }
    return { content: shape === 'fresh' ? FRESH_ANSWER : '', reasoning: '', finishReason: 'stop', toolCalls: [] };
  });
  mockExecuteCodingTool.mockReset().mockImplementation(async (_ctx: any, name: string) => {
    if (name === 'open_pull_request') return OPEN_PR_TXT;
    if (name === 'merge_pull_request') return MERGE_PR_TXT;
    if (name === 'goal_update') return JSON.stringify({ ok: true, tool: 'goal_update', ids: { goalId: 'bc070941' } });
    return 'ok';
  });
  const result = await runCodingAgent(makeInput(sessionId, () => cancelled));
  return { result, calls: call, cancelled };
}

/** The ONE persist seam (run-executor.ts): `result.finalText || deliveredStreamText()`. */
const persistSeam = (result: any, cancelled: boolean) => applyStaleFinalGuard({
  finalText: result.finalText || '',
  receipts: result.receipts,
  authoredAtReceiptIndex: result.finalTextAuthoredAtReceipts,
  abnormal: result.modelErrored === true || cancelled,
  disabled: staleFinalGuardDisabled(),
});

describe('a6fb3bbc — REAL loop wiring at the persist seam (pins the anchor, not a fixture)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    _store.clear();
    for (const k of ['STALE_FINAL_GUARD_DISABLED']) delete process.env[k];
  });

  // (a) + (d) — the incident itself: empty answer turn, later merge, anchor 0.
  it('(a/d) EMPTY answer turn + later merge ⇒ superseded note LEADS the final; anchor is the real pre-work 0', async () => {
    const { result, calls } = await drive('sess-a6fb3bbc-incident', 'incident');

    // The loop really ran the ship calls, and they really minted ok:true receipts.
    expect(calls).toBeGreaterThan(3);
    const outs = supersedingOutcomes(result.receipts, 0);
    expect(outs.map((r) => r.tool)).toEqual(expect.arrayContaining(['open_pull_request', 'merge_pull_request']));
    expect(outs.every((r) => r.ok === true)).toBe(true);

    // (d) THE BOUNDARY ASSERTION: the anchor is the REAL value the loop stamped.
    // The answer turn was empty ⇒ the mark never advanced ⇒ 0 (not receipts.length).
    expect(result.finalTextAuthoredAtReceipts).toBe(0);
    expect(result.finalText).toBe(NEXT_STEP); // `cleanText || finalText` retained it

    // The seam fires and the note LEADS; the stale line is kept but superseded.
    const v = persistSeam(result, false);
    expect(v.stale).toBe(true);
    expect(v.finalText.startsWith('[HARNESS NOTE')).toBe(true);
    expect(v.finalText).toContain('CARRIED OUT');
    expect(v.finalText).toContain('open_pull_request → PR #376 opened');
    expect(v.finalText).toContain('merge_pull_request → PR #376 merged, sha cbf26ac7');
    expect(v.finalText).toContain(NEXT_STEP);
    expect(v.finalText.indexOf('CARRIED OUT')).toBeLessThan(v.finalText.indexOf(NEXT_STEP));

    // Kill switch restores the pre-fix row byte-for-byte.
    process.env.STALE_FINAL_GUARD_DISABLED = '1';
    try {
      const off = persistSeam(result, false);
      expect(off.stale).toBe(false);
      expect(off.finalText).toBe(result.finalText);
    } finally { delete process.env.STALE_FINAL_GUARD_DISABLED; }
  });

  // (b) — a FRESH answer is the result; the guard must never touch it.
  it('(b) NON-EMPTY fresh answer turn + later merge ⇒ NO note; anchor is the real receipts.length', async () => {
    const { result } = await drive('sess-a6fb3bbc-fresh', 'fresh');
    expect(result.finalText).toBe(FRESH_ANSWER);
    // (d) the counterpart boundary value: prose on the answer turn advanced the
    // mark to the collector length, so no receipt can lie "after" it.
    expect(result.finalTextAuthoredAtReceipts).toBe(result.receipts?.length);

    const v = persistSeam(result, false);
    expect(v.stale).toBe(false);
    expect(v.finalText).toBe(FRESH_ANSWER);
  });

  // (c) — a cancelled run ends on a harness marker, never on model prose.
  it('(c) cancelled run ⇒ final is the harness marker and NO note, even though outcomes exist', async () => {
    const { result, cancelled } = await drive('sess-a6fb3bbc-stopped', 'stopped');
    expect(cancelled).toBe(true);
    // Non-vacuous: real ok:true outcome receipts ARE present…
    expect(supersedingOutcomes(result.receipts, 0).length).toBeGreaterThan(0);
    // …and the final is a harness marker at anchor 0.
    expect(result.finalText).toBe('(Stopped.)');
    expect(result.finalTextAuthoredAtReceipts).toBe(0);
    expect(leadsWithHarnessNotice(result.finalText)).toBe(true);

    const v = persistSeam(result, cancelled);
    expect(v.stale).toBe(false);
    expect(v.finalText).toBe('(Stopped.)');
  });

  // The honest-partial TRUE POSITIVE that must survive the guard (detector recall).
  it('HONEST PARTIAL survives: no consequential work after the retained line ⇒ verbatim final', async () => {
    // A run that answers with a plan-only next step and does nothing after it.
    mockGetPlan.mockResolvedValue({ goal: 'g', acceptanceCriteria: [], steps: [] } as any);
    mockRunModelTurn.mockReset().mockImplementation(async (_p: any, _m: any, tools: any) => {
      if (tools) return { content: '', reasoning: '', finishReason: 'tool_calls', toolCalls: [{ id: 'r1', name: 'read_file', arguments: JSON.stringify({ path: 'src/a.ts' }) }] };
      return { content: 'Partial: the config edit is staged; the migration still needs a run.', reasoning: '', finishReason: 'stop', toolCalls: [] };
    });
    mockExecuteCodingTool.mockReset().mockImplementation(async () => 'file contents');
    const result = await runCodingAgent(makeInput('sess-a6fb3bbc-partial'));
    expect(result.finalText).toContain('still needs a run');
    const v = persistSeam(result, false);
    expect(v.stale).toBe(false);
    expect(v.finalText).toBe(result.finalText);
  });
});
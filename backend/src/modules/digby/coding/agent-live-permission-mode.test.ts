/**
 * Live permission mode at the agent-loop seam, over a REAL agent loop, the REAL
 * tools.ts permission gate and the REAL write path (coding-data.service
 * updateSessionState). Only the model turn and the DB are stand-ins.
 *
 * The hole: the run copied `permissionMode` into its ToolContext once and the
 * gates read only that copy, so switching a RUNNING session from auto to plan /
 * ask did not stop its writes until the run ended — while
 * `set_session_permission_mode` answers "applies from its next tool call".
 *
 * Pins:
 *  - NARROWING (auto → plan, auto → ask) governs the very next tool call — even
 *    the second call of the SAME model turn;
 *  - WIDENING (plan → auto, ask → auto, plan → ask) written mid-run does NOT
 *    reach the run: its start mode is the ceiling, and the widening applies
 *    from the next run (a run steered into widening its own session cannot act
 *    on the wider mode in the same run);
 *  - the end-of-round harness seams (goal-continue re-prompt, finish-time
 *    auto-verify chain) read the same narrow-only mode as the tool gates;
 *  - a run on the user's LOCAL checkout is narrowed by a live change but never
 *    widened past the mode the user approved in the CLI;
 *  - a plain-chat run never consults the cache.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
const mockDb: any = {
  user: { findUnique: jest.fn(async () => ({ isChild: false })) },
  chatCodingState: { update: jest.fn(async () => ({})) },
  $transaction: jest.fn(async (arg: any) => (Array.isArray(arg) ? Promise.all(arg) : arg(mockDb))),
};
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockDb }));
jest.mock('../../../config/env', () => ({ __esModule: true, env: { NODE_ENV: 'test' } }));
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: { set: jest.fn(), get: jest.fn(), del: jest.fn(), publish: jest.fn() },
}));
jest.mock('../../../middleware/error-handler', () => ({
  __esModule: true,
  AppError: class AppError extends Error {
    constructor(public statusCode: number, public message: string, public isOperational = true) {
      super(message);
      Object.setPrototypeOf(this, AppError.prototype);
    }
  },
}));
jest.mock('../../crossmodel/github/github-mcp', () => ({ searchCode: jest.fn(), listIssues: jest.fn(), getIssue: jest.fn(), listPullRequests: jest.fn() }));
jest.mock('../../crossmodel/imessage/agent-link', () => ({ agentBroker: { dispatch: jest.fn() } }));

const mockRunModelTurn: jest.Mock = jest.fn();
jest.mock('./coding-model', () => {
  const actual = jest.requireActual('./coding-model');
  return { ...actual, seatUnservableReason: async () => null, runModelTurn: (...a: any[]) => mockRunModelTurn(...a) };
});
const mockExecuteCodingTool: jest.Mock = jest.fn(async () => 'ok');
jest.mock('./tools', () => {
  const actual = jest.requireActual('./tools');
  return { ...actual, executeCodingTool: (...a: any[]) => mockExecuteCodingTool(...a) };
});
const _store = new Map<string, any>();
jest.mock('../../crossmodel/memory/context-store', () => ({
  __esModule: true,
  storeGet: jest.fn(async (ns: string[], key: string) => _store.get(ns.join('/') + '::' + key) ?? null),
  storePut: jest.fn(async (ns: string[], key: string, value: any) => { _store.set(ns.join('/') + '::' + key, JSON.parse(JSON.stringify(value))); }),
  storeDeleteChatScoped: jest.fn(async () => undefined),
}));
jest.mock('./run-journal.service', () => ({ __esModule: true, getRecentJournalEntries: jest.fn(async () => []), formatJournalBlock: jest.fn(() => '') }));
jest.mock('./coding-memory.service', () => ({
  __esModule: true,
  getUserCodingMemory: jest.fn(async () => null),
  getProjectMemory: jest.fn(async () => null),
  getSessionMemory: jest.fn(async () => null),
  formatCodingMemoryBlock: jest.fn(() => ''),
}));
jest.mock('./scaffolding.service', () => ({
  __esModule: true,
  assessDocsHealth: jest.fn(async () => ({ drift: [], nudgeSilenced: true, commandsUserOwned: false, autoRefreshable: true })),
}));
jest.mock('./container.service', () => ({ __esModule: true, ensureSessionContainer: jest.fn(async () => false), execInContainer: jest.fn(), isContainerMode: jest.fn(() => false) }));
jest.mock('./session-credentials', () => ({ __esModule: true, gatherSessionCredentialEnv: jest.fn(async () => ({})), credentialEnvNote: jest.fn(() => '') }));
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
jest.mock('./verify-state', () => ({ __esModule: true, recordVerify: jest.fn(async () => {}) }));
jest.mock('../platform/loop-metrics.service', () => ({
  __esModule: true,
  recordRunSpend: jest.fn(),
  noteSeatFallback: jest.fn(),
  recordLoopMetric: jest.fn(),
  LOOP_METRIC_KINDS: { GUARD_STRIKE: 'guard_strike', GOAL_CONTINUE: 'goal_continue', NO_PROGRESS_BRAKE: 'no_progress_brake', CONTEXT_BUDGET: 'context_budget' },
}));
jest.mock('./plan.service', () => ({ __esModule: true, ...(jest.requireActual('./plan.service')), getPlan: jest.fn(async () => null) }));
jest.mock('../../crossmodel/skills/user-skills.service', () => ({
  __esModule: true,
  userSkillIndexForRun: jest.fn(async () => ({ isChild: false, skills: [] })),
  userSkillBodyForRun: jest.fn(async () => null),
}));
jest.mock('./approval-registry', () => ({ __esModule: true, newApprovalId: () => 'approval-1', awaitApproval: jest.fn(async () => 'deny') }));
jest.mock('../../crossmodel/confirm-pending', () => ({ __esModule: true, publishConfirmPending: jest.fn(async () => {}), clearConfirmPending: jest.fn(async () => {}) }));
const mockSyncAutonomy: jest.Mock = jest.fn(async () => 'noop');
jest.mock('../platform/autonomy.service', () => ({
  __esModule: true,
  syncAutonomyWithAgentMode: (...a: any[]) => mockSyncAutonomy(...a),
}));

import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { runCodingAgent, syncEffectivePermissionMode } from './agent';
import type { AgentRunInput } from './agent';
import type { AgentProfile } from './agent-profiles';
import { updateSessionState } from './coding-data.service';
import { clearPermissionModeCache, notePermissionMode } from './live-permission-mode';
import { getPlan } from './plan.service';

const USER = 'aaaaaaaa-0000-4000-8000-000000000002';
const SESSION = 'code-live-mode-1';
const CODING: AgentProfile = {
  kind: 'coding', maxSteps: 8, maxDelegations: 0, contextCharBudget: 1_000_000,
  workspaceTools: true, planReminders: false, memorySource: 'coding',
};

let wt: string;
const makeInput = (over: Partial<AgentRunInput> = {}): AgentRunInput => ({
  worktree: wt, sessionId: SESSION, projectId: 'p1', userId: USER,
  permissionMode: 'auto', model: 'kimi-k3', projectName: 'test', branch: 'main',
  profile: CODING, doctrineOverride: 'You are a test agent.', history: [], userMessage: 'Write the files.',
  userTurnAt: new Date('2026-11-20T12:00:00Z'), emit: jest.fn(), ...over,
});
const turn = (...calls: Array<[string, string, Record<string, unknown>]>) => ({
  content: '', reasoning: '', finishReason: 'tool_calls',
  toolCalls: calls.map(([id, name, args]) => ({ id, name, arguments: JSON.stringify(args) })),
});
const textTurn = (t: string) => ({ content: t, reasoning: '', toolCalls: [], finishReason: 'stop' });
let requests: any[][] = [];
/** Script the model; `before[i]` runs just before turn i is returned (a mid-run owner action). */
const script = (turns: any[], before: Record<number, () => Promise<void>> = {}) => {
  let i = 0;
  mockRunModelTurn.mockImplementation(async (_p: any, m: any, tools: any) => {
    requests.push(JSON.parse(JSON.stringify(m)));
    if (!tools || i >= turns.length) return textTurn('done');
    if (before[i]) await before[i]();
    return turns[i++];
  });
};
const toolResult = (id: string): string => {
  for (const msgs of requests) {
    const m = msgs.find((x: any) => x?.role === 'tool' && x?.tool_call_id === id);
    if (m) return typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
  }
  return '';
};
const exists = (rel: string) => fs.access(path.join(wt, rel)).then(() => true, () => false);
/** The owner (or a supervisor) changes the session's mode through THE write path. */
const ownerSets = (mode: 'auto' | 'plan' | 'ask') => updateSessionState(SESSION, { permissionMode: mode });
const useRealTools = () => {
  const actual = jest.requireActual('./tools');
  mockExecuteCodingTool.mockImplementation((...a: any[]) => actual.executeCodingTool(...a));
};

beforeEach(async () => {
  jest.clearAllMocks();
  (getPlan as jest.Mock).mockImplementation(async () => null);
  _store.clear();
  clearPermissionModeCache();
  requests = [];
  wt = await fs.mkdtemp(path.join(os.tmpdir(), 'live-mode-agent-'));
});
afterEach(async () => {
  await fs.rm(wt, { recursive: true, force: true });
});

describe('live permission mode × the agent loop', () => {
  it('NARROWING auto → plan stops the very next write — the second call of the SAME model turn', async () => {
    const actual = jest.requireActual('./tools');
    mockExecuteCodingTool.mockImplementation(async (...a: any[]) => {
      const out = await actual.executeCodingTool(...a);
      // The owner switches the running session to plan while the first write lands.
      if (a[1] === 'write_file' && a[2]?.path === 'a.txt') await ownerSets('plan');
      return out;
    });
    script([turn(['w1', 'write_file', { path: 'a.txt', content: 'one' }], ['w2', 'write_file', { path: 'b.txt', content: 'two' }])]);
    await runCodingAgent(makeInput({ permissionMode: 'auto' }));
    expect(await exists('a.txt')).toBe(true);
    expect(await exists('b.txt')).toBe(false);
    expect(toolResult('w2')).toMatch(/^Blocked in PLAN mode: write_file makes changes/);
    expect(mockDb.chatCodingState.update).toHaveBeenCalledWith({ where: { id: SESSION }, data: { permissionMode: 'plan' } });
  });

  it('NARROWING auto → ask on an unattended run: the next write is auto-denied (nobody can click)', async () => {
    useRealTools();
    script(
      [turn(['w1', 'write_file', { path: 'a.txt', content: 'one' }]), turn(['w2', 'write_file', { path: 'b.txt', content: 'two' }])],
      { 1: () => ownerSets('ask') },
    );
    await runCodingAgent(makeInput({ permissionMode: 'auto', userTurnAt: undefined, machineTriggered: true }));
    expect(await exists('a.txt')).toBe(true);
    expect(await exists('b.txt')).toBe(false);
    expect(toolResult('w2')).toMatch(/^AUTO-DENIED: write_file needs a human approval click/);
  });

  it('WIDENING plan → auto written mid-run does NOT unblock the next write of the same run', async () => {
    useRealTools();
    script(
      [turn(['w1', 'write_file', { path: 'a.txt', content: 'one' }]), turn(['w2', 'write_file', { path: 'b.txt', content: 'two' }])],
      { 1: () => ownerSets('auto') },
    );
    await runCodingAgent(makeInput({ permissionMode: 'plan' }));
    expect(toolResult('w1')).toMatch(/^Blocked in PLAN mode: write_file makes changes/);
    expect(toolResult('w2')).toMatch(/^Blocked in PLAN mode: write_file makes changes/);
    expect(await exists('a.txt')).toBe(false);
    expect(await exists('b.txt')).toBe(false);
    // The column holds the wider value: the NEXT run starts in auto.
    expect(mockDb.chatCodingState.update).toHaveBeenCalledWith({ where: { id: SESSION }, data: { permissionMode: 'auto' } });
  });

  it('WIDENING ask → auto mid-run on an unattended run: the next write is still auto-denied', async () => {
    useRealTools();
    script(
      [turn(['w1', 'write_file', { path: 'a.txt', content: 'one' }]), turn(['w2', 'write_file', { path: 'b.txt', content: 'two' }])],
      { 1: () => ownerSets('auto') },
    );
    await runCodingAgent(makeInput({ permissionMode: 'ask', userTurnAt: undefined, machineTriggered: true }));
    expect(toolResult('w1')).toMatch(/^AUTO-DENIED: write_file needs a human approval click/);
    expect(toolResult('w2')).toMatch(/^AUTO-DENIED: write_file needs a human approval click/);
    expect(await exists('b.txt')).toBe(false);
  });

  it('WIDENING plan → ask mid-run does not let the run execute project commands (verify stays blocked)', async () => {
    useRealTools();
    script(
      [turn(['v1', 'verify', {}]), turn(['v2', 'verify', {}])],
      { 1: () => ownerSets('ask') },
    );
    await runCodingAgent(makeInput({ permissionMode: 'plan' }));
    expect(toolResult('v1')).toMatch(/^Blocked in PLAN mode: verify runs project commands/);
    expect(toolResult('v2')).toMatch(/^Blocked in PLAN mode: verify runs project commands/);
  });

  it('narrowing then restoring mid-run returns to the start mode (auto → plan → auto), never past it', async () => {
    const seen: string[] = [];
    mockExecuteCodingTool.mockImplementation(async (ctx: any) => { seen.push(ctx.permissionMode); return 'ok'; });
    script(
      [turn(['r1', 'read_file', { path: 'a.txt' }]), turn(['r2', 'read_file', { path: 'b.txt' }]), turn(['r3', 'read_file', { path: 'c.txt' }])],
      { 1: () => ownerSets('plan'), 2: () => ownerSets('auto') },
    );
    await runCodingAgent(makeInput({ permissionMode: 'auto' }));
    expect(seen).toEqual(['auto', 'plan', 'auto']);
  });

  it('with no mode change the run keeps its snapshot (unseen session → fail-open to the run-start mode)', async () => {
    useRealTools();
    script([turn(['w1', 'write_file', { path: 'a.txt', content: 'one' }])]);
    await runCodingAgent(makeInput({ permissionMode: 'plan' }));
    expect(toolResult('w1')).toMatch(/^Blocked in PLAN mode/);
    expect(await exists('a.txt')).toBe(false);
  });

  it('a LOCAL-checkout run is narrowed by a live change but never widened past the mode the CLI approved', async () => {
    const seen: string[] = [];
    mockExecuteCodingTool.mockImplementation(async (ctx: any) => { seen.push(ctx.permissionMode); return 'ok'; });
    const clientWorkspace: any = {
      binding: { permissionAck: 'ask' },
      offersTool: () => true,
      systemNote: () => '',
      execShell: async () => ({ stdout: '', stderr: '' }),
      diffFingerprintInput: async () => '',
    };
    script(
      [
        turn(['r1', 'read_file', { path: 'a.txt' }]),
        turn(['r2', 'read_file', { path: 'b.txt' }]),
        turn(['r3', 'read_file', { path: 'c.txt' }]),
      ],
      { 1: () => ownerSets('auto'), 2: () => ownerSets('plan') },
    );
    await runCodingAgent(makeInput({ permissionMode: 'ask', clientWorkspace }));
    expect(seen).toEqual(['ask', 'ask', 'plan']);
  });
});

describe('live permission mode × the end-of-round harness seams', () => {
  const autoVerifyEmits = (emit: jest.Mock) =>
    emit.mock.calls.filter(([ev, d]: any[]) => (ev === 'verify_skipped' || ev === 'verify_start') && d?.auto === true);
  const autoContinuePrompts = () =>
    requests.flat().filter((m: any) => m?.role === 'user' && typeof m.content === 'string' && m.content.startsWith('[HARNESS AUTO-CONTINUE')).length;
  const PLANNED: AgentProfile = { ...CODING, planReminders: true };
  const openPlan = () => (getPlan as jest.Mock).mockImplementation(async () => ({
    goal: 'g', acceptanceCriteria: [], steps: [{ id: '1', status: 'pending', text: 'finish the work' }],
  }));

  it('control: an auto run that stays auto reaches the finish-time auto-verify seam', async () => {
    useRealTools();
    script([turn(['w1', 'write_file', { path: 'a.txt', content: 'one' }]), textTurn('done.')]);
    const input = makeInput({ permissionMode: 'auto' });
    await runCodingAgent(input);
    expect(autoVerifyEmits(input.emit as jest.Mock).length).toBeGreaterThan(0);
  });

  it('auto → plan mid-run: the finish-time auto-verify chain does not run (as for a run that started in plan)', async () => {
    useRealTools();
    script([turn(['w1', 'write_file', { path: 'a.txt', content: 'one' }]), textTurn('done.')], { 1: () => ownerSets('plan') });
    const input = makeInput({ permissionMode: 'auto' });
    await runCodingAgent(input);
    expect(await exists('a.txt')).toBe(true);
    expect(autoVerifyEmits(input.emit as jest.Mock)).toEqual([]);
    const planRun = makeInput({ permissionMode: 'plan' });
    script([textTurn('done.')]);
    await runCodingAgent(planRun);
    expect(autoVerifyEmits(planRun.emit as jest.Mock)).toEqual([]);
  });

  it('control: an auto run with unfinished plan steps is auto-continued', async () => {
    useRealTools();
    openPlan();
    script([turn(['w1', 'write_file', { path: 'a.txt', content: 'one' }]), textTurn('done.')]);
    await runCodingAgent(makeInput({ permissionMode: 'auto', profile: PLANNED }));
    expect(autoContinuePrompts()).toBeGreaterThan(0);
  });

  it('auto → plan mid-run: unfinished plan steps get NO harness auto-continue re-prompt', async () => {
    useRealTools();
    openPlan();
    script([turn(['w1', 'write_file', { path: 'a.txt', content: 'one' }]), textTurn('done.')], { 1: () => ownerSets('plan') });
    await runCodingAgent(makeInput({ permissionMode: 'auto', profile: PLANNED }));
    expect(autoContinuePrompts()).toBe(0);
  });

  it('auto → ask mid-run: no auto-continue and no auto-verify either', async () => {
    useRealTools();
    openPlan();
    script([turn(['w1', 'write_file', { path: 'a.txt', content: 'one' }]), textTurn('done.')], { 1: () => ownerSets('ask') });
    const input = makeInput({ permissionMode: 'auto', profile: PLANNED });
    await runCodingAgent(input);
    expect(autoContinuePrompts()).toBe(0);
    expect(autoVerifyEmits(input.emit as jest.Mock)).toEqual([]);
  });
});

describe('syncEffectivePermissionMode — scope', () => {
  const ctxFor = (over: Record<string, unknown>): any => ({ sessionId: 'chat-x', permissionMode: 'auto', runStartPermissionMode: 'auto', ...over });

  it('a plain-chat run never consults the cache (a stale entry under its chat id cannot narrow it)', () => {
    notePermissionMode('chat-x', 'plan');
    const ctx = ctxFor({ agentSurface: 'chat' });
    expect(syncEffectivePermissionMode(ctx)).toBe('auto');
    expect(ctx.permissionMode).toBe('auto');
  });

  it('a coding run narrows from the cache and keeps the result on ctx; a widening is capped at the start mode', () => {
    notePermissionMode('chat-x', 'plan');
    const ctx = ctxFor({ agentSurface: 'coding' });
    expect(syncEffectivePermissionMode(ctx)).toBe('plan');
    expect(ctx.permissionMode).toBe('plan');
    notePermissionMode('chat-y', 'auto');
    const started = ctxFor({ agentSurface: 'coding', sessionId: 'chat-y', permissionMode: 'ask', runStartPermissionMode: 'ask' });
    expect(syncEffectivePermissionMode(started)).toBe('ask');
  });
});

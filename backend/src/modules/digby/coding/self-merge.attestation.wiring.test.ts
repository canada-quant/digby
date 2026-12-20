/**
 * merge_pull_request × maintainer attestation WIRING (ticket a946e48f, wired
 * 2026-11-23) — the tool-facing half of the attestation path had NO production
 * caller: `postMaintainerAttestation` existed since a946e48f but the
 * merge_pull_request tool never exposed attestation args and never called it,
 * so a lane could not post the gate's attestation comment and the gate kept
 * refusing `attestation_missing_for_head` (observed live on PR #78,
 * oq_6d1bf30c — the owner question was answered but nothing posted the
 * comment, so the answer never bound).
 *
 * These tests pin the wiring contract:
 *   - attestation args present → postMaintainerAttestation is called with them,
 *     and a POSTED + gate-green attestation falls through to the normal gates;
 *   - a POSTED but not-yet-green attestation surfaces the gate's reasons and
 *     does NOT attempt the merge;
 *   - a FAILED post (invalid args / head moved / no policy) refuses with the
 *     reason and does NOT attempt the merge;
 *   - no attestation args → the handler behaves exactly as before (no post).
 *
 * Boundary mocks mirror self-merge-breaker.flip.test.ts (merge_pull_request).
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../platform/platform.service', () => ({ __esModule: true }));
jest.mock('../../../middleware/agent-auth', () => ({
  __esModule: true,
  AGENT_TOKEN_SCOPES: ['chats:read', 'chats:write', 'folders:read', 'folders:write', 'schedules:write', 'code:run'] as const,
}));
jest.mock('../../crossmodel/feedback/feedback.service', () => ({
  __esModule: true,
  FEEDBACK_TYPES: ['feature_request', 'bug_report', 'general_feedback', 'mishap', 'enhancement', 'research_idea'],
}));
jest.mock('../../crossmodel/memory/context-store', () => ({
  __esModule: true,
  storeGet: jest.fn(async () => null),
  storePut: jest.fn(async () => {}),
}));
jest.mock('./coding-retrieval.service', () => ({
  __esModule: true,
  searchMemory: jest.fn(async () => []),
  storeFindings: jest.fn(async () => 0),
  clearSessionMemory: jest.fn(async () => {}),
  buildSessionMemoryInventory: jest.fn(async () => ''),
}));
const mockRecordLoopMetric: jest.Mock = jest.fn();
jest.mock('../platform/loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: (...a: any[]) => mockRecordLoopMetric(...a),
  LOOP_METRIC_KINDS: {
    CODING_RETRIEVAL_USAGE: 'coding_retrieval_usage', CODING_RETRIEVAL_HITS: 'coding_retrieval_hits',
    MERGE_GATE_FAILURE: 'merge_gate_failure', MERGE_SUCCESS: 'merge_success', MERGE_SIZE_GUARD: 'merge_size_guard',
    GUARD_STRIKE: 'guard_strike', GUARD_MISS: 'guard_miss',
  },
}));
const mockResolveSelfMergePolicy: jest.Mock = jest.fn(async (): Promise<any> => ({ policy: 'on', source: 'setting' }));
const mockEvaluateMergeGates: jest.Mock = jest.fn();
const mockReadAttempt: jest.Mock = jest.fn();
const mockWriteAttempt: jest.Mock = jest.fn(async () => {});
const mockClearAttempt: jest.Mock = jest.fn(async () => {});
const mockRecordMergeLearning: jest.Mock = jest.fn(async () => {});
const mockPostMaintainerAttestation: jest.Mock = jest.fn(async (): Promise<any> => ({ posted: true, gateGreen: true }));
const mockGithubApi = { put: jest.fn(), get: jest.fn() };
jest.mock('./self-merge.service', () => ({
  __esModule: true,
  selfMergeDisabled: () => false,
  resolveSelfMergePolicy: (...a: any[]) => mockResolveSelfMergePolicy(...a),
  checkOrAskOwner: jest.fn(async () => 'on'),
  evaluateMergeGates: (...a: any[]) => mockEvaluateMergeGates(...a),
  readAttempt: (...a: any[]) => mockReadAttempt(...a),
  writeAttempt: (...a: any[]) => mockWriteAttempt(...a),
  clearAttempt: (...a: any[]) => mockClearAttempt(...a),
  recordMergeLearning: (...a: any[]) => mockRecordMergeLearning(...a),
  nothingChanged: () => false,
  selfMergeMaxCycles: () => 3,
  defaultGithubApi: () => mockGithubApi,
  postMaintainerAttestation: (...a: any[]) => mockPostMaintainerAttestation(...a),
  describeGateNextStep: (reasons: string[]) => jest.requireActual('./maintainer-attestation').describeGateNextStep(reasons),
  // WAIT-ONCE — inert here: the failures under test are never timing-class.
  classifyMergeWait: (input: any) => input?.failure?.transient ?? null,
  mergeWaitOnceMs: () => 1,
  planMergeWait: () => ({ p50Ms: 0, waitMs: 1, worthWaiting: true, why: 'test' }),
  repoCiP50Ms: async () => null,
  tryAcquireMergeWaitSlot: () => true,
  releaseMergeWaitSlot: () => {},
  mergeWaitSleep: async () => undefined,
}));
jest.mock('./ci-status', () => ({
  __esModule: true,
  observeCiAfterPush: jest.fn(async () => ''),
  fetchCiStatus: jest.fn(async () => ({ state: 'none', checks: [], failing: [], total: 0 })),
  renderCiStatus: jest.fn(() => ''),
  emitCiFailed: jest.fn(),
}));
jest.mock('./process.service', () => ({
  __esModule: true,
  startBackgroundProcess: jest.fn(),
  waitForProcessOutput: jest.fn(),
  readProcessOutput: jest.fn(),
  releaseHandle: jest.fn(),
  stopProcess: jest.fn(),
  listProcesses: jest.fn(),
  processSnapshot: jest.fn(() => []),
}));
jest.mock('./code-index.service', () => ({
  __esModule: true,
  searchCodeSemantic: jest.fn(async () => []),
  syncCodeIndex: jest.fn(async () => ({ changed: 0, removed: 0, skipped: true })),
  kickCodeIndexSync: jest.fn(),
}));

import { executeCodingTool, ToolContext } from './tools';

const HEAD = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const ATTESTATION_ARGS = {
  verdict: 'pass',
  headSha: HEAD,
  reviewer: { identity: 'reviewer:reviewer-seat', model: 'glm-5.3', role: 'independent-reviewer' },
  author: { identity: 'lane:f9f9fed9', model: 'deepseek-flash' },
  findings: [],
  tests: { fail_first: true, command: 'cd backend && npx jest' },
};

function mkCtx(): ToolContext {
  return {
    worktree: '/app/coding-workspaces/worktrees/sess-1', sessionId: 'sess-1', userId: 'u1', runId: 'run-9', permissionMode: 'auto',
    projectId: 'p1', projectName: 'proj', repoUrl: 'https://github.com/o/r',
    emit: jest.fn(), alwaysAllow: new Set<string>(),
    requestApproval: async () => true,
    getGithubToken: async () => 'tok',
  } as unknown as ToolContext;
}

function mergeArgs(attestation?: unknown) {
  return { pullNumber: 58, repo: 'o/r', ...(attestation !== undefined ? { attestation } : {}) };
}

describe('merge_pull_request × maintainer attestation wiring (a946e48f)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockResolveSelfMergePolicy.mockResolvedValue({ policy: 'on', source: 'setting' });
    mockEvaluateMergeGates.mockResolvedValue({ ok: true, headSha: HEAD });
    mockReadAttempt.mockResolvedValue(null);
    mockPostMaintainerAttestation.mockResolvedValue({ posted: true, gateGreen: true });
  });

  it('calls postMaintainerAttestation with the attestation args and falls through to the gates when green', async () => {
    const out = await executeCodingTool(mkCtx(), 'merge_pull_request', mergeArgs(ATTESTATION_ARGS));
    expect(mockPostMaintainerAttestation).toHaveBeenCalledTimes(1);
    const [api, owner, repo, pullNumber, att] = mockPostMaintainerAttestation.mock.calls[0];
    expect(api).toBe(mockGithubApi);
    expect(owner).toBe('o'); expect(repo).toBe('r'); expect(pullNumber).toBe(58);
    expect(att).toEqual(ATTESTATION_ARGS);
    // The gates still ran (the attestation is a PRE-gate post, not a bypass).
    expect(mockEvaluateMergeGates).toHaveBeenCalledTimes(1);
    expect(String(out)).not.toMatch(/attestation/i);
  });

  it('refuses with the gate reasons when the attestation posts but the gate is not green — no merge attempt', async () => {
    mockPostMaintainerAttestation.mockResolvedValue({ posted: true, gateGreen: false, gateReasons: ['attestation_missing_for_head'], headSha: HEAD });
    const out = await executeCodingTool(mkCtx(), 'merge_pull_request', mergeArgs(ATTESTATION_ARGS));
    expect(mockEvaluateMergeGates).not.toHaveBeenCalled();
    expect(String(out)).toContain('not gone green');
    expect(String(out)).toContain('attestation_missing_for_head');
    expect(String(out)).toContain('retry merge_pull_request');
  });

  it('refuses with the reason when the post fails — no merge attempt', async () => {
    mockPostMaintainerAttestation.mockResolvedValue({ posted: false, reason: 'the PR head has moved since the review: the attestation names a1b2c3d4e5f6 but the head is now 999999999999', headSha: '999999999999' });
    const out = await executeCodingTool(mkCtx(), 'merge_pull_request', mergeArgs(ATTESTATION_ARGS));
    expect(mockEvaluateMergeGates).not.toHaveBeenCalled();
    expect(String(out)).toContain('Attestation not posted');
    expect(String(out)).toContain('the PR head has moved since the review');
  });

  it('tailors refusal guidance for terminal gate reasons instead of advising a blind retry (Cycle 32 Major 1)', async () => {
    mockPostMaintainerAttestation.mockResolvedValue({
      posted: true,
      reused: true,
      gateGreen: false,
      gateReasons: ['attestation_fail_on_record', 'open_blocking_findings:1'],
      headSha: HEAD,
    });
    const out = await executeCodingTool(mkCtx(), 'merge_pull_request', mergeArgs(ATTESTATION_ARGS));
    expect(mockEvaluateMergeGates).not.toHaveBeenCalled();
    expect(String(out)).toContain('Existing attestation comment reused');
    expect(String(out)).toContain('push a new head commit');
    expect(String(out)).not.toContain('retry merge_pull_request');

    mockPostMaintainerAttestation.mockResolvedValue({
      posted: true,
      gateGreen: false,
      gateReasons: ['base_not_current'],
      headSha: HEAD,
    });
    const out2 = await executeCodingTool(mkCtx(), 'merge_pull_request', mergeArgs(ATTESTATION_ARGS));
    expect(String(out2)).toContain('rebase');
    expect(String(out2)).not.toContain('retry merge_pull_request');
  });

  it('behaves exactly as before when no attestation args are passed (no post call)', async () => {
    await executeCodingTool(mkCtx(), 'merge_pull_request', mergeArgs());
    expect(mockPostMaintainerAttestation).not.toHaveBeenCalled();
    expect(mockEvaluateMergeGates).toHaveBeenCalledTimes(1);
  });
});

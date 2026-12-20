/**
 * CHAT-10 — run_python in the agent loop's tool assembly (agent.ts) and every
 * registry a chat tool joins. The real codeInterpreterOffer decides; only the
 * sandbox's availability probe and the account read are scripted.
 *
 * Pins:
 *   (1) a signed-in adult's chat run with the container runtime up is OFFERED
 *       run_python; without the runtime, for a Digby Kids account, under
 *       CHAT_CODE_INTERPRETER_DISABLED=1, or for a guest (even with
 *       GUEST_TOOL_SUBSET_DISABLED=1 handing the guest the full list) it is NOT;
 *   (2) a coding lane never gets it (CODING_EXCLUDED_TOOLS) and no worker role
 *       grants it; the probe assembler shows it on chat, not coding;
 *   (3) the registries: TOOL_DEFINITIONS → WEB_TOOL_NAMES, CHAT_ORCH_TOOLS,
 *       the core group (by rule — TOOL_TRIM_PINNED is full at the 128 cap, so it
 *       is not pinned and CORE_TOOL_NAMES may only list pinned names), not GUEST_TOOL_NAMES,
 *       the leak roster + replay-unsafe set, the write allow-list, the
 *       answer-scaffolding + audit leak regexes, the quick-lane text cue and the
 *       capability-negation check.
 * Scaffold: tool-groups.registry.test.ts.
 */
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
const mockUserFindUnique: jest.Mock = jest.fn(async () => ({ isChild: false }));
jest.mock('../../../config/database', () => ({ __esModule: true, default: { user: { findUnique: (...a: any[]) => mockUserFindUnique(...a) } } }));
jest.mock('../../../config/env', () => ({ __esModule: true, env: { NODE_ENV: 'test', JWT_SECRET: 'x'.repeat(32), JWT_REFRESH_SECRET: 'y'.repeat(32) } }));
jest.mock('../../../config/redis', () => ({ __esModule: true, default: { get: jest.fn(), set: jest.fn(), del: jest.fn() }, redisSubscriber: { subscribe: jest.fn(), on: jest.fn() } }));
jest.mock('../../crossmodel/github/github-mcp', () => ({ __esModule: true, isGitHubMcpConfigured: jest.fn(() => false), callGitHubMcpTool: jest.fn() }));
jest.mock('../../crossmodel/google/google-mcp', () => ({ __esModule: true, isGoogleMcpConfigured: jest.fn(() => false), callGoogleMcpTool: jest.fn() }));
jest.mock('../../crossmodel/imessage/agent-link', () => ({ agentBroker: { dispatch: jest.fn() } }));
const mockRunModelTurn: jest.Mock = jest.fn();
jest.mock('./coding-model', () => {
  const actual = jest.requireActual('./coding-model');
  return { ...actual, runModelTurn: (...a: any[]) => mockRunModelTurn(...a) };
});
jest.mock('./tools', () => {
  const actual = jest.requireActual('./tools');
  return { ...actual, executeCodingTool: jest.fn(async () => 'ok') };
});
jest.mock('../platform/loop-metrics.service', () => ({
  __esModule: true, recordLoopMetric: jest.fn(), noteSeatFallback: jest.fn(), recordRunSpend: jest.fn(),
  LOOP_METRIC_KINDS: { GUARD_STRIKE: 'guard_strike', PROVIDER_REJECTED: 'provider_rejected', SEAT_FALLBACK: 'seat_fallback', PROVIDER_COOLDOWN: 'provider_cooldown', TOOL_LIST_TRIMMED: 'tool_list_trimmed', TOOL_GROUPS: 'tool_groups' },
}));
jest.mock('../../crossmodel/memory/context-store', () => ({ __esModule: true, storeGet: jest.fn(async () => null), storePut: jest.fn(async () => {}) }));
jest.mock('./run-journal.service', () => ({ __esModule: true, getRecentJournalEntries: jest.fn(async () => []), formatJournalBlock: jest.fn(() => '') }));
jest.mock('./container.service', () => ({ __esModule: true, ensureSessionContainer: jest.fn(async () => false), execInContainer: jest.fn(), isContainerMode: jest.fn(() => false) }));
// The code interpreter's sandbox: only its availability probe matters to the offer.
const mockSandboxUp: jest.Mock = jest.fn(async () => true);
jest.mock('./chat-python-sandbox', () => ({
  __esModule: true,
  chatPythonSandboxAvailable: () => mockSandboxUp(),
  ensureChatPythonContainer: jest.fn(), chatPythonExec: jest.fn(), chatPythonContainerGone: jest.fn(() => false),
  removeChatPythonSandbox: jest.fn(async () => true), noteChatPythonUse: jest.fn(),
  CHAT_PYTHON_LIMITS: { memory: '2g', cpus: '1', pids: 256, workTmpfs: '1g', tmpTmpfs: '256m' }, CHAT_PYTHON_IDLE_MS: 1_800_000,
}));
jest.mock('./session-credentials', () => ({ __esModule: true, gatherSessionCredentialEnv: jest.fn(async () => ({})), credentialEnvNote: jest.fn(() => '') }));
jest.mock('./code-index.service', () => ({ __esModule: true, kickCodeIndexSync: jest.fn() }));
jest.mock('../../crossmodel/github/token-manager', () => ({ __esModule: true, getValidToken: jest.fn(async () => null) }));
jest.mock('./datetime-context', () => ({
  __esModule: true, loadUserTimezone: jest.fn(async () => 'UTC'), buildCodingDateTimeBlock: jest.fn(() => ''), buildCodingClockNote: jest.fn(() => ''), buildChatWakeClockNote: jest.fn(() => ''),
}));
jest.mock('./coding-retrieval.service', () => ({ __esModule: true, storeFindings: jest.fn(async () => 0) }));
jest.mock('./verify-state', () => ({ __esModule: true, recordVerify: jest.fn(async () => {}) }));
jest.mock('../../crossmodel/model-endpoints/model-endpoints.service', () => ({
  __esModule: true,
  resolveRegistryModel: jest.fn(async () => ({
    url: 'https://llm.example.test/v1/chat/completions', baseUrl: 'https://llm.example.test/v1', apiKey: 'sk-test', model: 'test-kimi', label: 'gw',
    coding: true, chatCapable: true, kind: 'chat', thinkingOff: false, supportsVision: false, providerClass: 'moonshot', maxToolsSource: 'none', reasoningEffort: 'auto',
  })),
}));
jest.mock('../../crossmodel/model-endpoints/model-roles.service', () => ({ __esModule: true, resolveRoleFallback: jest.fn(async () => ''), resolveRoleModel: jest.fn(async () => '') }));

import { runCodingAgent, runToolSchemasForProbe, CHAT_ORCH_TOOLS, WEB_TOOL_NAMES } from './agent';
import type { AgentRunInput } from './agent';
import type { AgentProfile } from './agent-profiles';
import { TOOL_DEFINITIONS } from '../../crossmodel/tool-executor';
import { CORE_TOOL_NAMES, CORE_MAX, groupForTool } from './tool-groups';
import { TOOL_TRIM_PINNED, toolTrimTier } from './provider-limits';
import { GUEST_TOOL_NAMES, guestToolSubset, laneToolView } from './tool-diet';
import { ROLE_TOOLS } from './roles';
import { CHAT_LEAK_TOOL_NAMES, firedReplayUnsafeTool, isWriteAckToolName } from '../chat-agent/tool-call-leak';
import { isWriteToolName } from '../chat-agent/unbacked-claim';
import { CHAT_TOOL_NAME_RE_SRC } from '../chat-agent/answer-scaffolding';
import { ANSWER_LEAK_RE } from '../platform/live-chat-audit';
import { findFalseCapabilityNegations } from '../chat-agent/capability-surface';

const PROFILE: AgentProfile = { kind: 'coding', maxSteps: 4, maxDelegations: 0, contextCharBudget: 90_000, workspaceTools: false, planReminders: false, memorySource: 'coding' };
const CHAT_PROFILE: AgentProfile = { ...PROFILE, kind: 'chat', memorySource: 'chat' };
const makeInput = (extra?: Partial<AgentRunInput>): AgentRunInput => ({
  worktree: '', sessionId: 'c0ffee00-0000-4000-8000-0000000000bb', projectId: 'chat', userId: 'u1', permissionMode: 'auto',
  model: 'gw:test-kimi', projectName: 'chat', branch: 'chat', profile: CHAT_PROFILE, doctrineOverride: 'You are a test agent.',
  history: [] as any, userMessage: 'analyse my csv', emit: jest.fn(), ...extra,
});
const FINAL = { content: 'Done.', reasoning: '', toolCalls: [], finishReason: 'stop' };
const offeredNames = (): string[] => ((mockRunModelTurn.mock.calls[0]?.[2] ?? []) as any[]).map((t) => t?.function?.name);

beforeEach(() => {
  jest.clearAllMocks();
  mockRunModelTurn.mockResolvedValue(FINAL);
  mockSandboxUp.mockResolvedValue(true);
  mockUserFindUnique.mockResolvedValue({ isChild: false });
  process.env.ZAI_API_KEY = 'test-zai-key';
  for (const k of ['CHAT_CODE_INTERPRETER_DISABLED', 'GUEST_TOOL_SUBSET_DISABLED', 'TOOL_GROUPS_DISABLED', 'TOOL_GROUPS_ALWAYS']) delete process.env[k];
});
afterEach(() => { delete process.env.ZAI_API_KEY; });

describe('(1) the agent loop offers run_python only where its sandbox can run it', () => {
  it('a signed-in adult chat run with the container runtime up → offered', async () => {
    await runCodingAgent(makeInput());
    expect(offeredNames()).toContain('run_python');
  });
  it('no container runtime → not offered', async () => {
    mockSandboxUp.mockResolvedValue(false);
    await runCodingAgent(makeInput());
    expect(offeredNames()).not.toContain('run_python');
    expect(offeredNames()).toContain('create_document'); // the rest of the chat roster is untouched
  });
  it('a Digby Kids account → not offered', async () => {
    mockUserFindUnique.mockResolvedValue({ isChild: true });
    await runCodingAgent(makeInput());
    expect(offeredNames()).not.toContain('run_python');
  });
  it('the admin switch CHAT_CODE_INTERPRETER_DISABLED=1 → not offered', async () => {
    process.env.CHAT_CODE_INTERPRETER_DISABLED = '1';
    await runCodingAgent(makeInput());
    expect(offeredNames()).not.toContain('run_python');
  });
  it('a guest → not offered, even with GUEST_TOOL_SUBSET_DISABLED=1 handing the guest the full chat roster', async () => {
    process.env.GUEST_TOOL_SUBSET_DISABLED = '1';
    await runCodingAgent(makeInput({ sessionId: 'anon-0123456789', userId: 'anonymous' }));
    expect(offeredNames()).toContain('computer_task'); // proof the full roster was offered
    expect(offeredNames()).not.toContain('run_python');
  });
  it('an account read that fails → not offered (fail closed)', async () => {
    mockUserFindUnique.mockRejectedValue(new Error('db down'));
    await runCodingAgent(makeInput());
    expect(offeredNames()).not.toContain('run_python');
  });
});

describe('(2) chat-only: never a coding lane, never a worker', () => {
  it('a coding run never carries it (a coding lane runs code with run_command)', async () => {
    await runCodingAgent(makeInput({ profile: PROFILE }));
    expect(offeredNames()).not.toContain('run_python');
    expect(runToolSchemasForProbe({ kind: 'coding', supervisorTools: true }).map((t) => t.function.name)).not.toContain('run_python');
  });
  it('the chat probe assembler shows it (the pre-filter request shape)', () => {
    expect(runToolSchemasForProbe({ kind: 'chat', allowSubagents: true }).map((t) => t.function.name)).toContain('run_python');
  });
  it('no worker role grants it', () => {
    for (const [role, names] of Object.entries(ROLE_TOOLS)) expect({ role, granted: names.includes('run_python') }).toEqual({ role, granted: false });
  });
});

describe('(3) every registry a chat tool joins', () => {
  it('TOOL_DEFINITIONS → WEB_TOOL_NAMES (ToolCache dispatch) and CHAT_ORCH_TOOLS', () => {
    expect(TOOL_DEFINITIONS.map((t) => t.function.name)).toContain('run_python');
    expect(WEB_TOOL_NAMES.has('run_python')).toBe(true);
    expect(CHAT_ORCH_TOOLS.has('run_python')).toBe(true);
  });
  it('always-on core by the grouping rule; tier 2 in the priority trim because the pinned tier is full at the 128 cap', () => {
    expect(groupForTool('run_python')).toBe('core');
    expect(CORE_TOOL_NAMES.length).toBeLessThanOrEqual(CORE_MAX);
    // TOOL_TRIM_PINNED is exactly the documented 128 cap (provider-limits.test "keeps every pinned tool"):
    // run_python is NOT pinned, and ranks ahead of every connector tool when a trim cuts.
    expect(TOOL_TRIM_PINNED.length).toBeLessThanOrEqual(128);
    expect(TOOL_TRIM_PINNED).not.toContain('run_python');
    expect(toolTrimTier('run_python')).toBe(2);
    expect(toolTrimTier('gmail_search')).toBeGreaterThan(toolTrimTier('run_python'));
  });
  it('NOT in the guest subset', () => {
    expect(GUEST_TOOL_NAMES.has('run_python')).toBe(false);
    expect(guestToolSubset([{ function: { name: 'run_python' } }, { function: { name: 'search_engine' } }]).map((t) => t.function.name)).toEqual(['search_engine']);
  });
  it('the leak roster knows it; a replay is unsafe (it re-runs and re-saves); it is not a mere write ack', () => {
    expect(CHAT_LEAK_TOOL_NAMES.has('run_python')).toBe(true);
    expect(firedReplayUnsafeTool([{ type: 'tool_call', name: 'search_engine' }, { type: 'tool_call', name: 'run_python' }] as any)).toBe('run_python');
    expect(isWriteAckToolName('run_python')).toBe(false); // its result observes computed output — it grounds claims
  });
  it('backs a change claim ("I saved the chart") — it is on the write allow-list', () => {
    expect(isWriteToolName('run_python')).toBe(true);
  });
  it('a leaked run_python call object is stripped and detected', () => {
    expect(new RegExp(`^(?:${CHAT_TOOL_NAME_RE_SRC})$`).test('run_python')).toBe(true);
    expect(ANSWER_LEAK_RE.test('{"name": "run_python", "arguments": {"code": "print(1)"}}')).toBe(true);
  });
  it('a data / calculation ask preloads it on the quick lane', () => {
    const names = ['search_engine', 'run_python', 'create_document', 'list_files'];
    const v = laneToolView(names, { text: 'can you analyze this csv for me', triage: false, hint: { lane: 'quick', needsLiveWeb: 0.5 } });
    expect(v.view.has('run_python')).toBe(true);
    const plain = laneToolView(names, { text: 'hello there', triage: false, hint: { lane: 'quick', needsLiveWeb: 0.5 } });
    expect(plain.view.has('run_python')).toBe(false);
  });
  it('"I can\'t run code" is a FALSE negation when run_python was offered and not called — and an honest one when it was not offered', () => {
    const offered = ['search_engine', 'run_python', 'create_document'];
    for (const s of ["I can't run Python here.", 'I am unable to execute code in this chat.', "There's no code interpreter tool available."]) {
      const hits = findFalseCapabilityNegations(s, { offered, called: [] });
      expect({ s, tools: hits.flatMap((h) => h.tools) }).toEqual({ s, tools: expect.arrayContaining(['run_python']) });
    }
    expect(findFalseCapabilityNegations("I can't run Python here.", { offered: ['search_engine'], called: [] })).toEqual([]);
    expect(findFalseCapabilityNegations("I can't run Python here.", { offered, called: ['run_python'] })).toEqual([]);
  });
});

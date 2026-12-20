/**
 * ENG-11 — a REAL coding run (the real loop + executor) goes through the
 * Workspace interface:
 *  - no spec (every existing session): the built-in docker workspace calls
 *    ensureSessionContainer(sessionId) once and execInContainer with exactly the
 *    agent's prefixed command, cwd and env; the system prompt gains nothing;
 *  - a spec (a session on an ssh / kubernetes / remote target): the run's
 *    commands go to THAT workspace's exec with its shell prefix, its
 *    environment note lands in the system prompt, and a target that cannot
 *    come up refuses with its reason (never a host shell).
 * The model is scripted; every command really runs (local bash).
 */

jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../../../config/env', () => ({ __esModule: true, env: { NODE_ENV: 'test' } }));
jest.mock('../../../config/redis', () => ({ __esModule: true, default: { set: jest.fn(), get: jest.fn(), del: jest.fn(), publish: jest.fn() } }));
jest.mock('../../crossmodel/github/github-mcp', () => ({ searchCode: jest.fn(), listIssues: jest.fn(), getIssue: jest.fn(), listPullRequests: jest.fn() }));
jest.mock('../../crossmodel/google/google-mcp', () => ({
  resolveGoogleAccount: jest.fn(), getGmailMessages: jest.fn(), getGmailMessage: jest.fn(),
  getGmailAttachment: jest.fn(), getCalendarEvents: jest.fn(), listDriveFiles: jest.fn(),
  getDocContent: jest.fn(), getSheetData: jest.fn(),
}));
jest.mock('../../crossmodel/slack/slack-mcp', () => ({ searchMessages: jest.fn(), listChannels: jest.fn(), getChannelHistory: jest.fn() }));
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
const _store = new Map<string, any>();
jest.mock('../../crossmodel/memory/context-store', () => ({
  __esModule: true,
  storeGet: jest.fn(async (ns: string[], key: string) => _store.get(ns.join('/') + '::' + key) ?? null),
  storePut: jest.fn(async (ns: string[], key: string, value: any) => { _store.set(ns.join('/') + '::' + key, value); }),
}));
jest.mock('./run-journal.service', () => ({ __esModule: true, getRecentJournalEntries: jest.fn(async () => []), formatJournalBlock: jest.fn(() => '') }));
jest.mock('./coding-memory.service', () => ({
  __esModule: true,
  getUserCodingMemory: jest.fn(async () => null), getProjectMemory: jest.fn(async () => null),
  getSessionMemory: jest.fn(async () => null), formatCodingMemoryBlock: jest.fn(() => ''),
}));
jest.mock('./scaffolding.service', () => ({
  __esModule: true,
  assessDocsHealth: jest.fn(async () => ({ drift: [], nudgeSilenced: true, commandsUserOwned: false, autoRefreshable: true })),
}));
// The container layer: a container that is really local bash, so the run's commands execute.
const mockContainerMode = { on: false };
jest.mock('./container.service', () => ({
  __esModule: true,
  ensureSessionContainer: jest.fn(async () => mockContainerMode.on),
  execInContainer: jest.fn(async (_sid: string, cmd: string, cwd: string, t: number, env?: Record<string, string>) => jest.requireActual('./workspace/local').execOnHost(cmd, cwd, t, env)),
  isContainerMode: jest.fn(() => mockContainerMode.on),
  reapOrphanedBuildProcesses: jest.fn(async () => 0),
  noteSessionContainerIdentity: jest.fn(async () => null),
  workspaceExecExposure: jest.fn(() => null),
  recoverSessionShellContainer: jest.fn(async () => false),
}));
const mockOpen: jest.Mock = jest.fn();
jest.mock('./workspace', () => ({ ...jest.requireActual('./workspace'), openRunWorkspace: (...a: any[]) => mockOpen(...a) }));
jest.mock('./session-credentials', () => ({ __esModule: true, gatherSessionCredentialEnv: jest.fn(async () => ({})), credentialEnvNote: jest.fn(() => '') }));
jest.mock('./code-index.service', () => ({ __esModule: true, kickCodeIndexSync: jest.fn(), buildCodeMatchesBlock: jest.fn(async () => '') }));
jest.mock('../../crossmodel/github/token-manager', () => ({ __esModule: true, getValidToken: jest.fn(async () => null) }));
jest.mock('./datetime-context', () => ({
  __esModule: true,
  loadUserTimezone: jest.fn(async () => 'UTC'), buildCodingDateTimeBlock: jest.fn(() => ''),
  buildCodingClockNote: jest.fn(() => ''), buildChatWakeClockNote: jest.fn(() => ''),
}));
jest.mock('./coding-retrieval.service', () => ({ __esModule: true, storeFindings: jest.fn(async () => 0), buildSessionMemoryInventory: jest.fn(async () => ''), searchMemory: jest.fn(async () => []) }));
jest.mock('./verify-state', () => ({ __esModule: true, recordVerify: jest.fn(async () => {}) }));
jest.mock('../platform/loop-metrics.service', () => ({
  __esModule: true,
  recordRunSpend: jest.fn(), noteSeatFallback: jest.fn(), recordLoopMetric: jest.fn(),
  LOOP_METRIC_KINDS: { GUARD_STRIKE: 'guard_strike', GOAL_CONTINUE: 'goal_continue', NO_PROGRESS_BRAKE: 'no_progress_brake', CONTEXT_BUDGET: 'context_budget' },
}));
jest.mock('./plan.service', () => ({ __esModule: true, ...(jest.requireActual('./plan.service')), getPlan: jest.fn(async () => null) }));
jest.mock('../../crossmodel/skills/user-skills.service', () => ({
  __esModule: true,
  userSkillIndexForRun: jest.fn(async () => ({ isChild: false, skills: [] })), userSkillBodyForRun: jest.fn(async () => null),
}));
jest.mock('../../crossmodel/confirm-pending', () => ({ __esModule: true, publishConfirmPending: jest.fn(async () => {}), clearConfirmPending: jest.fn(async () => {}) }));

import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { runCodingAgent } from './agent';
import type { AgentRunInput } from './agent';
import type { AgentProfile } from './agent-profiles';
import * as containers from './container.service';
import { execOnHost } from './workspace/local';
import { HOST_WORKTREE_FILES } from './workspace/host-files';
import type { Workspace, WorkspaceSpec } from './workspace/types';

const CODING: AgentProfile = {
  kind: 'coding', maxSteps: 6, maxDelegations: 0, contextCharBudget: 1_000_000,
  workspaceTools: true, planReminders: false, memorySource: 'coding',
};
const SESSION = 'code-ws-eng11-1';
let wt: string;
const makeInput = (over: Partial<AgentRunInput> = {}): AgentRunInput => ({
  worktree: wt, sessionId: SESSION, projectId: 'p1', userId: 'u1', permissionMode: 'auto', model: 'kimi-k3',
  projectName: 'test', branch: 'main', profile: CODING, doctrineOverride: 'You are a test agent.', history: [],
  userMessage: 'Run it.', userTurnAt: new Date('2026-11-20T12:00:00Z'), emit: jest.fn(), ...over,
});
const call = (id: string, name: string, args: Record<string, unknown>) => ({ content: '', reasoning: '', finishReason: 'tool_calls', toolCalls: [{ id, name, arguments: JSON.stringify(args) }] });
const textTurn = (t: string) => ({ content: t, reasoning: '', toolCalls: [], finishReason: 'stop' });
let requests: any[][] = [];
const toolResult = (id: string): string => {
  for (const m of requests.flat()) if (m?.role === 'tool' && m?.tool_call_id === id) return String(m.content);
  return '';
};
function script(turns: any[]) {
  let i = 0;
  mockRunModelTurn.mockImplementation(async (_p: any, m: any, tools: any) => {
    requests.push(JSON.parse(JSON.stringify(m)));
    return tools && i < turns.length ? turns[i++] : textTurn('done');
  });
}

const SPEC: WorkspaceSpec = { kind: 'ssh', targetId: 't1', targetName: 'Spark', network: 'off', runtime: null };
function fakeWorkspace(over: Partial<Workspace> = {}): Workspace & { exec: jest.Mock } {
  const ws: any = {
    kind: 'ssh', sessionId: SESSION, worktree: wt, files: HOST_WORKTREE_FILES, failClosed: true,
    capabilities: () => ({ networkOff: 'enforced', network: 'off', runtime: null, persistentDisk: true, interactive: false, pathParity: false, synced: true }),
    describe: () => ({ kind: 'ssh', targetId: 't1', name: 'Spark', location: 'ssh digby@spark', network: 'off', networkEnforced: true, runtime: null, summary: 'Spark' }),
    ensure: jest.fn(async () => true), recover: jest.fn(async () => false), ready: () => true, release: jest.fn(async () => {}),
    exec: jest.fn(async (cmd: string, o: any) => execOnHost(cmd, o.cwd, o.timeoutMs, o.env)),
    spawnInteractive: async () => ({ ok: false, reason: 'no lsp' }),
    unavailableReason: () => null, shellPrefix: () => 'export DIGBY_FAKE_WS=spark; ',
    environmentNote: () => '\n\n[WORKSPACE TARGET]\n- fake target note',
    exposure: () => null, reapOrphans: async () => 0,
    ...over,
  };
  return ws;
}

beforeEach(async () => {
  jest.clearAllMocks();
  _store.clear();
  requests = [];
  mockContainerMode.on = false;
  process.env.LSP_DISABLED = '1';
  wt = await fs.mkdtemp(path.join(os.tmpdir(), 'eng11-agent-'));
});
afterEach(async () => {
  delete process.env.LSP_DISABLED;
  await fs.rm(wt, { recursive: true, force: true });
});

describe('ENG-11 — the coding run goes through the Workspace', () => {
  it('no spec: the built-in docker workspace = ensureSessionContainer(sessionId) once + execInContainer(prefixed command, worktree, …)', async () => {
    mockContainerMode.on = true;
    script([call('c1', 'run_command', { command: 'echo "hello from the container"' })]);
    await runCodingAgent(makeInput());
    expect(containers.ensureSessionContainer).toHaveBeenCalledTimes(1);
    expect(containers.ensureSessionContainer).toHaveBeenCalledWith(SESSION);
    expect(mockOpen).not.toHaveBeenCalled();
    const execs = (containers.execInContainer as jest.Mock).mock.calls;
    expect(execs.length).toBeGreaterThan(0);
    for (const [sid, cmd, cwd] of execs) {
      expect(sid).toBe(SESSION);
      expect(cwd).toBe(wt);
      expect(cmd.startsWith(`export DIGBY_ENV=${JSON.stringify(`${wt}/.digby/session/env.sh`)}; export PATH=`)).toBe(true);
      expect(cmd).not.toContain('DIGBY_NETWORK=off');
    }
    expect(toolResult('c1')).toContain('hello from the container');
    expect(requests[0][0].content).not.toContain('[WORKSPACE TARGET]');
  });

  it('no spec, container mode off: commands run on the host exactly as before (no workspace target note)', async () => {
    script([call('c1', 'run_command', { command: 'echo host-mode' })]);
    await runCodingAgent(makeInput());
    expect(containers.execInContainer).not.toHaveBeenCalled();
    expect(toolResult('c1')).toContain('host-mode');
    expect(requests[0][0].content).not.toContain('[WORKSPACE TARGET]');
  });

  it('a spec: the run\'s commands go to that workspace with its shell prefix, and its note lands in the system prompt', async () => {
    const ws = fakeWorkspace();
    mockOpen.mockResolvedValue(ws);
    script([call('c1', 'run_command', { command: 'echo "target=$DIGBY_FAKE_WS"' })]);
    await runCodingAgent(makeInput({ workspace: SPEC }));
    expect(mockOpen).toHaveBeenCalledWith({ sessionId: SESSION, worktree: wt, spec: SPEC });
    expect(ws.ensure).toHaveBeenCalledTimes(1);
    expect(containers.ensureSessionContainer).not.toHaveBeenCalled();
    expect(containers.execInContainer).not.toHaveBeenCalled();
    expect(ws.exec.mock.calls.length).toBeGreaterThan(0);
    for (const [cmd, opts] of ws.exec.mock.calls) {
      expect(cmd).toContain('export DIGBY_FAKE_WS=spark; ');
      expect(opts.cwd).toBe(wt);
    }
    expect(toolResult('c1')).toContain('target=spark');
    expect(requests[0][0].content).toContain('[WORKSPACE TARGET]\n- fake target note');
  });

  it('file tools go through the workspace files API (the host copy)', async () => {
    const reads: string[] = [];
    const ws = fakeWorkspace({ files: { ...HOST_WORKTREE_FILES, readText: async (abs: string) => { reads.push(abs); return HOST_WORKTREE_FILES.readText(abs); } } });
    mockOpen.mockResolvedValue(ws);
    await fs.writeFile(path.join(wt, 'a.txt'), 'via the workspace\n');
    script([call('c1', 'read_file', { path: 'a.txt' })]);
    await runCodingAgent(makeInput({ workspace: SPEC }));
    expect(reads).toEqual([await fs.realpath(path.join(wt, 'a.txt'))]);
    expect(toolResult('c1')).toContain('via the workspace');
  });

  it('a target that cannot come up refuses every command with its reason — never a host shell', async () => {
    const ws = fakeWorkspace({ ensure: jest.fn(async () => false) as any, ready: () => false, unavailableReason: () => 'the host key of spark.lan is not confirmed' });
    mockOpen.mockResolvedValue(ws);
    script([call('c1', 'glob', { pattern: '**/*.ts' })]);
    await runCodingAgent(makeInput({ workspace: SPEC }));
    expect(ws.exec).not.toHaveBeenCalled();
    expect(ws.recover).toHaveBeenCalledTimes(1);
    // named as INFRA (never a "no matches" verdict), with the target's own reason
    expect(toolResult('c1')).toMatch(/^\[INFRA\] Tool glob failed: the search did not complete \(Isolated execution is unavailable: the host key of spark\.lan is not confirmed/);
    expect(toolResult('c1')).toContain('Shell tools share this transport');
  });

  it('a target that cannot come up: run_command reads FAILED (exit 126) — never OK, never a still-running monitor', async () => {
    // The refusal used to carry no exit marker, and an unmarked stderr is the
    // exit-0 contract: the auto rail registered a phantom handle and reported
    // it as still running, and the foreground read it as [command OK]. Now the
    // rail's launch fails fast on the marker and the foreground fallback reads
    // it FAILED.
    const ws = fakeWorkspace({ ensure: jest.fn(async () => false) as any, ready: () => false, unavailableReason: () => 'the host key of spark.lan is not confirmed' });
    mockOpen.mockResolvedValue(ws);
    script([call('c1', 'run_command', { command: 'npm test' })]);
    await runCodingAgent(makeInput({ workspace: SPEC }));
    expect(ws.exec).not.toHaveBeenCalled();
    const out = toolResult('c1');
    expect(out.startsWith('[command FAILED — exit 126]\n')).toBe(true);
    expect(out).toContain('Isolated execution is unavailable: the host key of spark.lan is not confirmed');
    expect(out).not.toContain('SELF-STARTED MONITOR');
  });
});

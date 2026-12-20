/**
 * ENG-12 — END TO END: an in-process server + the real Digby CLI.
 *
 *   CLI (packages/digby-cli: runTurn + LocalExecutor on a temp checkout)
 *     ⇅ real HTTP + SSE
 *   server: the REAL code-cli routes / controller (run, stream, op replies,
 *           approvals) → an in-process "worker" running the REAL agent loop
 *           (runCodingAgent) with the REAL client-workspace adapter; only the
 *           model (scripted), the durable stores (in memory) and auth are stubbed.
 *
 * Scenario 1: an Ask-mode turn reads src/app.ts, edits it (the CLI approves
 * inline), runs a command — the checkout changes on disk, the server's scratch
 * worktree never holds the user's file.
 * Scenario 2: the CLI disappears mid-command — the run stops cleanly and no
 * further op is sent.
 */

import express from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../config/env', () => ({ __esModule: true, env: { NODE_ENV: 'test' } }));
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: {
    set: jest.fn(async () => 'OK'), get: jest.fn(async () => null), del: jest.fn(async () => 1), publish: jest.fn(async () => 0),
    rPush: jest.fn(async () => 1), lPop: jest.fn(async () => null), expire: jest.fn(async () => 1), lTrim: jest.fn(async () => 'OK'),
    scan: jest.fn(async () => ({ cursor: 0, keys: [] })), mGet: jest.fn(async () => []),
  },
}));
// The durable run state, in memory.
const mockRuns: Record<string, { id: string; sessionId: string; status: string; events: Array<{ seq: number; type: string; payload: any; createdAt: Date }> }> = {};
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    agentRun: { findUnique: jest.fn(async ({ where }: any) => (mockRuns[where.id] ? { status: mockRuns[where.id].status } : null)), count: jest.fn(async () => 0) },
    activity: { create: jest.fn(async () => ({})) },
  },
}));
jest.mock('../../../middleware/agent-auth', () => ({
  __esModule: true,
  requireScope: () => (_req: any, _res: any, next: any) => next(),
  AGENT_TOKEN_SCOPES: ['chats:read', 'chats:write', 'folders:read', 'folders:write', 'schedules:write', 'code:run'],
}));
jest.mock('./coding-data.service', () => ({
  __esModule: true,
  getSessionForUser: jest.fn(async (id: string, userId: string) => (id === 'sess-e2e' && userId === 'u1'
    ? { id, userId, title: 'app (local)', status: 'ready', permissionMode: 'ask', model: 'glm-5.2', branch: 'main', project: { id: 'p1', name: 'app (local)' }, updatedAt: new Date() }
    : null)),
  listRecentCodingTranscript: jest.fn(async () => []),
}));
const _store = new Map<string, any>();
jest.mock('../../crossmodel/memory/context-store', () => ({
  __esModule: true,
  storeGet: jest.fn(async (ns: string[], key: string) => {
    if (ns.join('/') === 'coding/client-workspace' && key === 'sess-e2e') return { v: 1, root: '~/app', name: 'app', platform: process.platform, fingerprint: 'f'.repeat(64), createdAt: 'x' };
    return _store.get(ns.join('/') + '::' + key) ?? null;
  }),
  storeGetMany: jest.fn(async () => new Map()),
  storePut: jest.fn(async (ns: string[], key: string, value: any) => { _store.set(ns.join('/') + '::' + key, value); }),
}));
const mockWorker = { start: (_sid: string, _runId: string, _input: any): void => undefined };
jest.mock('./run-state', () => {
  class SessionBusyError extends Error { code = 'BUSY'; }
  let n = 0;
  return {
    __esModule: true,
    SessionBusyError,
    queueAgentRun: jest.fn(async (sid: string, input: any) => {
      const id = `run-e2e-${++n}`;
      mockRuns[id] = { id, sessionId: sid, status: 'queued', events: [] };
      setImmediate(() => mockWorker.start(sid, id, input));
      return id;
    }),
    getActiveRunForSession: jest.fn(async (sid: string) => Object.values(mockRuns).reverse().find((r) => r.sessionId === sid && (r.status === 'queued' || r.status === 'running')) ?? null),
    getLatestRunForSession: jest.fn(async (sid: string) => Object.values(mockRuns).reverse().find((r) => r.sessionId === sid) ?? null),
    getAgentEventsAfter: jest.fn(async (runId: string, after: number) => (mockRuns[runId]?.events ?? []).filter((e) => e.seq > after)),
  };
});
jest.mock('./coding-stream.controller', () => ({
  __esModule: true,
  // The approval endpoint: same-process shortcut for the Redis mailbox the run executor drains.
  default: {
    postApproval: async (req: any, res: any) => {
      const { resolveApproval } = jest.requireActual('./approval-registry');
      res.json({ success: resolveApproval(req.params.approvalId, req.body.decision) });
    },
    postQuestion: (_req: any, res: any) => res.json({ success: false }),
    stopRun: (_req: any, res: any) => res.json({ success: true }),
  },
  createFrameWriter: (write: (s: string) => void, runId: string) => ({
    writeRow: (row: any) => write(`id: ${runId}:${row.seq}\ndata: ${JSON.stringify({ type: row.type, data: row.payload })}\n\n`),
    flush: () => undefined,
  }),
}));
// ── The agent loop's own boundary mocks (agent-apply-patch.eng14.test.ts discipline) ──
jest.mock('../../crossmodel/github/github-mcp', () => ({ searchCode: jest.fn(), listIssues: jest.fn(), getIssue: jest.fn(), listPullRequests: jest.fn() }));
jest.mock('../../crossmodel/google/google-mcp', () => ({ resolveGoogleAccount: jest.fn(), getGmailMessages: jest.fn(), getGmailMessage: jest.fn(), getGmailAttachment: jest.fn(), getCalendarEvents: jest.fn(), listDriveFiles: jest.fn(), getDocContent: jest.fn(), getSheetData: jest.fn() }));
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
jest.mock('./run-journal.service', () => ({ __esModule: true, getRecentJournalEntries: jest.fn(async () => []), formatJournalBlock: jest.fn(() => '') }));
const mockEnsureContainer = jest.fn(async () => false);
jest.mock('./container.service', () => ({ __esModule: true, ensureSessionContainer: (...a: any[]) => mockEnsureContainer(...(a as [])), execInContainer: jest.fn(), isContainerMode: jest.fn(() => false) }));
const mockGatherCreds = jest.fn(async () => ({}));
jest.mock('./session-credentials', () => ({ __esModule: true, gatherSessionCredentialEnv: (...a: any[]) => mockGatherCreds(...(a as [])), credentialEnvNote: jest.fn(() => '') }));
jest.mock('./code-index.service', () => ({ __esModule: true, kickCodeIndexSync: jest.fn(), buildCodeMatchesBlock: jest.fn(async () => ''), searchCodeSemantic: jest.fn(async () => []) }));
jest.mock('../../crossmodel/github/token-manager', () => ({ __esModule: true, getValidToken: jest.fn(async () => null) }));
jest.mock('./datetime-context', () => ({
  __esModule: true, loadUserTimezone: jest.fn(async () => 'UTC'), buildCodingDateTimeBlock: jest.fn(() => ''),
  buildCodingClockNote: jest.fn(() => '[HARNESS CLOCK] test'), buildChatWakeClockNote: jest.fn(() => ''),
}));
jest.mock('./run-receipts.service', () => ({ __esModule: true, recordRunReceiptAsync: jest.fn() }));
jest.mock('./verify-state', () => ({ __esModule: true, recordVerify: jest.fn(async () => {}) }));
jest.mock('./coding-retrieval.service', () => ({ __esModule: true, storeFindings: jest.fn(async () => 1), searchMemory: jest.fn(async () => []), buildSessionMemoryInventory: jest.fn(async () => ''), clearSessionMemory: jest.fn(async () => {}) }));
jest.mock('./plan.service', () => ({
  __esModule: true,
  getPlan: jest.fn(async () => ({ goal: 'g', acceptanceCriteria: [], steps: [] })),
  applyPlan: jest.fn(async (_s: string, _w: string, u: any) => ({ plan: u })),
  planToUpdate: jest.fn((p: any) => ({ goal: p.goal, steps: p.steps.map((s: any) => ({ ...s })) })),
  renderPlanReminder: jest.fn(() => '<plan>x</plan>'),
}));

import codeCliRoutes from './code-cli.routes';
import { runCodingAgent } from './agent';
import type { AgentProfile } from './agent-profiles';
import { ClientWorkspace, clientWorkspaceGate, ensureClientScratchDir, setClientWorkspaceStoreForTests, type ClientWorkspaceStore } from './client-workspace';

// The CLI (outside backend/src — the tsc rootDir): loaded untyped at run time.
const REPO = path.resolve(__dirname, '../../../../..');
/* eslint-disable @typescript-eslint/no-var-requires */
const { DigbyApi } = require(path.join(REPO, 'packages/digby-cli/src/api'));
const { Renderer } = require(path.join(REPO, 'packages/digby-cli/src/render'));
const { Approver } = require(path.join(REPO, 'packages/digby-cli/src/approvals'));
const { runTurn } = require(path.join(REPO, 'packages/digby-cli/src/session-runner'));
const { LocalExecutor } = require(path.join(REPO, 'packages/digby-cli/src/local/executor'));
/* eslint-enable @typescript-eslint/no-var-requires */

function memoryStore(): ClientWorkspaceStore {
  const kv = new Map<string, { v: string; exp: number | null }>();
  const lists = new Map<string, string[]>();
  const live = (k: string) => { const e = kv.get(k); if (e && e.exp !== null && e.exp <= Date.now()) { kv.delete(k); return undefined; } return e; };
  return {
    async set(k, v, o) { kv.set(k, { v, exp: o?.EX ? Date.now() + o.EX * 1000 : null }); return 'OK'; },
    async get(k) { return live(k)?.v ?? null; },
    async del(k) { kv.delete(k); lists.delete(k); return 1; },
    async rPush(k, v) { const l = lists.get(k) ?? []; l.push(v); lists.set(k, l); return l.length; },
    async lPop(k) { const l = lists.get(k); return l?.length ? l.shift()! : null; },
    async expire(k, s) { const e = kv.get(k); if (e) e.exp = Date.now() + s * 1000; return 1; },
  };
}

const PROFILE: AgentProfile = { kind: 'coding', maxSteps: 8, maxDelegations: 0, contextCharBudget: 500_000, workspaceTools: true, planReminders: false, memorySource: 'coding' };
const turn = (toolCalls: any[]) => ({ content: '', reasoning: '', toolCalls, finishReason: 'tool_calls' });
const final = (content: string) => ({ content, reasoning: '', toolCalls: [], finishReason: 'stop' });
const call = (name: string, args: any, id: string) => ({ id, name, arguments: JSON.stringify(args) });
const toolResults = (c: any[]) => (c[1] as any[]).filter((m) => m.role === 'tool').map((m) => String(m.content));

let server: Server;
let base: string;
let checkout: string;
let store: ClientWorkspaceStore;
let workerDone: Promise<{ stopped: boolean; workspaceOps: number; result?: any }>;
let serverEvents: Array<{ type: string; data: any }> = [];

/** The in-process worker: what run-executor does for a client-workspace run, around the REAL agent loop. */
mockWorker.start = (sessionId: string, runId: string, input: any) => {
  workerDone = (async () => {
    const run = mockRuns[runId];
    run.status = 'running';
    let seq = 0;
    const emit = (type: string, data: any) => {
      serverEvents.push({ type, data });
      run.events.push({ seq: ++seq, type, payload: data, createdAt: new Date() });
    };
    const gate = await clientWorkspaceGate({ id: sessionId, permissionMode: 'ask' }, input);
    if (gate.kind !== 'client') {
      emit('error', { message: gate.kind === 'refuse' ? gate.message : 'not a client session' });
      run.status = 'failed';
      return { stopped: false, workspaceOps: 0 };
    }
    let cancelled = false;
    let active = true;
    const scratch = await ensureClientScratchDir(sessionId);
    const ws = new ClientWorkspace({
      binding: gate.binding, sessionId, runId, worktree: scratch, emit, pollMs: 5, presenceCheckMs: 100,
      isCancelled: () => cancelled, isActive: () => active,
      onDisconnect: () => { cancelled = true; emit('stopped', { reason: 'client_disconnected' }); },
    });
    ws.startPresenceWatch();
    emit('init', { sessionId });
    try {
      const result: any = await runCodingAgent({
        worktree: scratch, sessionId, projectId: 'p1', userId: 'u1', permissionMode: 'ask', model: 'glm-5.2',
        projectName: 'app (local)', branch: 'main', profile: PROFILE, doctrineOverride: 'You are a test orchestrator.',
        history: [], userMessage: input.message, emit, userTurnAt: new Date(input.userTurnAt), runId,
        clientWorkspace: ws, isCancelled: () => cancelled,
      } as any);
      emit('complete', { finalText: result.finalText, ...(cancelled ? { interrupted: true } : {}) });
      run.status = cancelled ? 'cancelled' : 'completed';
      return { stopped: cancelled, workspaceOps: ws.stats.sent, result };
    } catch (err: any) {
      emit('error', { message: String(err?.stack ?? err) });
      run.status = 'failed';
      throw err;
    } finally {
      active = false;
      ws.stopWatch();
    }
  })();
};

beforeAll(async () => {
  const platform = express.Router();
  platform.use((req: any, _res, next) => { req.user = { id: 'u1', email: 'owner@example.com', isChild: false }; req.agentScopes = ['code:run']; next(); });
  platform.use('/code', codeCliRoutes);
  const app = express();
  app.use(express.json({ limit: '10mb' }));
  app.use('/api/digby/platform', platform);
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.on('listening', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  (server as any).closeAllConnections?.();
  await new Promise((r) => server.close(r));
  setClientWorkspaceStoreForTests(null);
});
beforeEach(async () => {
  mockRunModelTurn.mockReset();
  serverEvents = [];
  store = memoryStore();
  setClientWorkspaceStoreForTests(store);
  checkout = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'eng12-e2e-')));
  await fs.mkdir(path.join(checkout, 'src'));
  await fs.writeFile(path.join(checkout, 'src/app.ts'), 'export const answer = 41;\n');
});
afterEach(async () => { await fs.rm(checkout, { recursive: true, force: true }); });

function cli(answers: string[]) {
  const out: string[] = [];
  const sink = { write: (s: string) => { out.push(String(s)); return true; } } as any;
  const render = new Renderer({ out: sink, err: sink, env: { NO_COLOR: '1' } });
  const prompts: string[] = [];
  const approver = new Approver(render, { question: async (q: string) => { prompts.push(q); return answers.shift() ?? 'n'; } });
  return { render, approver, prompts, out };
}

const binding = { v: 1, clientId: 'cliE2E0123456789ab', root: '~/app', name: 'app', platform: process.platform, permissionAck: 'ask', opTimeoutMs: 30_000 };

describe('ENG-12 end to end: server agent loop ⇄ CLI on a local checkout', () => {
  it('a scripted Ask-mode turn reads and edits the temp checkout through the CLI', async () => {
    mockRunModelTurn
      .mockResolvedValueOnce(turn([call('read_file', { path: 'src/app.ts' }, 't1')]))
      .mockResolvedValueOnce(turn([call('edit_file', { path: 'src/app.ts', old_string: 'answer = 41', new_string: 'answer = 42' }, 't2')]))
      .mockResolvedValueOnce(turn([call('run_command', { command: process.platform === 'win32' ? 'type src\\app.ts' : 'cat src/app.ts' }, 't3')]))
      .mockResolvedValueOnce(final('Bumped the answer to 42.\n```json\n{"status":"done"}\n```'))
      .mockResolvedValue(final('Done.'));
    const executor = await LocalExecutor.create({ root: checkout, policy: { allow: [], deny: ['sudo *'] }, opTimeoutMs: 30_000 });
    const c = cli(['y', 'a']);
    const res = await runTurn({
      api: new DigbyApi(base, 'dgt_e2e'), sessionId: 'sess-e2e', message: 'Bump the answer to 42', render: c.render, approver: c.approver,
      local: { executor, binding },
    });
    const w = await workerDone;
    expect(res).toMatchObject({ ok: true, status: 'complete' });
    // The user's checkout changed on disk…
    expect(await fs.readFile(path.join(checkout, 'src/app.ts'), 'utf8')).toBe('export const answer = 42;\n');
    // …and the server's scratch worktree never held their file.
    await expect(fs.access(path.join(await ensureClientScratchDir('sess-e2e'), 'src/app.ts'))).rejects.toThrow();
    // The model saw the real file contents, the edit receipt and the command output.
    expect(toolResults(mockRunModelTurn.mock.calls[1])).toContain('export const answer = 41;\n');
    expect(toolResults(mockRunModelTurn.mock.calls[2]).some((t) => t.startsWith('Edited src/app.ts'))).toBe(true);
    expect(toolResults(mockRunModelTurn.mock.calls[3]).some((t) => t.startsWith('[command OK]') && t.includes('answer = 42'))).toBe(true);
    // Ask mode: the edit and the command were approved INLINE in the terminal.
    expect(c.prompts.map((p) => p.replace(/\s+/g, ' '))).toEqual([
      expect.stringContaining('Allow edit_file: src/app.ts'),
      expect.stringContaining('Allow run_command:'),
    ]);
    expect(serverEvents.filter((e) => e.type === 'permission_resolved').map((e) => e.data.decision)).toEqual(['allow', 'always']);
    // Ops: read · read + write (edit) · exec — all to this client.
    expect(serverEvents.filter((e) => e.type === 'workspace_op').map((e) => e.data.method)).toEqual(['read', 'read', 'write', 'exec']);
    expect(serverEvents.filter((e) => e.type === 'workspace_op').every((e) => e.data.clientId === binding.clientId)).toBe(true);
    expect(w).toMatchObject({ stopped: false, workspaceOps: 4 });
    // A local run never starts a server container nor carries server credentials into the shell.
    expect(mockEnsureContainer).not.toHaveBeenCalled();
    expect(mockGatherCreds).not.toHaveBeenCalled();
    // The model was told it works on the user's machine, and was not offered server-only tools.
    const sys = String((mockRunModelTurn.mock.calls[0][1] as any[])[0].content);
    expect(sys).toContain('[LOCAL CHECKOUT]');
    const offered = ((mockRunModelTurn.mock.calls[0][2] ?? []) as any[]).map((t) => t.function?.name);
    expect(offered).toContain('edit_file');
    expect(offered).not.toContain('git_push');
    expect(offered).not.toContain('start_background_process');
  }, 30_000);

  it('the CLI disappearing mid-command stops the run cleanly; no further op is sent', async () => {
    if (process.platform === 'win32') return;
    mockRunModelTurn
      .mockResolvedValueOnce(turn([call('run_command', { command: 'sleep 20' }, 't1')]))
      .mockResolvedValueOnce(turn([call('write_file', { path: 'after.txt', content: 'should never be written' }, 't2')]))
      .mockResolvedValue(final('Done.'));
    const executor = await LocalExecutor.create({ root: checkout, policy: { allow: [], deny: [] }, opTimeoutMs: 30_000 });
    const c = cli(['a', 'a', 'a']);
    const ac = new AbortController();
    const api = new DigbyApi(base, 'dgt_e2e');
    // Run the turn, but "kill the CLI process" once the command is running locally.
    const turnP = runTurn({ api, sessionId: 'sess-e2e', message: 'go', render: c.render, approver: c.approver, local: { executor, binding }, maxReconnects: 0 });
    for (let i = 0; i < 100 && executor.inFlight === 0; i++) await new Promise((r) => setTimeout(r, 50));
    expect(executor.inFlight).toBe(1);
    const opsBefore = serverEvents.filter((e) => e.type === 'workspace_op').length;
    // What a dying CLI leaves behind: its children killed, its presence dropped, no more replies.
    executor.killAll();
    await api.releaseClient('sess-e2e', binding.clientId);
    ac.abort();
    const w = await workerDone;
    expect(w.stopped).toBe(true);
    expect(serverEvents.some((e) => e.type === 'stopped' && e.data.reason === 'client_disconnected')).toBe(true);
    expect(serverEvents.filter((e) => e.type === 'workspace_op').length).toBe(opsBefore);
    await expect(fs.access(path.join(checkout, 'after.txt'))).rejects.toThrow();
    // The model never got a second tool round on the dead client.
    expect(mockRunModelTurn.mock.calls.length).toBeLessThanOrEqual(2);
    await turnP.catch(() => undefined);
  }, 30_000);

  it('a run started without the CLI binding is refused on a client-workspace session (nothing runs)', async () => {
    const r = await fetch(`${base}/api/digby/platform/code/sessions/sess-e2e/run`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer dgt_e2e' }, body: JSON.stringify({ message: 'hi' }),
    });
    expect(r.status).toBe(409);
    expect(mockRunModelTurn).not.toHaveBeenCalled();
  });
});

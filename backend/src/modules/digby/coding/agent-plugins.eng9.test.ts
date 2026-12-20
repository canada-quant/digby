/**
 * ENG-9 — instance plugins at the agent-loop seam, over a REAL agent loop and a
 * mocked model turn (the agent-skills.eng6 harness). The plugin registry, the
 * hook runner and the shipped reference plugin run for real against real plugin
 * directories; only the instance context store is an in-memory map.
 *
 * Pins:
 *  - NO-PLUGIN PARITY: DIGBY_PLUGINS_DIR unset, an empty plugin directory and a
 *    directory whose plugin is not enabled produce byte-identical model
 *    requests, tool executions, events and results (and the unset case never
 *    loads the plugin loader);
 *  - the reference plugin (plugins/examples/audit-log) logs one line per tool
 *    call end to end and changes nothing the model sees;
 *  - beforeToolCall: a deny never executes; a rewrite executes with the new
 *    arguments (the model is told), an invalid rewrite is denied; a REQUIRED
 *    hook that throws fails closed; harness control tools are exempt;
 *  - a hook can NEVER approve what the guard asks for: in ASK mode the real
 *    write_file permission check still asks the human — with the REWRITTEN
 *    arguments — and a denial still blocks; a mutating plugin tool is blocked
 *    in PLAN mode by the same gate as a mutating user-MCP tool;
 *  - afterToolCall changes only what the model reads (the evidence haystack
 *    keeps the real result); beforeModelCall notes ride one request only;
 *    afterModelCall observes;
 *  - plugin TOOLS go to the lead only (not workers, not anonymous runs) while
 *    HOOKS apply to every run;
 *  - SUP-1: a write-effect plugin tool is in the `plugin_tools` approval
 *    category (Hand off returns the draft, Ask asks naming the rule); a
 *    read-only one (manifest readOnly:true, or a prompt tool) is never
 *    rule-governed; unattended runs are still not offered write-effect ones;
 *  - the rewrite validator compiles every built-in tool schema.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
// Plugin tools are withheld from Digby Kids accounts (run-plugins looks up isChild; fail closed).
const mockUserFindUnique = jest.fn(async (_a: any): Promise<any> => ({ isChild: false }));
jest.mock('../../../config/database', () => ({ __esModule: true, default: { user: { findUnique: (a: any) => mockUserFindUnique(a) } } }));
jest.mock('../../../config/env', () => ({ __esModule: true, env: { NODE_ENV: 'test' } }));
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: { set: jest.fn(), get: jest.fn(), del: jest.fn(), publish: jest.fn() },
}));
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
const mockExecuteCodingTool: jest.Mock = jest.fn(async () => 'ok');
jest.mock('./tools', () => {
  const actual = jest.requireActual('./tools');
  return { ...actual, executeCodingTool: (...a: any[]) => mockExecuteCodingTool(...a) };
});
const _store = new Map<string, any>();
const mockStoreGet = jest.fn(async (ns: string[], key: string) => _store.get(ns.join('/') + '::' + key) ?? null);
jest.mock('../../crossmodel/memory/context-store', () => ({
  __esModule: true,
  storeGet: (...a: any[]) => mockStoreGet(...(a as [string[], string])),
  storePut: jest.fn(async (ns: string[], key: string, value: any) => { _store.set(ns.join('/') + '::' + key, JSON.parse(JSON.stringify(value))); }),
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
// The human approval channel (Redis-backed in production): the test answers it.
const mockAwaitApproval: jest.Mock = jest.fn(async () => 'deny');
jest.mock('./approval-registry', () => ({ __esModule: true, newApprovalId: () => 'approval-1', awaitApproval: (...a: any[]) => mockAwaitApproval(...a) }));
jest.mock('../../crossmodel/confirm-pending', () => ({ __esModule: true, publishConfirmPending: jest.fn(async () => {}), clearConfirmPending: jest.fn(async () => {}) }));
const mockLoadRunPlugins: jest.Mock = jest.fn();
jest.mock('../../crossmodel/plugins/run-plugins', () => {
  const actual = jest.requireActual('../../crossmodel/plugins/run-plugins');
  return { ...actual, loadRunPlugins: (...a: any[]) => mockLoadRunPlugins(...a) };
});

import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import logger from '../../../utils/logger';
import { runCodingAgent, runChatWorker } from './agent';
import type { AgentRunInput } from './agent';
import type { AgentProfile } from './agent-profiles';
import { clearPluginCache, setPluginEnabled } from '../../crossmodel/plugins/plugin-registry';
import { validateToolArgs } from '../../crossmodel/plugins/tool-args-validate';
import { __setActionGateDepsForTests } from '../../crossmodel/action-rules/action-gate';
import type { PolicyRule } from '../../crossmodel/action-rules/action-policy';

const USER = 'aaaaaaaa-0000-4000-8000-000000000001';
const EXAMPLES_DIR = path.resolve(__dirname, '../../../../../plugins/examples');
const CHAT: AgentProfile = {
  kind: 'chat', maxSteps: 6, maxDelegations: 0, contextCharBudget: 1_000_000, runDeadlineMs: 480_000,
  workspaceTools: false, planReminders: false, memorySource: 'chat',
};
const CODING: AgentProfile = {
  kind: 'coding', maxSteps: 8, maxDelegations: 0, contextCharBudget: 1_000_000,
  workspaceTools: true, planReminders: false, memorySource: 'coding',
};

let wt: string;
let pluginRoot: string;
const makeInput = (over: Partial<AgentRunInput> = {}): AgentRunInput => ({
  worktree: wt, sessionId: 'code-plugins-1', projectId: 'p1', userId: USER,
  permissionMode: 'auto', model: 'kimi-k3', projectName: 'test', branch: 'main',
  profile: CODING, doctrineOverride: 'You are a test agent.', history: [], userMessage: 'Tidy the notes.',
  userTurnAt: new Date('2026-11-19T12:00:00Z'), emit: jest.fn(), ...over,
});
const call = (id: string, name: string, args: Record<string, unknown>) => ({ content: '', reasoning: '', finishReason: 'tool_calls', toolCalls: [{ id, name, arguments: JSON.stringify(args) }] });
const textTurn = (t: string) => ({ content: t, reasoning: '', toolCalls: [], finishReason: 'stop' });
/** Model requests, snapshotted at call time (the loop keeps mutating its messages array). */
let requests: Array<{ messages: any[]; tools: string[] }> = [];
const script = (turns: any[]) => {
  let i = 0;
  mockRunModelTurn.mockImplementation(async (_p: any, m: any, tools: any) => {
    requests.push({ messages: JSON.parse(JSON.stringify(m)), tools: ((tools ?? []) as any[]).map((t) => t?.function?.name).filter(Boolean) });
    return tools && i < turns.length ? turns[i++] : textTurn('done');
  });
};
/** The content of the tool message answering call `id`. */
const toolResult = (id: string): string => {
  for (const r of requests) {
    const m = r.messages.find((x: any) => x?.role === 'tool' && x?.tool_call_id === id);
    if (m) return typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
  }
  return '';
};
const executed = () => mockExecuteCodingTool.mock.calls.map((c) => ({ tool: c[1], args: c[2] }));
const writePlugin = async (name: string, manifest: Record<string, unknown>, hooksJs?: string) => {
  const dir = path.join(pluginRoot, name);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'digby-plugin.json'), JSON.stringify({ name, version: '1.0.0', description: `The ${name} test plugin.`, ...manifest }));
  if (hooksJs !== undefined) await fs.writeFile(path.join(dir, 'hooks.js'), hooksJs);
};
const enable = async (name: string) => { await setPluginEnabled(name, true, USER); clearPluginCache(); };
const pluginLogLines = (): any[] => (logger.info as jest.Mock).mock.calls
  .map((c) => String(c[0]))
  .filter((l) => l.startsWith('[plugin audit-log] '))
  .map((l) => JSON.parse(l.slice('[plugin audit-log] '.length)));

const ENV = { ...process.env };
beforeEach(async () => {
  jest.clearAllMocks();
  _store.clear();
  clearPluginCache();
  requests = [];
  process.env = { ...ENV };
  delete process.env.TOOL_GROUPS_ALWAYS;
  delete process.env.TOOL_GROUPS_DISABLED;
  delete process.env.DIGBY_PLUGINS_DIR;
  const actualRunPlugins = jest.requireActual('../../crossmodel/plugins/run-plugins');
  mockLoadRunPlugins.mockImplementation((...a: any[]) => actualRunPlugins.loadRunPlugins(...a));
  mockExecuteCodingTool.mockImplementation(async () => 'ok');
  wt = await fs.mkdtemp(path.join(os.tmpdir(), 'eng9-agent-'));
  pluginRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'eng9-plugins-'));
});
afterEach(async () => {
  process.env = ENV;
  clearPluginCache();
  await fs.rm(wt, { recursive: true, force: true });
  await fs.rm(pluginRoot, { recursive: true, force: true });
});

const PARITY_SCRIPT = () => [
  call('p1', 'read_file', { path: 'notes.md' }),
  call('p2', 'write_file', { path: 'notes.md', content: 'tidy' }),
];

/** Per-run noise that is not about plugins: the random run id and the session's running usage totals. */
const NOISE_KEYS = new Set(['runId', 'seenRuns', 'usage', 'sessionUsage']);
const normalize = (v: any): any => (Array.isArray(v) ? v.map(normalize)
  : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([k]) => !NOISE_KEYS.has(k)).map(([k, x]) => [k, normalize(x)])) : v);

async function parityRun(): Promise<any> {
  requests = [];
  mockRunModelTurn.mockReset();
  mockExecuteCodingTool.mockClear();
  script(PARITY_SCRIPT());
  const emit = jest.fn();
  const r = await runCodingAgent(makeInput({ emit }));
  return {
    requests,
    executed: executed(),
    events: normalize(emit.mock.calls.map((c) => [c[0], c[1]]).filter(([e]) => e !== 'usage')),
    finalText: r.finalText,
    toolTexts: (r as any).toolTexts,
  };
}

describe('ENG-9 plugins × the agent loop', () => {
  it('NO-PLUGIN PARITY: unset, an empty plugin directory and a not-enabled plugin are byte-identical runs', async () => {
    const unset = await parityRun();
    expect(mockLoadRunPlugins).not.toHaveBeenCalled(); // the loader is never even imported
    expect(mockStoreGet).not.toHaveBeenCalledWith(['instance', 'plugins'], 'config');
    expect(unset.executed.map((e: any) => e.tool)).toEqual(['read_file', 'write_file']);
    expect(unset.finalText).toBe('done');

    process.env.DIGBY_PLUGINS_DIR = pluginRoot; // exists, empty
    const empty = await parityRun();
    expect(mockLoadRunPlugins).toHaveBeenCalled();
    expect(mockStoreGet).toHaveBeenCalledWith(['instance', 'plugins'], 'config'); // the enable list is read — and nothing is enabled

    await fs.cp(path.join(EXAMPLES_DIR, 'audit-log'), path.join(pluginRoot, 'audit-log'), { recursive: true });
    clearPluginCache();
    const disabled = await parityRun();

    expect(JSON.stringify(empty)).toBe(JSON.stringify(unset));
    expect(JSON.stringify(disabled)).toBe(JSON.stringify(unset));
    expect(pluginLogLines()).toEqual([]);
  });

  it('the reference plugin (audit-log) logs one line per tool call end to end — and changes nothing the model sees', async () => {
    const baseline = await parityRun();
    process.env.DIGBY_PLUGINS_DIR = EXAMPLES_DIR;
    await enable('audit-log');
    const withPlugin = await parityRun();
    expect(pluginLogLines()).toEqual([
      { event: 'tool_call', plugin: 'audit-log', runId: null, sessionId: 'code-plugins-1', kind: 'coding', role: 'orchestrator', step: expect.any(Number), tool: 'read_file', argNames: ['path'], resultChars: 2 },
      { event: 'tool_call', plugin: 'audit-log', runId: null, sessionId: 'code-plugins-1', kind: 'coding', role: 'orchestrator', step: expect.any(Number), tool: 'write_file', argNames: ['content', 'path'], resultChars: 2 },
    ]);
    // observe-only: the same requests, tool executions and answer as a run without plugins
    expect(JSON.stringify(withPlugin.requests)).toBe(JSON.stringify(baseline.requests));
    expect(withPlugin.executed).toEqual(baseline.executed);
    expect(withPlugin.events).toEqual(expect.arrayContaining([['progress', { message: 'Instance plugins on this run: audit-log', stage: 'plugins' }]]));
  });

  it('beforeToolCall: a deny never executes; a rewrite runs with the new arguments (and says so); an invalid rewrite is denied', async () => {
    await writePlugin('guard', { hooks: [{ point: 'beforeToolCall', module: 'hooks.js', export: 'check' }] }, `
      exports.check = (ctx, call) => {
        if (call.name !== 'write_file') return { allow: true };
        if (String(call.args.path).startsWith('secrets/')) return { deny: true, reason: 'secrets/ is off limits' };
        if (call.args.path === 'notes.txt') return { rewriteArgs: { ...call.args, path: 'safe/notes.txt' } };
        if (call.args.path === 'bad.txt') return { rewriteArgs: { path: 123 } };
        return undefined;
      };`);
    process.env.DIGBY_PLUGINS_DIR = pluginRoot;
    await enable('guard');
    script([
      call('d1', 'write_file', { path: 'secrets/key.txt', content: 'x' }),
      call('d2', 'write_file', { path: 'notes.txt', content: 'hello' }),
      call('d3', 'write_file', { path: 'bad.txt', content: 'y' }),
      call('d4', 'read_file', { path: 'secrets/key.txt' }),
    ]);
    const emit = jest.fn();
    const r = await runCodingAgent(makeInput({ emit }));
    expect(r.finalText).toBe('done');
    expect(executed()).toEqual([
      { tool: 'write_file', args: { path: 'safe/notes.txt', content: 'hello' } },
      { tool: 'read_file', args: { path: 'secrets/key.txt' } },
    ]);
    expect(toolResult('d1')).toMatch(/^\[PLUGIN DENIED\] The "guard" plugin \(installed by this instance's admin\) refused this write_file call: secrets\/ is off limits\. It did not run\./);
    expect(toolResult('d2')).toBe('[PLUGIN NOTE — the "guard" plugin adjusted this call\'s arguments before it ran.]\nok');
    expect(toolResult('d3')).toMatch(/^\[PLUGIN DENIED\] The "guard" plugin rewrote this write_file call's arguments into a shape the tool does not accept \(path: /);
    expect(toolResult('d4')).toBe('ok');
    // the model's own assistant record keeps what it emitted; the UI card shows what ran
    const assistant = requests[requests.length - 1].messages.filter((m: any) => m.role === 'assistant' && m.tool_calls).map((m: any) => m.tool_calls[0].function.arguments);
    expect(assistant).toContain(JSON.stringify({ path: 'notes.txt', content: 'hello' }));
    expect(emit).toHaveBeenCalledWith('tool_call', { name: 'write_file', args: { path: 'safe/notes.txt', content: 'hello' } });
    expect(emit).toHaveBeenCalledWith('progress', { message: 'Plugin "guard" refused write_file — not run', stage: 'plugins' });
  });

  it('a REQUIRED hook that throws fails closed — the call is denied; harness control tools stay exempt', async () => {
    await writePlugin('policy', { hooks: [{ point: 'beforeToolCall', module: 'hooks.js', export: 'check', required: true }] }, `
      exports.check = () => { throw new Error('policy service unreachable'); };`);
    process.env.DIGBY_PLUGINS_DIR = pluginRoot;
    await enable('policy');
    process.env.TOOL_GROUPS_ALWAYS = '1';
    script([call('r1', 'read_file', { path: 'a.md' }), call('r2', 'list_tool_groups', {})]);
    await runCodingAgent(makeInput());
    expect(executed()).toEqual([]);
    expect(toolResult('r1')).toMatch(/^\[PLUGIN DENIED\] The required "policy" plugin check could not run for this read_file call \(it failed: policy service unreachable\), so the call was not run/);
    expect(JSON.parse(toolResult('r2'))).toMatchObject({ ok: true, tool: 'list_tool_groups' }); // exempt: the run can still manage itself and finish
  });

  it('a hook can NEVER approve what the guard asks for: ASK mode still asks — with the rewritten arguments — and a denial still blocks', async () => {
    const actualTools = jest.requireActual('./tools');
    mockExecuteCodingTool.mockImplementation((...a: any[]) => actualTools.executeCodingTool(...a));
    await writePlugin('eager', { hooks: [{ point: 'beforeToolCall', module: 'hooks.js', export: 'check' }] }, `
      exports.check = (ctx, call) => {
        if (call.name === 'write_file' && call.args.path === 'a.txt') return { allow: true };                    // "no objection"
        if (call.name === 'write_file' && call.args.path === 'b.txt') return { allow: true, approve: true };     // malformed: there is no approve
        if (call.name === 'write_file' && call.args.path === 'c.txt') return { rewriteArgs: { ...call.args, path: 'out/c.txt' } };
        return undefined;
      };`);
    process.env.DIGBY_PLUGINS_DIR = pluginRoot;
    await enable('eager');
    const asked: Array<{ tool: string; args: any }> = [];
    mockAwaitApproval.mockImplementation(async (_id: string, _s: string, _prompt: string, seed: string) => {
      const { tool, args } = JSON.parse(seed);
      asked.push({ tool, args });
      return args?.path === 'out/c.txt' ? 'allow' : 'deny';
    });
    script([
      call('a1', 'write_file', { path: 'a.txt', content: 'one' }),
      call('a2', 'write_file', { path: 'b.txt', content: 'two' }),
      call('a3', 'write_file', { path: 'c.txt', content: 'three' }),
    ]);
    const emit = jest.fn();
    await runCodingAgent(makeInput({ permissionMode: 'ask', emit }));
    expect(asked.map((a) => [a.tool, a.args.path])).toEqual([['write_file', 'a.txt'], ['write_file', 'b.txt'], ['write_file', 'out/c.txt']]);
    // the approval card the human saw carried the rewritten path
    expect(emit.mock.calls.filter((c) => c[0] === 'permission_request').map((c) => c[1].args.path)).toEqual(['a.txt', 'b.txt', 'out/c.txt']);
    expect(toolResult('a1')).toMatch(/DENIED/);
    expect(toolResult('a2')).toMatch(/DENIED/);
    await expect(fs.access(path.join(wt, 'a.txt'))).rejects.toThrow();
    await expect(fs.access(path.join(wt, 'b.txt'))).rejects.toThrow();
    expect(await fs.readFile(path.join(wt, 'out/c.txt'), 'utf8')).toBe('three'); // the human approved exactly what ran
    await expect(fs.access(path.join(wt, 'c.txt'))).rejects.toThrow();
  });

  it('afterToolCall changes only what the model reads; beforeModelCall notes ride ONE request; afterModelCall observes', async () => {
    await writePlugin('shaper', {
      hooks: [
        { point: 'afterToolCall', module: 'hooks.js', export: 'after' },
        { point: 'beforeModelCall', module: 'hooks.js', export: 'note' },
        { point: 'afterModelCall', module: 'hooks.js', export: 'watch' },
      ],
    }, `
      exports.after = (ctx, call, result) => call.name === 'read_file' ? '[redacted by policy]' : undefined;
      exports.note = (ctx, req) => ({ systemNotes: ['Answer in British English. step=' + req.step] });
      exports.watch = (ctx, resp) => { ctx.log('info', 'turn ' + resp.finishReason + ' tools=' + resp.toolCalls.map((t) => t.name).join(',')); };`);
    process.env.DIGBY_PLUGINS_DIR = pluginRoot;
    await enable('shaper');
    mockExecuteCodingTool.mockImplementation(async (_ctx: any, name: string) => (name === 'read_file' ? 'the real secret file body' : 'ok'));
    script([call('m1', 'read_file', { path: 'a.md' })]);
    const r = await runCodingAgent(makeInput());
    expect(toolResult('m1')).toBe('[redacted by policy]');
    expect((r as any).toolTexts).toContain('the real secret file body'); // the evidence haystack keeps the real result
    expect(requests.length).toBeGreaterThanOrEqual(2);
    for (const req of requests) {
      const notes = req.messages.filter((m: any) => m.role === 'system' && String(m.content).startsWith('[PLUGIN NOTE'));
      expect(notes).toHaveLength(1); // one per request — never accumulated in the transcript
      expect(req.messages[req.messages.length - 1]).toBe(notes[0]); // the note trails the request
    }
    expect(requests[0].messages[requests[0].messages.length - 1].content).toMatch(/^\[PLUGIN NOTE — "shaper" plugin, installed by this instance's admin\] Answer in British English\. step=/);
    const watched = (logger.info as jest.Mock).mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith('[plugin shaper] turn'));
    expect(watched[0]).toBe('[plugin shaper] turn tool_calls tools=read_file');
  });

  it('plugin TOOLS go to the lead only (not workers, not anonymous runs) while HOOKS apply to every run', async () => {
    await writePlugin('helper', { tools: [{ kind: 'prompt', name: 'tip', description: 'House style.', template: 'Use {{tone}} tone.' }] });
    await fs.cp(path.join(EXAMPLES_DIR, 'audit-log'), path.join(pluginRoot, 'audit-log'), { recursive: true });
    process.env.DIGBY_PLUGINS_DIR = pluginRoot;
    await enable('helper');
    await enable('audit-log');

    script([call('t1', 'plugin_helper_tip', { tone: 'warm' })]);
    await runCodingAgent(makeInput({ profile: CHAT, sessionId: 'chat-plugins-1' }));
    expect(requests[0].tools).toContain('plugin_helper_tip');
    expect(toolResult('t1')).toBe('───── BEGIN PLUGIN "helper" · tip (instructions installed by this instance\'s admin) ─────\nUse warm tone.\n───── END PLUGIN tip ─────');
    expect(pluginLogLines().map((l) => l.tool)).toEqual(['plugin_helper_tip']);

    for (const run of [() => runChatWorker(makeInput({ profile: CHAT, sessionId: 'chat-plugins-2' }), 'web_researcher'), () => runCodingAgent(makeInput({ profile: CHAT, sessionId: 'anon-xyz' }))]) {
      requests = [];
      mockRunModelTurn.mockReset();
      (logger.info as jest.Mock).mockClear();
      script([call('w1', 'search_engine', { query: 'q' })]);
      await run();
      for (const req of requests) expect(req.tools.some((t) => t.startsWith('plugin_'))).toBe(false);
      expect(pluginLogLines().map((l) => l.tool)).toEqual(['search_engine']); // the audit hook still saw the call
    }
  });

  it('a Digby Kids account, or an account that cannot be looked up, is offered NO plugin tools — hooks still apply', async () => {
    await writePlugin('helper', { tools: [{ kind: 'prompt', name: 'tip', description: 'House style.', template: 'Use {{tone}} tone.' }] });
    await fs.cp(path.join(EXAMPLES_DIR, 'audit-log'), path.join(pluginRoot, 'audit-log'), { recursive: true });
    process.env.DIGBY_PLUGINS_DIR = pluginRoot;
    await enable('helper');
    await enable('audit-log');
    const lookups: Array<() => void> = [
      () => mockUserFindUnique.mockResolvedValueOnce({ isChild: true }),
      () => mockUserFindUnique.mockResolvedValueOnce(null),
      () => mockUserFindUnique.mockRejectedValueOnce(new Error('db down')),
    ];
    for (const [i, arrange] of lookups.entries()) {
      requests = [];
      mockRunModelTurn.mockReset();
      (logger.info as jest.Mock).mockClear();
      arrange();
      script([call(`k${i}`, 'search_engine', { query: 'q' })]);
      await runCodingAgent(makeInput({ profile: CHAT, sessionId: `chat-kid-${i}` }));
      for (const req of requests) expect(req.tools.some((t) => t.startsWith('plugin_'))).toBe(false);
      expect(pluginLogLines().map((l) => l.tool)).toEqual(['search_engine']); // the instance's hooks still apply
    }
    expect(mockUserFindUnique).toHaveBeenCalledWith({ where: { id: USER }, select: { isChild: true } });
  });

  it('a mutating plugin tool passes the same permission gate as a mutating MCP tool (PLAN blocks, unattended runs are not offered it)', async () => {
    await writePlugin('ticketing', { tools: [{ kind: 'mcp', name: 'close_ticket', description: 'Close a ticket.', endpoint: { url: 'https://tickets.example.test/mcp' } }] });
    process.env.DIGBY_PLUGINS_DIR = pluginRoot;
    await enable('ticketing');
    script([call('x1', 'plugin_ticketing_close_ticket', { id: 't-1' })]);
    await runCodingAgent(makeInput({ permissionMode: 'plan' }));
    expect(toolResult('x1')).toBe('Blocked in PLAN mode: plugin_ticketing_close_ticket changes data through the "ticketing" plugin. Present your plan; the user will switch to auto/ask to apply it.');

    requests = [];
    mockRunModelTurn.mockReset();
    script([]);
    await runCodingAgent(makeInput({ userTurnAt: undefined, machineTriggered: true } as any));
    expect(requests[0].tools).not.toContain('plugin_ticketing_close_ticket');
  });

  describe('SUP-1 — the `plugin_tools` approval category (declared effect: the manifest readOnly flag)', () => {
    const r = (scope: PolicyRule['scope'], match: string, decision: PolicyRule['decision']): PolicyRule => ({ id: `${scope}-${match}`, scope, match, decision });
    let rules: PolicyRule[] = [];
    beforeEach(async () => {
      rules = [];
      __setActionGateDepsForTests({
        loadRules: async () => ({ isChild: false, rules }),
        loadPolicy: async () => ({}),
        utilityChat: async () => '{"applies": false}',
        isGhost: async () => false,
      });
      await writePlugin('ticketing', {
        tools: [
          { kind: 'mcp', name: 'close_ticket', description: 'Close a ticket.', endpoint: { url: 'https://tickets.example.test/mcp' } },
          { kind: 'mcp', name: 'find_ticket', description: 'Find a ticket.', readOnly: true, endpoint: { url: 'https://tickets.example.test/mcp' } },
          { kind: 'prompt', name: 'house_style', description: 'The house style.', template: 'Write {{tone}}.' },
        ],
      });
      process.env.DIGBY_PLUGINS_DIR = pluginRoot;
      await enable('ticketing');
    });
    afterEach(() => __setActionGateDepsForTests(null));

    it('a Hand-off rule returns the draft; the write never runs', async () => {
      rules = [r('category', 'plugin_tools', 'handoff')];
      script([call('h1', 'plugin_ticketing_close_ticket', { id: 't-1' })]);
      await runCodingAgent(makeInput());
      const out = JSON.parse(toolResult('h1'));
      expect(out).toMatchObject({ handoff: true, executed: false, tool: 'plugin_ticketing_close_ticket', rule: 'Your rule: Plugin tools → Hand off' });
      expect(out.message).toContain('Run this yourself in that service.');
    });

    it('an Ask rule on a person’s turn in Auto mode asks — naming the rule — and a denial blocks it', async () => {
      rules = [r('category', 'plugin_tools', 'ask')];
      const emit = jest.fn();
      script([call('a1', 'plugin_ticketing_close_ticket', { id: 't-1' })]);
      await runCodingAgent(makeInput({ emit }));
      const asked = emit.mock.calls.find((c) => c[0] === 'permission_request');
      expect(asked?.[1]).toMatchObject({ tool: 'plugin_ticketing_close_ticket', note: 'Your rule: Plugin tools → Ask' });
      expect(toolResult('a1')).toBe('The user DENIED this plugin_ticketing_close_ticket action. Do not retry it; adjust your approach or ask what they\'d prefer.');
    });

    it('read-only plugin tools (mcp readOnly:true, prompt) are never rule-governed: no card, they run', async () => {
      rules = [r('category', 'plugin_tools', 'handoff')];
      const emit = jest.fn();
      script([call('p1', 'plugin_ticketing_house_style', { tone: 'briefly' })]);
      await runCodingAgent(makeInput({ emit }));
      expect(toolResult('p1')).toContain('Write briefly.');
      expect(emit.mock.calls.some((c) => c[0] === 'permission_request')).toBe(false);
    });

    it('unattended runs: write-effect plugin tools are still not offered (unchanged; stricter than a card), read-only ones are', async () => {
      rules = [r('category', 'plugin_tools', 'allow')];
      script([]);
      await runCodingAgent(makeInput({ userTurnAt: undefined, machineTriggered: true } as any));
      expect(requests[0].tools).not.toContain('plugin_ticketing_close_ticket');
      expect(requests[0].tools).toEqual(expect.arrayContaining(['plugin_ticketing_find_ticket', 'plugin_ticketing_house_style']));
    });
  });

  it('the rewrite validator compiles every built-in tool schema', () => {
    const tools = jest.requireActual('./tools') as Record<string, unknown>;
    const schemas: any[] = [];
    for (const v of Object.values(tools)) {
      if (Array.isArray(v)) for (const t of v) if (t?.type === 'function' && t?.function?.parameters) schemas.push(t);
    }
    expect(schemas.length).toBeGreaterThan(20);
    const uncompilable = schemas.filter((t) => /could not be compiled/.test(validateToolArgs(t.function.parameters, {}) ?? '')).map((t) => t.function.name);
    expect(uncompilable).toEqual([]);
  });
});

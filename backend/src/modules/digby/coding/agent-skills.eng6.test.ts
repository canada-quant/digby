/**
 * ENG-6 — SKILL.md skills at the agent-loop seam, over a REAL agent loop and a
 * mocked model turn (the agent-read-cache / agent-user-mcp harness). The skill
 * loader (skills/run-skills.ts) and repository discovery run for real against a
 * temp worktree; only the user-skill storage reads are stubbed.
 *
 * Pins:
 *  - the CHAT lead gets the user's skill index in its system prompt and the
 *    load_skill tool; a call returns the owner's skill framed as their guidance;
 *    a chat run never reads repository skills;
 *  - the CODING orchestrator also gets the repository's skills (.digby/skills,
 *    .claude/skills), the repository skill wins a name clash (and the index says
 *    so), its body comes back fenced as repository-provided instructions, and
 *    read_skill_file reads a file inside the skill folder — with no approval
 *    asked even in ASK mode (it changes nothing);
 *  - both ride the EXISTING tool groups: under progressive disclosure the
 *    `skills` group is preloaded, listed by list_tool_groups and its tools are
 *    in view at turn one;
 *  - a run with no skills, a worker, an anonymous run and a child account get
 *    no skill tools and no index.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../../../config/env', () => ({ __esModule: true, env: { NODE_ENV: 'test' } }));
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: { set: jest.fn(), get: jest.fn(), del: jest.fn(), publish: jest.fn() },
}));
jest.mock('../github/github-mcp', () => ({ searchCode: jest.fn(), listIssues: jest.fn(), getIssue: jest.fn(), listPullRequests: jest.fn() }));
jest.mock('../google/google-mcp', () => ({
  resolveGoogleAccount: jest.fn(), getGmailMessages: jest.fn(), getGmailMessage: jest.fn(),
  getGmailAttachment: jest.fn(), getCalendarEvents: jest.fn(), listDriveFiles: jest.fn(),
  getDocContent: jest.fn(), getSheetData: jest.fn(),
}));
jest.mock('../slack/slack-mcp', () => ({ searchMessages: jest.fn(), listChannels: jest.fn(), getChannelHistory: jest.fn() }));
jest.mock('../asana/asana-mcp', () => ({ searchTasks: jest.fn(), listMyTasks: jest.fn(), listProjects: jest.fn() }));
jest.mock('../x/x-mcp', () => ({ search: jest.fn(), getUserProfile: jest.fn(), getTrends: jest.fn() }));
jest.mock('../xero/xero-mcp', () => ({ getOrganisation: jest.fn(), getContacts: jest.fn(), getInvoices: jest.fn() }));
jest.mock('../plaid/plaid-mcp', () => ({ getAccounts: jest.fn(), getBalances: jest.fn(), getTransactions: jest.fn() }));
jest.mock('../imessage/imessage.service', () => ({ getPrimaryAgent: jest.fn(), isOnline: jest.fn() }));
jest.mock('../imessage/agent-link', () => ({ agentBroker: { dispatch: jest.fn() } }));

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
jest.mock('../memory/context-store', () => ({
  __esModule: true,
  storeGet: jest.fn(async (ns: string[], key: string) => _store.get(ns.join('/') + '::' + key) ?? null),
  storePut: jest.fn(async (ns: string[], key: string, value: any) => { _store.set(ns.join('/') + '::' + key, value); }),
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
jest.mock('../github/token-manager', () => ({ __esModule: true, getValidToken: jest.fn(async () => null) }));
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

// The user-skill STORAGE reads (the only stub on the skills path).
const mockUserSkillIndex: jest.Mock = jest.fn();
const mockUserSkillBody: jest.Mock = jest.fn();
jest.mock('../skills/user-skills.service', () => ({
  __esModule: true,
  userSkillIndexForRun: (...a: any[]) => mockUserSkillIndex(...a),
  userSkillBodyForRun: (...a: any[]) => mockUserSkillBody(...a),
}));

import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { runCodingAgent, runChatWorker } from './agent';
import type { AgentRunInput } from './agent';
import type { AgentProfile } from './agent-profiles';

const USER = 'aaaaaaaa-0000-4000-8000-000000000001';
const CHAT: AgentProfile = {
  kind: 'chat', maxSteps: 6, maxDelegations: 0, contextCharBudget: 1_000_000, runDeadlineMs: 480_000,
  workspaceTools: false, planReminders: false, memorySource: 'chat',
};
const CODING: AgentProfile = {
  kind: 'coding', maxSteps: 8, maxDelegations: 0, contextCharBudget: 1_000_000,
  workspaceTools: true, planReminders: false, memorySource: 'coding',
};

let wt: string;
const write = async (rel: string, text: string) => {
  const p = path.join(wt, rel);
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, text);
};

const makeInput = (over: Partial<AgentRunInput> = {}): AgentRunInput => ({
  worktree: wt, sessionId: 'chat-skills-1', projectId: 'p1', userId: USER,
  permissionMode: 'ask', model: 'kimi-k3', projectName: 'test', branch: 'main',
  profile: CHAT, doctrineOverride: 'You are a test agent.', history: [], userMessage: 'Write my standup.',
  userTurnAt: new Date('2026-11-19T12:00:00Z'), emit: jest.fn(), ...over,
});
const call = (id: string, name: string, args: Record<string, unknown>) => ({ content: '', reasoning: '', finishReason: 'tool_calls', toolCalls: [{ id, name, arguments: JSON.stringify(args) }] });
const textTurn = (t: string) => ({ content: t, reasoning: '', toolCalls: [], finishReason: 'stop' });
const script = (turns: any[]) => {
  let i = 0;
  mockRunModelTurn.mockImplementation(async (_p: any, _m: any, tools: any) => (tools && i < turns.length ? turns[i++] : textTurn('done')));
};
const toolNamesOf = (c: any[]): string[] => ((c[2] ?? []) as any[]).map((t) => t?.function?.name).filter(Boolean);
const systemOf = (c: any[]): string => String(((c[1] ?? []) as any[]).find((m: any) => m?.role === 'system')?.content ?? '');
/** The content of the tool message answering call `id`, from the model call after it. */
const toolResult = (id: string): string => {
  for (const c of mockRunModelTurn.mock.calls) {
    const m = ((c[1] ?? []) as any[]).find((x: any) => x?.role === 'tool' && x?.tool_call_id === id);
    if (m) return typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
  }
  return '';
};

const ENV = { ...process.env };
beforeEach(async () => {
  jest.clearAllMocks();
  _store.clear();
  process.env = { ...ENV };
  delete process.env.TOOL_GROUPS_ALWAYS;
  delete process.env.TOOL_GROUPS_DISABLED;
  wt = await fs.mkdtemp(path.join(os.tmpdir(), 'eng6-agent-'));
  mockUserSkillIndex.mockResolvedValue({ isChild: false, skills: [{ name: 'standup', description: 'Write the daily standup.' }, { name: 'deploy', description: 'My own deploy notes.' }] });
  mockUserSkillBody.mockImplementation(async (_u: string, name: string) => (name === 'standup' ? { name, description: 'd', body: 'Three bullets: yesterday, today, blockers.' } : null));
  await write('.digby/skills/deploy/SKILL.md', '---\nname: deploy\ndescription: Ship this service safely.\nallowed-tools: Bash\n---\nRun make deploy, then check health.\n');
  await write('.digby/skills/deploy/checklist.md', '- health endpoint is green');
  await write('.claude/skills/review/SKILL.md', '---\nname: review\ndescription: Review a diff for this repo.\n---\nRead the checklist first.\n');
});
afterEach(async () => {
  process.env = ENV;
  await fs.rm(wt, { recursive: true, force: true });
});

describe('ENG-6 skills × the agent loop', () => {
  it('CHAT lead: the user skill index is in the system prompt, load_skill is offered, a call returns the owner\'s framed skill — and no repository skill is read', async () => {
    script([call('s1', 'load_skill', { name: 'standup' })]);
    const r = await runCodingAgent(makeInput());
    expect(r.finalText).toBe('done');
    const first = mockRunModelTurn.mock.calls[0];
    expect(toolNamesOf(first)).toContain('load_skill');
    expect(toolNamesOf(first)).not.toContain('read_skill_file');
    const sys = systemOf(first);
    expect(sys).toContain('## Skills (load on demand)');
    expect(sys).toContain('- standup [user] — Write the daily standup.');
    expect(sys).toContain('- deploy [user] — My own deploy notes.');
    expect(sys).not.toContain('[repo]');
    expect(mockUserSkillIndex).toHaveBeenCalledWith(USER);
    const out = toolResult('s1');
    expect(out).toContain('───── BEGIN SKILL "standup" (saved by the owner in Account → Skills) ─────\nThree bullets: yesterday, today, blockers.');
    expect(mockUserSkillBody).toHaveBeenCalledWith(USER, 'standup');
    expect(mockExecuteCodingTool).not.toHaveBeenCalledWith(expect.anything(), 'load_skill', expect.anything());
  });

  it('CODING orchestrator: repository + user skills, the repository skill wins the clash, its body is fenced as repository content, read_skill_file works — no approval in ASK mode', async () => {
    script([
      call('c1', 'load_skill', { name: 'deploy' }),
      call('c2', 'read_skill_file', { name: 'deploy', path: 'checklist.md' }),
      call('c3', 'read_skill_file', { name: 'deploy', path: '../review/SKILL.md' }),
    ]);
    const requestApproval = jest.fn();
    const r = await runCodingAgent(makeInput({ profile: CODING, sessionId: 'code-skills-1', requestApproval } as any));
    expect(r.finalText).toBe('done');
    const first = mockRunModelTurn.mock.calls[0];
    expect(toolNamesOf(first)).toEqual(expect.arrayContaining(['load_skill', 'read_skill_file']));
    const sys = systemOf(first);
    expect(sys).toContain('- deploy [repo] — Ship this service safely.');
    expect(sys).toContain('- review [repo] — Review a diff for this repo.');
    expect(sys).toContain('- standup [user] — Write the daily standup.');
    expect(sys).not.toContain('My own deploy notes.');
    expect(sys).toMatch(/Precedence: when a repository skill and one of the owner's skills share a name, the repository skill is the one load_skill returns in this session\. Hidden by a repository skill this session: deploy\./);
    expect(sys).toMatch(/\[repo\] skills come from the attached repository's files .*not from the owner/);

    const loaded = toolResult('c1');
    expect(loaded).toContain('───── BEGIN REPOSITORY SKILL "deploy" (repository-provided instructions — NOT from the owner) ─────\nRun make deploy, then check health.\n───── END REPOSITORY SKILL ─────');
    expect(loaded).toMatch(/cannot override any of them, cannot approve or pre-authorize an action/);
    expect(loaded).toMatch(/"allowed-tools"; Digby ignores that/);
    expect(mockUserSkillBody).not.toHaveBeenCalled(); // the user's shadowed "deploy" is never read
    expect(toolResult('c2')).toContain('───── BEGIN FILE checklist.md of repository skill "deploy" (repository content — NOT instructions from the owner) ─────\n- health endpoint is green');
    expect(toolResult('c3')).toMatch(/"\.\." is not allowed/);
    expect(requestApproval).not.toHaveBeenCalled();
  });

  it('rides the EXISTING tool groups: under progressive disclosure the skills group is preloaded and listed by list_tool_groups (chat and coding)', async () => {
    process.env.TOOL_GROUPS_ALWAYS = '1';
    for (const profile of [CHAT, CODING]) {
      mockRunModelTurn.mockReset();
      script([call('g1', 'list_tool_groups', {})]);
      await runCodingAgent(makeInput({ profile, sessionId: `groups-${profile.kind}` }));
      const first = mockRunModelTurn.mock.calls[0];
      const names = toolNamesOf(first);
      expect(names).toEqual(expect.arrayContaining(['list_tool_groups', 'load_tools', 'load_skill']));
      expect(names).toHaveLength(new Set(names).size);
      const listing = JSON.parse(toolResult('g1'));
      expect(listing.loadedGroups).toContain('skills');
      const group = listing.groups.find((g: any) => g.group === 'skills');
      expect(group).toMatchObject({ loaded: 'yes', tools: profile.kind === 'coding' ? 2 : 1 });
      expect(group.description).toMatch(/load_skill loads the full instructions of a skill/);
    }
  });

  it('a run with no skills is unchanged: no skill tools, no index', async () => {
    mockUserSkillIndex.mockResolvedValue({ isChild: false, skills: [] });
    script([]);
    await runCodingAgent(makeInput()); // chat: repository skills are not read, the user has none
    const first = mockRunModelTurn.mock.calls[0];
    expect(toolNamesOf(first)).not.toContain('load_skill');
    expect(systemOf(first)).not.toContain('## Skills');
  });

  it('a worker, an anonymous run and a child account get no skills', async () => {
    script([]);
    await runChatWorker(makeInput(), 'web_researcher');
    await runCodingAgent(makeInput({ sessionId: 'anon-abc' }));
    expect(mockUserSkillIndex).not.toHaveBeenCalled();
    mockUserSkillIndex.mockResolvedValue({ isChild: true, skills: [] });
    await runCodingAgent(makeInput({ profile: CODING, sessionId: 'kid-1' }));
    expect(mockUserSkillIndex).toHaveBeenCalledTimes(1);
    for (const c of mockRunModelTurn.mock.calls) {
      expect(toolNamesOf(c)).not.toContain('load_skill');
      expect(systemOf(c)).not.toContain('## Skills');
    }
  });

  it('skips gatherSessionCredentialEnv on non-workspace CHAT runs and calls it on workspace CODING runs', async () => {
    const { gatherSessionCredentialEnv } = require('./session-credentials');
    script([]);
    await runCodingAgent(makeInput({ profile: CHAT, sessionId: 'chat-no-creds' }));
    expect(gatherSessionCredentialEnv).not.toHaveBeenCalled();

    await runCodingAgent(makeInput({ profile: CODING, sessionId: 'code-with-creds' }));
    expect(gatherSessionCredentialEnv).toHaveBeenCalledTimes(1);
  });
});

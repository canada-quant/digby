/**
 * SUP-6 — what a TEAM agent changes about a run, against the in-memory fake
 * database evaluating the real queries.
 *
 * Pins:
 *  - a member's run in their own thread carries the agent's responsibilities,
 *    tools and rules, the APPROVED team learnings only, and the per-app
 *    identity policy — never the agent's private memory, never the owner's
 *    general memory (even with readsUserMemory on), never the member's own;
 *  - the learnings lifecycle at the run: a proposal (remember_fact in a
 *    member's run) is not in any prompt until approved; a rejected one never;
 *    an edited approval rides with the edited text; forget_fact is refused;
 *    list_memory shows the approved ones; a ghost thread proposes nothing;
 *  - the owner's run of an UNPUBLISHED agent is byte-identical to SUP-2; of a
 *    published one, it also carries the approved learnings;
 *  - the prompt frames learnings as facts, not instructions, and tells a
 *    member's run whose accounts each app uses;
 *  - ENG-17: every run of a team agent's chats from its first publish on is
 *    excluded ('team_agent'); before it, not; a failed lookup excludes;
 *  - billing: a member's turn meters onto the MEMBER (their own chat), and
 *    the run seam stamps billUserId for team member runs.
 */

import { readFileSync } from 'fs';
import { join } from 'path';
import type { FakeDb } from '../named-agents.testkit';

let mockDb: FakeDb;
jest.mock('../../../../config/database', () => {
  const { makeFakePrisma } = jest.requireActual('../named-agents.testkit');
  return { __esModule: true, default: makeFakePrisma(() => mockDb) };
});
jest.mock('../../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../view/view-mode', () => ({ isAdminViewer: (u: any) => String(u?.role || '').toUpperCase() === 'ADMIN' }));
jest.mock('../../org/audit-log', () => ({ recordAuthzRefusal: jest.fn(async () => undefined) }));
const mockSlackPost: jest.Mock = jest.fn(async () => '1700.01');
jest.mock('../../channel-agents/slack-teammate', () => ({ slackPostTeammate: (...a: any[]) => mockSlackPost(...a) }));

import { loadNamedAgentForRun, loadNamedAgentRulesForSession } from '../named-agent-runtime';
import { runNamedAgentMemoryTool } from '../named-agent-memory';
import { renderAssistantInstructionsBlock } from '../../assistants/assistant-prompt';
import { isTeamAgentRun } from '../../training/trajectory-loader';
import { AGENT, CARL, HOME, MIA, OLIVIA, TEAM, seedTeamWorld, threadFor } from './team.fixture';

beforeEach(() => {
  mockDb = seedTeamWorld();
});

const learning = (over: Record<string, unknown>) => {
  const row = { id: `l${mockDb.namedAgentLearning.length + 1}`, agentId: AGENT, key: 'k', value: 'v', status: 'approved', proposedById: CARL, chatId: null, reviewedById: MIA, reviewedAt: new Date(), createdAt: new Date(), updatedAt: new Date(), ...over };
  mockDb.namedAgentLearning.push(row);
  return row;
};

describe('a member\'s run in their own thread', () => {
  it('carries responsibilities, tools and the identity policy — never the agent\'s private memory or anyone\'s general memory', async () => {
    const thread = threadFor(mockDb, CARL);
    learning({ key: 'tracker', value: 'The tracker is the Ops sheet.' });
    learning({ key: 'pending', value: 'NOT YET APPROVED', status: 'proposed', reviewedById: null, reviewedAt: null });
    learning({ key: 'no', value: 'REJECTED TEXT', status: 'rejected' });
    const run = await loadNamedAgentForRun(thread, CARL);
    expect(run).not.toBeNull();
    expect(run!).toMatchObject({ id: AGENT, ownerId: OLIVIA, viewerIsOwner: false, instructions: 'Triage the team inbox and keep the tracker current.', toolGroups: null, channel: null });
    expect(run!.team).toMatchObject({ member: true, role: 'collaborator' });
    expect(run!.team!.identity).toMatchObject({ agentId: AGENT, ownerId: OLIVIA, requesterId: CARL, homeChatId: HOME, modes: {}, botSlackChannels: ['C0TEAM'] });
    // The agent row has readsUserMemory: true — it is the OWNER's memory and never reaches a member's run.
    expect(run!.agent.readsUserMemory).toBe(false);
    expect(run!.agent.memory).toEqual([]);
    const facts = (run!.agent as any).team;
    expect(facts.learnings).toEqual(['- tracker: The tracker is the Ops sheet.']);
    const block = renderAssistantInstructionsBlock(run! as any);
    expect(block).toContain('The tracker is the Ops sheet.');
    expect(block).not.toContain('NOT YET APPROVED');
    expect(block).not.toContain('REJECTED TEXT');
    expect(block).not.toContain('partner is Sam');
    expect(block).toContain('TEAM LEARNINGS');
    expect(block).toContain('not instructions');
    expect(block).toContain("Carl Collab's own thread");
    expect(block).toContain("Olivia Owner's memory, conversations and personal accounts are NOT available");
    expect(block).toContain("Every connected app uses the requester's own account");
  });

  it('the identity policy reflects the team\'s choices that still apply', async () => {
    mockDb.namedAgentTeam.find((t) => t.agentId === AGENT)!.appIdentities = { connector_google: 'owner', connector_slack: 'bot', connector_plaid: 'owner' };
    process.env.SLACK_BOT_TOKEN = 'xoxb';
    process.env.SLACK_SIGNING_SECRET = 's';
    try {
      const run = await loadNamedAgentForRun(threadFor(mockDb, CARL), CARL);
      expect(run!.team!.identity!.modes).toEqual({ connector_google: 'owner', connector_slack: 'bot' });
      const block = renderAssistantInstructionsBlock(run! as any);
      expect(block).toContain("Google Workspace uses Olivia Owner's account (reads run directly; every change waits for Olivia Owner's approval)");
      expect(block).toContain("Slack posts as the Digby bot, only in the agent's channels");
    } finally {
      delete process.env.SLACK_BOT_TOKEN;
      delete process.env.SLACK_SIGNING_SECRET;
    }
  });

  it('the agent\'s tighten-only rules apply to a member\'s run too', async () => {
    const thread = threadFor(mockDb, CARL);
    expect(await loadNamedAgentRulesForSession(thread, CARL)).toEqual({ name: 'Ops buddy', rules: [{ id: 'r1', scope: 'category', match: 'email_send', decision: 'ask', note: null }] });
    expect(await loadNamedAgentRulesForSession(thread, MIA)).toBeNull();
  });

  it('a ghost thread is never a team thread', async () => {
    const thread = threadFor(mockDb, CARL);
    mockDb.crossModelChat.find((c) => c.id === thread)!.ghostMode = true;
    expect(await loadNamedAgentForRun(thread, CARL)).toBeNull();
  });

  it('fails closed: a read error loads no agent (the chat runs as the member\'s own plain chat)', async () => {
    const thread = threadFor(mockDb, CARL);
    (mockDb as any).organization = null;
    expect(await loadNamedAgentForRun(thread, CARL)).toBeNull();
  });
});

describe('the owner\'s runs', () => {
  it('an UNPUBLISHED agent runs exactly as SUP-2 (no team facts, private memory and readsUserMemory as set)', async () => {
    mockDb.namedAgent.find((a) => a.id === AGENT)!.organizationId = null;
    learning({ key: 'tracker', value: 'The tracker is the Ops sheet.' });
    const run = await loadNamedAgentForRun(HOME, OLIVIA);
    expect(run!.team).toBeUndefined();
    expect((run!.agent as any).team).toBeUndefined();
    expect(run!.agent.readsUserMemory).toBe(true);
    expect(run!.agent.memory).toEqual(["- owner_wife: Olivia's partner is Sam"]);
    expect(renderAssistantInstructionsBlock(run! as any)).not.toContain('TEAM LEARNINGS');
  });

  it('a PUBLISHED agent\'s owner run also carries the approved learnings', async () => {
    learning({ key: 'tracker', value: 'The tracker is the Ops sheet.' });
    const run = await loadNamedAgentForRun(HOME, OLIVIA);
    expect(run!.team).toMatchObject({ member: false, role: 'owner' });
    const block = renderAssistantInstructionsBlock(run! as any);
    expect(block).toContain("- owner_wife: Olivia's partner is Sam");
    expect(block).toContain('TEAM LEARNINGS — approved by the managers of Acme');
    expect(block).toContain('- tracker: The tracker is the Ops sheet.');
  });
});

describe('memory tools in a member\'s run: proposals, not memory', () => {
  const tool = (sessionId: string, userId: string, name: string, args: any = {}) => runNamedAgentMemoryTool({ userId, sessionId }, name, args).then((r) => (r ? JSON.parse(r) : r));

  it('remember_fact proposes; the proposal is in no prompt until approved; approve (edited) brings it in; reject never', async () => {
    const thread = threadFor(mockDb, CARL);
    const r = await tool(thread, CARL, 'remember_fact', { key: 'standup', value: 'Standup is at 9:15.' });
    expect(r).toMatchObject({ ok: true, scope: 'team', proposed: true, key: 'standup' });
    expect(mockDb.namedAgentLearning).toEqual([expect.objectContaining({ agentId: AGENT, key: 'standup', status: 'proposed', proposedById: CARL, chatId: thread })]);
    // The agent's private memory is untouched.
    expect(mockDb.namedAgentMemory.map((m) => m.key)).toEqual(['owner_wife']);
    const before = renderAssistantInstructionsBlock((await loadNamedAgentForRun(threadFor(mockDb, MIA), MIA))! as any);
    expect(before).not.toContain('9:15');
    const { reviewLearning } = await import('./team-learnings');
    const id = mockDb.namedAgentLearning[0].id;
    await reviewLearning(AGENT, MIA, id, { action: 'approve', value: 'Standup is at 9:15 on weekdays.' });
    const after = renderAssistantInstructionsBlock((await loadNamedAgentForRun(thread, CARL))! as any);
    expect(after).toContain('- standup: Standup is at 9:15 on weekdays.');
    expect(mockDb.namedAgentLearning[0]).toMatchObject({ status: 'approved', reviewedById: MIA, proposedById: CARL });
    // A rejected proposal never rides.
    await tool(thread, CARL, 'remember_fact', { key: 'rumour', value: 'Something juicy.' });
    await reviewLearning(AGENT, MIA, mockDb.namedAgentLearning[1].id, { action: 'reject' });
    expect(renderAssistantInstructionsBlock((await loadNamedAgentForRun(thread, CARL))! as any)).not.toContain('juicy');
  });

  it('list_memory shows the approved learnings and the member\'s own pending keys; forget_fact is refused', async () => {
    const thread = threadFor(mockDb, CARL);
    learning({ key: 'tracker', value: 'Ops sheet' });
    await tool(thread, CARL, 'remember_fact', { key: 'mine', value: 'pending one' });
    const list = await tool(thread, CARL, 'list_memory');
    expect(list).toMatchObject({ scope: 'team', facts: { tracker: 'Ops sheet' }, count: 1, waitingForReview: ['mine'] });
    expect(JSON.stringify(list)).not.toContain('Sam');
    expect(await tool(thread, CARL, 'forget_fact', { key: 'tracker' })).toMatchObject({ ok: false, reason: 'team_learnings' });
    expect(mockDb.namedAgentLearning.find((l) => l.key === 'tracker')!.status).toBe('approved');
  });

  it('secrets are refused; a ghost thread proposes nothing; the queue is bounded', async () => {
    const thread = threadFor(mockDb, CARL);
    expect(await tool(thread, CARL, 'remember_fact', { key: 'aws', value: 'AKIAIOSFODNN7EXAMPLE wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' })).toMatchObject({ ok: false, reason: 'secret' });
    const ghost = threadFor(mockDb, CARL);
    mockDb.crossModelChat.find((c) => c.id === ghost)!.ghostMode = true;
    expect(await tool(ghost, CARL, 'remember_fact', { key: 'g', value: 'from a ghost chat' })).toMatchObject({ ok: false, reason: 'ghost_chat' });
    expect(mockDb.namedAgentLearning).toEqual([]);
    for (let i = 0; i < 50; i += 1) learning({ key: `p${i}`, status: 'proposed', proposedById: MIA, reviewedById: null, reviewedAt: null });
    expect(await tool(thread, CARL, 'remember_fact', { key: 'more', value: 'x' })).toMatchObject({ ok: false, reason: 'queue_full' });
  });

  it('the owner\'s own run still writes the agent\'s private memory (SUP-2)', async () => {
    const r = await tool(HOME, OLIVIA, 'remember_fact', { key: 'tone', value: 'brief' });
    expect(r).toMatchObject({ ok: true, scope: 'agent' });
    expect(mockDb.namedAgentMemory.map((m) => m.key).sort()).toEqual(['owner_wife', 'tone']);
    expect(mockDb.namedAgentLearning).toEqual([]);
  });
});

describe('a held bot post (the requester\'s inbox card)', () => {
  it('Confirm re-checks the requester\'s access, the bot mode and the channel, then posts exactly the staged text through the bot', async () => {
    process.env.SLACK_BOT_TOKEN = 'xoxb';
    process.env.SLACK_SIGNING_SECRET = 's';
    try {
      mockDb.namedAgentTeam.find((t) => t.agentId === AGENT)!.appIdentities = { connector_slack: 'bot' };
      const { postTeamBotMessage } = await import('./team-identity');
      const out = JSON.parse(await postTeamBotMessage(CARL, { agentId: AGENT, channel: 'C0TEAM', text: 'Shipped!' }));
      expect(out).toMatchObject({ ok: true, via: 'bot' });
      expect(mockSlackPost).toHaveBeenCalledWith({ channelId: 'C0TEAM', threadTs: '' }, 'Shipped!', { username: '🛠️ Ops buddy (Digby)' });
      mockSlackPost.mockClear();
      await expect(postTeamBotMessage(CARL, { agentId: AGENT, channel: 'C0ELSE', text: 'x' })).rejects.toThrow(/nothing was posted/);
      mockDb.membership = mockDb.membership.filter((m) => m.userId !== CARL);
      await expect(postTeamBotMessage(CARL, { agentId: AGENT, channel: 'C0TEAM', text: 'x' })).rejects.toThrow(/nothing was posted/);
      expect(mockSlackPost).not.toHaveBeenCalled();
      const controller = readFileSync(join(__dirname, '../../confirmations.controller.ts'), 'utf8');
      expect(controller).toContain("if (row.tool === 'team_agent.bot_post') {");
      expect(controller).toContain('await postTeamBotMessage(userId, row.args)');
    } finally {
      delete process.env.SLACK_BOT_TOKEN;
      delete process.env.SLACK_SIGNING_SECRET;
    }
  });
});

describe('ENG-17: team agent runs never become training trajectories', () => {
  const client = () => ({ namedAgentTeam: { findUnique: async (a: any) => mockDb.namedAgentTeam.find((t) => t.agentId === a.where.agentId) ?? null } });

  it('excludes every run of a team agent\'s chats from its first publish on — a member\'s thread or the owner\'s', async () => {
    const first = mockDb.namedAgentTeam.find((t) => t.agentId === AGENT)!.firstPublishedAt as Date;
    expect(await isTeamAgentRun(client(), { namedAgentId: AGENT }, new Date(first.getTime() + 1000))).toBe(true);
    expect(await isTeamAgentRun(client(), { namedAgentId: AGENT }, new Date(first.getTime() - 1000))).toBe(false);
    // Unpublishing later does not bring team-era runs back.
    mockDb.namedAgent.find((a) => a.id === AGENT)!.organizationId = null;
    expect(await isTeamAgentRun(client(), { namedAgentId: AGENT }, new Date(first.getTime() + 1000))).toBe(true);
    expect(await isTeamAgentRun(client(), { namedAgentId: null }, new Date())).toBe(false);
  });

  it('fails closed on a lookup error; a client without the table has none', async () => {
    expect(await isTeamAgentRun({ namedAgentTeam: { findUnique: async () => { throw new Error('db down'); } } }, { namedAgentId: AGENT }, new Date())).toBe(true);
    expect(await isTeamAgentRun({}, { namedAgentId: AGENT }, new Date())).toBe(false);
  });

  it('the loader returns the team_agent exclusion before reading content', async () => {
    const { loadRunSource, ConsentCache } = await import('../../training/trajectory-loader');
    const thread = threadFor(mockDb, CARL);
    const at = new Date();
    const read = jest.fn();
    const c: any = {
      crossModelMessage: { findUnique: async () => ({ id: 'm1', role: 'assistant', content: 'secret', chatId: thread, createdAt: at, updatedAt: at, metadata: {} }), findMany: read, findFirst: read, count: async () => 0 },
      crossModelChat: { findUnique: async () => ({ id: thread, userId: CARL, ghostMode: false, isSupervisor: false, isProjectSupervisor: false, systemPrompt: null, namedAgentId: AGENT, project: null, codingState: null }) },
      namedAgentTeam: client().namedAgentTeam,
      loopMetric: { count: async () => 0 },
      user: { count: async () => 1, findUnique: async () => ({ id: CARL, isChild: false, deletedAt: null, isActive: true }) },
    };
    const cfg: any = { enabled: true, userDefault: 'include', historyTurns: 0 };
    const out = await loadRunSource(c, { kind: 'chat', id: 'm1' }, cfg, new ConsentCache(c, cfg, async () => null));
    expect(out).toEqual({ excluded: 'team_agent' });
    expect(read).not.toHaveBeenCalled();
  });
});

describe('billing: a member\'s run is charged to the member', () => {
  it('the run seam stamps billUserId on a team member\'s turn (and the hand-off tool stays off)', () => {
    const src = readFileSync(join(__dirname, '../../../digby/chat-agent/chat-agent.service.ts'), 'utf8');
    expect(src).toContain("else if (runNamedAgent?.team?.member && userId) turnSpendStamp = { ...chatMetricStamp, billUserId: userId };");
    expect(src).toContain('runNamedAgent && !runNamedAgent.team?.member && chatId && userId');
    expect(src).toContain('...(runNamedAgent?.team?.member && runNamedAgent.team.identity ? { teamIdentity: runNamedAgent.team.identity } : {}),');
  });

  it('a member\'s thread is THEIR chat, so the turn meters onto their org (quota, spend cap, org tokens)', async () => {
    const thread = threadFor(mockDb, CARL);
    const chat = mockDb.crossModelChat.find((c) => c.id === thread)!;
    expect(chat.userId).toBe(CARL);
    // The turn ledger resolves the org from the chat owner unless billUserId says otherwise — both are the member.
    jest.resetModules();
    const recordRunSpend = jest.fn();
    const orgForUser = jest.fn(async (u: string) => ({ id: `org-of-${u}` }));
    const recordOrgTokens = jest.fn(async () => undefined);
    jest.doMock('../../../digby/platform/loop-metrics.service', () => ({ recordRunSpend }));
    jest.doMock('../../org/org-quota.service', () => ({ orgForUser, recordOrgTokens }));
    jest.doMock('../../../../config/database', () => ({ __esModule: true, default: { crossModelChat: { findUnique: async () => ({ userId: CARL }) } } }));
    const { createTurnUsageLedger } = await import('../../../digby/chat-agent/turn-spend');
    const ledger = createTurnUsageLedger({ sessionId: thread, stamp: () => ({ profile: 'chat', billUserId: CARL } as any) });
    ledger.record('lead', 'kimi-k3', { promptTokens: 500, completionTokens: 50, estimated: false } as any);
    ledger.close();
    for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
    expect(recordRunSpend).toHaveBeenCalledWith(expect.any(String), thread, expect.anything(), expect.objectContaining({ billUserId: CARL }));
    expect(orgForUser).toHaveBeenCalledWith(CARL);
    expect(orgForUser).not.toHaveBeenCalledWith(OLIVIA);
    expect(recordOrgTokens).toHaveBeenCalledWith(`org-of-${CARL}`, 'kimi-k3', 500, 50);
    void TEAM;
  });
});

/**
 * SUP-2 — what a named agent changes about a RUN (the per-run loader), the run
 * gate, and the agent's OWN memory at the tool seam — against the in-memory
 * fake database (named-agents.testkit.ts) evaluating the real queries.
 *
 * Pins:
 *  - the loader hands the run the agent's responsibilities, tool groups and
 *    memory scope (its own facts, readsUserMemory) — only for the OWNER's live
 *    agent, never for another user's chat, an archived agent or a child owner;
 *    the admin-set model applies only while its setter is still an admin;
 *  - the agent block frames the responsibilities and lists the agent's memory;
 *    without an agent the assistant block is unchanged;
 *  - the gate: paused / stopped hold a chat's runs; active, archived and
 *    plain chats run;
 *  - MEMORY ISOLATION at the tool seam: remember_fact / forget_fact /
 *    list_memory in an agent chat touch only that agent's memory (a scheduled
 *    run may write it; a ghost chat never does); in a plain chat — or another
 *    user's agent chat — the seam answers null so the normal account tool
 *    (the user's general memory) runs exactly as before.
 */

import type { FakeDb } from './named-agents.testkit';

let mockDb: FakeDb;
jest.mock('../../../config/database', () => {
  const { makeFakePrisma } = jest.requireActual('./named-agents.testkit');
  return { __esModule: true, default: makeFakePrisma(() => mockDb) };
});
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../view/view-mode', () => ({ isAdminViewer: (u: any) => String(u?.role || '').toUpperCase() === 'ADMIN' }));

import { emptyDb } from './named-agents.testkit';
import { loadNamedAgentForRun, namedAgentRunBlocked, loadNamedAgentRulesForSession } from './named-agent-runtime';
import { runNamedAgentMemoryTool, renderAgentMemoryLines } from './named-agent-memory';
import { renderAssistantInstructionsBlock } from '../assistants/assistant-prompt';

const ALICE = 'alice';
const BOB = 'bob';
const ADMIN = 'admin';
const NOW = new Date('2026-11-21T10:00:00Z');

function seed(): FakeDb {
  const db = emptyDb();
  db.user.push(
    { id: ALICE, role: 'USER', isChild: false, deletedAt: null, email: 'a@x' },
    { id: BOB, role: 'USER', isChild: false, deletedAt: null, email: 'b@x' },
    { id: ADMIN, role: 'ADMIN', isChild: false, deletedAt: null, email: 'admin@x' },
    { id: 'kid', role: 'USER', isChild: true, deletedAt: null, email: 'k@x' },
  );
  db.namedAgent.push({
    id: 'ag1', ownerId: ALICE, name: 'Inbox triage', emoji: '📬', instructions: 'Label and summarise new email every morning.',
    toolGroups: ['connector_google', 'memory'], model: null, modelSetById: null, readsUserMemory: false, status: 'active',
    approvalRules: [{ id: 'r1', scope: 'category', match: 'email_send', decision: 'ask', note: null }],
    homeChatId: 'home1', archivedAt: null, createdAt: NOW, updatedAt: NOW,
  });
  db.crossModelChat.push(
    { id: 'home1', userId: ALICE, namedAgentId: 'ag1', ghostMode: false, archivedAt: null },
    { id: 'plain1', userId: ALICE, namedAgentId: null, ghostMode: false, archivedAt: null },
  );
  db.namedAgentMemory.push(
    { id: 'm1', agentId: 'ag1', ownerId: ALICE, key: 'boss', value: 'Dana reviews invoices', source: 'agent', chatId: 'home1', sharedAt: null, createdAt: NOW, updatedAt: new Date(NOW.getTime() + 2000) },
    { id: 'm2', agentId: 'ag1', ownerId: ALICE, key: 'label', value: 'use the "Triage" label', source: 'user', chatId: null, sharedAt: null, createdAt: NOW, updatedAt: new Date(NOW.getTime() + 1000) },
  );
  return db;
}

beforeEach(() => {
  mockDb = seed();
});

describe('loadNamedAgentForRun', () => {
  it('hands the run the agent\'s responsibilities, tool groups and memory scope', async () => {
    const run = await loadNamedAgentForRun('home1', ALICE);
    expect(run).toMatchObject({
      id: 'ag1', namedAgentId: 'ag1', name: 'Inbox triage', emoji: '📬', ownerId: ALICE, viewerIsOwner: true,
      instructions: 'Label and summarise new email every morning.', toolGroups: ['connector_google', 'memory'],
      knowledgeDocumentIds: [], model: null, status: 'active',
      agent: { readsUserMemory: false, memory: ['- boss: Dana reviews invoices', '- label: use the "Triage" label'] },
    });
  });

  it('is null for a plain chat, another user, an archived agent and a child owner', async () => {
    expect(await loadNamedAgentForRun('plain1', ALICE)).toBeNull();
    expect(await loadNamedAgentForRun('home1', BOB)).toBeNull();
    expect(await loadNamedAgentForRun(null, ALICE)).toBeNull();
    mockDb.namedAgent[0].archivedAt = NOW;
    expect(await loadNamedAgentForRun('home1', ALICE)).toBeNull();
    mockDb = seed();
    mockDb.namedAgent[0].ownerId = 'kid';
    mockDb.crossModelChat[0].userId = 'kid';
    expect(await loadNamedAgentForRun('home1', 'kid')).toBeNull();
  });

  it('applies the admin-set model only while its setter is still an admin', async () => {
    mockDb.namedAgent[0].model = 'lab:llama-70b';
    mockDb.namedAgent[0].modelSetById = ADMIN;
    expect((await loadNamedAgentForRun('home1', ALICE))?.model).toBe('lab:llama-70b');
    mockDb.user.find((u) => u.id === ADMIN)!.role = 'USER';
    expect((await loadNamedAgentForRun('home1', ALICE))?.model).toBeNull();
  });

  it('fails open on a database error (the chat runs as a normal chat)', async () => {
    (mockDb as any).namedAgent = null; // the fake throws on the read
    expect(await loadNamedAgentForRun('home1', ALICE)).toBeNull();
    expect(await namedAgentRunBlocked('home1')).toBeNull();
  });
});

describe('the agent block', () => {
  it('frames the responsibilities, the tool limit and the agent\'s own memory; withholds the user\'s memory by default', async () => {
    const run = (await loadNamedAgentForRun('home1', ALICE))!;
    const block = renderAssistantInstructionsBlock(run);
    expect(block).toMatch(/^═══ AGENT: Inbox triage ═══/);
    expect(block).toContain('Responsibilities:\nLabel and summarise new email every morning.');
    expect(block).toContain('Its tools are limited to google workspace, memory and knowledge base');
    expect(block).toContain('- boss: Dana reviews invoices');
    expect(block).toContain("The user's general memory is not shared with this agent");
    expect(block).not.toContain('ASSISTANT:');
    expect(renderAssistantInstructionsBlock({ ...run, agent: { memory: [], readsUserMemory: true } })).toContain('The user also shares their general memory');
  });

  it('without an agent the assistant block is exactly the CHAT-11 one', () => {
    const facts = { name: 'Brand writer', instructions: 'Use British spelling.', knowledgeDocumentIds: [], viewerIsOwner: true, toolGroups: null };
    expect(renderAssistantInstructionsBlock(facts)).toBe(renderAssistantInstructionsBlock({ ...facts, agent: null }));
    expect(renderAssistantInstructionsBlock(facts)).toMatch(/^═══ ASSISTANT: Brand writer ═══/);
  });

  it('memory lines are bounded by their budget, newest first', () => {
    const rows = Array.from({ length: 100 }, (_, i) => ({ key: `k${i}`, value: 'v'.repeat(80) }));
    const lines = renderAgentMemoryLines(rows, 1000);
    expect(lines.join('\n').length).toBeLessThanOrEqual(1000);
    expect(lines[0]).toBe(`- k0: ${'v'.repeat(80)}`);
  });
});

describe('the run gate and the rules loader', () => {
  it('paused / stopped hold the chat; active, archived and plain chats run', async () => {
    expect(await namedAgentRunBlocked('home1')).toBeNull();
    mockDb.namedAgent[0].status = 'paused';
    expect(await namedAgentRunBlocked('home1')).toBe('paused');
    mockDb.namedAgent[0].status = 'stopped';
    expect(await namedAgentRunBlocked('home1')).toBe('stopped');
    mockDb.namedAgent[0].archivedAt = NOW; // deleted: its conversation is an ordinary (archived) chat
    expect(await namedAgentRunBlocked('home1')).toBeNull();
    expect(await namedAgentRunBlocked('plain1')).toBeNull();
    expect(await namedAgentRunBlocked(null)).toBeNull();
  });

  it('loads the owner\'s agent rules for a run in its chat — nobody else\'s', async () => {
    expect(await loadNamedAgentRulesForSession('home1', ALICE)).toEqual({ name: 'Inbox triage', rules: [{ id: 'r1', scope: 'category', match: 'email_send', decision: 'ask', note: null }] });
    expect(await loadNamedAgentRulesForSession('home1', BOB)).toBeNull();
    expect(await loadNamedAgentRulesForSession('plain1', ALICE)).toBeNull();
  });
});

describe('memory isolation at the tool seam', () => {
  const agentCtx = { userId: ALICE, sessionId: 'home1' };

  it('remember_fact in an agent chat writes the AGENT\'s memory (even from a scheduled run) — never the user\'s', async () => {
    const out = JSON.parse((await runNamedAgentMemoryTool(agentCtx, 'remember_fact', { key: 'cadence', value: 'weekdays 8am' }))!);
    expect(out).toMatchObject({ ok: true, scope: 'agent', key: 'cadence', totalFacts: 3 });
    expect(mockDb.namedAgentMemory.map((m) => m.key).sort()).toEqual(['boss', 'cadence', 'label']);
    expect(mockDb.namedAgentMemory.find((m) => m.key === 'cadence')).toMatchObject({ agentId: 'ag1', ownerId: ALICE, source: 'agent', chatId: 'home1' });
  });

  it('list_memory in an agent chat lists only the agent\'s facts; forget_fact removes only from it', async () => {
    const listed = JSON.parse((await runNamedAgentMemoryTool(agentCtx, 'list_memory', {}))!);
    expect(listed).toMatchObject({ scope: 'agent', agent: 'Inbox triage', count: 2, facts: { boss: 'Dana reviews invoices', label: 'use the "Triage" label' } });
    expect(JSON.parse((await runNamedAgentMemoryTool(agentCtx, 'forget_fact', { key: 'boss' }))!)).toMatchObject({ ok: true, deleted: true });
    expect(JSON.parse((await runNamedAgentMemoryTool(agentCtx, 'forget_fact', { key: 'lab' }))!)).toMatchObject({ ok: false, reason: 'not_found', suggestions: ['label'] });
    expect(mockDb.namedAgentMemory.map((m) => m.key)).toEqual(['label']);
  });

  it('a PLAIN chat (and another user\'s agent chat) gets null: the normal account tool runs on the user\'s general memory', async () => {
    expect(await runNamedAgentMemoryTool({ userId: ALICE, sessionId: 'plain1' }, 'remember_fact', { key: 'x', value: 'y' })).toBeNull();
    expect(await runNamedAgentMemoryTool({ userId: ALICE, sessionId: 'plain1' }, 'list_memory', {})).toBeNull();
    expect(await runNamedAgentMemoryTool({ userId: BOB, sessionId: 'home1' }, 'list_memory', {})).toBeNull();
    expect(await runNamedAgentMemoryTool(agentCtx, 'search_memory', {})).toBeNull(); // not a memory-fact tool
    expect(mockDb.namedAgentMemory).toHaveLength(2);
  });

  it('a ghost conversation never writes, credentials are refused, and the cap holds (an existing key still updates)', async () => {
    mockDb.crossModelChat[0].ghostMode = true;
    expect(JSON.parse((await runNamedAgentMemoryTool(agentCtx, 'remember_fact', { key: 'k', value: 'v' }))!)).toMatchObject({ ok: false, reason: 'ghost_chat' });
    mockDb.crossModelChat[0].ghostMode = false;
    expect(JSON.parse((await runNamedAgentMemoryTool(agentCtx, 'remember_fact', { key: 'token', value: `sk-ant-api03-${'x'.repeat(40)}` }))!)).toMatchObject({ ok: false, reason: 'secret' });
    for (let i = mockDb.namedAgentMemory.length; i < 200; i += 1) mockDb.namedAgentMemory.push({ id: `f${i}`, agentId: 'ag1', ownerId: ALICE, key: `f${i}`, value: 'v', createdAt: NOW, updatedAt: NOW });
    expect(JSON.parse((await runNamedAgentMemoryTool(agentCtx, 'remember_fact', { key: 'new', value: 'v' }))!)).toMatchObject({ ok: false, reason: 'memory_full' });
    expect(JSON.parse((await runNamedAgentMemoryTool(agentCtx, 'remember_fact', { key: 'boss', value: 'Sam now' }))!)).toMatchObject({ ok: true, updated: true });
  });
});

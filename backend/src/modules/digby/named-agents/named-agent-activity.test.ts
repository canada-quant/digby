/**
 * SUP-2 — the ONE activity view across a user's agents: its COMPOSITION from
 * the records the platform already keeps (messages, receipts, pending
 * confirmations, owner questions, the activities audit) and its PAGINATION,
 * against the in-memory fake database evaluating the real queries.
 *
 * Pins:
 *  - every source lands with the right kind / title / status, and only the
 *    caller's agents' chats are read (a plain chat, another user's agent, an
 *    archived agent never appear); the per-agent filter narrows it;
 *  - runs: a hand-off vs a scheduled run (the pre-preamble prompt as its
 *    detail), the output, a stopped run, and "no reply recorded";
 *  - approvals: waiting (with the inbox id), approved, declined, expired;
 *  - lifecycle rows from the audit (a hand-off's audit row is not repeated);
 *  - pagination: pages chain on the cursor with no gap and no duplicate,
 *    the last page has no cursor, equal timestamps break on the key, and a
 *    malformed cursor reads from the top.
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
jest.mock('../view/view-mode', () => ({ isAdminViewer: () => false }));

import { emptyDb } from './named-agents.testkit';
import { buildActivityPage, decodeActivityCursor, encodeActivityCursor, NO_REPLY_AFTER_MS, actionPhrase, type ActivityItem } from './named-agent-activity';
import { feedScope } from './named-agents.service';

const ALICE = 'a11ce000-0000-4000-8000-000000000001';
const BOB = 'b0b00000-0000-4000-8000-000000000002';
const T = (min: number) => new Date(Date.UTC(2026, 10, 21, 9, min));
const NOW = T(600);

function seed(): FakeDb {
  const db = emptyDb();
  db.user.push(
    { id: ALICE, role: 'USER', isChild: false, isActive: true, deletedAt: null },
    { id: BOB, role: 'USER', isChild: false, isActive: true, deletedAt: null },
  );
  db.namedAgent.push(
    { id: 'agA', ownerId: ALICE, name: 'Inbox triage', emoji: '📬', color: 'teal', archivedAt: null, homeChatId: 'chatA' },
    { id: 'agB', ownerId: ALICE, name: 'Reporter', emoji: '📊', color: 'blue', archivedAt: null, homeChatId: 'chatB' },
    { id: 'agOld', ownerId: ALICE, name: 'Old', emoji: null, color: null, archivedAt: T(1), homeChatId: 'chatOld' },
    { id: 'agBob', ownerId: BOB, name: 'Bob agent', emoji: null, color: null, archivedAt: null, homeChatId: 'chatBob' },
  );
  db.crossModelChat.push(
    { id: 'chatA', userId: ALICE, namedAgentId: 'agA' },
    { id: 'chatB', userId: ALICE, namedAgentId: 'agB' },
    { id: 'chatOld', userId: ALICE, namedAgentId: 'agOld' },
    { id: 'chatPlain', userId: ALICE, namedAgentId: null },
    { id: 'chatBob', userId: BOB, namedAgentId: 'agBob' },
  );
  const msg = (id: string, chatId: string, role: string, min: number, content: string, metadata: any = null) =>
    db.crossModelMessage.push({ id, chatId, role, content, metadata, createdAt: T(min) });
  // Agent A: a hand-off answered, a scheduled run answered, a stopped run, then a run with no reply (followed by another hand-off).
  msg('m01', 'chatA', 'user', 10, 'Summarise yesterday\'s invoices', { origin: 'user' });
  msg('m02', 'chatA', 'assistant', 11, 'Three invoices came in: Acme, Globex and Initech. [FOLLOWUPS]a|b[/FOLLOWUPS]');
  msg('m03', 'chatA', 'user', 20, '[MACHINE WAKE preamble …] Triage the inbox', { origin: 'schedule', machineMessage: 'Triage the inbox' });
  msg('m04', 'chatA', 'assistant', 21, 'Labelled 12 emails.');
  msg('m05', 'chatA', 'user', 30, 'Draft a reply to Dana', { origin: 'user' });
  msg('m06', 'chatA', 'assistant', 31, 'Partial draft (Stopped.)');
  msg('m07', 'chatA', 'user', 40, 'This one never answered', { origin: 'user' });
  msg('m08', 'chatA', 'user', 41, 'Newest task', { origin: 'user' });
  // Agent B: one hand-off answered. Plain chat + Bob + archived agent: must never appear.
  msg('m09', 'chatB', 'user', 15, 'Weekly report please', { origin: 'user' });
  msg('m10', 'chatB', 'assistant', 16, 'Report attached.');
  msg('m11', 'chatPlain', 'user', 17, 'plain chat secret question');
  msg('m12', 'chatBob', 'user', 18, 'bob task');
  msg('m13', 'chatOld', 'user', 19, 'archived agent task');
  db.runToolReceipt.push(
    { id: 'r1', chatId: 'chatA', tool: 'gmail_create_draft', ok: true, createdAt: T(22) },
    { id: 'r2', chatId: 'chatB', tool: 'slack_post_message', ok: false, createdAt: T(23) },
    { id: 'r3', chatId: 'chatPlain', tool: 'x_post', ok: true, createdAt: T(24) },
  );
  const future = new Date(NOW.getTime() + 86_400_000);
  db.pendingConfirmation.push(
    { id: 'cf_wait', chatId: 'chatA', userId: ALICE, tool: 'gmail_send_email', summary: 'Send email to dana@acme.com — "Re: invoices"', status: 'pending', triggeredBy: 'rule', createdAt: T(32), expiresAt: future },
    { id: 'cf_old', chatId: 'chatA', userId: ALICE, tool: 'x_post', summary: 'Post on X', status: 'pending', createdAt: T(5), expiresAt: T(6) },
    { id: 'cf_ok', chatId: 'chatB', userId: ALICE, tool: 'calendar_create_event', summary: 'Create event', status: 'consumed', createdAt: T(25), expiresAt: future },
    { id: 'cf_no', chatId: 'chatB', userId: ALICE, tool: 'slack_post_message', summary: 'Post to #general', status: 'cancelled', createdAt: T(26), expiresAt: future },
    { id: 'cf_plain', chatId: 'chatPlain', userId: ALICE, tool: 'x_post', summary: 'plain', status: 'pending', createdAt: T(27), expiresAt: future },
  );
  db.ownerQuestion.push({ id: 'oq_1', chatId: 'chatB', userId: ALICE, question: 'Which Slack channel should reports go to?', status: 'open', createdAt: T(27) });
  db.activity.push(
    { id: 'act1', userId: ALICE, action: 'agent.created', resource: 'named_agents', metadata: { agentId: 'agA' }, createdAt: T(2) },
    { id: 'act2', userId: ALICE, action: 'agent.handoff', resource: 'named_agents', metadata: { agentId: 'agA', chatId: 'chatA' }, createdAt: T(10) },
    { id: 'act3', userId: ALICE, action: 'agent.stopped', resource: 'named_agents', metadata: { agentId: 'agA', runsCancelled: 1, queuedDropped: 2 }, createdAt: T(31) },
    { id: 'act4', userId: ALICE, action: 'agent.paused', resource: 'named_agents', metadata: { agentId: 'agOld' }, createdAt: T(3) },
    { id: 'act5', userId: ALICE, action: 'chat.message', resource: 'platform', metadata: { agentId: 'agA' }, createdAt: T(4) },
    { id: 'act6', userId: BOB, action: 'agent.created', resource: 'named_agents', metadata: { agentId: 'agBob' }, createdAt: T(4) },
  );
  return db;
}

beforeEach(() => {
  mockDb = seed();
});

const page = async (opts: { agentId?: string; limit?: number; before?: string | null; busy?: string[] } = {}) => {
  const scope = await feedScope({ id: ALICE }, opts.agentId ?? null);
  return buildActivityPage(scope, { limit: opts.limit ?? 100, before: opts.before ?? null, now: NOW, busyChatIds: new Set(opts.busy ?? []) });
};
const byId = (items: ActivityItem[]) => new Map(items.map((i) => [i.id, i]));

describe('composition', () => {
  it('reads only the caller\'s live agents\' chats, newest first', async () => {
    const { items, nextCursor, agents } = await page();
    expect(nextCursor).toBeNull();
    expect(agents.map((a) => a.id).sort()).toEqual(['agA', 'agB']);
    const text = JSON.stringify(items);
    for (const leak of ['plain chat secret', 'bob task', 'archived agent task', 'cf_plain', 'rcpt:r3', 'act4', 'act5', 'act6']) expect(text).not.toContain(leak);
    const times = items.map((i) => i.at);
    expect([...times].sort().reverse()).toEqual(times);
    expect(items[0]).toMatchObject({ id: 'msg:m08', agent: { id: 'agA', name: 'Inbox triage', emoji: '📬', color: 'teal' } });
  });

  it('runs: hand-off, scheduled run (its own prompt), output, stopped, and no reply recorded', async () => {
    const m = byId((await page()).items);
    expect(m.get('msg:m01')).toMatchObject({ kind: 'handoff', title: 'Task handed off', origin: 'user', detail: 'Summarise yesterday\'s invoices', chatId: 'chatA' });
    expect(m.get('msg:m01')!.status).toBeUndefined();
    expect(m.get('msg:m02')).toMatchObject({ kind: 'output', title: 'Finished', status: 'ok', detail: 'Three invoices came in: Acme, Globex and Initech.' });
    expect(m.get('msg:m03')).toMatchObject({ kind: 'run_started', title: 'Scheduled run started', origin: 'schedule', detail: 'Triage the inbox' });
    expect(m.get('msg:m06')).toMatchObject({ kind: 'stopped', title: 'Run stopped', detail: 'Partial draft' });
    expect(m.get('msg:m07')).toMatchObject({ kind: 'handoff', status: 'error' }); // the next row was another task
    expect(m.get('msg:m08')).toMatchObject({ kind: 'handoff', status: 'error' }); // newest, unanswered for > 30 min, nothing running
  });

  it('a newest unanswered run is NOT flagged while it is still running (or younger than the window)', async () => {
    expect(byId((await page({ busy: ['chatA'] })).items).get('msg:m08')!.status).toBeUndefined();
    const scope = await feedScope({ id: ALICE });
    const young = await buildActivityPage(scope, { now: new Date(T(41).getTime() + NO_REPLY_AFTER_MS - 1000) });
    expect(byId(young.items).get('msg:m08')!.status).toBeUndefined();
  });

  it('actions, approvals (deep-linkable), questions and lifecycle rows', async () => {
    const m = byId((await page()).items);
    expect(m.get('rcpt:r1')).toMatchObject({ kind: 'action', title: 'Drafted an email', status: 'ok', tool: 'gmail_create_draft' });
    expect(m.get('rcpt:r2')).toMatchObject({ kind: 'action', title: 'Failed: posted to Slack', status: 'failed' });
    expect(m.get('conf:cf_wait')).toMatchObject({ kind: 'approval', title: 'Approval waiting', status: 'waiting', approvalId: 'cf_wait', chatId: 'chatA', detail: 'Send email to dana@acme.com — "Re: invoices"' });
    expect(m.get('conf:cf_old')).toMatchObject({ status: 'expired', title: 'Approval expired' });
    expect(m.get('conf:cf_ok')).toMatchObject({ status: 'approved' });
    expect(m.get('conf:cf_no')).toMatchObject({ status: 'declined' });
    expect(m.get('oq:oq_1')).toMatchObject({ kind: 'question', status: 'waiting', title: 'Question waiting for you' });
    expect(m.get('act:act1')).toMatchObject({ kind: 'lifecycle', title: 'Agent created', chatId: null });
    expect(m.get('act:act3')).toMatchObject({ kind: 'lifecycle', title: 'Stopped', detail: 'Cancelled the run in progress; dropped 2 waiting tasks.' });
    expect(m.has('act:act2')).toBe(false); // the hand-off shows as its message row
  });

  it('filters to one agent', async () => {
    const { items, agents } = await page({ agentId: 'agB' });
    expect(agents.map((a) => a.id)).toEqual(['agB']);
    expect(new Set(items.map((i) => i.agent.id))).toEqual(new Set(['agB']));
    expect(items.map((i) => i.id).sort()).toEqual(['conf:cf_no', 'conf:cf_ok', 'msg:m09', 'msg:m10', 'oq:oq_1', 'rcpt:r2'].sort());
  });

  it('another user\'s agent (or an archived one) is a 404 through the filter', async () => {
    await expect(feedScope({ id: ALICE }, 'agBob')).rejects.toMatchObject({ statusCode: 404 });
    await expect(feedScope({ id: ALICE }, 'agOld')).rejects.toMatchObject({ statusCode: 404 });
  });

  it('an empty account has an empty feed', async () => {
    mockDb.namedAgent = mockDb.namedAgent.filter((a) => a.ownerId !== ALICE);
    expect(await page()).toEqual({ items: [], nextCursor: null, agents: [] });
  });
});

describe('pagination', () => {
  it('pages chain on the cursor: no gap, no duplicate, the last page has no cursor', async () => {
    const all = (await page()).items.map((i) => i.id);
    expect(all.length).toBeGreaterThan(15);
    const seen: string[] = [];
    let before: string | null = null;
    for (let guard = 0; guard < 20; guard += 1) {
      const p = await page({ limit: 4, before });
      seen.push(...p.items.map((i) => i.id));
      expect(p.items.length).toBeLessThanOrEqual(4);
      if (!p.nextCursor) break;
      before = p.nextCursor;
    }
    expect(seen).toEqual(all);
  });

  it('rows sharing one timestamp break on the key across a page boundary', async () => {
    for (let i = 0; i < 5; i += 1) mockDb.runToolReceipt.push({ id: `same${i}`, chatId: 'chatB', tool: 'x_post', ok: true, createdAt: T(500) });
    const all = (await page()).items.map((i) => i.id);
    const p1 = await page({ limit: 3 });
    const p2 = await page({ limit: 3, before: p1.nextCursor });
    expect([...p1.items, ...p2.items].map((i) => i.id)).toEqual(all.slice(0, 6));
    expect(p1.items.map((i) => i.id)).toEqual(['rcpt:same4', 'rcpt:same3', 'rcpt:same2']);
  });

  it('the cursor round-trips; a malformed one reads from the top; the page size is clamped', async () => {
    const c = encodeActivityCursor({ t: T(30).toISOString(), k: 'msg:m05' });
    expect(decodeActivityCursor(c)).toEqual({ t: T(30).toISOString(), k: 'msg:m05' });
    expect(decodeActivityCursor('not-base64-json')).toBeNull();
    expect(decodeActivityCursor(encodeActivityCursor({ t: 'yesterday', k: 'x' }))).toBeNull();
    expect((await page({ before: 'garbage' })).items[0].id).toBe('msg:m08');
    expect((await page({ limit: 1000 })).items.length).toBeLessThanOrEqual(100);
  });
});

describe('phrases', () => {
  it('names actions in plain English', () => {
    expect(actionPhrase('gmail_send_email')).toBe('Sent an email');
    expect(actionPhrase('docs_append_text')).toBe('Edited a Google Doc');
    expect(actionPhrase('mcp_jira_create_issue')).toBe('Used one of your MCP servers');
    expect(actionPhrase('mystery_tool')).toBe('Ran mystery tool');
  });
});

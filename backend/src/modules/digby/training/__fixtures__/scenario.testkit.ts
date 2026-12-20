/**
 * ENG-17 — an instance in a box for the loader / export / route tests: the
 * people (an adult owner, a second adult, a Digby Kids account, someone who
 * opted out, a deleted account), their chats (coding, plain, ghost, one with
 * an earlier ghost period, one a project member wrote into) and the rows the
 * loader reads. Built from the builder fixtures so both suites see the same runs.
 */

import { at, chatRun, codingRunWithEvents, computerRun, OWNER, CODING_CHAT, PLAIN_CHAT } from './runs';
import { fakePrisma, type FakeTables } from './fake-prisma.testkit';

export const SECOND = 'bbbbbbbb-1111-4111-8111-000000000002';
export const KID = 'kkkkkkkk-1111-4111-8111-000000000003';
export const OPTED_OUT = 'oooooooo-1111-4111-8111-000000000004';
export const DELETED = 'eeeeeeee-1111-4111-8111-000000000005';

export const GHOST_CHAT = 'gggggggg-0000-4000-8000-000000000001';
export const KID_CHAT = 'kkkkkkkk-0000-4000-8000-000000000001';
export const OUT_CHAT = 'oooooooo-0000-4000-8000-000000000001';
export const DELETED_CHAT = 'eeeeeeee-0000-4000-8000-000000000001';
export const MARKER_CHAT = 'mmmmmmmm-0000-4000-8000-000000000001';
export const SHARED_CHAT = 'ssssssss-0000-4000-8000-000000000001';
export const COMPUTER_CHAT = 'cpcpcpcp-0000-4000-8000-000000000001';

const answer = (id: string, chatId: string, s: number, text = 'An answer.') => ({
  id, chatId, role: 'assistant', content: text, createdAt: new Date(at(s)), updatedAt: new Date(at(s + 5)),
  metadata: { engine: 'agent', models: { digby: { modelUsed: 'deepseek-flash' } } },
  parts: [{ type: 'text', text }],
});
const ask = (id: string, chatId: string, s: number, text = 'A question.', authorId?: string) => ({
  id, chatId, role: 'user', content: text, createdAt: new Date(at(s)), updatedAt: null, metadata: authorId ? { authorId } : null, parts: null,
});

export interface ScenarioOptions {
  secret: string;
  /** Per-person stored choices (context store rows). */
  choices?: Record<string, 'in' | 'out'>;
  /** Drop the second adult (a single-user instance). */
  singleUser?: boolean;
}

export function scenario(opts: ScenarioOptions) {
  const coding = codingRunWithEvents({ secret: opts.secret, email: 'someone@example.org' });
  const chat = chatRun({ secret: opts.secret, email: 'someone@example.org', phone: '+1 415 555 0134' });
  const computer = computerRun();
  const db: FakeTables = {
    users: [
      { id: OWNER, isChild: false, deletedAt: null, isActive: true },
      ...(opts.singleUser ? [] : [{ id: SECOND, isChild: false, deletedAt: null, isActive: true }]),
      { id: KID, isChild: true, deletedAt: null, isActive: true },
      { id: OPTED_OUT, isChild: false, deletedAt: null, isActive: !opts.singleUser },
      { id: DELETED, isChild: false, deletedAt: new Date(at(-1000)), isActive: false },
    ],
    chats: [
      { id: CODING_CHAT, userId: OWNER, ghostMode: false, isSupervisor: false, isProjectSupervisor: false, systemPrompt: 'Always run the tests.', project: null, codingState: { model: 'glm-5.3' } },
      { id: PLAIN_CHAT, userId: OWNER, ghostMode: false, isSupervisor: false, isProjectSupervisor: false, systemPrompt: null, project: { systemPrompt: 'Be brief.' }, codingState: null },
      { id: COMPUTER_CHAT, userId: OWNER, ghostMode: false, isSupervisor: true, isProjectSupervisor: false, systemPrompt: null, project: null, codingState: null },
      { id: GHOST_CHAT, userId: OWNER, ghostMode: true, isSupervisor: false, isProjectSupervisor: false, systemPrompt: null, project: null, codingState: null },
      { id: KID_CHAT, userId: KID, ghostMode: false, isSupervisor: false, isProjectSupervisor: false, systemPrompt: null, project: null, codingState: null },
      { id: OUT_CHAT, userId: OPTED_OUT, ghostMode: false, isSupervisor: false, isProjectSupervisor: false, systemPrompt: null, project: null, codingState: null },
      { id: DELETED_CHAT, userId: DELETED, ghostMode: false, isSupervisor: false, isProjectSupervisor: false, systemPrompt: null, project: null, codingState: null },
      { id: MARKER_CHAT, userId: OWNER, ghostMode: false, isSupervisor: false, isProjectSupervisor: false, systemPrompt: null, project: null, codingState: null },
      { id: SHARED_CHAT, userId: OWNER, ghostMode: false, isSupervisor: false, isProjectSupervisor: false, systemPrompt: null, project: null, codingState: null },
    ],
    messages: [
      // the coding run's rows
      ...coding.messages.map((m) => ({ ...m, chatId: CODING_CHAT, createdAt: new Date(m.createdAt), updatedAt: m.updatedAt ? new Date(m.updatedAt) : null, metadata: m.metadata ?? null, parts: m.parts ?? null })),
      // the plain chat turn (fixture) + its earlier context
      ...(chat.history ?? []).map((m) => ({ ...m, chatId: PLAIN_CHAT, createdAt: new Date(m.createdAt), updatedAt: null, metadata: null, parts: null })),
      ...chat.messages.map((m) => ({ ...m, chatId: PLAIN_CHAT, createdAt: new Date(m.createdAt), updatedAt: m.updatedAt ? new Date(m.updatedAt) : null, metadata: m.metadata ?? null, parts: m.parts ?? null })),
      // the supervisor chat driving the computer agent
      ...computer.messages.map((m) => ({ ...m, chatId: COMPUTER_CHAT, createdAt: new Date(m.createdAt), updatedAt: m.updatedAt ? new Date(m.updatedAt) : null, metadata: m.metadata ?? null, parts: m.parts ?? null })),
      // excluded people / chats
      ask('g-u', GHOST_CHAT, 5000, 'a private question'), answer('g-a', GHOST_CHAT, 5001, 'a private answer'),
      ask('k-u', KID_CHAT, 5100), answer('k-a', KID_CHAT, 5101),
      ask('o-u', OUT_CHAT, 5200), answer('o-a', OUT_CHAT, 5201),
      ask('d-u', DELETED_CHAT, 5300), answer('d-a', DELETED_CHAT, 5301),
      ask('m-u', MARKER_CHAT, 5400), answer('m-a', MARKER_CHAT, 5401),
      ask('s-u', SHARED_CHAT, 5500, 'Owner asks', OWNER), ask('s-u2', SHARED_CHAT, 5501, 'Member adds', OPTED_OUT), answer('s-a', SHARED_CHAT, 5502),
      // a harness note (never a run)
      { id: 'note-1', chatId: PLAIN_CHAT, role: 'assistant', content: 'ack', createdAt: new Date(at(5600)), updatedAt: null, metadata: { kind: 'report_up_ack' }, parts: null },
    ],
    agentRuns: [{
      id: coding.runId, sessionId: CODING_CHAT, status: 'completed', error: null, attempts: 1,
      input: { message: 'Fix the failing test.', userId: OWNER, userTurnAt: at(0), origin: 'user' },
      checkpoint: coding.checkpoint, createdAt: new Date(at(0)), startedAt: new Date(at(0)), finishedAt: new Date(at(100)), updatedAt: new Date(at(100)),
    }, {
      id: 'run-still-going', sessionId: CODING_CHAT, status: 'running', error: null, attempts: 1, input: {}, checkpoint: null,
      createdAt: new Date(at(200)), startedAt: new Date(at(200)), finishedAt: null, updatedAt: new Date(at(200)),
    }],
    agentEvents: (coding.events ?? []).map((e) => ({ ...e, runId: coding.runId, createdAt: new Date(e.createdAt) })),
    loopMetrics: [
      ...(coding.metrics ?? []).map((m, i) => ({ id: `lm-c${i}`, sessionId: CODING_CHAT, value: null, unit: null, ...m, createdAt: new Date(m.createdAt), runId: m.runId ?? null })),
      ...(chat.metrics ?? []).map((m, i) => ({ id: `lm-p${i}`, sessionId: PLAIN_CHAT, value: null, unit: null, runId: null, ...m, createdAt: new Date(m.createdAt) })),
      { id: 'lm-ghost', kind: 'turn_plan_hygiene', sessionId: MARKER_CHAT, runId: null, value: null, unit: null, meta: { event: 'ghost_skip' }, createdAt: new Date(at(4000)) },
    ],
    receipts: (coding.receipts ?? []).map((r) => ({ ...r, runId: coding.runId, chatId: CODING_CHAT, createdAt: new Date(r.createdAt) })),
    feedback: [...(coding.feedback ?? []), ...(chat.feedback ?? [])].map((f) => ({ ...f, createdAt: new Date(f.createdAt) })),
    confirmations: (chat.confirmations ?? []).map((c) => ({ ...c, chatId: PLAIN_CHAT, createdAt: new Date(c.createdAt), resolvedAt: c.resolvedAt ? new Date(c.resolvedAt) : null })),
    store: Object.entries({ [OPTED_OUT]: 'out' as const, ...(opts.choices ?? {}) }).map(([userId, choice]) => ({ namespacePath: `user:${userId}:training-data`, key: 'state', value: { choice } })),
  };
  const fake = fakePrisma(db);
  const choiceOf = async (userId: string) => {
    const row = db.store.find((r) => r.namespacePath === `user:${userId}:training-data` && r.key === 'state');
    const c = row?.value?.choice;
    return c === 'in' || c === 'out' ? c : null;
  };
  return { db, ...fake, choiceOf };
}

export const WINDOW = { since: new Date(at(-60)), until: new Date(at(10_000)) };

/**
 * 2026-11-24 — RESEARCH IN ITS OWN SLOT (research-child.ts).
 *  - the child chat: same owner + folder, nested for display only, title pinned, seeded with the parent's tail +
 *    the question + the quick take, the running card on its anchor row, the link recorded; refused for a chat that
 *    is not the user's / a supervisor / a ghost chat; ANY failure ⇒ null and nothing half-made left behind;
 *  - the mirror: free for every other card; a running state refreshes the parent's card; a finished run copies the
 *    findings ONCE into the parent as its result message, flips the parent's card to done with "Open result" and
 *    archives the child; a failed run posts the honest line; a stopped run shows as stopped and is not archived.
 */

jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

const store = new Map<string, any>();
const mockPrisma: any = {
  crossModelChat: { findUnique: jest.fn(), create: jest.fn(), update: jest.fn(async () => ({})), delete: jest.fn(async () => ({})) },
  crossModelMessage: { findMany: jest.fn(async (): Promise<any[]> => []), createMany: jest.fn(async () => ({ count: 0 })), findFirst: jest.fn(), create: jest.fn() },
  contextStoreEntry: {
    findUnique: jest.fn(async ({ where }: any) => {
      const k = `${where.namespacePath_key.namespacePath}/${where.namespacePath_key.key}`;
      return store.has(k) ? { value: store.get(k), expiresAt: null } : null;
    }),
    upsert: jest.fn(async ({ where, create }: any) => { store.set(`${where.namespacePath_key.namespacePath}/${where.namespacePath_key.key}`, create.value); return {}; }),
    create: jest.fn(async ({ data }: any) => {
      const k = `${data.namespacePath}/${data.key}`;
      if (store.has(k)) { const e: any = new Error('unique'); e.code = 'P2002'; throw e; }
      store.set(k, data.value);
      return {};
    }),
    deleteMany: jest.fn(async ({ where }: any) => ({ count: store.delete(`${where.namespacePath}/${where.key}`) ? 1 : 0 })),
    findMany: jest.fn(async ({ where }: any) => [...store.entries()]
      .filter(([k]) => k.startsWith(`${where.namespacePath}/`))
      .map(([k, value]) => ({ key: k.slice(where.namespacePath.length + 1), value, createdAt: null, updatedAt: null, expiresAt: null }))),
  },
};
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));

const mockPersistTaskCard: jest.Mock = jest.fn(async (..._a: any[]) => 'row-x');
const mockEmitTaskEvent: jest.Mock = jest.fn();
jest.mock('./task-events', () => ({
  __esModule: true,
  ...jest.requireActual('./task-events'),
  persistTaskCard: (...a: any[]) => mockPersistTaskCard(...a),
  emitTaskEvent: (...a: any[]) => mockEmitTaskEvent(...a),
}));
const mockPublish: jest.Mock = jest.fn();
jest.mock('../platform/chat-events', () => ({ __esModule: true, publishChatListEvent: (...a: any[]) => mockPublish(...a) }));
jest.mock('../platform/delegation-tasks', () => ({ __esModule: true, noteTaskCardLifecycle: jest.fn() }));

import {
  createResearchChild, discardResearchChild, isResearchChildTaskId, mirrorResearchChildCard, newResearchChildTaskId,
  readResearchChildLink, researchChildChatDisabled, researchChildSeedRows, researchChildTitle,
  RESEARCH_CHILD_SEED_ROWS, RESEARCH_CHILD_SEED_ROW_CHARS, RESEARCH_CHILD_STORE_KIND, RESEARCH_QUICK_TAKE_KIND, RESEARCH_STOPPED_NOTE,
  RESEARCH_OPEN_NAMESPACE, closeOpenResearch, listOpenResearch, registerOpenResearch, updateOpenResearch,
} from './research-child';
import { buildTaskEvent, RESEARCH_CHILD_TASK_ID_PREFIX } from './task-events';
import { RESEARCH_DONE_NOTE, RESEARCH_FAILED_LINE, RESEARCH_RUNNING_NOTE, RESEARCH_TASK_TITLE } from './turn-continuation';
import { RESEARCH_CHILD_STORE_KIND as STORE_KIND_IN_STORE, CHAT_SCOPED_STORE_KINDS } from '../../crossmodel/memory/context-store';

const PARENT = 'c0ffee12-1111-4111-8111-00000000000a';
const CHILD = 'c0ffee12-1111-4111-8111-00000000000b';
const PARENT_ROW = 'row-quick-take';
const QUESTION = 'do a deep research report on how the three venues compare for accessibility, with sources';
const TAKE = 'Short version: the Harbour Room is step-free throughout.';
const TASK = 'rc-11111111-2222-4333-8444-555555555555';
const flush = () => new Promise((r) => setTimeout(r, 10));

beforeEach(() => {
  store.clear();
  delete process.env.RESEARCH_CHILD_CHAT_DISABLED;
  for (const m of [mockPersistTaskCard, mockEmitTaskEvent, mockPublish, mockPrisma.contextStoreEntry.findUnique, mockPrisma.contextStoreEntry.upsert, mockPrisma.contextStoreEntry.create, mockPrisma.contextStoreEntry.deleteMany, mockPrisma.contextStoreEntry.findMany]) m.mockClear();
  mockPrisma.crossModelChat.findUnique.mockReset().mockResolvedValue({ userId: 'u1', projectId: 'proj-1', assistantId: null, isSupervisor: false, isProjectSupervisor: false, ghostMode: false });
  mockPrisma.crossModelChat.create.mockReset().mockResolvedValue({ id: CHILD });
  mockPrisma.crossModelChat.update.mockClear();
  mockPrisma.crossModelChat.delete.mockClear();
  mockPrisma.crossModelMessage.findMany.mockReset().mockResolvedValue([]);
  mockPrisma.crossModelMessage.createMany.mockReset().mockResolvedValue({ count: 0 });
  mockPrisma.crossModelMessage.findFirst.mockReset().mockResolvedValue(null);
  mockPrisma.crossModelMessage.create.mockReset().mockImplementation(async (a: any) => ({ id: 'parent-result-row', ...a.data }));
});

describe('pure pieces', () => {
  it('the kill switch, the task-id prefix and the title', () => {
    expect(researchChildChatDisabled({})).toBe(false);
    expect(researchChildChatDisabled({ RESEARCH_CHILD_CHAT_DISABLED: '1' })).toBe(true);
    expect(researchChildChatDisabled({ RESEARCH_CHILD_CHAT_DISABLED: '0' })).toBe(false);
    const id = newResearchChildTaskId();
    expect(id).toMatch(/^rc-[0-9a-f-]{36}$/);
    expect(isResearchChildTaskId(id)).toBe(true);
    expect(isResearchChildTaskId('7f3b…')).toBe(false);
    expect(isResearchChildTaskId(undefined)).toBe(false);
    expect(RESEARCH_CHILD_TASK_ID_PREFIX).toBe('rc-'); // task-events.ts duplicates the literal (that module is imported by this one)
    expect(STORE_KIND_IN_STORE).toBe(RESEARCH_CHILD_STORE_KIND); // and so does the store boundary
    expect(CHAT_SCOPED_STORE_KINDS).toContain(RESEARCH_CHILD_STORE_KIND); // the link dies with the child chat
    expect(researchChildTitle('  how do\nthe venues compare? ')).toBe('Research · how do the venues compare?');
    expect(researchChildTitle('x'.repeat(200))).toBe(`Research · ${'x'.repeat(57)}…`);
    expect(researchChildTitle('')).toBe('Research');
  });

  it('the seed rows: the parent\'s tail in order, machine traffic and empty rows dropped, the question not repeated, each row clipped', () => {
    const rows = researchChildSeedRows([
      { role: 'user', content: 'we are planning an offsite' },
      { role: 'assistant', content: 'Great — how many people?' },
      { role: 'user', content: '[MACHINE-TRIGGERED RUN] sweep', metadata: { origin: 'schedule' } },
      { role: 'assistant', content: '  ' },
      { role: 'system', content: 'nope' },
      { role: 'user', content: 'eighty' },
      { role: 'assistant', content: 'y'.repeat(RESEARCH_CHILD_SEED_ROW_CHARS + 50) },
      { role: 'user', content: QUESTION },
    ], QUESTION);
    expect(rows.map((r) => r.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(rows[0].content).toBe('we are planning an offsite');
    expect(rows[3].content).toHaveLength(RESEARCH_CHILD_SEED_ROW_CHARS + 1);
    expect(rows[3].content.endsWith('…')).toBe(true);
    const many = Array.from({ length: 20 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `m${i}` }));
    expect(researchChildSeedRows(many, QUESTION).map((r) => r.content)).toEqual(many.slice(-RESEARCH_CHILD_SEED_ROWS).map((r) => r.content));
    expect(researchChildSeedRows([], QUESTION)).toEqual([]);
  });
});

describe('creating the research chat', () => {
  const create = (over: Record<string, unknown> = {}) => createResearchChild({ parentChatId: PARENT, userId: 'u1', parentRowId: PARENT_ROW, question: QUESTION, quickTake: TAKE, taskId: TASK, ...over } as any);

  it('makes a chat of the same owner and folder, nested for DISPLAY only, title pinned', async () => {
    const child = await create();
    expect(child).toMatchObject({ childChatId: CHILD });
    const data = mockPrisma.crossModelChat.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ title: `Research · ${QUESTION.slice(0, 57).trimEnd()}…`, mode: 'auto', userId: 'u1', projectId: 'proj-1', displayParentChatId: PARENT, titlePinned: true });
    expect(data.parentChatId).toBeUndefined(); // lineage / hooks / autonomy read parentChatId — never set
    expect(data.isSupervisor).toBeUndefined();
    await flush();
    expect(mockPublish).toHaveBeenCalledWith('u1', { kind: 'chat.created', chatId: CHILD });
  });

  it('seeds the parent\'s tail, the question and the quick take in order; the quick take is the card\'s anchor', async () => {
    mockPrisma.crossModelMessage.findMany.mockResolvedValue([ // newest first, as the query returns them
      { role: 'user', content: QUESTION, metadata: null },
      { role: 'assistant', content: 'Great — how many people?', metadata: {} },
      { role: 'user', content: 'we are planning an offsite', metadata: null },
    ]);
    const child = await create();
    const rows: any[] = mockPrisma.crossModelMessage.createMany.mock.calls[0][0].data;
    expect(rows.map((r) => [r.role, r.content])).toEqual([
      ['user', 'we are planning an offsite'],
      ['assistant', 'Great — how many people?'],
      ['user', QUESTION],
      ['assistant', TAKE],
    ]);
    expect(rows.every((r) => r.chatId === CHILD && r.metadata.researchChildOf === PARENT)).toBe(true);
    const times = rows.map((r) => r.createdAt.getTime());
    expect([...times].sort((a, b) => a - b)).toEqual(times); // strictly ordered
    expect(new Set(times).size).toBe(times.length);
    const anchor = rows[3];
    expect(anchor.id).toBe(child!.anchorRowId);
    expect(anchor.metadata.kind).toBe(RESEARCH_QUICK_TAKE_KIND);
    expect(anchor.parts).toEqual([{ type: 'text', text: TAKE }]);
    // the running card sits on the anchor row; the mirror is skipped for this write (nothing to carry yet)
    expect(mockPersistTaskCard).toHaveBeenCalledTimes(1);
    const [chatId, card, opts] = mockPersistTaskCard.mock.calls[0];
    expect(chatId).toBe(CHILD);
    expect(card).toMatchObject({ taskId: TASK, chatId: CHILD, kind: 'continuation', status: 'running', title: RESEARCH_TASK_TITLE, note: RESEARCH_RUNNING_NOTE });
    expect(opts).toEqual({ messageId: child!.anchorRowId, skipMirror: true });
  });

  it('records the link under the child\'s own chat-scoped namespace', async () => {
    await create();
    expect(await readResearchChildLink(CHILD)).toMatchObject({ v: 1, childChatId: CHILD, parentChatId: PARENT, parentRowId: PARENT_ROW, userId: 'u1', taskId: TASK });
    // the child's own namespace holds the link only; the one row outside it is the open-runs listing (tested below)
    expect([...store.keys()].filter((k) => k.startsWith(`${CHILD}:`))).toEqual([`${CHILD}:${RESEARCH_CHILD_STORE_KIND}/link`]);
    expect([...store.keys()].filter((k) => !k.startsWith(`${CHILD}:`))).toEqual([`${RESEARCH_OPEN_NAMESPACE.join(':')}/${CHILD}`]);
    expect(await readResearchChildLink('someone-else')).toBeNull();
  });

  it.each([
    ['a chat that is not the user\'s', { userId: 'u2', projectId: null, assistantId: null, isSupervisor: false, isProjectSupervisor: false, ghostMode: false }],
    ['a Fleet Supervisor chat', { userId: 'u1', isSupervisor: true, isProjectSupervisor: false, ghostMode: false }],
    ['a project supervisor chat', { userId: 'u1', isSupervisor: false, isProjectSupervisor: true, ghostMode: false }],
    ['a ghost chat', { userId: 'u1', isSupervisor: false, isProjectSupervisor: false, ghostMode: true }],
    ['a chat that no longer exists', null],
  ])('refuses %s — nothing is created', async (_n, parentRow) => {
    mockPrisma.crossModelChat.findUnique.mockResolvedValue(parentRow);
    expect(await create()).toBeNull();
    expect(mockPrisma.crossModelChat.create).not.toHaveBeenCalled();
  });

  it('RESEARCH_CHILD_CHAT_DISABLED=1: null without touching the database', async () => {
    process.env.RESEARCH_CHILD_CHAT_DISABLED = '1';
    expect(await create()).toBeNull();
    expect(mockPrisma.crossModelChat.findUnique).not.toHaveBeenCalled();
  });

  it('a failure after the chat exists removes the half-made chat and returns null (the caller runs the research in the same chat)', async () => {
    mockPrisma.crossModelMessage.createMany.mockRejectedValue(new Error('db down'));
    expect(await create()).toBeNull();
    expect(mockPrisma.crossModelChat.delete).toHaveBeenCalledWith({ where: { id: CHILD } });
    mockPrisma.crossModelChat.delete.mockClear();
    mockPrisma.crossModelChat.create.mockRejectedValue(new Error('db down'));
    expect(await create()).toBeNull();
    expect(mockPrisma.crossModelChat.delete).not.toHaveBeenCalled(); // nothing was made
  });

  it('discardResearchChild deletes the chat and never throws', async () => {
    await discardResearchChild(CHILD);
    expect(mockPrisma.crossModelChat.delete).toHaveBeenCalledWith({ where: { id: CHILD } });
    mockPrisma.crossModelChat.delete.mockRejectedValueOnce(new Error('gone'));
    await expect(discardResearchChild(CHILD)).resolves.toBeUndefined();
  });
});

describe('the mirror — every card state of the research chat reaches the chat that asked', () => {
  const link = () => store.set(`${CHILD}:${RESEARCH_CHILD_STORE_KIND}/link`, { v: 1, childChatId: CHILD, parentChatId: PARENT, parentRowId: PARENT_ROW, userId: 'u1', taskId: TASK, createdAt: '2026-11-24T08:00:00.000Z' });
  const card = (over: Record<string, unknown> = {}) => buildTaskEvent({
    taskId: TASK, chatId: CHILD, kind: 'continuation', status: 'done', title: RESEARCH_TASK_TITLE, startedAt: '2026-11-24T08:00:00.000Z',
    steps: { done: 3, total: 3 }, receipts: { ok: 14, total: 15 }, spendUsd: 3.62, note: RESEARCH_DONE_NOTE, resultMessageId: 'child-result-row', ...over,
  } as any);
  const FINDINGS = '## Accessibility\n\nThe Harbour Room is step-free throughout ([source](https://example.com/harbour)).';
  const parentCards = () => mockPersistTaskCard.mock.calls.filter((c) => c[0] === PARENT);

  it('costs nothing for any other card: no store read, no write', async () => {
    link();
    expect(await mirrorResearchChildCard(CHILD, card({ taskId: '7f3b0c1e-0000-4000-8000-000000000001' }))).toBe('not_research_child');
    expect(await mirrorResearchChildCard(CHILD, card({ kind: 'session' }))).toBe('not_research_child');
    expect(mockPrisma.contextStoreEntry.findUnique).not.toHaveBeenCalled();
    expect(mockPersistTaskCard).not.toHaveBeenCalled();
  });

  it('a research card with no link (or another task\'s link) is left alone', async () => {
    expect(await mirrorResearchChildCard(CHILD, card())).toBe('no_link');
    link();
    expect(await mirrorResearchChildCard(CHILD, card({ taskId: 'rc-another' }))).toBe('no_link');
    expect(await mirrorResearchChildCard(PARENT, card())).toBe('no_link'); // the parent's own card write finds nothing under ITS id
    expect(mockPersistTaskCard).not.toHaveBeenCalled();
  });

  it('DONE: copies the findings into the parent as its result message, flips the parent\'s card with "Open result", archives the child', async () => {
    link();
    mockPrisma.crossModelMessage.findFirst.mockResolvedValue({
      content: FINDINGS,
      metadata: { models: { lead: 'x' }, mode: 'deep_research', engine: 'agent', sources: [{ url: 'https://example.com/harbour' }], chips: [{ kind: 'escalate' }], ux: { ttftMs: 9 }, depth: { plan: 1 }, task: { taskId: TASK }, kind: 'continuation_result' },
    });
    expect(await mirrorResearchChildCard(CHILD, card())).toBe('delivered');
    expect(mockPrisma.crossModelMessage.findFirst).toHaveBeenCalledWith({ where: { id: 'child-result-row', chatId: CHILD, role: 'assistant' }, select: { content: true, metadata: true } });
    // the parent's result row: a normal result bubble linked to the same task
    const row = mockPrisma.crossModelMessage.create.mock.calls[0][0].data;
    expect(row).toMatchObject({ chatId: PARENT, role: 'assistant', content: FINDINGS, parts: [{ type: 'text', text: FINDINGS }] });
    expect(row.metadata).toMatchObject({
      kind: 'continuation_result',
      continuation: { taskId: TASK, round: 1, maxRounds: 1, ofMessageId: PARENT_ROW, reason: 'research_handoff' },
      researchChild: { chatId: CHILD, messageId: 'child-result-row' },
      models: { lead: 'x' }, mode: 'deep_research', engine: 'agent', sources: [{ url: 'https://example.com/harbour' }],
    });
    // nothing that belongs to the child's own row rides along
    for (const k of ['chips', 'ux', 'depth', 'task', 'origin']) expect(row.metadata[k]).toBeUndefined();
    // the parent's card: same task, done, pointing at the PARENT's copy, linking the research chat
    expect(parentCards()).toHaveLength(1);
    const [, payload, opts] = parentCards()[0];
    expect(payload).toMatchObject({ taskId: TASK, chatId: PARENT, childChatId: CHILD, kind: 'continuation', status: 'done', title: RESEARCH_TASK_TITLE, note: RESEARCH_DONE_NOTE, resultMessageId: 'parent-result-row', steps: { done: 3, total: 3 }, receipts: { ok: 14, total: 15 }, spendUsd: 3.62 });
    expect(opts).toEqual({ messageId: PARENT_ROW, skipMirror: true });
    expect(mockEmitTaskEvent).toHaveBeenCalledWith(PARENT, payload);
    // the parent moves up the list; the child leaves it
    expect(mockPrisma.crossModelChat.update).toHaveBeenCalledWith({ where: { id: PARENT }, data: { updatedAt: expect.any(Date) } });
    expect(mockPrisma.crossModelChat.update).toHaveBeenCalledWith({ where: { id: CHILD }, data: { archivedAt: expect.any(Date) } });
    await flush();
    expect(mockPublish).toHaveBeenCalledWith('u1', { kind: 'chat.message', chatId: PARENT });
    expect(mockPublish).toHaveBeenCalledWith('u1', { kind: 'chat.archived', chatId: CHILD });
  });

  it('is idempotent: a second "done" re-flips the card to the SAME result row and posts nothing', async () => {
    link();
    mockPrisma.crossModelMessage.findFirst.mockResolvedValue({ content: FINDINGS, metadata: {} });
    await mirrorResearchChildCard(CHILD, card());
    mockPrisma.crossModelMessage.create.mockClear();
    mockPrisma.crossModelChat.update.mockClear();
    mockPersistTaskCard.mockClear();
    expect(await mirrorResearchChildCard(CHILD, card())).toBe('already_delivered');
    expect(mockPrisma.crossModelMessage.create).not.toHaveBeenCalled();
    expect(mockPrisma.crossModelChat.update).not.toHaveBeenCalled(); // not archived twice, the parent not bumped twice
    expect(parentCards()[0][1]).toMatchObject({ status: 'done', resultMessageId: 'parent-result-row' });
  });

  it('FAILED: posts the honest line in the parent, flips the card to failed, archives the child', async () => {
    link();
    expect(await mirrorResearchChildCard(CHILD, card({ status: 'failed', note: RESEARCH_FAILED_LINE, resultMessageId: undefined }))).toBe('failed');
    const row = mockPrisma.crossModelMessage.create.mock.calls[0][0].data;
    expect(row).toMatchObject({ chatId: PARENT, content: RESEARCH_FAILED_LINE });
    expect(row.metadata.researchChild).toEqual({ chatId: CHILD });
    expect(parentCards()[0][1]).toMatchObject({ status: 'failed', note: RESEARCH_FAILED_LINE, resultMessageId: 'parent-result-row', childChatId: CHILD });
    expect(mockPrisma.crossModelChat.update).toHaveBeenCalledWith({ where: { id: CHILD }, data: { archivedAt: expect.any(Date) } });
  });

  it('STOPPED (no row posted): the parent\'s card says so; nothing is posted and the research chat stays in the list', async () => {
    link();
    expect(await mirrorResearchChildCard(CHILD, card({ status: 'waiting_user', note: 'Stopped — send a message to pick this up.', resultMessageId: undefined }))).toBe('waiting');
    expect(mockPrisma.crossModelMessage.create).not.toHaveBeenCalled();
    expect(parentCards()[0][1]).toMatchObject({ status: 'waiting_user', note: 'Stopped — send a message to pick this up.', childChatId: CHILD });
    expect(parentCards()[0][1].resultMessageId).toBeUndefined();
    expect(mockPrisma.crossModelChat.update).not.toHaveBeenCalledWith({ where: { id: CHILD }, data: { archivedAt: expect.any(Date) } });
    // a stopped card with no note of its own gets the plain one
    mockPersistTaskCard.mockClear();
    await mirrorResearchChildCard(CHILD, card({ status: 'waiting_user', note: undefined, resultMessageId: undefined }));
    expect(parentCards()[0][1].note).toBe(RESEARCH_STOPPED_NOTE);
  });

  it('a run that ended needing the user WITH a posted row carries that row to the parent and is not archived', async () => {
    link();
    mockPrisma.crossModelMessage.findFirst.mockResolvedValue({ content: 'Which city is the Annex in? There are two.', metadata: {} });
    expect(await mirrorResearchChildCard(CHILD, card({ status: 'waiting_user', note: 'Which city is the Annex in?' }))).toBe('waiting');
    expect(mockPrisma.crossModelMessage.create.mock.calls[0][0].data).toMatchObject({ chatId: PARENT, content: 'Which city is the Annex in? There are two.' });
    expect(parentCards()[0][1]).toMatchObject({ status: 'waiting_user', resultMessageId: 'parent-result-row' });
    expect(mockPrisma.crossModelChat.update).not.toHaveBeenCalledWith({ where: { id: CHILD }, data: { archivedAt: expect.any(Date) } });
  });

  it('RUNNING (a resumed / paused round): the parent\'s card is refreshed, nothing is posted or claimed', async () => {
    link();
    expect(await mirrorResearchChildCard(CHILD, card({ status: 'running', note: RESEARCH_RUNNING_NOTE, resultMessageId: undefined }))).toBe('running');
    expect(parentCards()[0][1]).toMatchObject({ status: 'running', note: RESEARCH_RUNNING_NOTE, childChatId: CHILD, chatId: PARENT });
    expect(mockPrisma.crossModelMessage.create).not.toHaveBeenCalled();
    expect(store.has(`${CHILD}:${RESEARCH_CHILD_STORE_KIND}/delivered`)).toBe(false);
  });

  it('a done card whose result row cannot be read still flips the parent\'s card (no empty message is posted)', async () => {
    link();
    mockPrisma.crossModelMessage.findFirst.mockResolvedValue(null);
    expect(await mirrorResearchChildCard(CHILD, card())).toBe('delivered');
    expect(mockPrisma.crossModelMessage.create).not.toHaveBeenCalled();
    expect(parentCards()[0][1]).toMatchObject({ status: 'done' });
    expect(parentCards()[0][1].resultMessageId).toBeUndefined();
  });

  it('never throws: a database failure reads as "error"', async () => {
    link();
    mockPrisma.crossModelMessage.findFirst.mockRejectedValue(new Error('db down'));
    await expect(mirrorResearchChildCard(CHILD, card())).resolves.toBe('error');
  });
});

// 2026-11-24 (research-rearm.ts) — a research run that died with its process left NOTHING to find: no queue row,
// no run, two cards saying "running". Every child is therefore listed while its run is open, so the recovery sweep
// reads a handful of rows; the listing must appear at creation and disappear exactly when nothing is left to restart.
describe('the list of open research runs (what the recovery sweep reads)', () => {
  const OPEN_KEY = `${RESEARCH_OPEN_NAMESPACE.join(':')}/${CHILD}`;
  const link = () => store.set(`${CHILD}:${RESEARCH_CHILD_STORE_KIND}/link`, { v: 1, childChatId: CHILD, parentChatId: PARENT, parentRowId: PARENT_ROW, userId: 'u1', taskId: TASK, createdAt: '2026-11-24T08:00:00.000Z' });
  const listed = () => store.set(OPEN_KEY, { v: 1, childChatId: CHILD, parentChatId: PARENT, userId: 'u1', taskId: TASK, anchorRowId: 'anchor-row', parentRowId: PARENT_ROW, createdAt: '2026-11-24T08:00:00.000Z', rearms: 0 });
  const card = (over: Record<string, unknown> = {}) => buildTaskEvent({ taskId: TASK, chatId: CHILD, kind: 'continuation', status: 'done', title: RESEARCH_TASK_TITLE, startedAt: '2026-11-24T08:00:00.000Z', ...over } as any);
  const create = () => createResearchChild({ parentChatId: PARENT, userId: 'u1', parentRowId: PARENT_ROW, question: QUESTION, quickTake: TAKE, taskId: TASK, now: () => new Date('2026-11-24T08:00:00.000Z') });

  it('creating the research chat lists it: the ids the restart needs, zero restarts', async () => {
    const child = await create();
    expect(child).not.toBeNull();
    expect(store.get(OPEN_KEY)).toEqual({
      v: 1, rearms: 0, childChatId: CHILD, parentChatId: PARENT, userId: 'u1', taskId: TASK,
      anchorRowId: child!.anchorRowId, parentRowId: PARENT_ROW, createdAt: '2026-11-24T08:00:00.000Z',
    });
    expect(await listOpenResearch()).toHaveLength(1);
  });

  it('a listing that cannot be written does not fail the research (it runs; only the recovery is lost)', async () => {
    mockPrisma.contextStoreEntry.upsert.mockImplementation(async ({ where, create: c }: any) => {
      if (where.namespacePath_key.namespacePath === RESEARCH_OPEN_NAMESPACE.join(':')) throw new Error('store down');
      store.set(`${where.namespacePath_key.namespacePath}/${where.namespacePath_key.key}`, c.value);
      return {};
    });
    try {
      expect(await create()).not.toBeNull();
      expect(store.has(OPEN_KEY)).toBe(false);
    } finally {
      mockPrisma.contextStoreEntry.upsert.mockImplementation(async ({ where, create: c }: any) => { store.set(`${where.namespacePath_key.namespacePath}/${where.namespacePath_key.key}`, c.value); return {}; });
    }
  });

  it('a chat that is thrown away (its round could not be armed / creation failed half-way) is taken off the list', async () => {
    listed();
    await discardResearchChild(CHILD);
    expect(store.has(OPEN_KEY)).toBe(false);
    // creation that fails after the listing was written
    mockPersistTaskCard.mockRejectedValueOnce(new Error('card write failed'));
    expect(await create()).toBeNull();
    expect(store.has(OPEN_KEY)).toBe(false);
  });

  it.each([
    ['done', { status: 'done', resultMessageId: 'child-result-row' }],
    ['failed', { status: 'failed', note: RESEARCH_FAILED_LINE }],
    ['stopped by the user', { status: 'waiting_user' }],
  ] as const)('a card that settles as %s takes the run off the list — nothing is left to restart', async (_n, over) => {
    link(); listed();
    mockPrisma.crossModelMessage.findFirst.mockResolvedValue({ content: 'findings', metadata: {} });
    await mirrorResearchChildCard(CHILD, card(over));
    expect(store.has(OPEN_KEY)).toBe(false);
  });

  it('a delivery that throws still takes a settled run off the list (never restarted after it finished)', async () => {
    link(); listed();
    mockPrisma.crossModelMessage.findFirst.mockRejectedValue(new Error('db down'));
    expect(await mirrorResearchChildCard(CHILD, card({ resultMessageId: 'child-result-row' }))).toBe('error');
    expect(store.has(OPEN_KEY)).toBe(false);
  });

  it('a RUNNING card (a resumed round, a restart) keeps the run listed', async () => {
    link(); listed();
    await mirrorResearchChildCard(CHILD, card({ status: 'running', note: RESEARCH_RUNNING_NOTE }));
    expect(store.has(OPEN_KEY)).toBe(true);
  });

  it('a card of some other task in the same chat never touches the list', async () => {
    link(); listed();
    await mirrorResearchChildCard(CHILD, card({ taskId: 'rc-another' }));
    await mirrorResearchChildCard(CHILD, card({ taskId: '7f3b0c1e-0000-4000-8000-000000000001' }));
    expect(store.has(OPEN_KEY)).toBe(true);
  });

  it('the patch helper: counts a restart, records and clears the idle sighting', async () => {
    listed();
    const e = (await listOpenResearch())[0];
    expect(await updateOpenResearch(e, { idleSeenAt: '2026-11-24T08:10:00.000Z' })).toBe(true);
    expect(store.get(OPEN_KEY)).toMatchObject({ rearms: 0, idleSeenAt: '2026-11-24T08:10:00.000Z' });
    const e2 = (await listOpenResearch())[0];
    expect(await updateOpenResearch(e2, { rearms: 1, lastArmedAt: '2026-11-24T08:12:00.000Z', idleSeenAt: null })).toBe(true);
    expect(store.get(OPEN_KEY)).toMatchObject({ rearms: 1, lastArmedAt: '2026-11-24T08:12:00.000Z', taskId: TASK, anchorRowId: 'anchor-row' });
    expect('idleSeenAt' in store.get(OPEN_KEY)).toBe(false);
    mockPrisma.contextStoreEntry.upsert.mockRejectedValueOnce(new Error('store down'));
    expect(await updateOpenResearch(e2, { rearms: 2 })).toBe(false); // never throws
  });

  it('the list drops rows it cannot use, and a store error is THROWN (never read as "no open runs")', async () => {
    listed();
    store.set(`${RESEARCH_OPEN_NAMESPACE.join(':')}/junk`, { v: 2, childChatId: 'x' });
    store.set(`${RESEARCH_OPEN_NAMESPACE.join(':')}/junk2`, 'not an object');
    expect((await listOpenResearch()).map((e) => e.childChatId)).toEqual([CHILD]);
    mockPrisma.contextStoreEntry.findMany.mockRejectedValueOnce(new Error('store down'));
    await expect(listOpenResearch()).rejects.toThrow('store down');
  });

  it('register / close never throw', async () => {
    mockPrisma.contextStoreEntry.upsert.mockRejectedValueOnce(new Error('store down'));
    expect(await registerOpenResearch({ childChatId: CHILD, parentChatId: PARENT, userId: 'u1', taskId: TASK, anchorRowId: 'a', createdAt: 'x' })).toBe(false);
    mockPrisma.contextStoreEntry.deleteMany.mockRejectedValueOnce(new Error('store down'));
    await expect(closeOpenResearch(CHILD)).resolves.toBeUndefined();
  });
});

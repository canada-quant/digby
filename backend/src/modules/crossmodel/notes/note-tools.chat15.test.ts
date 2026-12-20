/**
 * CHAT-15 — the note tools' executor and its WRITE GATING (note-tools.ts),
 * with the real notes service on the in-memory prisma fake, the real SUP-1
 * gate (rules injected) and the real pending-confirmations registry on its
 * in-memory table.
 *
 * Pins:
 *  - only a signed-in adult's chat lead gets the tools (guest, kid, worker →
 *    not offered, and refused by name);
 *  - HUMAN turns read and edit all of the user's notes (never another user's);
 *    create_note attaches the note to the chat and stamps the provenance;
 *  - edit_note's patch result (header + diff — the chat card's contract), an
 *    'assistant' revision with the chat and summary; an ambiguous or partly
 *    bad multi-hunk edit changes NOTHING;
 *  - MACHINE runs reach only the notes attached to their own chat or created
 *    by that named agent — for list, read and edit;
 *  - GHOST chats read attached notes but create / edit only through a confirm
 *    card (the explicit save): nothing is written until the owner confirms on
 *    the card or in a later message;
 *  - SHARED-CHAT participant turns (the CHAT-14 hook) read only the chat's
 *    attached notes and never write;
 *  - approval RULES govern edit_note (category documents): ask → a card,
 *    hand off → a draft, nothing written;
 *  - the tool descriptions sit inside the tool-description budget.
 */

import type { NotesDb } from './notes.testkit';
import { createPendingConfirmationTable } from '../../digby/platform/pending-confirmations.testkit';

let mockDb: NotesDb;
const mockConfirmations = createPendingConfirmationTable();
jest.mock('../../../config/database', () => {
  const { makeNotesPrisma } = jest.requireActual('./notes.testkit');
  return { __esModule: true, default: makeNotesPrisma(() => mockDb, { pendingConfirmation: mockConfirmations.api }) };
});
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../push/web-push.service', () => ({ __esModule: true, notifyWebPush: jest.fn() }));

import * as fs from 'fs';
import * as path from 'path';
import { __setActionGateDepsForTests } from '../action-rules/action-gate';
import type { PolicyRule } from '../action-rules/action-policy';
import { categorizeTool } from '../action-rules/action-categories';
import { ALICE, BOB, KID, emptyNotesDb, id, seedNotesDb } from './notes.testkit';
import { executeConfirmedNoteTool, executeNoteTool, notesToolsOffered, type NoteToolContext } from './note-tools';
import { NOTE_TOOL_NAMES, NOTE_TOOL_SCHEMAS } from './note-tool-schemas';
import { sharedToolPolicyFor } from '../shared-chats/shared-tools';

// The turn that started the run — a minute ago (a staged card is newer, so only a LATER message confirms it).
const T0 = new Date(Date.now() - 60_000);
let chats: ReturnType<typeof seedNotesDb>;
let rules: PolicyRule[] = [];

const human = (chatId: string, over: Partial<NoteToolContext> = {}): NoteToolContext => ({ userId: ALICE, sessionId: chatId, userTurnAt: T0, permissionMode: 'auto', ...over });
const machine = (chatId: string, over: Partial<NoteToolContext> = {}): NoteToolContext => ({ userId: ALICE, sessionId: chatId, machineTriggered: true, permissionMode: 'auto', ...over });

function seedNote(over: Record<string, unknown> = {}) {
  const note = { id: id('n'), userId: ALICE, title: 'Groceries', body: '- eggs\n- milk\n- bread\n', folder: null, tags: [], pinned: false, archivedAt: null, version: 1, createdVia: 'user', createdInChatId: null, createdByAgentId: null, createdAt: T0, updatedAt: T0, ...over };
  mockDb.note.push(note);
  mockDb.noteRevision.push({ id: id('r'), noteId: note.id, version: note.version, title: note.title, body: note.body, source: 'create', chatId: null, summary: 'Created', createdAt: T0 });
  return note;
}
const attach = (noteId: string, chatId: string) => mockDb.noteChatAttachment.push({ id: id('l'), noteId, chatId, userId: ALICE, createdAt: T0 });
const noteById = (noteId: string) => mockDb.note.find((n) => n.id === noteId)!;

beforeEach(() => {
  mockDb = emptyNotesDb();
  chats = seedNotesDb(mockDb);
  mockConfirmations.reset();
  rules = [];
  __setActionGateDepsForTests({ loadRules: async () => ({ isChild: false, rules }), loadPolicy: async () => ({}), isGhost: async () => false });
});
afterAll(() => __setActionGateDepsForTests(null));

describe('who gets the tools', () => {
  it('offered to a signed-in adult\'s chat lead only', async () => {
    expect(await notesToolsOffered({ userId: ALICE, sessionId: chats.aliceChat })).toBe(true);
    expect(await notesToolsOffered({ userId: ALICE, sessionId: chats.aliceChat, role: 'researcher' })).toBe(false);
    expect(await notesToolsOffered({ userId: 'anonymous', sessionId: 'anon-123' })).toBe(false);
    expect(await notesToolsOffered({ userId: KID, sessionId: 'kid-chat' })).toBe(false);
  });

  it('a by-name call from a guest or a kid is refused', async () => {
    expect(await executeNoteTool({ userId: 'anonymous', sessionId: 'anon-1' }, 'list_notes', {})).toMatch(/signed-in account/);
    expect(await executeNoteTool({ userId: KID, sessionId: 'x', userTurnAt: T0 }, 'create_note', { title: 't', body: 'b' })).toBe('Notes are not available on this account.');
    expect(mockDb.note).toHaveLength(0);
  });
});

describe('human turns', () => {
  it('list_notes lists the user\'s notes (never another user\'s), flagging the attached ones', async () => {
    const a = seedNote();
    const b = seedNote({ title: 'Trip', body: 'Ferry at 9' });
    seedNote({ userId: BOB, title: 'Bob secret' });
    attach(a.id, chats.aliceChat);
    const out = await executeNoteTool(human(chats.aliceChat), 'list_notes', {});
    expect(out).toContain(`"Groceries" · id ${a.id} · attached to this chat`);
    expect(out).toContain(`"Trip" · id ${b.id}`);
    expect(out).not.toContain('Bob secret');
    expect(await executeNoteTool(human(chats.aliceChat), 'list_notes', { query: 'ferry' })).not.toContain('Groceries');
  });

  it('read_note reads one of the user\'s notes, paged; another user\'s note is unknown', async () => {
    const a = seedNote({ body: 'x'.repeat(45_000) });
    const out = await executeNoteTool(human(chats.aliceChat), 'read_note', { noteId: a.id });
    expect(out).toMatch(new RegExp(`^Note "Groceries" · id ${a.id} · version 1 · .*characters 0–40,000 of 45,000`));
    expect(out).toContain('call read_note with offset 40000');
    const bob = seedNote({ userId: BOB });
    expect(await executeNoteTool(human(chats.aliceChat), 'read_note', { noteId: bob.id })).toMatch(/^No note with id/);
  });

  it('create_note saves, attaches it to the chat and stamps the provenance', async () => {
    const out = await executeNoteTool(human(chats.aliceChat), 'create_note', { title: 'Packing list', body: '- passport', tags: ['Trip'] });
    const note = mockDb.note[0];
    expect(note).toMatchObject({ userId: ALICE, title: 'Packing list', body: '- passport', tags: ['trip'], createdVia: 'assistant', createdInChatId: chats.aliceChat, createdByAgentId: null });
    expect(mockDb.noteChatAttachment).toEqual([expect.objectContaining({ noteId: note.id, chatId: chats.aliceChat, userId: ALICE })]);
    expect(out).toContain(`Created note "Packing list" · id ${note.id}`);
    expect(out).toContain(`(/notes?note=${note.id})`);
    expect(out).toContain('attached to this chat');
  });

  it('create_note refuses an empty body or a multi-line title', async () => {
    expect(await executeNoteTool(human(chats.aliceChat), 'create_note', { title: 'x', body: '  ' })).toMatch(/needs a body/);
    expect(await executeNoteTool(human(chats.aliceChat), 'create_note', { title: '', body: 'b' })).toMatch(/needs a title/);
    expect(mockDb.note).toHaveLength(0);
  });

  it('edit_note patches in place: an assistant revision with the chat and summary, and the card\'s result contract', async () => {
    const a = seedNote();
    const out = await executeNoteTool(human(chats.aliceChat), 'edit_note', { noteId: a.id, hunks: [{ old_string: '- milk', new_string: '- oat milk' }], append: '- jam' });
    expect(noteById(a.id)).toMatchObject({ body: '- eggs\n- oat milk\n- bread\n- jam', version: 2 });
    expect(mockDb.noteRevision.find((r) => r.version === 2)).toMatchObject({ source: 'assistant', chatId: chats.aliceChat, summary: '2 changes, +2 −1' });
    const lines = out.split('\n');
    expect(lines[0]).toBe(`Edited note "Groceries" · id ${a.id} · now version 2 (2 changes, +2 −1). Saved as a revision — the user can undo it from this chat or the note's history.`);
    expect(lines.slice(1)).toEqual(['--- Groceries', '+++ Groceries', '@@ change 1 · line 2 @@', '-- milk', '+- oat milk', '@@ appended at the end @@', '+- jam']);
  });

  it('edit_note refuses an ambiguous quote and a partly bad multi-hunk edit — NOTHING changes', async () => {
    const a = seedNote({ body: 'milk\nmore milk\n' });
    const amb = await executeNoteTool(human(chats.aliceChat), 'edit_note', { noteId: a.id, hunks: [{ old_string: 'milk', new_string: 'oat milk' }] });
    expect(amb).toMatch(/^Tool edit_note failed: 1 problem — NOTHING was changed/);
    expect(amb).toContain('appears 2× in the note');
    const multi = await executeNoteTool(human(chats.aliceChat), 'edit_note', { noteId: a.id, hunks: [{ old_string: 'more milk', new_string: 'more cream' }, { old_string: 'cheese', new_string: 'brie' }] });
    expect(multi).toMatch(/^Tool edit_note failed: 1 problem/);
    expect(noteById(a.id)).toMatchObject({ body: 'milk\nmore milk\n', version: 1 });
    expect(mockDb.noteRevision).toHaveLength(1);
  });

  it('edit_note refuses an archived note', async () => {
    const a = seedNote({ archivedAt: T0 });
    expect(await executeNoteTool(human(chats.aliceChat), 'edit_note', { noteId: a.id, append: 'x' })).toMatch(/is archived/);
  });
});

describe('machine runs — only their own chat\'s notes, or the agent\'s own', () => {
  it('edit_note on a note NOT attached to the run\'s chat is refused; an attached one is edited', async () => {
    const loose = seedNote({ title: 'Loose' });
    const out = await executeNoteTool(machine(chats.aliceChat), 'edit_note', { noteId: loose.id, append: 'x' });
    expect(out).toMatch(/outside this run’s reach/);
    expect(noteById(loose.id).version).toBe(1);
    attach(loose.id, chats.aliceChat);
    expect(await executeNoteTool(machine(chats.aliceChat), 'edit_note', { noteId: loose.id, append: 'x' })).toMatch(/^Edited note "Loose"/);
  });

  it('a run with no human turn behind it (no userTurnAt) is a machine run too', async () => {
    const loose = seedNote();
    expect(await executeNoteTool({ userId: ALICE, sessionId: chats.aliceChat }, 'edit_note', { noteId: loose.id, append: 'x' })).toMatch(/outside this run’s reach/);
  });

  it('a named agent\'s run may edit the notes that agent created, even unattached', async () => {
    const created = await executeNoteTool(machine(chats.agentChat), 'create_note', { title: 'Weekly digest', body: 'week 1', attach: false });
    const note = mockDb.note[0];
    expect(created).toMatch(/^Created note/);
    expect(note).toMatchObject({ createdByAgentId: chats.agentId, createdInChatId: chats.agentChat });
    expect(mockDb.noteChatAttachment).toHaveLength(0);
    expect(await executeNoteTool(machine(chats.agentChat), 'edit_note', { noteId: note.id, append: 'week 2' })).toMatch(/^Edited note "Weekly digest"/);
    // …but a plain chat's machine run cannot reach it
    expect(await executeNoteTool(machine(chats.aliceChat), 'edit_note', { noteId: note.id, append: 'x' })).toMatch(/outside this run’s reach/);
  });

  it('list_notes and read_note are scoped the same way', async () => {
    const inScope = seedNote({ title: 'Attached one' });
    const out = seedNote({ title: 'Diary' });
    attach(inScope.id, chats.aliceChat);
    const list = await executeNoteTool(machine(chats.aliceChat), 'list_notes', {});
    expect(list).toContain('Attached one');
    expect(list).not.toContain('Diary');
    expect(list).toContain('this run can reach only the notes attached to this chat');
    expect(await executeNoteTool(machine(chats.aliceChat), 'read_note', { noteId: out.id })).toMatch(/outside this run’s reach/);
    expect(await executeNoteTool(machine(chats.aliceChat), 'read_note', { noteId: inScope.id })).toMatch(/^Note "Attached one"/);
  });
});

describe('ghost chats — read, never write without an explicit save', () => {
  it('reads attached notes like any chat', async () => {
    const a = seedNote();
    attach(a.id, chats.ghostChat);
    expect(await executeNoteTool(human(chats.ghostChat), 'read_note', { noteId: a.id })).toMatch(/^Note "Groceries"/);
  });

  it('create_note stages a confirm card and writes nothing; the owner\'s Confirm on the card saves it', async () => {
    const out = await executeNoteTool(human(chats.ghostChat), 'create_note', { title: 'Private plan', body: 'step 1' });
    const env = JSON.parse(out);
    expect(env).toMatchObject({ ok: false, needsConfirmation: true, rule: 'Ghost chat: a note is saved only when you confirm' });
    expect(env.summary).toContain('Save a new note "Private plan"');
    expect(mockDb.note).toHaveLength(0);
    const row = mockConfirmations.rows[0];
    expect(row).toMatchObject({ tool: 'create_note', chatId: chats.ghostChat, userId: ALICE });
    const saved = await executeConfirmedNoteTool(ALICE, chats.ghostChat, row.tool, row.args);
    expect(saved).toMatch(/^Created note "Private plan"/);
    expect(mockDb.note).toHaveLength(1);
  });

  it('edit_note stages a card; a confirmed re-call from a LATER user message applies the staged edit', async () => {
    const a = seedNote();
    attach(a.id, chats.ghostChat);
    const staged = JSON.parse(await executeNoteTool(human(chats.ghostChat), 'edit_note', { noteId: a.id, append: '- tea' }));
    expect(staged.needsConfirmation).toBe(true);
    expect(staged.summary).toBe('Edit the note "Groceries": 1 change, +1 −0');
    expect(noteById(a.id).version).toBe(1);
    const same = await executeNoteTool(human(chats.ghostChat), 'edit_note', { confirmationId: staged.confirmationId });
    expect(JSON.parse(same).reason).toBe('confirmation_refused');
    const later = human(chats.ghostChat, { userTurnAt: new Date(Date.now() + 60_000) });
    expect(await executeNoteTool(later, 'edit_note', { confirmationId: staged.confirmationId })).toMatch(/^Edited note "Groceries"/);
    expect(noteById(a.id).body).toBe('- eggs\n- milk\n- bread\n- tea');
  });
});

describe('shared chats — a participant\'s turn (CHAT-14 hook)', () => {
  const participant = (over: Partial<NoteToolContext> = {}) => human(chats.aliceChat, { sharedToolPolicy: sharedToolPolicyFor(false), ...over });

  it('reads only the notes attached to the chat and never writes', async () => {
    const attached = seedNote({ title: 'Agenda' });
    const other = seedNote({ title: 'Diary' });
    attach(attached.id, chats.aliceChat);
    expect(await executeNoteTool(participant(), 'read_note', { noteId: attached.id })).toMatch(/^Note "Agenda"/);
    expect(await executeNoteTool(participant(), 'read_note', { noteId: other.id })).toMatch(/outside this run’s reach/);
    expect(await executeNoteTool(participant(), 'list_notes', {})).not.toContain('Diary');
    expect(await executeNoteTool(participant(), 'edit_note', { noteId: attached.id, append: 'x' })).toMatch(/read-only for everyone else/);
    expect(await executeNoteTool(participant(), 'create_note', { title: 't', body: 'b' })).toMatch(/read-only for everyone else/);
    expect(noteById(attached.id).version).toBe(1);
    expect(mockDb.note).toHaveLength(2);
  });
});

describe('approval rules govern edit_note (category documents)', () => {
  it('edit_note is a documents write; create_note is not rule-governed', () => {
    expect(categorizeTool('edit_note')).toBe('documents');
    expect(categorizeTool('create_note')).toBeNull();
  });

  it('ask → a confirm card, nothing written', async () => {
    rules = [{ id: 'r1', scope: 'category', match: 'documents', decision: 'ask' }];
    const a = seedNote();
    const env = JSON.parse(await executeNoteTool(human(chats.aliceChat), 'edit_note', { noteId: a.id, append: 'x' }));
    expect(env).toMatchObject({ needsConfirmation: true });
    expect(env.summary).toContain('Edit the note "Groceries"');
    expect(noteById(a.id).version).toBe(1);
  });

  it('hand off → the draft, nothing written', async () => {
    rules = [{ id: 'r1', scope: 'category', match: 'documents', decision: 'handoff' }];
    const a = seedNote();
    const out = await executeNoteTool(human(chats.aliceChat), 'edit_note', { noteId: a.id, append: 'x' });
    expect(out).toMatch(/handoff|hand off|yourself/i);
    expect(noteById(a.id).version).toBe(1);
  });

  it('no rule → the built-in allow on a human turn', async () => {
    const a = seedNote();
    expect(await executeNoteTool(human(chats.aliceChat), 'edit_note', { noteId: a.id, append: 'x' })).toMatch(/^Edited note/);
  });
});

describe('tool descriptions stay inside the budget', () => {
  it('four tools, ≤ 800 characters each, ≤ 400 per parameter, no budget row needed', () => {
    const budget = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'digby', 'coding', 'tool-description-budget.json'), 'utf8'));
    expect(NOTE_TOOL_SCHEMAS.map((s) => s.function.name)).toEqual([...NOTE_TOOL_NAMES]);
    const walk = (node: any, out: string[]) => {
      if (!node || typeof node !== 'object') return;
      for (const [k, v] of Object.entries(node)) {
        if (k === 'description' && typeof v === 'string') out.push(v);
        else walk(v, out);
      }
    };
    for (const s of NOTE_TOOL_SCHEMAS) {
      expect(s.function.description.length).toBeLessThanOrEqual(800);
      expect(budget.tools[s.function.name]).toBeUndefined();
      const params: string[] = [];
      walk(s.function.parameters, params);
      for (const p of params) expect(p.length).toBeLessThanOrEqual(400);
    }
  });
});

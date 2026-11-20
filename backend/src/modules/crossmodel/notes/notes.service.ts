/**
 * CHAT-15 notes — the service behind the Notes workspace routes AND the
 * assistant's note tools (note-tools.ts). One write path, so a note changed
 * from the page and a note changed by the assistant get the same revisions,
 * the same concurrency check and the same bounds.
 *
 * TENANCY: OWNER-ONLY. Every query is scoped by userId — someone else's note
 * is a 404, never a 403 (no existence oracle). Digby Kids accounts are refused
 * here as well as by rejectChild on every route.
 *
 * REVISIONS: every content change (title or body) is a NoteRevision holding
 * the full title + body AFTER the change; the newest NOTE_LIMITS.revisionsKept
 * are kept. The person's quick saves (autosave) coalesce into ONE 'user'
 * revision for NOTE_LIMITS.coalesceMs; an assistant edit and a restore are
 * always their own revision, so each can be undone on its own. Metadata
 * (folder, tags, pinned, archived) is not versioned.
 *
 * CONCURRENCY: a content write names the version it edited (expectedVersion);
 * the update is conditional on that version (updateMany … where version), so
 * an assistant edit landing between the page's read and its autosave turns the
 * autosave into a 409 carrying the current note — never a silent overwrite.
 *
 * SHARED CHATS (CHAT-14): an active member of the owner's shared chat reads
 * that chat's attached notes (chatNotesRole 'reader': the list and each
 * note's text, never the owner's other chats); attaching, detaching and every
 * write below stay the owner's. A participant's turn never writes a note
 * either (note-tools.ts).
 */

import prisma from '../../../config/database';
import { AppError } from '../../../middleware/app-error';
import { NOTE_LIMITS, type NoteRevisionSource } from './note-limits';

export interface NoteViewer {
  id: string;
  isChild?: boolean;
}

/** A content write lost the race: the note moved on (another tab, or the assistant). */
export class NoteConflictError extends AppError {
  constructor(public current: NoteDetail) {
    super(409, 'This note changed since you opened it.');
    // AppError pins its own prototype (middleware/app-error.ts) — put the subclass back so instanceof works.
    Object.setPrototypeOf(this, NoteConflictError.prototype);
  }
}

export interface NoteSummary {
  id: string;
  title: string;
  folder: string | null;
  tags: string[];
  pinned: boolean;
  archived: boolean;
  version: number;
  createdVia: string;
  excerpt: string;
  bodyChars: number;
  attachedChatCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface NoteDetail extends NoteSummary {
  body: string;
  attachedChats: Array<{ chatId: string; title: string }>;
}

export interface NoteRevisionSummary {
  id: string;
  version: number;
  source: string;
  summary: string | null;
  chatId: string | null;
  title: string;
  bodyChars: number;
  createdAt: string;
}

/** Who made a write — the person (page) or a run (the note tools). */
export interface NoteWriteOrigin {
  source: Exclude<NoteRevisionSource, 'create'>;
  chatId?: string | null;
  summary?: string | null;
}

const iso = (d: unknown): string => (d instanceof Date ? d.toISOString() : String(d ?? ''));

function assertAdult(viewer: NoteViewer): void {
  if (viewer.isChild) throw new AppError(403, 'Notes are not available on a child account.');
}

/** Plain-text excerpt for the list (markdown markers stripped, one line). */
export function noteExcerpt(body: string, max = 160): string {
  const t = String(body ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)/gm, '')
    .replace(/[*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

/** Folder label: trimmed, single line, bounded; '' → null. */
export function normalizeFolder(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const s = String(v).replace(/[\r\n\t]+/g, ' ').trim().slice(0, NOTE_LIMITS.folderMax);
  return s || null;
}

/** Tags: trimmed, lower-cased, leading # dropped, de-duplicated, bounded. */
export function normalizeTags(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const raw of v) {
    const t = String(raw ?? '').replace(/^#+/, '').replace(/[\r\n\t,]+/g, ' ').trim().toLowerCase().slice(0, NOTE_LIMITS.tagMax);
    if (t && !out.includes(t)) out.push(t);
    if (out.length >= NOTE_LIMITS.tagsMax) break;
  }
  return out;
}

const SUMMARY_SELECT = {
  id: true, title: true, body: true, folder: true, tags: true, pinned: true, archivedAt: true, version: true,
  createdVia: true, createdAt: true, updatedAt: true,
} as const;

type NoteRow = {
  id: string; userId?: string; title: string; body: string; folder: string | null; tags: string[] | null; pinned: boolean;
  archivedAt: Date | null; version: number; createdVia: string; createdAt: Date; updatedAt: Date;
  createdInChatId?: string | null; createdByAgentId?: string | null;
};

function toSummary(row: NoteRow, attachedChatCount: number): NoteSummary {
  return {
    id: row.id,
    title: row.title,
    folder: row.folder ?? null,
    tags: Array.isArray(row.tags) ? row.tags : [],
    pinned: row.pinned === true,
    archived: row.archivedAt != null,
    version: row.version,
    createdVia: row.createdVia,
    excerpt: noteExcerpt(row.body),
    bodyChars: row.body.length,
    attachedChatCount,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

async function attachedChatsOf(noteId: string, userId: string): Promise<Array<{ chatId: string; title: string }>> {
  const links = await prisma.noteChatAttachment.findMany({ where: { noteId, userId }, orderBy: { createdAt: 'asc' }, select: { chatId: true } });
  if (!links.length) return [];
  const chats = await prisma.crossModelChat.findMany({ where: { id: { in: links.map((l: { chatId: string }) => l.chatId) }, userId }, select: { id: true, title: true } });
  const title = new Map(chats.map((c: { id: string; title: string }) => [c.id, c.title]));
  return links.filter((l: { chatId: string }) => title.has(l.chatId)).map((l: { chatId: string }) => ({ chatId: l.chatId, title: String(title.get(l.chatId) ?? '') }));
}

async function toDetail(row: NoteRow, userId: string): Promise<NoteDetail> {
  const attachedChats = await attachedChatsOf(row.id, userId);
  return { ...toSummary(row, attachedChats.length), body: row.body, attachedChats };
}

/** One of the viewer's notes (any state), or a 404. */
export async function ownNoteRow(userId: string, noteId: string): Promise<NoteRow & { createdInChatId: string | null; createdByAgentId: string | null }> {
  const row = await prisma.note.findFirst({ where: { id: noteId, userId } });
  if (!row) throw new AppError(404, 'Note not found');
  return row as any;
}

// ── List / read ──────────────────────────────────────────────────────────────

export interface ListNotesQuery {
  q?: string | null;
  folder?: string | null;
  tag?: string | null;
  archived?: boolean;
  pinned?: boolean;
  limit?: number;
}

export interface NotesList {
  notes: NoteSummary[];
  folders: string[];
  tags: string[];
  total: number;
  limits: { titleMax: number; bodyMax: number; tagsMax: number; folderMax: number; attachmentsPerChat: number };
}

export async function listNotes(viewer: NoteViewer, query: ListNotesQuery = {}): Promise<NotesList> {
  assertAdult(viewer);
  const q = String(query.q ?? '').trim().slice(0, NOTE_LIMITS.queryMax);
  const where: Record<string, unknown> = { userId: viewer.id, archivedAt: query.archived ? { not: null } : null };
  if (query.folder) where.folder = query.folder;
  if (query.tag) where.tags = { has: String(query.tag).toLowerCase() };
  if (query.pinned) where.pinned = true;
  if (q) where.OR = [{ title: { contains: q, mode: 'insensitive' } }, { body: { contains: q, mode: 'insensitive' } }];
  const take = Math.min(Math.max(1, query.limit ?? NOTE_LIMITS.listPage), NOTE_LIMITS.listPage);
  const [rows, total, facets] = await Promise.all([
    prisma.note.findMany({ where, orderBy: [{ pinned: 'desc' }, { updatedAt: 'desc' }], take, select: SUMMARY_SELECT }),
    prisma.note.count({ where }),
    prisma.note.findMany({ where: { userId: viewer.id, archivedAt: null }, select: { folder: true, tags: true }, take: NOTE_LIMITS.notesPerUser }),
  ]);
  const counts = rows.length
    ? await prisma.noteChatAttachment.findMany({ where: { userId: viewer.id, noteId: { in: rows.map((r: { id: string }) => r.id) } }, select: { noteId: true } })
    : [];
  const perNote = new Map<string, number>();
  for (const c of counts as Array<{ noteId: string }>) perNote.set(c.noteId, (perNote.get(c.noteId) ?? 0) + 1);
  const folders = new Set<string>();
  const tags = new Set<string>();
  for (const f of facets as Array<{ folder: string | null; tags: string[] | null }>) {
    if (f.folder) folders.add(f.folder);
    for (const t of f.tags ?? []) tags.add(t);
  }
  return {
    notes: (rows as NoteRow[]).map((r) => toSummary(r, perNote.get(r.id) ?? 0)),
    folders: [...folders].sort((a, b) => a.localeCompare(b)),
    tags: [...tags].sort((a, b) => a.localeCompare(b)),
    total,
    limits: { titleMax: NOTE_LIMITS.titleMax, bodyMax: NOTE_LIMITS.bodyMax, tagsMax: NOTE_LIMITS.tagsMax, folderMax: NOTE_LIMITS.folderMax, attachmentsPerChat: NOTE_LIMITS.attachmentsPerChat },
  };
}

export async function getNote(viewer: NoteViewer, noteId: string): Promise<NoteDetail> {
  assertAdult(viewer);
  return toDetail(await ownNoteRow(viewer.id, noteId), viewer.id);
}

// ── Create ───────────────────────────────────────────────────────────────────

export interface CreateNoteInput {
  title?: string | null;
  body?: string | null;
  folder?: string | null;
  tags?: string[] | null;
  pinned?: boolean;
}

export interface NoteProvenance {
  createdVia: 'user' | 'assistant';
  chatId?: string | null;
  agentId?: string | null;
}

export function defaultNoteTitle(body: string): string {
  const firstLine = String(body ?? '').split('\n').map((l) => l.replace(/^#+\s*/, '').trim()).find(Boolean) ?? '';
  return (firstLine || 'Untitled note').slice(0, NOTE_LIMITS.titleMax);
}

export async function createNote(viewer: NoteViewer, input: CreateNoteInput, provenance: NoteProvenance = { createdVia: 'user' }): Promise<NoteDetail> {
  assertAdult(viewer);
  const body = String(input.body ?? '');
  if (body.length > NOTE_LIMITS.bodyMax) throw new AppError(400, `A note can be at most ${NOTE_LIMITS.bodyMax} characters`);
  const title = String(input.title ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, NOTE_LIMITS.titleMax) || defaultNoteTitle(body);
  const count = await prisma.note.count({ where: { userId: viewer.id } });
  if (count >= NOTE_LIMITS.notesPerUser) throw new AppError(409, `You have ${NOTE_LIMITS.notesPerUser} notes — delete some before adding more`);
  const row = await prisma.note.create({
    data: {
      userId: viewer.id,
      title,
      body,
      folder: normalizeFolder(input.folder),
      tags: normalizeTags(input.tags),
      pinned: input.pinned === true,
      version: 1,
      createdVia: provenance.createdVia,
      createdInChatId: provenance.chatId ?? null,
      createdByAgentId: provenance.agentId ?? null,
    },
  });
  await prisma.noteRevision.create({
    data: { noteId: row.id, version: 1, title, body, source: 'create', chatId: provenance.chatId ?? null, summary: 'Created' },
  });
  return toDetail(row as NoteRow, viewer.id);
}

// ── Content writes (the ONE path — page saves, assistant edits, restores) ────

/**
 * Write a new title / body. `expectedVersion` (when given) must be the note's
 * current version. Returns the updated row. Throws NoteConflictError on a lost
 * race, AppError 400 on bounds.
 */
export async function writeNoteContent(
  userId: string,
  note: NoteRow,
  next: { title: string; body: string },
  origin: NoteWriteOrigin,
  expectedVersion?: number | null,
): Promise<NoteRow> {
  if (next.body.length > NOTE_LIMITS.bodyMax) throw new AppError(400, `A note can be at most ${NOTE_LIMITS.bodyMax} characters`);
  if (!next.title.trim()) throw new AppError(400, 'A note needs a title');
  if (next.title.length > NOTE_LIMITS.titleMax) throw new AppError(400, `A title must be at most ${NOTE_LIMITS.titleMax} characters`);
  if (expectedVersion != null && expectedVersion !== note.version) {
    throw new NoteConflictError(await toDetail(note, userId));
  }
  // The person's autosaves coalesce into their open revision (same source, inside the window).
  let coalesce = false;
  if (origin.source === 'user') {
    const latest = await prisma.noteRevision.findFirst({ where: { noteId: note.id, version: note.version }, select: { id: true, source: true, createdAt: true } });
    coalesce = !!latest && latest.source === 'user' && Date.now() - new Date(latest.createdAt).getTime() < NOTE_LIMITS.coalesceMs;
  }
  const version = coalesce ? note.version : note.version + 1;
  const res = await prisma.note.updateMany({
    where: { id: note.id, userId, version: note.version },
    data: { title: next.title, body: next.body, version },
  });
  if (!res.count) {
    const fresh = await prisma.note.findFirst({ where: { id: note.id, userId } });
    if (!fresh) throw new AppError(404, 'Note not found');
    throw new NoteConflictError(await toDetail(fresh as NoteRow, userId));
  }
  const summary = origin.summary ?? (origin.source === 'user' ? 'Edited' : null);
  if (coalesce) {
    await prisma.noteRevision.updateMany({ where: { noteId: note.id, version }, data: { title: next.title, body: next.body, summary } });
  } else {
    await prisma.noteRevision.create({
      data: { noteId: note.id, version, title: next.title, body: next.body, source: origin.source, chatId: origin.chatId ?? null, summary },
    });
    await pruneRevisions(note.id);
  }
  return { ...note, title: next.title, body: next.body, version, updatedAt: new Date() };
}

/** Keep the newest NOTE_LIMITS.revisionsKept revisions. */
async function pruneRevisions(noteId: string): Promise<void> {
  const keep = await prisma.noteRevision.findMany({
    where: { noteId },
    orderBy: { version: 'desc' },
    take: NOTE_LIMITS.revisionsKept,
    select: { version: true },
  });
  if (keep.length < NOTE_LIMITS.revisionsKept) return;
  const floor = keep[keep.length - 1].version;
  await prisma.noteRevision.deleteMany({ where: { noteId, version: { lt: floor } } });
}

// ── Update (page) ────────────────────────────────────────────────────────────

export interface UpdateNoteInput {
  title?: string;
  body?: string;
  folder?: string | null;
  tags?: string[];
  pinned?: boolean;
  archived?: boolean;
  expectedVersion?: number;
}

export async function updateNote(viewer: NoteViewer, noteId: string, input: UpdateNoteInput): Promise<NoteDetail> {
  assertAdult(viewer);
  let row: NoteRow = await ownNoteRow(viewer.id, noteId);
  const nextTitle = input.title !== undefined ? input.title.replace(/[\r\n]+/g, ' ').trim() : row.title;
  const nextBody = input.body !== undefined ? input.body : row.body;
  if (nextTitle !== row.title || nextBody !== row.body) {
    row = await writeNoteContent(viewer.id, row, { title: nextTitle || defaultNoteTitle(nextBody), body: nextBody }, { source: 'user' }, input.expectedVersion);
  }
  const meta: Record<string, unknown> = {};
  if (input.folder !== undefined) meta.folder = normalizeFolder(input.folder);
  if (input.tags !== undefined) meta.tags = normalizeTags(input.tags);
  if (input.pinned !== undefined) meta.pinned = input.pinned;
  if (input.archived !== undefined) meta.archivedAt = input.archived ? (row.archivedAt ?? new Date()) : null;
  if (Object.keys(meta).length) {
    row = (await prisma.note.update({ where: { id: row.id }, data: meta })) as NoteRow;
  }
  return toDetail(row, viewer.id);
}

export async function deleteNote(viewer: NoteViewer, noteId: string): Promise<{ deleted: true }> {
  assertAdult(viewer);
  await ownNoteRow(viewer.id, noteId);
  await prisma.note.deleteMany({ where: { id: noteId, userId: viewer.id } });
  return { deleted: true };
}

// ── Revisions ────────────────────────────────────────────────────────────────

export async function listRevisions(viewer: NoteViewer, noteId: string): Promise<{ current: number; revisions: NoteRevisionSummary[] }> {
  assertAdult(viewer);
  const note = await ownNoteRow(viewer.id, noteId);
  const rows = await prisma.noteRevision.findMany({ where: { noteId }, orderBy: { version: 'desc' }, take: NOTE_LIMITS.revisionsKept });
  return {
    current: note.version,
    revisions: (rows as any[]).map((r) => ({
      id: r.id, version: r.version, source: r.source, summary: r.summary ?? null, chatId: r.chatId ?? null,
      title: r.title, bodyChars: String(r.body ?? '').length, createdAt: iso(r.createdAt),
    })),
  };
}

export interface NoteRevisionDetail extends NoteRevisionSummary {
  body: string;
  /** The revision before it (for the diff), when still kept. */
  previous: { version: number; title: string; body: string } | null;
}

export async function getRevision(viewer: NoteViewer, noteId: string, revisionId: string): Promise<NoteRevisionDetail> {
  assertAdult(viewer);
  await ownNoteRow(viewer.id, noteId);
  const r = await prisma.noteRevision.findFirst({ where: { id: revisionId, noteId } });
  if (!r) throw new AppError(404, 'Revision not found');
  const prev = await prisma.noteRevision.findFirst({ where: { noteId, version: { lt: r.version } }, orderBy: { version: 'desc' } });
  return {
    id: r.id, version: r.version, source: r.source, summary: r.summary ?? null, chatId: r.chatId ?? null, title: r.title,
    bodyChars: r.body.length, createdAt: iso(r.createdAt), body: r.body,
    previous: prev ? { version: prev.version, title: prev.title, body: prev.body } : null,
  };
}

/** Restore a kept revision as a NEW revision (nothing is lost — the restore itself can be undone). */
export async function restoreRevision(viewer: NoteViewer, noteId: string, revisionId: string, expectedVersion?: number): Promise<NoteDetail> {
  assertAdult(viewer);
  const note = await ownNoteRow(viewer.id, noteId);
  const r = await prisma.noteRevision.findFirst({ where: { id: revisionId, noteId } });
  if (!r) throw new AppError(404, 'Revision not found');
  if (r.title === note.title && r.body === note.body) return toDetail(note, viewer.id);
  const row = await writeNoteContent(viewer.id, note, { title: r.title, body: r.body }, { source: 'restore', summary: `Restored version ${r.version}` }, expectedVersion);
  return toDetail(row, viewer.id);
}

/**
 * Undo ONE assistant edit (the chat card's Undo): put back the revision before
 * it. Only while that edit is still the latest change — after it the person
 * restores from the note's history instead (409 says so).
 */
export async function undoAssistantEdit(viewer: NoteViewer, noteId: string, version: number): Promise<NoteDetail> {
  assertAdult(viewer);
  const note = await ownNoteRow(viewer.id, noteId);
  const edit = await prisma.noteRevision.findFirst({ where: { noteId, version } });
  if (!edit || edit.source !== 'assistant') throw new AppError(404, 'That edit is not in the note’s history');
  if (note.version !== version) throw new AppError(409, 'The note changed after that edit — restore an earlier version from its history instead.');
  const before = await prisma.noteRevision.findFirst({ where: { noteId, version: { lt: version } }, orderBy: { version: 'desc' } });
  if (!before) throw new AppError(409, 'The version before that edit is no longer kept.');
  const row = await writeNoteContent(viewer.id, note, { title: before.title, body: before.body }, { source: 'restore', summary: `Undid Digby’s edit (back to version ${before.version})` }, version);
  return toDetail(row, viewer.id);
}

// ── Chats ────────────────────────────────────────────────────────────────────

/**
 * The viewer's role on a chat's notes: 'owner' (attach, detach, read),
 * 'reader' (an ACTIVE member of the owner's shared chat — CHAT-14's
 * memberChatAccess: the attached notes are read-only for members), or null
 * (no such chat for them — a 404). A pending invitee, a removed member and a
 * chat that can no longer be shared (ghost, supervisor, coding, agent) all
 * read as strangers. A failed membership read fails closed.
 */
export async function chatNotesRole(viewer: NoteViewer, chatId: string): Promise<'owner' | 'reader' | null> {
  const chat = await prisma.crossModelChat.findFirst({ where: { id: chatId, userId: viewer.id }, select: { id: true } });
  if (chat) return 'owner';
  try {
    const { memberChatAccess } = await import('../shared-chats/chat-members.service');
    return (await memberChatAccess(chatId, viewer.id)) ? 'reader' : null;
  } catch {
    return null;
  }
}

export interface ChatNotesList {
  role: 'owner' | 'reader';
  notes: NoteSummary[];
  max: number;
}

export async function listChatNotes(viewer: NoteViewer, chatId: string): Promise<ChatNotesList> {
  assertAdult(viewer);
  const role = await chatNotesRole(viewer, chatId);
  if (!role) throw new AppError(404, 'Chat not found');
  const links = await prisma.noteChatAttachment.findMany({ where: { chatId }, orderBy: { createdAt: 'asc' }, select: { noteId: true, userId: true } });
  if (!links.length) return { role, notes: [], max: NOTE_LIMITS.attachmentsPerChat };
  const rows = await prisma.note.findMany({ where: { id: { in: links.map((l: { noteId: string }) => l.noteId) }, archivedAt: null }, select: { ...SUMMARY_SELECT, userId: true } });
  const byId = new Map((rows as Array<NoteRow & { userId: string }>).map((r) => [r.id, r]));
  const notes: NoteSummary[] = [];
  for (const l of links as Array<{ noteId: string; userId: string }>) {
    const r = byId.get(l.noteId);
    // A link only ever names a note of the person who attached it (attachNote checks); belt and braces.
    if (r && r.userId === l.userId) notes.push(toSummary(r, 1));
  }
  return { role, notes, max: NOTE_LIMITS.attachmentsPerChat };
}

/**
 * One note attached to a chat, for anyone who can read that chat's notes (its
 * owner, or a member of the owner's shared chat). A member gets the note's
 * title and text read-only — never the owner's other chats it is attached to.
 */
export async function getChatNote(viewer: NoteViewer, chatId: string, noteId: string): Promise<NoteDetail> {
  assertAdult(viewer);
  const role = await chatNotesRole(viewer, chatId);
  if (!role) throw new AppError(404, 'Chat not found');
  const link = await prisma.noteChatAttachment.findFirst({ where: { chatId, noteId }, select: { userId: true } });
  if (!link) throw new AppError(404, 'Note not found');
  const row = await prisma.note.findFirst({ where: { id: noteId, userId: link.userId, archivedAt: null } });
  if (!row) throw new AppError(404, 'Note not found');
  if (role === 'owner') return toDetail(row as NoteRow, viewer.id);
  return { ...toSummary(row as NoteRow, 0), body: (row as NoteRow).body, attachedChats: [] };
}

export async function attachNote(viewer: NoteViewer, chatId: string, noteId: string): Promise<ChatNotesList> {
  assertAdult(viewer);
  const role = await chatNotesRole(viewer, chatId);
  if (!role) throw new AppError(404, 'Chat not found');
  if (role !== 'owner') throw new AppError(403, 'Only the chat’s owner can attach notes.');
  const note = await ownNoteRow(viewer.id, noteId);
  if (note.archivedAt) throw new AppError(409, 'Restore this note from the archive before attaching it.');
  const existing = await prisma.noteChatAttachment.findFirst({ where: { chatId, noteId } });
  if (!existing) {
    const count = await prisma.noteChatAttachment.count({ where: { chatId } });
    if (count >= NOTE_LIMITS.attachmentsPerChat) throw new AppError(409, `A chat can have at most ${NOTE_LIMITS.attachmentsPerChat} notes attached`);
    try {
      await prisma.noteChatAttachment.create({ data: { chatId, noteId, userId: viewer.id } });
    } catch (err: any) {
      if (err?.code !== 'P2002') throw err; // a double-click lost the race — already attached
    }
  }
  return listChatNotes(viewer, chatId);
}

export async function detachNote(viewer: NoteViewer, chatId: string, noteId: string): Promise<ChatNotesList> {
  assertAdult(viewer);
  const role = await chatNotesRole(viewer, chatId);
  if (!role) throw new AppError(404, 'Chat not found');
  if (role !== 'owner') throw new AppError(403, 'Only the chat’s owner can detach notes.');
  await prisma.noteChatAttachment.deleteMany({ where: { chatId, noteId } });
  return listChatNotes(viewer, chatId);
}

/** Attach without the HTTP checks (create_note from a run — the run already owns the chat). Best-effort. */
export async function attachNoteFromRun(userId: string, chatId: string, noteId: string): Promise<boolean> {
  try {
    const count = await prisma.noteChatAttachment.count({ where: { chatId } });
    if (count >= NOTE_LIMITS.attachmentsPerChat) return false;
    await prisma.noteChatAttachment.create({ data: { chatId, noteId, userId } });
    return true;
  } catch {
    return false;
  }
}

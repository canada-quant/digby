/**
 * CHAT-15 — the note tools' executor (list_notes, read_note, create_note,
 * edit_note). coding/agent.ts routes a call here with the run's ToolContext
 * slice; the schemas live in note-tool-schemas.ts.
 *
 * WHO GETS THEM. The chat lead of a signed-in adult's run (notesToolsOffered):
 * never a guest, a Digby Kids account or a delegated worker. Each refusal is
 * repeated here for a by-name call.
 *
 * WRITE GATING (SUP-1 posture):
 *   - create_note — a new note is the user's own new content: no approval
 *     rule governs it (like create_document). Allowed on human turns and on
 *     machine runs (stamped with the run's chat and, in an agent's chat, the
 *     named agent).
 *   - edit_note — a WRITE to existing content: category `documents` in the
 *     approval rules (built-in: allow — "your own files, reversible"; every
 *     edit is a revision the user can undo). A rule can make it ask (a confirm
 *     card) or hand off (the draft, nothing written).
 *   - MACHINE RUNS (schedules, hooks, agent wakes — no human turn behind the
 *     run) may edit, and read, only notes ATTACHED TO THEIR OWN CHAT or notes
 *     CREATED BY THAT NAMED AGENT; anything else is refused. A human turn may
 *     read and edit all of the user's notes.
 *   - GHOST CHATS read notes like any chat but never write one on their own:
 *     create_note and edit_note stage a confirm card, and the note is written
 *     only when the user confirms (the explicit save).
 *   - SHARED CHATS (CHAT-14 hook): a turn a participant started carries a
 *     sharedToolPolicy; it may read only the notes attached to that chat and
 *     never writes (attached notes are read-only for members). CHAT-14's
 *     shared-safe allowlist already leaves these tools out — this is the
 *     second wall.
 *
 * Every result is plain text for the model. edit_note's success result is
 * also a layout contract the chat card parses (frontend lib/note-edit.ts):
 * the header line, then apply_patch's diff shape.
 */

import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import {
  buildHandoffEnvelope, consumeRuleConfirmation, evaluateActionRules, isMachineRun, stageRuleConfirmation, type RuleGateContext,
} from '../action-rules/action-gate';
import { NOTE_LIMITS } from './note-limits';
import { noteEditSummary, parseNoteEditArgs, planNoteEdit, renderNoteDiff, renderNoteEditFailure } from './note-patch';
import { isNoteToolName } from './note-tool-schemas';
import {
  attachNoteFromRun, createNote, normalizeFolder, normalizeTags, NoteConflictError, noteExcerpt, writeNoteContent,
} from './notes.service';

/** The ToolContext slice the note tools read. */
export interface NoteToolContext {
  userId: string;
  sessionId: string;
  userTurnAt?: Date;
  machineTriggered?: boolean;
  permissionMode?: string;
  runId?: string | null;
  /** CHAT-14: set on a turn a shared-chat participant started (structural — any truthy policy). */
  sharedToolPolicy?: unknown;
  /** Set only by the confirm-card path: the owner's click IS the explicit save. */
  ownerConfirmed?: boolean;
}

/** Facts about the run's chat, read once per call. */
interface RunFacts {
  chatId: string | null;
  ghost: boolean;
  agentId: string | null;
  machine: boolean;
  participant: boolean;
}

export const NOTE_MSG = {
  signIn: 'Notes need a signed-in account. Tell the user they can sign in to keep notes.',
  child: 'Notes are not available on this account.',
  worker: 'Notes are only available to the main assistant of a chat.',
  notFound: (id: string) => `No note with id ${id} — call list_notes to find the right one.`,
  participantWrite: 'Only the chat’s owner can create or change notes in this shared conversation; the notes attached here are read-only for everyone else.',
  outOfScope: (id: string) => `Note ${id} is outside this run’s reach: a scheduled or automatic run can read and edit only the notes attached to its own chat, or notes this agent created. Ask the user to attach the note to this chat, or tell them what you would change.`,
  archived: (title: string) => `The note "${title}" is archived. Ask the user to restore it from the Notes page before changing it.`,
  conflict: (title: string) => `The note "${title}" changed while you were editing it (the user or another run saved it). Nothing was written — call read_note and redo the edit on the current text.`,
} as const;

const GHOST_RULE = 'Ghost chat: a note is saved only when you confirm';

function isGuest(ctx: NoteToolContext): boolean {
  const id = String(ctx.userId ?? '').trim();
  return !id || id === 'anonymous' || id.startsWith('anon-') || String(ctx.sessionId ?? '').startsWith('anon-');
}

async function isChild(userId: string): Promise<boolean | null> {
  try {
    const row = await prisma.user.findUnique({ where: { id: userId }, select: { isChild: true } });
    return row?.isChild === true;
  } catch {
    return null;
  }
}

async function runFacts(ctx: NoteToolContext): Promise<RunFacts> {
  let chatId: string | null = null;
  let ghost = false;
  let agentId: string | null = null;
  try {
    const chat = await prisma.crossModelChat.findFirst({ where: { id: ctx.sessionId, userId: ctx.userId }, select: { id: true, ghostMode: true, namedAgentId: true } });
    if (chat) {
      chatId = chat.id;
      const { ghostModeDisabled, isGhostChatRow } = await import('../../digby/chat-agent/ghost-runtime');
      ghost = !ghostModeDisabled() && isGhostChatRow(chat);
      agentId = chat.namedAgentId ?? null;
    }
  } catch (err: any) {
    logger.warn(`note tools: chat lookup failed (${String(err?.message ?? err).slice(0, 80)})`);
  }
  return {
    chatId,
    ghost,
    agentId,
    machine: !ctx.ownerConfirmed && isMachineRun(ctx),
    participant: !ctx.ownerConfirmed && !!ctx.sharedToolPolicy,
  };
}

/** Is a note within reach of a machine / participant run? */
async function inNarrowScope(note: { id: string; createdByAgentId?: string | null }, facts: RunFacts): Promise<boolean> {
  if (facts.machine && !facts.participant && facts.agentId && note.createdByAgentId === facts.agentId) return true;
  if (!facts.chatId) return false;
  const link = await prisma.noteChatAttachment.findFirst({ where: { noteId: note.id, chatId: facts.chatId }, select: { id: true } });
  return !!link;
}

const narrow = (facts: RunFacts) => facts.machine || facts.participant;

const fmtDay = (d: unknown) => {
  const t = d instanceof Date ? d : new Date(String(d));
  return Number.isFinite(t.getTime()) ? t.toISOString().slice(0, 10) : '';
};
const n = (x: number) => x.toLocaleString('en-US');

/** The link the chat renders to open a note on the Notes page. */
export function noteLink(noteId: string): string {
  return `/notes?note=${noteId}`;
}

// ── list_notes ───────────────────────────────────────────────────────────────

async function listNotesTool(ctx: NoteToolContext, facts: RunFacts, args: any): Promise<string> {
  const q = typeof args?.query === 'string' ? args.query.trim().slice(0, NOTE_LIMITS.queryMax) : '';
  const rawLimit = Number(args?.limit);
  const take = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), NOTE_LIMITS.listPage) : 20;
  const attachedIds = facts.chatId
    ? (await prisma.noteChatAttachment.findMany({ where: { chatId: facts.chatId }, select: { noteId: true } })).map((l: { noteId: string }) => l.noteId)
    : [];
  const where: Record<string, unknown> = { userId: ctx.userId, archivedAt: null };
  const and: unknown[] = [];
  if (narrow(facts)) {
    const scope: unknown[] = [{ id: { in: attachedIds } }];
    if (facts.machine && !facts.participant && facts.agentId) scope.push({ createdByAgentId: facts.agentId });
    and.push({ OR: scope });
  }
  if (q) and.push({ OR: [{ title: { contains: q, mode: 'insensitive' } }, { body: { contains: q, mode: 'insensitive' } }] });
  if (and.length) where.AND = and;
  const [rows, total] = await Promise.all([
    prisma.note.findMany({ where, orderBy: [{ pinned: 'desc' }, { updatedAt: 'desc' }], take, select: { id: true, title: true, body: true, folder: true, tags: true, pinned: true, version: true, updatedAt: true } }),
    prisma.note.count({ where }),
  ]);
  const scopeNote = narrow(facts) ? ' (this run can reach only the notes attached to this chat' + (facts.machine && facts.agentId && !facts.participant ? ' and the notes this agent created' : '') + ')' : '';
  if (!rows.length) {
    return q ? `No notes match "${q}"${scopeNote}.` : `The user has no notes yet${scopeNote}. create_note saves one.`;
  }
  const attached = new Set(attachedIds);
  const lines = (rows as any[]).map((r) => {
    const bits = [
      `id ${r.id}`,
      attached.has(r.id) ? 'attached to this chat' : '',
      r.pinned ? 'pinned' : '',
      r.folder ? `folder: ${r.folder}` : '',
      Array.isArray(r.tags) && r.tags.length ? `tags: ${r.tags.join(', ')}` : '',
      `v${r.version}`,
      `updated ${fmtDay(r.updatedAt)}`,
      `${n(String(r.body ?? '').length)} chars`,
    ].filter(Boolean);
    const ex = noteExcerpt(String(r.body ?? ''), 100);
    return `- "${r.title}" · ${bits.join(' · ')}${ex ? `\n  ${ex}` : ''}`;
  });
  return [`Notes${q ? ` matching "${q}"` : ''} (${rows.length} of ${total}, pinned first, then newest)${scopeNote}:`, ...lines].join('\n');
}

// ── read_note ────────────────────────────────────────────────────────────────

async function readNoteTool(ctx: NoteToolContext, facts: RunFacts, args: any): Promise<string> {
  const id = String(args?.noteId ?? '').trim();
  if (!id) return 'read_note needs a noteId — call list_notes first.';
  const rawOffset = args?.offset;
  if (rawOffset !== undefined && rawOffset !== null && (typeof rawOffset !== 'number' || !Number.isInteger(rawOffset) || rawOffset < 0)) {
    return 'read_note: offset must be an integer of 0 or more.';
  }
  const offset = typeof rawOffset === 'number' ? rawOffset : 0;
  const note = await prisma.note.findFirst({ where: { id, userId: ctx.userId } });
  if (!note) return NOTE_MSG.notFound(id);
  if (narrow(facts) && !(await inNarrowScope(note, facts))) return NOTE_MSG.outOfScope(id);
  const body = String(note.body ?? '');
  if (offset > 0 && offset >= body.length) return `Note "${note.title}": offset ${offset} is past the end (${n(body.length)} characters).`;
  const slice = body.slice(offset, offset + NOTE_LIMITS.readMax);
  const end = offset + slice.length;
  const more = end < body.length ? `\n\n[… ${n(body.length - end)} more characters — call read_note with offset ${end} to continue]` : '';
  const meta = [
    `id ${note.id}`,
    `version ${note.version}`,
    note.archivedAt ? 'archived' : '',
    note.folder ? `folder: ${note.folder}` : '',
    Array.isArray(note.tags) && note.tags.length ? `tags: ${note.tags.join(', ')}` : '',
    `updated ${fmtDay(note.updatedAt)}`,
    body.length > slice.length ? `characters ${n(offset)}–${n(end)} of ${n(body.length)}` : `${n(body.length)} characters`,
  ].filter(Boolean).join(' · ');
  return `Note "${note.title}" · ${meta}\n\n${slice || '(empty note)'}${more}`;
}

// ── create_note ──────────────────────────────────────────────────────────────

function createArgs(args: any): { ok: true; title: string; body: string; folder: string | null; tags: string[]; attach: boolean } | { ok: false; message: string } {
  const title = typeof args?.title === 'string' ? args.title.replace(/[\r\n]+/g, ' ').trim() : '';
  const body = typeof args?.body === 'string' ? args.body : '';
  if (!title) return { ok: false, message: 'create_note needs a title (one line).' };
  if (title.length > NOTE_LIMITS.titleMax) return { ok: false, message: `create_note: the title is ${title.length} characters — at most ${NOTE_LIMITS.titleMax}.` };
  if (!body.trim()) return { ok: false, message: 'create_note needs a body (the note in markdown).' };
  if (body.length > NOTE_LIMITS.bodyMax) return { ok: false, message: `create_note: the body is ${n(body.length)} characters — at most ${n(NOTE_LIMITS.bodyMax)}. Save a shorter note.` };
  return { ok: true, title, body, folder: normalizeFolder(args?.folder), tags: normalizeTags(args?.tags), attach: args?.attach !== false };
}

async function createNoteTool(ctx: NoteToolContext, facts: RunFacts, rawArgs: any, gate: RuleGateContext): Promise<string> {
  if (facts.participant) return NOTE_MSG.participantWrite;
  let args = rawArgs;
  const confirmationId = typeof rawArgs?.confirmationId === 'string' ? rawArgs.confirmationId.trim() : '';
  if (confirmationId && !ctx.ownerConfirmed) {
    const c = await consumeRuleConfirmation(gate, 'create_note', confirmationId);
    if (!c.ok) return JSON.stringify({ ok: false, tool: 'create_note', reason: 'confirmation_refused', message: c.message });
    args = c.args;
  }
  const parsed = createArgs(args);
  if (!parsed.ok) return parsed.message;
  // Ghost: never written on the assistant's own say-so — the user confirms (the explicit save).
  if (facts.ghost && !ctx.ownerConfirmed && !confirmationId) {
    return stageRuleConfirmation(gate, 'create_note', args, `Save a new note "${parsed.title}" (${n(parsed.body.length)} characters)`, GHOST_RULE);
  }
  try {
    const note = await createNote(
      { id: ctx.userId },
      { title: parsed.title, body: parsed.body, folder: parsed.folder, tags: parsed.tags },
      { createdVia: 'assistant', chatId: facts.chatId, agentId: facts.agentId },
    );
    const attached = parsed.attach && facts.chatId ? await attachNoteFromRun(ctx.userId, facts.chatId, note.id) : false;
    const where = attached ? ' It is attached to this chat (it rides your context; edit it with edit_note).' : parsed.attach && facts.chatId ? ` It was NOT attached to this chat (a chat holds at most ${NOTE_LIMITS.attachmentsPerChat} notes).` : '';
    return `Created note "${note.title}" · id ${note.id} · version 1 · ${n(note.body.length)} characters. It is on the user's Notes page: [${note.title}](${noteLink(note.id)}).${where}`;
  } catch (err: any) {
    return `create_note failed: ${String(err?.message ?? err)}`;
  }
}

// ── edit_note ────────────────────────────────────────────────────────────────

async function editNoteTool(ctx: NoteToolContext, facts: RunFacts, rawArgs: any, gate: RuleGateContext): Promise<string> {
  if (facts.participant) return NOTE_MSG.participantWrite;
  let args = rawArgs;
  const confirmationId = typeof rawArgs?.confirmationId === 'string' ? rawArgs.confirmationId.trim() : '';
  if (confirmationId && !ctx.ownerConfirmed) {
    const c = await consumeRuleConfirmation(gate, 'edit_note', confirmationId);
    if (!c.ok) return JSON.stringify({ ok: false, tool: 'edit_note', reason: 'confirmation_refused', message: c.message });
    args = c.args;
  }
  const id = String(args?.noteId ?? '').trim();
  if (!id) return 'edit_note needs a noteId — call list_notes first.';
  const note = await prisma.note.findFirst({ where: { id, userId: ctx.userId } });
  if (!note) return NOTE_MSG.notFound(id);
  if (facts.machine && !(await inNarrowScope(note, facts))) return NOTE_MSG.outOfScope(id);
  if (note.archivedAt) return NOTE_MSG.archived(note.title);
  const parsed = parseNoteEditArgs(args);
  if (!parsed.ok) return renderNoteEditFailure(parsed.errors);
  const plan = planNoteEdit(note.body, note.title, parsed.edit);
  if (!plan.ok) return renderNoteEditFailure(plan.problems);
  const summary = noteEditSummary(plan);
  // The approval seam — skipped only for an already-confirmed call.
  if (!confirmationId && !ctx.ownerConfirmed) {
    if (facts.ghost) {
      return stageRuleConfirmation(gate, 'edit_note', args, `Edit the note "${note.title}": ${summary}`, GHOST_RULE);
    }
    const ev = await evaluateActionRules(gate, 'edit_note', args, 'allow');
    if (ev.decision === 'handoff') return buildHandoffEnvelope('edit_note', args, ev);
    if (ev.decision === 'ask') return stageRuleConfirmation(gate, 'edit_note', args, `Edit the note "${note.title}": ${summary}`, ev.triggeredBy);
  }
  try {
    const row = await writeNoteContent(
      ctx.userId,
      note as any,
      { title: plan.title, body: plan.body },
      { source: 'assistant', chatId: facts.chatId, summary },
      note.version,
    );
    return [
      `Edited note "${row.title}" · id ${row.id} · now version ${row.version} (${summary}). Saved as a revision — the user can undo it from this chat or the note's history.`,
      renderNoteDiff(row.title, plan, plan.renamed ? note.title : undefined),
    ].join('\n');
  } catch (err: any) {
    if (err instanceof NoteConflictError) return NOTE_MSG.conflict(note.title);
    return `edit_note failed: ${String(err?.message ?? err)}`;
  }
}

// ── dispatch ─────────────────────────────────────────────────────────────────

/** Execute one note tool call. Never throws. */
export async function executeNoteTool(ctx: NoteToolContext, name: string, args: any): Promise<string> {
  if (!isNoteToolName(name)) return `Unknown note tool "${name}".`;
  if (isGuest(ctx)) return NOTE_MSG.signIn;
  try {
    const child = await isChild(ctx.userId);
    if (child !== false) return child ? NOTE_MSG.child : 'Notes are unavailable right now (the account could not be checked). Try again shortly.';
    const facts = await runFacts(ctx);
    const gate: RuleGateContext = {
      userId: ctx.userId,
      sessionId: ctx.sessionId,
      ...(ctx.userTurnAt ? { userTurnAt: ctx.userTurnAt } : {}),
      ...(ctx.machineTriggered ? { machineTriggered: true } : {}),
      ...(ctx.permissionMode ? { permissionMode: ctx.permissionMode } : {}),
    };
    switch (name) {
      case 'list_notes': return await listNotesTool(ctx, facts, args);
      case 'read_note': return await readNoteTool(ctx, facts, args);
      case 'create_note': return await createNoteTool(ctx, facts, args, gate);
      case 'edit_note': return await editNoteTool(ctx, facts, args, gate);
    }
  } catch (err: any) {
    logger.warn(`note tools: ${name} failed (${String(err?.message ?? err).slice(0, 120)})`);
    return `Tool ${name} failed: ${String(err?.message ?? err).slice(0, 200)}`;
  }
  return `Unknown note tool "${name}".`;
}

/**
 * The confirm card's Confirm (confirmations.controller): the owner clicked it,
 * so the staged create_note / edit_note runs as an explicit save — the ghost
 * gate and the rules already asked. Executes the STORED args.
 */
export async function executeConfirmedNoteTool(userId: string, chatId: string, tool: string, args: any): Promise<string> {
  const { confirmationId: _drop, ...staged } = args && typeof args === 'object' ? args : ({} as any);
  return executeNoteTool({ userId, sessionId: chatId, userTurnAt: new Date(), ownerConfirmed: true }, tool, staged);
}

/**
 * Are the note tools offered on this run? The chat lead of a signed-in adult
 * only — never a guest, a delegated worker or a Digby Kids account. Never
 * throws; fails closed.
 */
export async function notesToolsOffered(input: { userId?: string | null; sessionId: string; role?: string | null; peerResearch?: boolean }): Promise<boolean> {
  try {
    if (input.role && !input.peerResearch) return false;
    if (isGuest({ userId: String(input.userId ?? ''), sessionId: input.sessionId })) return false;
    return (await isChild(String(input.userId))) === false;
  } catch {
    return false;
  }
}

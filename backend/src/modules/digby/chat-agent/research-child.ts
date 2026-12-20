/**
 * RESEARCH IN ITS OWN SLOT — a background research run no longer shares the chat it was asked in
 * (2026-11-24, follow-up to foreground-budget.ts "research is a background task").
 *
 * WHAT WAS MEASURED. A research turn answers with a quick take and its council ran as ONE background
 * round OF THE SAME CHAT. A chat runs one thing at a time, so every message the user typed while the
 * research was working paused it and restarted it from the top afterwards, and the third one stopped it.
 * Three production runs: ~22 min, ~55 min, and one that had not delivered after 40 min — the user was
 * chatting, exactly as the hand-off line invites them to.
 *
 * WHAT THIS DOES. The research round runs in a CHILD chat of its own:
 *   - `createResearchChild` makes the child (same owner, same folder, nested under the parent in the
 *     sidebar, title pinned), seeds it with the tail of the parent's conversation, the question and the
 *     quick take, and the caller arms the SAME continuation round there — so every existing piece of the
 *     round (the queue, the drain, the deploy re-queue, the card, the result row) works unchanged, inside
 *     the child;
 *   - the parent's quick take carries the running card with the same task id and a link to the child
 *     ("Open research" — the council can be watched live there);
 *   - `mirrorResearchChildCard` is called for every card state of the child (task-events.ts
 *     persistTaskCard — the one place every settle path passes): a finished run's findings are copied into
 *     the parent as its own result message, the parent's card flips to done with "Open result", and the
 *     child is archived; a failed run posts the honest line; a stopped run shows as stopped.
 * The parent chat is idle the whole time: a message typed there is answered on its own stream and never
 * touches the research.
 *
 * Research child tasks carry the id prefix `rc-`, so the mirror costs nothing for any other card.
 *
 * OPEN RUNS ARE LISTED (2026-11-24, research-rearm.ts). A research run is one background round, and a round that
 * dies with its process — a box stopped for maintenance, an out-of-memory kill — leaves no trace: nothing queued,
 * nothing running, both cards "running" forever (seen on production the day this shipped). Every child is therefore
 * listed while its run is open (`registerOpenResearch` at creation, `closeOpenResearch` when the card settles) so a
 * sweep can find the ones nothing is working on and start them again.
 * Fail-open: a child that cannot be created ⇒ the caller arms the same-chat round, as before.
 * Kill switch RESEARCH_CHILD_CHAT_DISABLED=1 — research runs as a background round of the same chat.
 */
import { randomUUID } from 'crypto';
import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import { sanitizePgJson, sanitizePgText } from './pg-sanitize';
import { storeCreate, storeDelete, storeGet, storeListNamespace, storePut } from '../../crossmodel/memory/context-store';
import { buildTaskEvent, emitTaskEvent, persistTaskCard, type TaskEvent } from './task-events';
import { CONTINUATION_RESULT_KIND, RESEARCH_FAILED_LINE, continuationCardCopy } from './turn-continuation';
import { scrubContinuationReplyIds } from './chat-voice';

const SOURCE = 'research-child';

export const RESEARCH_CHILD_CHAT_DISABLED_ENV = 'RESEARCH_CHILD_CHAT_DISABLED';

export function researchChildChatDisabled(env: Record<string, string | undefined> = process.env): boolean {
  return String(env[RESEARCH_CHILD_CHAT_DISABLED_ENV] ?? '').trim() === '1';
}

/** Task ids of research runs that live in a child chat. */
export const RESEARCH_CHILD_TASK_PREFIX = 'rc-';
export const newResearchChildTaskId = (): string => `${RESEARCH_CHILD_TASK_PREFIX}${randomUUID()}`;
export function isResearchChildTaskId(id: unknown): boolean {
  return typeof id === 'string' && id.startsWith(RESEARCH_CHILD_TASK_PREFIX);
}

/** Context-store namespace kind: [childChatId, this] / 'link' + 'delivered'. Chat-scoped (cleared with the child). */
export const RESEARCH_CHILD_STORE_KIND = 'research-child';
/** How much of the parent's conversation the child starts with (rows before the question; each clipped). */
export const RESEARCH_CHILD_SEED_ROWS = 6;
export const RESEARCH_CHILD_SEED_ROW_CHARS = 6_000;
/** metadata.kind of the child's anchor row (the quick take, copied). */
export const RESEARCH_QUICK_TAKE_KIND = 'research_quick_take';
export const RESEARCH_STOPPED_NOTE = 'The research run was stopped before it finished.';

const MACHINE_ORIGINS: ReadonlySet<string> = new Set(['schedule', 'hook', 'agent', 'machine', 'webhook']);

/** "Research · <the question's first words>" — pure. */
export function researchChildTitle(question: string): string {
  const head = String(question ?? '').replace(/\s+/g, ' ').trim();
  const clipped = head.length > 60 ? `${head.slice(0, 57).trimEnd()}…` : head;
  return clipped ? `Research · ${clipped}` : 'Research';
}

export interface ResearchChildLink {
  v: 1;
  childChatId: string;
  parentChatId: string;
  /** The parent's quick-take row — the card's anchor there. */
  parentRowId: string;
  userId: string;
  taskId: string;
  createdAt: string;
}

/**
 * The list of research runs that have not settled: one row per child chat under ONE fixed namespace, so the
 * recovery sweep reads a handful of rows instead of searching the message table. A row is the whole recipe for
 * starting the run again (ids only — the question and the quick take are read from the child's own rows).
 */
export const RESEARCH_OPEN_NAMESPACE: string[] = ['instance', 'research-open'];
export const RESEARCH_OPEN_LIST_MAX = 200;

export interface OpenResearchEntry {
  v: 1;
  childChatId: string;
  parentChatId: string;
  userId: string;
  taskId: string;
  /** The child's quick-take row — the round's card anchor. */
  anchorRowId: string;
  /** The asking chat's quick-take row — its card's anchor (the child's own link row is deleted with the child). */
  parentRowId?: string;
  /** When the task started (the card's clock). */
  createdAt: string;
  /** How many times the sweep has started this run again. */
  rearms: number;
  /** When the sweep last started it again (the grace is counted from here). */
  lastArmedAt?: string;
  /** When a sweep first saw nothing working on it — a restart needs a SECOND such sighting (research-rearm.ts). */
  idleSeenAt?: string;
}

function isOpenResearchEntry(v: unknown): v is OpenResearchEntry {
  const e = v as OpenResearchEntry | null;
  return !!e && e.v === 1 && typeof e.childChatId === 'string' && typeof e.parentChatId === 'string' && typeof e.userId === 'string'
    && typeof e.taskId === 'string' && typeof e.anchorRowId === 'string' && typeof e.createdAt === 'string';
}

/** List a child as an open research run. Best-effort: an unlisted run simply has no recovery (as before). */
export async function registerOpenResearch(entry: Omit<OpenResearchEntry, 'v' | 'rearms'> & { rearms?: number }): Promise<boolean> {
  try {
    await storePut(RESEARCH_OPEN_NAMESPACE, entry.childChatId, { v: 1, rearms: 0, ...entry } as unknown as Record<string, unknown>);
    return true;
  } catch (err: any) {
    logger.warn(`${SOURCE}: could not list research chat ${entry.childChatId.slice(0, 8)} as open (it runs, but a killed run would not be restarted): ${err?.message ?? err}`, { source: SOURCE });
    return false;
  }
}

/** Rewrite a listed run with a patch (`null` removes a field). Never throws — returns whether it was written. */
export async function updateOpenResearch(entry: OpenResearchEntry, patch: { rearms?: number; lastArmedAt?: string | null; idleSeenAt?: string | null }): Promise<boolean> {
  try {
    const next: Record<string, unknown> = { ...entry };
    for (const [k, v] of Object.entries(patch)) {
      if (v === null) delete next[k];
      else if (v !== undefined) next[k] = v;
    }
    await storePut(RESEARCH_OPEN_NAMESPACE, entry.childChatId, next);
    return true;
  } catch { return false; }
}

/** The run settled (or was stopped) — take it off the list. Never throws. */
export async function closeOpenResearch(childChatId: string): Promise<void> {
  try { await storeDelete(RESEARCH_OPEN_NAMESPACE, childChatId); } catch { /* the sweep drops a settled entry itself */ }
}

/** Every listed open run (oldest first, bounded). Throws on a store error — the sweep must not read that as "none". */
export async function listOpenResearch(): Promise<OpenResearchEntry[]> {
  const rows = await storeListNamespace<unknown>(RESEARCH_OPEN_NAMESPACE, { limit: RESEARCH_OPEN_LIST_MAX });
  return rows.map((r) => r.value).filter(isOpenResearchEntry);
}

export interface ResearchChildSeedRow { role: 'user' | 'assistant'; content: string }

/**
 * The rows a child starts with — pure. `history` is the parent's newest rows (any order is fine as long as
 * it is chronological); machine traffic and empty rows are dropped, the question itself (already a row of
 * the parent) is not repeated, each row is clipped.
 */
export function researchChildSeedRows(history: ReadonlyArray<{ role?: unknown; content?: unknown; metadata?: unknown }>, question: string): ResearchChildSeedRow[] {
  const q = String(question ?? '').trim();
  const usable: ResearchChildSeedRow[] = [];
  for (const r of history ?? []) {
    const role = r?.role === 'user' || r?.role === 'assistant' ? r.role : null;
    const content = typeof r?.content === 'string' ? r.content.trim() : '';
    if (!role || !content) continue;
    const origin = (r?.metadata as { origin?: unknown } | null | undefined)?.origin;
    if (typeof origin === 'string' && MACHINE_ORIGINS.has(origin)) continue;
    usable.push({ role, content: content.length > RESEARCH_CHILD_SEED_ROW_CHARS ? `${content.slice(0, RESEARCH_CHILD_SEED_ROW_CHARS)}…` : content });
  }
  // The turn's own user row is already persisted on the parent — the child gets the question as its own row.
  while (usable.length && usable[usable.length - 1].role === 'user' && usable[usable.length - 1].content === q) usable.pop();
  return usable.slice(-RESEARCH_CHILD_SEED_ROWS);
}

export interface CreateResearchChildInput {
  parentChatId: string;
  userId: string;
  /** The parent's quick-take row id (planned — it is persisted right after). */
  parentRowId: string;
  question: string;
  quickTake: string;
  taskId: string;
  now?: () => Date;
}

export interface ResearchChild {
  childChatId: string;
  /** The child's quick-take row — the round's card anchor (ContinuationRun.ofMessageId) there. */
  anchorRowId: string;
  startedAt: string;
}

/**
 * Create the child chat, seed it, put the running card on its anchor row and record the link.
 * Returns null on ANY failure (the caller then arms the same-chat round) — never throws.
 */
export async function createResearchChild(input: CreateResearchChildInput): Promise<ResearchChild | null> {
  if (researchChildChatDisabled()) return null;
  const now = (input.now ?? (() => new Date()))();
  let childChatId: string | null = null;
  try {
    const parent = await prisma.crossModelChat.findUnique({
      where: { id: input.parentChatId },
      select: { userId: true, projectId: true, assistantId: true, isSupervisor: true, isProjectSupervisor: true, ghostMode: true },
    });
    if (!parent || parent.userId !== input.userId || parent.isSupervisor || parent.isProjectSupervisor || parent.ghostMode) return null;
    const history = await prisma.crossModelMessage.findMany({
      where: { chatId: input.parentChatId, role: { in: ['user', 'assistant'] } },
      orderBy: { createdAt: 'desc' },
      take: RESEARCH_CHILD_SEED_ROWS * 2 + 2,
      select: { role: true, content: true, metadata: true },
    });
    const seeds = researchChildSeedRows([...history].reverse(), input.question);
    const child = await prisma.crossModelChat.create({
      data: {
        title: researchChildTitle(input.question),
        mode: 'auto',
        userId: input.userId,
        ...(parent.projectId ? { projectId: parent.projectId } : {}),
        ...(parent.assistantId ? { assistantId: parent.assistantId } : {}),
        // Display-only nesting under the chat that asked — never parentChatId (lineage / hooks / autonomy read that).
        displayParentChatId: input.parentChatId,
        titlePinned: true,
      },
      select: { id: true },
    });
    childChatId = child.id;
    const anchorRowId = randomUUID();
    // Explicit, strictly increasing createdAt — the transcript orders by it.
    const t0 = now.getTime() - (seeds.length + 2) * 1000;
    const stamp = { researchChildOf: input.parentChatId };
    const rows = [
      ...seeds.map((s, i) => ({ id: randomUUID(), chatId: child.id, role: s.role, content: s.content, metadata: stamp as object, createdAt: new Date(t0 + i * 1000) })),
      { id: randomUUID(), chatId: child.id, role: 'user', content: input.question, metadata: { ...stamp, researchQuestion: true } as object, createdAt: new Date(t0 + seeds.length * 1000) },
      {
        id: anchorRowId, chatId: child.id, role: 'assistant', content: input.quickTake,
        parts: [{ type: 'text', text: input.quickTake }] as object[],
        metadata: { ...stamp, kind: RESEARCH_QUICK_TAKE_KIND } as object,
        createdAt: new Date(t0 + (seeds.length + 1) * 1000),
      },
    ];
    // Ticket f62012e3: content/parts/metadata are text/jsonb — question, quick-take
    // and seed content are user/model text that can carry NUL or lone surrogates;
    // sanitize each row so the child chat is never half-created.
    const safeRows = rows.map((r) => ({
      ...r,
      content: sanitizePgText(r.content),
      metadata: sanitizePgJson(r.metadata),
      ...(Array.isArray((r as { parts?: unknown[] }).parts) ? { parts: sanitizePgJson((r as { parts?: unknown[] }).parts) } : {}),
    }));
    await prisma.crossModelMessage.createMany({ data: safeRows as any });
    const startedAt = now.toISOString();
    const link: ResearchChildLink = { v: 1, childChatId: child.id, parentChatId: input.parentChatId, parentRowId: input.parentRowId, userId: input.userId, taskId: input.taskId, createdAt: startedAt };
    await storePut([child.id, RESEARCH_CHILD_STORE_KIND], 'link', link as unknown as Record<string, unknown>);
    // Listed as open from here until its card settles — the recovery sweep's only way to find a run that died.
    await registerOpenResearch({ childChatId: child.id, parentChatId: input.parentChatId, userId: input.userId, taskId: input.taskId, anchorRowId, parentRowId: input.parentRowId, createdAt: startedAt });
    const copy = continuationCardCopy({ reason: 'research_handoff' });
    await persistTaskCard(child.id, buildTaskEvent({ taskId: input.taskId, chatId: child.id, kind: 'continuation', status: 'running', title: copy.title, startedAt, note: copy.running }), { messageId: anchorRowId, skipMirror: true });
    void import('../platform/chat-events').then((m) => m.publishChatListEvent(input.userId, { kind: 'chat.created', chatId: child.id })).catch(() => {});
    return { childChatId: child.id, anchorRowId, startedAt };
  } catch (err: any) {
    logger.warn(`${SOURCE}: could not create the research chat for ${input.parentChatId.slice(0, 8)} (the research runs in the same chat instead): ${err?.message ?? err}`, { source: SOURCE });
    // Never leave a half-made chat behind in the user's list.
    if (childChatId) {
      await closeOpenResearch(childChatId);
      await prisma.crossModelChat.delete({ where: { id: childChatId } }).catch(() => {});
    }
    return null;
  }
}

/** Undo a child whose round could not be armed (the caller falls back to the same-chat round). Never throws. */
export async function discardResearchChild(childChatId: string): Promise<void> {
  await closeOpenResearch(childChatId);
  try { await prisma.crossModelChat.delete({ where: { id: childChatId } }); } catch { /* best-effort */ }
}

export async function readResearchChildLink(childChatId: string): Promise<ResearchChildLink | null> {
  try {
    const link = await storeGet<ResearchChildLink>([childChatId, RESEARCH_CHILD_STORE_KIND], 'link');
    return link && link.v === 1 && typeof link.parentChatId === 'string' && typeof link.taskId === 'string' ? link : null;
  } catch { return null; }
}

/** The result-row metadata fields worth carrying to the parent's copy (never chips, cards, ux timings or depth plans). */
const RESULT_META_KEEP = ['models', 'modelLabels', 'mode', 'engine', 'synthesisTime', 'webSearch', 'sources'] as const;

export type ResearchMirrorOutcome = 'not_research_child' | 'no_link' | 'running' | 'delivered' | 'already_delivered' | 'failed' | 'waiting' | 'error';

/**
 * Carry one card state of a research child into the chat that asked. Called for EVERY persisted card of a
 * chat (task-events.ts) — returns at once for anything that is not a research child's card.
 * Idempotent: the findings are copied once (a store claim); a repeated terminal state only re-flips the card.
 */
export async function mirrorResearchChildCard(childChatId: string, card: TaskEvent): Promise<ResearchMirrorOutcome> {
  if (!isResearchChildTaskId(card?.taskId) || card.kind !== 'continuation') return 'not_research_child';
  try {
    const link = await readResearchChildLink(childChatId);
    if (!link || link.taskId !== card.taskId || link.childChatId !== childChatId) return 'no_link';
    const parent = link.parentChatId;
    const base = {
      taskId: card.taskId, chatId: parent, childChatId, kind: 'continuation' as const, title: card.title,
      steps: card.steps, receipts: card.receipts, spendUsd: card.spendUsd, startedAt: card.startedAt,
      ...(card.updates?.length ? { updates: card.updates } : {}),
    };
    const flip = async (payload: TaskEvent): Promise<void> => {
      await persistTaskCard(parent, payload, { messageId: link.parentRowId, skipMirror: true });
      emitTaskEvent(parent, payload);
    };
    if (card.status === 'running') {
      await flip(buildTaskEvent({ ...base, status: 'running', ...(card.note ? { note: card.note } : {}) }));
      return 'running';
    }
    // Settled, failed or stopped by the user: nothing is left to restart. (Before the delivery, so a delivery that
    // throws can never leave a finished run listed as open.)
    await closeOpenResearch(childChatId);
    // A state with a posted row (findings, a partial, a question) or a failure delivers ONE message to the parent.
    const delivers = card.status === 'done' || card.status === 'failed' || !!card.resultMessageId;
    let parentResultRowId: string | null = null;
    let first = false;
    if (delivers) {
      first = await storeCreate([childChatId, RESEARCH_CHILD_STORE_KIND], 'delivered', { at: new Date().toISOString(), status: card.status });
      if (first) {
        const src = card.resultMessageId
          ? await prisma.crossModelMessage.findFirst({ where: { id: card.resultMessageId, chatId: childChatId, role: 'assistant' }, select: { content: true, metadata: true } })
          : null;
        const content = (src?.content && src.content.trim()) || (card.status === 'failed' ? (card.note || RESEARCH_FAILED_LINE) : '');
        if (content) {
          // Ticket 56c994b3 (reply_clutter_drift): a research child's findings
          // post into the parent human chat as a continuation result — the same
          // deterministic raw-UUID shortening as the main continuation reply
          // (code blocks, markdown link destinations, reference definitions and
          // bare URLs untouched — see chat-voice.ts scrubContinuationReplyIds).
          const cleanContent = scrubContinuationReplyIds(content);
          const srcMeta = src?.metadata && typeof src.metadata === 'object' ? (src.metadata as Record<string, unknown>) : {};
          const kept: Record<string, unknown> = {};
          for (const k of RESULT_META_KEEP) if (srcMeta[k] !== undefined) kept[k] = srcMeta[k];
          const row = await prisma.crossModelMessage.create({
            data: {
              chatId: parent, role: 'assistant', content: sanitizePgText(cleanContent), // ticket f62012e3: content/metadata/parts from the child run
              parts: sanitizePgJson([{ type: 'text', text: cleanContent }]) as object[],
              metadata: sanitizePgJson({
                ...kept,
                kind: CONTINUATION_RESULT_KIND,
                continuation: { taskId: card.taskId, round: 1, maxRounds: 1, ofMessageId: link.parentRowId, reason: 'research_handoff' },
                researchChild: { chatId: childChatId, ...(card.resultMessageId ? { messageId: card.resultMessageId } : {}) },
              } as object),
            },
            select: { id: true },
          });
          parentResultRowId = row.id;
          await storePut([childChatId, RESEARCH_CHILD_STORE_KIND], 'delivered', { at: new Date().toISOString(), status: card.status, parentResultRowId });
          await prisma.crossModelChat.update({ where: { id: parent }, data: { updatedAt: new Date() } }).catch(() => {});
          void import('../platform/chat-events').then((m) => m.publishChatListEvent(link.userId, { kind: 'chat.message', chatId: parent })).catch(() => {});
        }
      } else {
        const prior = await storeGet<{ parentResultRowId?: string }>([childChatId, RESEARCH_CHILD_STORE_KIND], 'delivered').catch(() => null);
        parentResultRowId = typeof prior?.parentResultRowId === 'string' ? prior.parentResultRowId : null;
      }
    }
    await flip(buildTaskEvent({
      ...base, status: card.status,
      note: card.note || (card.status === 'waiting_user' ? RESEARCH_STOPPED_NOTE : continuationCardCopy({ reason: 'research_handoff' })[card.status === 'failed' ? 'failed' : 'done']),
      ...(parentResultRowId ? { resultMessageId: parentResultRowId } : {}),
    }));
    // A finished (or failed) run leaves the user's list; the card still opens it by id.
    if (first && (card.status === 'done' || card.status === 'failed')) {
      await prisma.crossModelChat.update({ where: { id: childChatId }, data: { archivedAt: new Date() } }).catch(() => {});
      void import('../platform/chat-events').then((m) => m.publishChatListEvent(link.userId, { kind: 'chat.archived', chatId: childChatId })).catch(() => {});
    }
    logger.info(`${SOURCE}: research ${card.taskId.slice(0, 11)} ${card.status} — ${first ? 'delivered to' : 'card refreshed on'} ${parent.slice(0, 8)}${parentResultRowId ? ` (row ${parentResultRowId.slice(0, 8)})` : ''}`, { source: SOURCE });
    if (card.status === 'failed') return 'failed';
    if (card.status === 'waiting_user') return 'waiting';
    return first ? 'delivered' : 'already_delivered';
  } catch (err: any) {
    logger.warn(`${SOURCE}: mirror of ${String(card?.taskId).slice(0, 11)} (${card?.status}) from ${childChatId.slice(0, 8)} failed (non-fatal): ${err?.message ?? err}`, { source: SOURCE });
    return 'error';
  }
}

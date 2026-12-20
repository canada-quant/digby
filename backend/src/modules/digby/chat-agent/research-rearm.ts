/**
 * A RESEARCH RUN THAT DIED IS STARTED AGAIN (2026-11-24, owner: "recover lost research").
 *
 * WHAT WAS SEEN. On the day research moved into a chat of its own (research-child.ts) a production run was
 * never delivered: a deploy restarted it once (the graceful re-queue worked), then the box was stopped for
 * maintenance and the run died with its process. A background round has no durable state while it runs — its
 * queue row is deleted when it starts and its harness prompt is never a transcript row — so afterwards nothing
 * was queued, nothing was running, and both cards said "running" for good. Every recovery rule the orphan
 * sweeper already had looks for something left behind (an old queue row, an unanswered user row, a deploy
 * notice, a re-queue entry). A killed round leaves nothing.
 *
 * WHAT THIS DOES. Research children are listed while their run is open (research-child.ts
 * registerOpenResearch). On every orphan-sweep tick each listed run is checked, in this order:
 *   1. younger than the grace (counted from its creation, or from the last restart) → leave it;
 *   2. the child chat is busy (strict probe — an unreadable probe aborts the pass, it never reads as idle),
 *      has a queued row, or has a deploy re-queue entry waiting → something is already working on it;
 *   3. the child's card is no longer "running" → take it off the list; the child was deleted → the same, and
 *      the asking chat's card (which would otherwise say "running" for good) reads as stopped;
 *   4. otherwise nothing is working on it. The FIRST such sighting is only recorded; the run is treated as lost
 *      when a later pass (≥ 90 s on) sees the same thing. One sighting is not enough to start a second research
 *      run: the busy marker of a live run on another box can lapse for a few seconds during a Redis hiccup.
 *   5. LOST — unless the run in fact FINISHED: a result row of this task already sits in the child (the run posted
 *      its findings and the card write after it was lost). Then nothing is run again; the card is settled from
 *      that row, which delivers it to the chat that asked. (A row that says the run failed settles it as failed.)
 *      Otherwise, with restarts left, the SAME round is armed again in the child (same task id, same card, the
 *      question and the quick take read from the child's own rows) and the queue is drained. With none left —
 *      or when the child was archived, or its rows cannot be read — the card is settled as failed, which posts
 *      the honest line in the chat that asked (the card mirror) and returns the research slot the send reserved.
 * One process restarts a given run at a time (a Redis claim), and a restart that turns out to be one too many
 * is harmless: a queued research round whose card has already settled is dropped at drain time
 * (chat-agent.service drainChatQueue), so findings are never produced or posted twice.
 *
 * Recovery time: a run killed at T is seen idle by the next tick (≤ 2 min), confirmed by the one after and
 * started again — about 2–4 minutes, once it is past its grace.
 *
 * RUNS THAT WERE ALREADY STUCK. The listing is written when a research chat is created, so the runs lost on the
 * day this shipped (created before it) were on no list. `backfillOpenResearch` finds them once per process every
 * few hours: recent research chats (pinned title "Research · …", not archived) that are not listed, whose link
 * row exists, whose findings were never delivered and whose anchor card still says "running" are listed — and the
 * sweep then treats them like any other. It reads the chat table's own columns and the store's link row only; it
 * is transitional (a chat created after this deploy is always listed) and goes away with the release switch.
 *
 * Nothing here runs a model or reads a message body beyond the two rows it copies into the prompt.
 * Kill switch RESEARCH_REARM_DISABLED=1 — a killed research run stays as it is (cards "running"), as before.
 * RESEARCH_REARM_GRACE_MS (default 5 min) and RESEARCH_REARM_MAX (default 2 restarts) tune it.
 */
import logger from '../../../utils/logger';
import type { OpenResearchEntry } from './research-child';

const SOURCE = 'research-rearm';

export const RESEARCH_REARM_DISABLED_ENV = 'RESEARCH_REARM_DISABLED';
export const RESEARCH_REARM_GRACE_MS_ENV = 'RESEARCH_REARM_GRACE_MS';
export const RESEARCH_REARM_MAX_ENV = 'RESEARCH_REARM_MAX';
/** A run this long without a live process, a queued row or a settled card is lost (the sweep ticks every 2 min). */
export const RESEARCH_REARM_GRACE_MS_DEFAULT = 5 * 60_000;
/** Restarts per research run before it is told to the user as failed. */
export const RESEARCH_REARM_MAX_DEFAULT = 2;
/** A restart needs two idle sightings at least this far apart (the sweep ticks every 2 min — so, two ticks). */
export const RESEARCH_REARM_CONFIRM_MS = 90_000;
/** One process restarts a run at a time; the claim outlives a drain that is slow to claim the chat. */
export const RESEARCH_REARM_CLAIM_MS = 4 * 60_000;
/** What the restarted round is told (appended to the research brief). True as far as the harness knows — no more. */
// (2026-11-24, run-checkpoint.ts: a restarted run that finds its saved state continues from it and never reads this
// prompt — the note only speaks to a run that has to start over.)
export const RESEARCH_REARM_NOTE = 'An earlier run of this research was interrupted before it finished (the process it ran on was stopped) and nothing from it was posted. If nothing above shows where it had got to, run the research again from the question.';

type Env = Record<string, string | undefined>;

export function researchRearmDisabled(env: Env = process.env): boolean {
  return String(env[RESEARCH_REARM_DISABLED_ENV] ?? '').trim() === '1';
}

/** The grace in ms: the env value when it is a number ≥ 30 s, else the default (a junk value never means "at once"). */
export function researchRearmGraceMs(env: Env = process.env): number {
  const n = Number(env[RESEARCH_REARM_GRACE_MS_ENV]);
  return Number.isFinite(n) && n >= 30_000 ? Math.floor(n) : RESEARCH_REARM_GRACE_MS_DEFAULT;
}

/** Restarts allowed per run: 0..5 (0 = never restart — a lost run is told as failed at once). */
export function researchRearmMax(env: Env = process.env): number {
  const raw = String(env[RESEARCH_REARM_MAX_ENV] ?? '').trim();
  if (!raw) return RESEARCH_REARM_MAX_DEFAULT;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.min(5, Math.floor(n)) : RESEARCH_REARM_MAX_DEFAULT;
}

export type ResearchCardState = 'running' | 'settled' | 'missing';
export const RESEARCH_CHAT_DELETED_NOTE = 'The research chat was deleted before the run finished.';

/**
 * The state of a task's card on its anchor row: 'running', 'settled' (any other status), or 'missing' (no such
 * row / another task's card). THROWS on a read error — a caller must never read a database hiccup as "settled".
 */
export async function researchCardState(chatId: string, stash: { taskId: string; ofMessageId: string }): Promise<ResearchCardState> {
  const prisma = (await import('../../../config/database')).default;
  const row = await prisma.crossModelMessage.findUnique({ where: { id: stash.ofMessageId }, select: { chatId: true, metadata: true } });
  if (!row || row.chatId !== chatId) return 'missing';
  const task = (row.metadata as { task?: { taskId?: unknown; status?: unknown } } | null)?.task;
  if (!task || task.taskId !== stash.taskId) return 'missing';
  return task.status === 'running' ? 'running' : 'settled';
}

/**
 * Drain-time guard (chat-agent.service drainChatQueue): true when a queued research round must NOT run because
 * its card already settled — the run it duplicates finished, failed or was stopped. A read error or a missing
 * card reads as "run it" (the round is the user's own ask; dropping it on a hiccup would lose it).
 */
export async function researchRoundAlreadySettled(chatId: string, stash: { taskId: string; ofMessageId: string }, env: Env = process.env): Promise<boolean> {
  if (researchRearmDisabled(env) || !String(stash?.taskId ?? '').startsWith('rc-')) return false;
  try { return (await researchCardState(chatId, stash)) === 'settled'; } catch { return false; }
}

export type ResearchRearmOutcome =
  /** Inside the grace. */
  | 'young'
  /** Something is working on it (a live run / a queued row / a deploy re-queue entry). */
  | 'busy' | 'queued' | 'requeue_pending'
  /** Off the list: the child is gone, or its card settled. */
  | 'gone' | 'settled'
  /** Nothing is working on it — first sighting recorded, a later pass confirms. */
  | 'suspect'
  /** Another process holds the restart claim. */
  | 'claimed'
  /** Started again. */
  | 'rearmed'
  /** The run had finished (its result row exists) — the card was settled from it; nothing was run again. */
  | 'delivered_late'
  /** Told to the user as failed (restarts spent / the child archived / its rows unreadable). */
  | 'failed'
  /** The restart could not be queued — retried on a later pass, not counted. */
  | 'arm_failed';

export interface ResearchRearmDeps {
  now: () => Date;
  /** STRICT busy probe — throws when it cannot tell (the pass aborts; never read as idle). */
  isBusy: (chatId: string) => Promise<boolean>;
  hasQueued: (chatId: string) => Promise<boolean>;
  /** A deploy re-queue entry for this chat is waiting (the graceful path owns the restart). */
  requeuePending: (chatId: string) => Promise<boolean>;
  chat: (chatId: string) => Promise<{ archived: boolean } | null>;
  /** The card on the child's anchor row for this task. Throws on a read error. */
  cardState: (entry: OpenResearchEntry) => Promise<ResearchCardState>;
  claim: (chatId: string) => Promise<boolean>;
  /** A result row this task already posted in the child (the run finished or failed and only its card write was lost). */
  postedResult: (entry: OpenResearchEntry) => Promise<{ rowId: string; failed: boolean } | null>;
  /** Settle the child's card as done from that row (the mirror delivers it to the asking chat). */
  settleDone: (entry: OpenResearchEntry, rowId: string) => Promise<void>;
  /** The question and the quick take, from the child's own rows; null when either is missing. */
  rows: (entry: OpenResearchEntry) => Promise<{ question: string; quickTake: string } | null>;
  /** Queue the same round again. Throws when it could not be queued. */
  arm: (entry: OpenResearchEntry, rows: { question: string; quickTake: string }) => Promise<void>;
  /** Rewrite the listed run (`null` removes a field). */
  update: (entry: OpenResearchEntry, patch: { rearms?: number; lastArmedAt?: string | null; idleSeenAt?: string | null }) => Promise<unknown>;
  close: (childChatId: string) => Promise<void>;
  /** The child was deleted: the asking chat's card, if it still says running, reads as stopped. */
  settleParentStopped: (entry: OpenResearchEntry) => Promise<void>;
  /** Settle the child's card as failed (the mirror tells the asking chat) and return the reserved slot. */
  settleFailed: (entry: OpenResearchEntry) => Promise<void>;
  drain: (chatId: string, userId: string) => void;
  record?: (row: { outcome: ResearchRearmOutcome; rearms: number; ageMs: number; childChatId: string; why?: string }) => void;
  env?: Env;
}

/** Ms since the run was created or last restarted. A junk stamp reads as "very old" (the other checks still gate). */
export function researchEntryAgeMs(entry: Pick<OpenResearchEntry, 'createdAt' | 'lastArmedAt'>, now: Date): number {
  const t = new Date(entry.lastArmedAt ?? entry.createdAt).getTime();
  return Number.isFinite(t) ? Math.max(0, now.getTime() - t) : Number.MAX_SAFE_INTEGER;
}

/**
 * One listed run. Throws only what the STRICT probe / the card read throw (the caller ends the pass).
 * Order matters: busy is probed BEFORE the card is read — a live run saves its result before it releases the
 * chat, so "idle" guarantees the card read is the final state, never a run about to settle.
 */
export async function rearmOneResearchRun(entry: OpenResearchEntry, deps: ResearchRearmDeps): Promise<ResearchRearmOutcome> {
  const env = deps.env ?? process.env;
  const now = deps.now();
  const ageMs = researchEntryAgeMs(entry, now);
  const rearms = Math.max(0, Math.floor(Number(entry.rearms) || 0));
  const done = (outcome: ResearchRearmOutcome, why?: string): ResearchRearmOutcome => {
    // The quiet outcomes (young / busy / queued) are every tick of every healthy run — not worth a row.
    if (outcome !== 'young' && outcome !== 'busy' && outcome !== 'queued' && outcome !== 'claimed') {
      try { deps.record?.({ outcome, rearms, ageMs, childChatId: entry.childChatId, ...(why ? { why } : {}) }); } catch { /* telemetry never matters here */ }
    }
    return outcome;
  };
  if (ageMs < researchRearmGraceMs(env)) return done('young');
  // Something is working on it — and an idle sighting recorded earlier no longer counts toward a restart.
  const alive = async (outcome: 'busy' | 'queued' | 'requeue_pending'): Promise<ResearchRearmOutcome> => {
    if (entry.idleSeenAt) await deps.update(entry, { idleSeenAt: null });
    return done(outcome);
  };
  if (await deps.isBusy(entry.childChatId)) return alive('busy');
  if (await deps.hasQueued(entry.childChatId)) return alive('queued');
  if (await deps.requeuePending(entry.childChatId)) return alive('requeue_pending');
  const chat = await deps.chat(entry.childChatId);
  if (!chat) {
    await deps.close(entry.childChatId);
    await deps.settleParentStopped(entry);
    return done('gone');
  }
  const card = await deps.cardState(entry);
  if (card !== 'running') { await deps.close(entry.childChatId); return done('settled', card); }
  // Nothing running, nothing queued, the card still says running. Once is not proof (see the header).
  const seen = entry.idleSeenAt ? new Date(entry.idleSeenAt).getTime() : NaN;
  if (!Number.isFinite(seen) || now.getTime() - seen < RESEARCH_REARM_CONFIRM_MS) {
    if (!Number.isFinite(seen)) await deps.update(entry, { idleSeenAt: now.toISOString() });
    return done('suspect');
  }
  if (!(await deps.claim(entry.childChatId))) return done('claimed');
  // Nothing is working on it. Did it in fact finish? (the result row is written before the card that announces it)
  const posted = await deps.postedResult(entry);
  if (posted) {
    if (posted.failed) { await deps.settleFailed(entry); return done('failed', 'failed_row'); }
    await deps.settleDone(entry, posted.rowId);
    logger.info(`${SOURCE}: research ${entry.taskId.slice(0, 11)} in ${entry.childChatId.slice(0, 8)} had already posted its result (row ${posted.rowId.slice(0, 8)}) — card settled from it, nothing run again`, { source: SOURCE });
    return done('delivered_late');
  }
  // LOST.
  if (chat.archived) { await deps.settleFailed(entry); return done('failed', 'archived'); } // never start a run in a chat the user put away
  if (rearms >= researchRearmMax(env)) { await deps.settleFailed(entry); return done('failed', 'restarts_spent'); }
  const rows = await deps.rows(entry);
  if (!rows) { await deps.settleFailed(entry); return done('failed', 'rows_missing'); }
  try {
    await deps.arm(entry, rows);
  } catch (err: any) {
    logger.warn(`${SOURCE}: research ${entry.taskId.slice(0, 11)} in ${entry.childChatId.slice(0, 8)} could not be queued again (retried next pass): ${err?.message ?? err}`, { source: SOURCE });
    return done('arm_failed');
  }
  await deps.update(entry, { rearms: rearms + 1, lastArmedAt: now.toISOString(), idleSeenAt: null });
  deps.drain(entry.childChatId, entry.userId);
  logger.info(`${SOURCE}: research ${entry.taskId.slice(0, 11)} in ${entry.childChatId.slice(0, 8)} had nothing running or queued for ${Math.round(ageMs / 1000)}s — started again (restart ${rearms + 1}/${researchRearmMax(env)})`, { source: SOURCE });
  return done('rearmed');
}

/**
 * One pass over the listed runs. Returns the outcome counts (tests + the log line). A throw from the strict
 * probe ends the pass — the caller (orphan-recovery sweepOrphanedChatTurns) logs it, like its other rules.
 */
export async function sweepLostResearchRuns(list: () => Promise<OpenResearchEntry[]>, deps: ResearchRearmDeps): Promise<Partial<Record<ResearchRearmOutcome, number>>> {
  const counts: Partial<Record<ResearchRearmOutcome, number>> = {};
  if (researchRearmDisabled(deps.env ?? process.env)) return counts;
  const entries = await list();
  for (const entry of entries) {
    const outcome = await rearmOneResearchRun(entry, deps);
    counts[outcome] = (counts[outcome] ?? 0) + 1;
  }
  return counts;
}

/** The production deps. Built per pass (dynamic imports — chat-agent.service pulls the whole agent loop). */
export async function defaultResearchRearmDeps(): Promise<ResearchRearmDeps> {
  const prisma = (await import('../../../config/database')).default;
  const redis: any = (await import('../../../config/redis')).default;
  const { isChatBusyStrict } = await import('./chat-busy');
  const mq = await import('./message-queue.service');
  const rc = await import('./research-child');
  const tc = await import('./turn-continuation');
  const cr = await import('./continuation-recovery');
  const { DEPLOY_REQUEUE_KEY } = await import('./shutdown-interrupt');
  const stashOf = (entry: OpenResearchEntry) => ({ taskId: entry.taskId, ofMessageId: entry.anchorRowId, startedAt: entry.createdAt, reason: 'research_handoff' as const });
  return {
    now: () => new Date(),
    isBusy: (chatId) => isChatBusyStrict(chatId),
    hasQueued: async (chatId) => !!(await mq.peekOldest(chatId)),
    requeuePending: async (chatId) => {
      const raws: string[] = await redis.lRange(DEPLOY_REQUEUE_KEY, 0, -1);
      return raws.some((raw) => {
        try { return (JSON.parse(raw) as { chatId?: unknown })?.chatId === chatId; } catch { return false; }
      });
    },
    chat: async (chatId) => {
      const c = await prisma.crossModelChat.findUnique({ where: { id: chatId }, select: { archivedAt: true } });
      return c ? { archived: !!c.archivedAt } : null;
    },
    cardState: (entry) => researchCardState(entry.childChatId, { taskId: entry.taskId, ofMessageId: entry.anchorRowId }),
    claim: async (chatId) => {
      const ok = await redis.set(`cm:research-rearm:${chatId}`, String(process.pid), { NX: true, PX: RESEARCH_REARM_CLAIM_MS });
      return ok === 'OK' || ok === true;
    },
    postedResult: async (entry) => {
      const row = await prisma.crossModelMessage.findFirst({
        where: { chatId: entry.childChatId, role: 'assistant', metadata: { path: ['continuation', 'taskId'], equals: entry.taskId } },
        orderBy: { createdAt: 'desc' },
        select: { id: true, metadata: true },
      });
      if (!row) return null;
      const meta = (row.metadata ?? {}) as { kind?: unknown; failed?: unknown };
      if (meta.kind !== tc.CONTINUATION_RESULT_KIND) return null;
      return { rowId: row.id, failed: meta.failed === true };
    },
    settleDone: async (entry, rowId) => {
      await cr.settleContinuationCard(entry.childChatId, stashOf(entry), 'done', tc.continuationCardCopy(stashOf(entry)).done, { resultMessageId: rowId });
      await rc.closeOpenResearch(entry.childChatId);
    },
    rows: async (entry) => {
      const anchor = await prisma.crossModelMessage.findUnique({ where: { id: entry.anchorRowId }, select: { chatId: true, content: true, createdAt: true } });
      if (!anchor || anchor.chatId !== entry.childChatId) return null;
      // The question is the user row seeded right before the quick take (research-child.ts createResearchChild).
      const q = await prisma.crossModelMessage.findFirst({
        where: { chatId: entry.childChatId, role: 'user', createdAt: { lt: anchor.createdAt }, metadata: { path: ['researchQuestion'], equals: true } },
        orderBy: { createdAt: 'desc' },
        select: { content: true },
      });
      const question = String(q?.content ?? '').trim();
      if (!question) return null;
      return { question, quickTake: String(anchor.content ?? '') };
    },
    arm: async (entry, rows) => {
      const armed = await tc.armTurnContinuation({
        chatId: entry.childChatId, userId: entry.userId, mode: 'deep_research', reason: 'research_handoff',
        askText: rows.question, previousAnswer: rows.quickTake, plan: null,
        ofMessageId: entry.anchorRowId, taskId: entry.taskId, startedAt: entry.createdAt,
        answerFirst: { resumes: 0, done: [], items: null }, maxRounds: 1, fullAsk: rows.question,
        extraNote: RESEARCH_REARM_NOTE,
      }, { enqueue: async (a) => mq.enqueueChatMessage(a) });
      // null = continuations are switched off on this instance — say so rather than count a restart that never ran.
      if (!armed) throw new Error('turn continuations are disabled');
    },
    update: (entry, patch) => rc.updateOpenResearch(entry, patch),
    close: (childChatId) => rc.closeOpenResearch(childChatId),
    settleParentStopped: async (entry) => {
      if (!entry.parentRowId) return;
      try {
        if ((await researchCardState(entry.parentChatId, { taskId: entry.taskId, ofMessageId: entry.parentRowId })) !== 'running') return;
        const te = await import('./task-events');
        const payload = te.buildTaskEvent({ taskId: entry.taskId, chatId: entry.parentChatId, kind: 'continuation', status: 'waiting_user', title: tc.continuationCardCopy(stashOf(entry)).title, startedAt: entry.createdAt, note: RESEARCH_CHAT_DELETED_NOTE });
        await te.persistTaskCard(entry.parentChatId, payload, { messageId: entry.parentRowId, skipMirror: true });
        te.emitTaskEvent(entry.parentChatId, payload);
      } catch (err: any) {
        logger.warn(`${SOURCE}: could not settle the card of ${entry.parentChatId.slice(0, 8)} after its research chat was deleted (non-fatal): ${err?.message ?? err}`, { source: SOURCE });
      }
    },
    settleFailed: async (entry) => {
      // The card flip is the whole notification: persistTaskCard → the mirror posts the honest line in the asking
      // chat, flips its card, archives the child and takes the run off the list.
      await cr.settleContinuationCard(entry.childChatId, stashOf(entry), 'failed', tc.RESEARCH_FAILED_LINE);
      await rc.closeOpenResearch(entry.childChatId); // belt and braces — a mirror that could not run must not leave it listed
      // Nothing was delivered — the research slot the send reserved goes back (best-effort).
      void import('../../crossmodel/rate-limit.service').then((m) => m.refundDeepResearchQuota(entry.userId)).catch(() => {});
    },
    drain: (chatId, userId) => {
      void import('./chat-agent.service').then((m) => m.drainChatQueue(chatId, userId)).catch(() => {});
    },
    record: (row) => {
      void import('../platform/loop-metrics.service').then((m) => m.recordLoopMetric({
        kind: m.LOOP_METRIC_KINDS.RESEARCH_REARM, sessionId: row.childChatId,
        meta: { chatId: row.childChatId, outcome: row.outcome, rearms: row.rearms, ageS: Math.round(row.ageMs / 1000), ...(row.why ? { why: row.why } : {}) },
      })).catch(() => {});
    },
  };
}

// ── Runs that were stuck before the listing existed ─────────────────────────────────────────────────────────────
/** One process looks for unlisted stuck runs this often (and one process fleet-wide per window — a Redis claim). */
export const RESEARCH_BACKFILL_EVERY_MS = 6 * 3_600_000;
/** Only research chats created this recently are considered. */
export const RESEARCH_BACKFILL_WINDOW_MS = 7 * 24 * 3_600_000;
export const RESEARCH_BACKFILL_MAX = 100;

export interface ResearchBackfillDeps {
  now: () => Date;
  /** True when THIS process should look during the current window. */
  claim: () => Promise<boolean>;
  /** Ids of recent, un-archived chats that look like research chats (newest first, bounded). */
  candidates: (since: Date) => Promise<string[]>;
  /** Child chat ids already listed as open. */
  listed: () => Promise<Set<string>>;
  link: (childChatId: string) => Promise<{ childChatId: string; parentChatId: string; parentRowId: string; userId: string; taskId: string; createdAt: string } | null>;
  /** Its findings (or its failure) already reached the asking chat. */
  delivered: (childChatId: string) => Promise<boolean>;
  /** The id of the child's quick-take row when its card still says running for this task, else null. */
  runningAnchor: (childChatId: string, taskId: string) => Promise<string | null>;
  register: (entry: Omit<OpenResearchEntry, 'v' | 'rearms'>) => Promise<boolean>;
}

/** List research runs that are stuck but were created before the listing existed. Returns how many were listed. Never throws. */
export async function backfillOpenResearch(deps: ResearchBackfillDeps): Promise<number> {
  try {
    if (!(await deps.claim())) return 0;
    const since = new Date(deps.now().getTime() - RESEARCH_BACKFILL_WINDOW_MS);
    const ids = (await deps.candidates(since)).slice(0, RESEARCH_BACKFILL_MAX);
    if (!ids.length) return 0;
    const listed = await deps.listed();
    let added = 0;
    for (const id of ids) {
      if (listed.has(id)) continue;
      const link = await deps.link(id);
      if (!link || link.childChatId !== id) continue; // not a research chat (a user's own chat titled "Research …")
      if (await deps.delivered(id)) continue;
      const anchorRowId = await deps.runningAnchor(id, link.taskId);
      if (!anchorRowId) continue; // settled, stopped, or no card — nothing to restart
      if (await deps.register({ childChatId: id, parentChatId: link.parentChatId, userId: link.userId, taskId: link.taskId, anchorRowId, parentRowId: link.parentRowId, createdAt: link.createdAt })) added += 1;
    }
    if (added) logger.info(`${SOURCE}: listed ${added} research run(s) that were open but on no list (created before the listing existed) — the sweep takes them from here`, { source: SOURCE });
    return added;
  } catch (err: any) {
    logger.debug(`${SOURCE}: backfill pass failed (harmless — retried next window): ${err?.message ?? err}`, { source: SOURCE });
    return 0;
  }
}

async function defaultResearchBackfillDeps(): Promise<ResearchBackfillDeps> {
  const prisma = (await import('../../../config/database')).default;
  const redis: any = (await import('../../../config/redis')).default;
  const rc = await import('./research-child');
  const store = await import('../../crossmodel/memory/context-store');
  return {
    now: () => new Date(),
    claim: async () => {
      try {
        const ok = await redis.set('cm:research-rearm:backfill', String(process.pid), { NX: true, PX: RESEARCH_BACKFILL_EVERY_MS - 60_000 });
        return ok === 'OK' || ok === true;
      } catch { return false; }
    },
    candidates: async (since) => (await prisma.crossModelChat.findMany({
      where: { titlePinned: true, archivedAt: null, title: { startsWith: 'Research' }, createdAt: { gt: since } },
      orderBy: { createdAt: 'desc' }, take: RESEARCH_BACKFILL_MAX, select: { id: true },
    })).map((c) => c.id),
    listed: async () => new Set((await rc.listOpenResearch()).map((e) => e.childChatId)),
    link: (childChatId) => rc.readResearchChildLink(childChatId),
    delivered: async (childChatId) => !!(await store.storeGet([childChatId, rc.RESEARCH_CHILD_STORE_KIND], 'delivered')),
    runningAnchor: async (childChatId, taskId) => {
      const row = await prisma.crossModelMessage.findFirst({
        where: { chatId: childChatId, role: 'assistant', metadata: { path: ['kind'], equals: rc.RESEARCH_QUICK_TAKE_KIND } },
        orderBy: { createdAt: 'asc' }, select: { id: true, metadata: true },
      });
      const task = (row?.metadata as { task?: { taskId?: unknown; status?: unknown } } | null)?.task;
      return row && task && task.taskId === taskId && task.status === 'running' ? row.id : null;
    },
    register: (entry) => rc.registerOpenResearch(entry),
  };
}

let backfillTriedAt = 0;
export function __resetResearchBackfillForTests(): void { backfillTriedAt = 0; }

/** The orphan sweeper's rule: one pass with the production deps. Throws what the strict probe throws. */
export async function sweepLostResearchRunsDefault(): Promise<void> {
  if (researchRearmDisabled()) return;
  const rc = await import('./research-child');
  if (Date.now() - backfillTriedAt >= RESEARCH_BACKFILL_EVERY_MS) {
    backfillTriedAt = Date.now();
    await backfillOpenResearch(await defaultResearchBackfillDeps());
  }
  const entries = await rc.listOpenResearch();
  if (!entries.length) return;
  const deps = await defaultResearchRearmDeps();
  const counts = await sweepLostResearchRuns(async () => entries, deps);
  const acted = (counts.rearmed ?? 0) + (counts.failed ?? 0) + (counts.arm_failed ?? 0);
  if (acted) logger.info(`${SOURCE}: pass over ${entries.length} open research run(s) — ${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(', ')}`, { source: SOURCE });
}

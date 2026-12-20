/**
 * ENG-17 — the LOADER: reads one run's rows from Postgres and assembles the
 * RunSource the pure builder takes, with the privacy gate in front of it.
 *
 * Run kinds read here (the durable ones):
 *   coding — agent_runs (terminal: completed | failed | cancelled) + its
 *            agent_events log + the coding session's transcript rows in the
 *            run window + run_tool_receipts (runId) + loop_metrics (runId, or
 *            the session in the window) + pending_confirmations + feedback.
 *   chat   — one ASSISTANT row of a plain / supervisor chat (never a coding
 *            session's — those belong to their agent run) + the user turn(s)
 *            since the previous answer + the same side tables by chat + window.
 *
 * Privacy gate (every run, before ANY of its content is read):
 *   - the instance switch must be on;
 *   - the owner — and every other person whose words are in the run
 *     (metadata.authorId on user rows, shared projects) — must be included by
 *     resolveConsent (kids, deleted / deactivated accounts, opted-out people
 *     and, on a multi-user instance, people who have not opted in are out);
 *   - SEC-6: a ghost chat is never read (filtered in the query), nor a chat
 *     that carries the ghost hygiene marker from an earlier ghost period, nor
 *     a run any of whose rows (its turns or the history it carries) was written
 *     while the chat was in ghost mode (the per-turn stamp, metadata.ghost —
 *     chat-agent/ghost-runtime.ts ghostTurnStamp). The stamp is what tells a
 *     chat's ghost-era turns apart once it is switched back to normal; it rides
 *     the rows, so it outlives the loop_metrics marker.
 *   - SUP-6: a run in any chat of a TEAM agent (a member's own thread or the
 *     owner's conversations) from the agent's first publish on is excluded
 *     ('team_agent'): it carries the owner's responsibilities and team
 *     learnings written by other people. firstPublishedAt never moves, so an
 *     agent unpublished later keeps its team-era runs out. A failed lookup
 *     excludes (fail closed); a client without the table (fixtures) has none.
 * The client is injected (a Prisma subset) so tests drive it with fixtures.
 */

import type { DurableRunKind } from './trajectory-schema';
import { isGhostStampedRow } from '../../digby/chat-agent/ghost-runtime';
import type { RunSource, SourceConfirmation, SourceFeedback, SourceMessage, SourceMetric, SourceReceipt } from './trajectory-builder';
import {
  getUserChoice, resolveConsent, sec6ContentAllowed,
  type ExclusionReason, type TrainingDataConfig, type UserChoice, type UserConsentFacts,
} from './trajectory-settings';

/** loop_metrics kinds the builder reads (labels, tokens, cost, budget). */
export const TRAINING_METRIC_KINDS: readonly string[] = [
  'guard_strike', 'guard_miss', 'degenerate_final', 'stale_final_superseded', 'receipt_tool_mismatch',
  'chat_phantom_web_claim', 'artifact_attribution_mismatch', 'no_progress_brake', 'answer_key_blocked',
  'merge_success', 'merge_gate_failure', 'machine_run_would_cut', 'run_context_fill',
  'run_spend', 'run_tokens_in', 'run_tokens_out', 'context_compaction',
];

/** The SEC-6 marker a ghost turn leaves (chat-agent: turn_plan_hygiene { event: 'ghost_skip' }). */
const GHOST_MARKER_KIND = 'turn_plan_hygiene';

const MAX_EVENTS_PER_RUN = 20_000;
const MAX_MESSAGES_PER_RUN = 400;
const PAGE = 200;

export type LoaderClient = Record<string, any>;

export interface RunRef {
  kind: DurableRunKind;
  id: string;
  /** finishedAt (coding) / createdAt (chat) — the cursor. */
  at: Date;
}

export interface CandidateQuery {
  since: Date;
  until: Date;
  kinds: readonly DurableRunKind[];
}

/** Page through the finished runs of the window, oldest first. Ghost chats never appear. */
export async function* listCandidateRuns(client: LoaderClient, q: CandidateQuery): AsyncGenerator<RunRef> {
  if (q.kinds.includes('coding')) {
    let cursor: string | null = null;
    for (;;) {
      const rows: Array<{ id: string; finishedAt: Date }> = await client.agentRun.findMany({
        where: { status: { in: ['completed', 'failed', 'cancelled'] }, finishedAt: { gte: q.since, lt: q.until } },
        orderBy: [{ finishedAt: 'asc' }, { id: 'asc' }],
        select: { id: true, finishedAt: true },
        take: PAGE,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });
      for (const r of rows) yield { kind: 'coding', id: r.id, at: r.finishedAt };
      if (rows.length < PAGE) break;
      cursor = rows[rows.length - 1].id;
    }
  }
  if (q.kinds.includes('chat')) {
    let cursor: string | null = null;
    for (;;) {
      const rows: Array<{ id: string; createdAt: Date; metadata: unknown }> = await client.crossModelMessage.findMany({
        where: { role: 'assistant', createdAt: { gte: q.since, lt: q.until }, chat: { ghostMode: false, codingState: { is: null } } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { id: true, createdAt: true, metadata: true },
        take: PAGE,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });
      for (const r of rows) if (isChatAnswerRow(r.metadata)) yield { kind: 'chat', id: r.id, at: r.createdAt };
      if (rows.length < PAGE) break;
      cursor = rows[rows.length - 1].id;
    }
  }
}

/** A model answer row (agent engine, or a legacy pipeline answer with model cards) — not a harness-authored note. */
export function isChatAnswerRow(metadata: unknown): boolean {
  const m = (metadata && typeof metadata === 'object' ? metadata : {}) as Record<string, any>;
  if (m.verifier || m.kind === 'report_up_ack' || isMeetingNote(m)) return false;
  return m.engine === 'agent' || (!!m.models && typeof m.models === 'object');
}

/** How many ghost-chat answers the window holds (counted, never read). */
export async function countGhostChatRuns(client: LoaderClient, q: CandidateQuery): Promise<number> {
  if (!q.kinds.includes('chat')) return 0;
  try {
    return await client.crossModelMessage.count({ where: { role: 'assistant', createdAt: { gte: q.since, lt: q.until }, chat: { ghostMode: true } } });
  } catch {
    return 0;
  }
}

// ── Consent ──────────────────────────────────────────────────────────────────

export class ConsentCache {
  private facts = new Map<string, UserConsentFacts | null>();
  private adults: number | null = null;
  constructor(private client: LoaderClient, private cfg: TrainingDataConfig, private choiceOf: (userId: string) => Promise<UserChoice | null> = getUserChoice) {}

  async adultUsers(): Promise<number> {
    if (this.adults === null) {
      this.adults = await this.client.user.count({ where: { isChild: false, deletedAt: null, isActive: true } });
    }
    return this.adults as number;
  }

  async factsFor(userId: string): Promise<UserConsentFacts | null> {
    if (this.facts.has(userId)) return this.facts.get(userId) ?? null;
    const u = await this.client.user.findUnique({ where: { id: userId }, select: { id: true, isChild: true, deletedAt: true, isActive: true } });
    const facts: UserConsentFacts | null = u
      ? { isChild: u.isChild === true, deleted: !!u.deletedAt, active: u.isActive !== false, choice: await this.choiceOf(userId) }
      : null;
    this.facts.set(userId, facts);
    return facts;
  }

  /** Every person in `userIds` must be included; the first exclusion wins (the owner first). */
  async verdict(ownerId: string, otherAuthors: Iterable<string>): Promise<{ ok: true } | { ok: false; reason: ExclusionReason }> {
    const adults = await this.adultUsers();
    const owner = resolveConsent(await this.factsFor(ownerId), this.cfg, adults);
    if (!owner.included) return { ok: false, reason: owner.reason };
    for (const id of otherAuthors) {
      if (!id || id === ownerId) continue;
      const v = resolveConsent(await this.factsFor(id), this.cfg, adults);
      if (!v.included) return { ok: false, reason: 'author_excluded' };
    }
    return { ok: true };
  }
}

function authorsOf(rows: ReadonlyArray<{ role: string; metadata?: unknown }>): Set<string> {
  const out = new Set<string>();
  for (const r of rows) {
    if (r.role !== 'user') continue;
    const a = (r.metadata && typeof r.metadata === 'object' ? (r.metadata as Record<string, unknown>).authorId : null);
    if (typeof a === 'string' && a) out.add(a);
  }
  return out;
}

/** Was any of these rows written while the chat was in ghost mode? (Checked before the run is assembled.) */
function hasGhostStampedRow(rows: ReadonlyArray<{ metadata?: unknown }>): boolean {
  return rows.some((r) => isGhostStampedRow(r.metadata));
}

async function hasGhostMarker(client: LoaderClient, chatId: string): Promise<boolean> {
  try {
    const n = await client.loopMetric.count({ where: { sessionId: chatId, kind: GHOST_MARKER_KIND, meta: { path: ['event'], equals: 'ghost_skip' } } });
    return n > 0;
  } catch {
    return false; // the chat row's own flag was already checked; the marker is the belt-and-braces layer
  }
}

const MESSAGE_SELECT = { id: true, role: true, content: true, parts: true, metadata: true, createdAt: true, updatedAt: true };
const CHAT_SELECT = {
  id: true, userId: true, ghostMode: true, isSupervisor: true, isProjectSupervisor: true, systemPrompt: true, namedAgentId: true,
  project: { select: { systemPrompt: true } },
  codingState: { select: { model: true } },
};

function leadRoleOf(chat: { isSupervisor?: boolean; isProjectSupervisor?: boolean } | null, kind: DurableRunKind): string {
  if (chat?.isSupervisor) return 'fleet_supervisor';
  if (chat?.isProjectSupervisor) return 'project_supervisor';
  return kind === 'coding' ? 'coding' : 'chat';
}

function customInstructionsOf(chat: { systemPrompt?: string | null; project?: { systemPrompt?: string | null } | null } | null): string | null {
  const parts = [chat?.project?.systemPrompt, chat?.systemPrompt].map((s) => (typeof s === 'string' ? s.trim() : '')).filter(Boolean);
  return parts.length ? parts.join('\n\n') : null;
}

async function historyBefore(client: LoaderClient, chatId: string, before: Date, turns: number): Promise<SourceMessage[]> {
  if (turns <= 0) return [];
  const rows: SourceMessage[] = await client.crossModelMessage.findMany({
    where: { chatId, createdAt: { lt: before }, role: { in: ['user', 'assistant'] } },
    orderBy: { createdAt: 'desc' },
    take: turns * 2,
    select: MESSAGE_SELECT,
  });
  // SUP-4: a meeting summary / notice posted into an agent's home chat is meeting content, never history.
  return rows.filter((r) => !isMeetingNote((r as { metadata?: unknown }).metadata)).reverse();
}

/** SUP-4: a note the meetings module wrote (transcript checkpoint, summary, notice). Pure. */
export function isMeetingNote(metadata: unknown): boolean {
  const k = (metadata && typeof metadata === 'object' ? (metadata as Record<string, unknown>).kind : null);
  return typeof k === 'string' && k.startsWith('meeting_');
}

/**
 * SUP-4: is this a MEETING chat (an agent's chat for one meeting)? Its runs
 * carry what other people in the meeting said, so they are never exported.
 * A client without the meetings table (fixtures) has none; a failed lookup is
 * treated as a meeting chat (fail closed).
 */
async function isMeetingChat(client: LoaderClient, chatId: string): Promise<boolean> {
  if (typeof client.meeting?.count !== 'function') return false;
  try {
    return (await client.meeting.count({ where: { chatId } })) > 0;
  } catch {
    return true;
  }
}

/**
 * SUP-6: is this run in a chat of a TEAM agent, at or after its first publish?
 * Fail closed (a failed lookup excludes); a client without the table has none.
 */
export async function isTeamAgentRun(client: LoaderClient, chat: { namedAgentId?: string | null }, at: Date): Promise<boolean> {
  if (!chat.namedAgentId || typeof client.namedAgentTeam?.findUnique !== 'function') return false;
  try {
    const team = await client.namedAgentTeam.findUnique({ where: { agentId: chat.namedAgentId }, select: { firstPublishedAt: true } });
    const first = team?.firstPublishedAt ? new Date(team.firstPublishedAt).getTime() : null;
    return first !== null && new Date(at).getTime() >= first;
  } catch {
    return true;
  }
}

async function sideTables(client: LoaderClient, args: { chatId: string; runId?: string; from: Date; to: Date; assistantIds: string[] }) {
  const window = { gte: args.from, lte: args.to };
  const [metrics, receipts, feedback, confirmations] = await Promise.all([
    client.loopMetric.findMany({
      where: { kind: { in: [...TRAINING_METRIC_KINDS] }, OR: [...(args.runId ? [{ runId: args.runId }] : []), { sessionId: args.chatId, createdAt: window }] },
      select: { id: true, kind: true, value: true, unit: true, meta: true, createdAt: true, runId: true },
      orderBy: { createdAt: 'asc' },
      take: 2_000,
    }),
    client.runToolReceipt.findMany({
      where: args.runId ? { runId: args.runId } : { chatId: args.chatId, createdAt: window },
      select: { tool: true, ok: true, ids: true, createdAt: true },
      orderBy: { createdAt: 'asc' },
      take: 2_000,
    }),
    args.assistantIds.length
      ? client.messageFeedback.findMany({ where: { messageId: { in: args.assistantIds } }, select: { messageId: true, type: true, reason: true, createdAt: true }, orderBy: { createdAt: 'asc' } })
      : Promise.resolve([]),
    client.pendingConfirmation.findMany({
      where: { chatId: args.chatId, createdAt: window },
      select: { tool: true, status: true, triggeredBy: true, createdAt: true, resolvedAt: true },
      orderBy: { createdAt: 'asc' },
      take: 500,
    }),
  ]);
  const seen = new Set<string>();
  const dedupedMetrics = (metrics as Array<SourceMetric & { id: string }>).filter((m) => (seen.has(m.id) ? false : (seen.add(m.id), true)));
  return { metrics: dedupedMetrics as SourceMetric[], receipts: receipts as SourceReceipt[], feedback: feedback as SourceFeedback[], confirmations: confirmations as SourceConfirmation[] };
}

export type LoadResult = { source: RunSource } | { excluded: ExclusionReason } | { missing: true };

/** Load ONE run (privacy gate first). */
export async function loadRunSource(client: LoaderClient, ref: Pick<RunRef, 'kind' | 'id'>, cfg: TrainingDataConfig, consent: ConsentCache): Promise<LoadResult> {
  if (!cfg.enabled) return { excluded: 'instance_off' };
  return ref.kind === 'coding' ? loadCodingRun(client, ref.id, cfg, consent) : loadChatRun(client, ref.id, cfg, consent);
}

async function loadCodingRun(client: LoaderClient, runId: string, cfg: TrainingDataConfig, consent: ConsentCache): Promise<LoadResult> {
  const run = await client.agentRun.findUnique({
    where: { id: runId },
    select: { id: true, sessionId: true, status: true, error: true, attempts: true, input: true, checkpoint: true, createdAt: true, startedAt: true, finishedAt: true, updatedAt: true },
  });
  if (!run) return { missing: true };
  const chat = await client.crossModelChat.findUnique({ where: { id: run.sessionId }, select: CHAT_SELECT });
  if (!chat) return { missing: true };
  if (chat.ghostMode === true || !sec6ContentAllowed({ ghost: chat.ghostMode === true, kid: false })) return { excluded: 'ghost' };
  if (await isTeamAgentRun(client, chat, run.finishedAt ?? run.updatedAt ?? run.createdAt)) return { excluded: 'team_agent' };
  const pre = await consent.verdict(chat.userId, []);
  if (!pre.ok) return { excluded: pre.reason };
  if (await hasGhostMarker(client, chat.id)) return { excluded: 'ghost' };

  const from = new Date(new Date(run.createdAt).getTime() - 10_000);
  const end = run.finishedAt ?? run.updatedAt ?? run.createdAt;
  const to = new Date(new Date(end).getTime() + 2_000);
  const messages: SourceMessage[] = await client.crossModelMessage.findMany({
    where: { chatId: chat.id, createdAt: { gte: from, lte: to } },
    orderBy: { createdAt: 'asc' },
    take: MAX_MESSAGES_PER_RUN,
    select: MESSAGE_SELECT,
  });
  const history = await historyBefore(client, chat.id, from, cfg.historyTurns);
  if (hasGhostStampedRow(messages) || hasGhostStampedRow(history)) return { excluded: 'ghost' };
  const authors = authorsOf([...history, ...messages]);
  const all = await consent.verdict(chat.userId, authors);
  if (!all.ok) return { excluded: all.reason };

  const events = await client.agentEvent.findMany({
    where: { runId: run.id },
    orderBy: { seq: 'asc' },
    take: MAX_EVENTS_PER_RUN,
    select: { seq: true, type: true, payload: true, createdAt: true },
  });
  const assistantIds = messages.filter((m) => m.role === 'assistant').map((m) => m.id);
  const side = await sideTables(client, { chatId: chat.id, runId: run.id, from, to: new Date(new Date(end).getTime() + 60_000), assistantIds });
  const input = (run.input && typeof run.input === 'object' ? run.input : {}) as Record<string, unknown>;
  return {
    source: {
      kind: 'coding',
      runId: run.id,
      chatId: chat.id,
      userId: chat.userId,
      role: leadRoleOf(chat, 'coding'),
      trigger: typeof input.origin === 'string' ? input.origin : input.userTurnAt ? 'user' : 'schedule',
      status: run.status,
      error: run.error,
      createdAt: run.createdAt,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      attempts: run.attempts,
      model: chat.codingState?.model ?? null,
      inputMessage: typeof input.message === 'string' ? input.message : null,
      checkpoint: run.checkpoint,
      history,
      messages,
      events,
      ...side,
      customInstructions: customInstructionsOf(chat),
    },
  };
}

async function loadChatRun(client: LoaderClient, messageId: string, cfg: TrainingDataConfig, consent: ConsentCache): Promise<LoadResult> {
  const row = await client.crossModelMessage.findUnique({ where: { id: messageId }, select: { ...MESSAGE_SELECT, chatId: true } });
  if (!row || row.role !== 'assistant') return { missing: true };
  const chat = await client.crossModelChat.findUnique({ where: { id: row.chatId }, select: CHAT_SELECT });
  if (!chat) return { missing: true };
  if (chat.codingState) return { missing: true }; // a coding session's rows belong to its agent run
  if (chat.ghostMode === true || !sec6ContentAllowed({ ghost: chat.ghostMode === true, kid: false })) return { excluded: 'ghost' };
  if (await isMeetingChat(client, chat.id)) return { excluded: 'meeting' };
  if (await isTeamAgentRun(client, chat, row.createdAt)) return { excluded: 'team_agent' };
  const pre = await consent.verdict(chat.userId, []);
  if (!pre.ok) return { excluded: pre.reason };
  if (await hasGhostMarker(client, chat.id)) return { excluded: 'ghost' };

  const prev = await client.crossModelMessage.findFirst({
    where: { chatId: chat.id, role: 'assistant', createdAt: { lt: row.createdAt } },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true },
  });
  const users: SourceMessage[] = await client.crossModelMessage.findMany({
    where: { chatId: chat.id, role: 'user', createdAt: { ...(prev ? { gt: prev.createdAt } : {}), lte: row.createdAt } },
    orderBy: { createdAt: 'asc' },
    take: 50,
    select: MESSAGE_SELECT,
  });
  const from = users.length ? new Date(users[0].createdAt) : new Date(new Date(row.createdAt).getTime() - 5 * 60_000);
  const end = row.updatedAt ?? row.createdAt;
  const to = new Date(new Date(end).getTime() + 60_000);
  const history = await historyBefore(client, chat.id, from, cfg.historyTurns);
  const { chatId: _chatId, ...answer } = row;
  void _chatId;
  const messages: SourceMessage[] = [...users, answer];
  if (hasGhostStampedRow(messages) || hasGhostStampedRow(history)) return { excluded: 'ghost' };
  const all = await consent.verdict(chat.userId, authorsOf([...history, ...messages]));
  if (!all.ok) return { excluded: all.reason };

  const side = await sideTables(client, { chatId: chat.id, from, to, assistantIds: [row.id] });
  const meta = (row.metadata && typeof row.metadata === 'object' ? row.metadata : {}) as Record<string, any>;
  const lead = meta.models && typeof meta.models === 'object' ? (meta.models.digby ?? null) : null;
  return {
    source: {
      kind: 'chat',
      runId: row.id,
      chatId: chat.id,
      userId: chat.userId,
      role: leadRoleOf(chat, 'chat'),
      trigger: typeof meta.origin === 'string' && meta.origin ? meta.origin : 'user',
      status: null,
      createdAt: from,
      startedAt: from,
      finishedAt: end,
      model: lead && typeof lead.modelUsed === 'string' ? lead.modelUsed : null,
      history,
      messages,
      ...side,
      customInstructions: customInstructionsOf(chat),
    },
  };
}

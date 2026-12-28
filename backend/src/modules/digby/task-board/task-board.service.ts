/**
 * G10 — State-Only User Task Board & Home 1-Tap Action Feed service.
 *
 * Read-only aggregator over the user's own live state across four crisp,
 * human-facing buckets (no Prisma migrations required):
 *
 *   1. `running`       — active plain-chat and coding runs owned by the user
 *   2. `waitingOnYou`  — pending approval confirmations (carrying G09's
 *                        structured `approvalPreview`) + open proactive
 *                        commitments / findings (`NamedAgentFinding`)
 *   3. `scheduled`     — enabled user jobs (`ChatSchedule`) with humanized cron
 *   4. `done`          — recently completed runs and resolved findings from the
 *                        last 48 hours (bounded <= 15, crisp summaries)
 *
 * Also exposes `actOnTaskBoardFinding` for 1-tap done / dismiss / snooze
 * directly from the Home Action Feed and Task Board drawer.
 *
 * SECURITY & TENANCY:
 *   - Every query is strictly scoped to `viewer.userId`.
 *   - Non-admin viewers never receive internal fleet/project supervisor chats,
 *     supervisor schedules, or framework-only system sweeps.
 *   - Raw 36-char UUIDs, harness prefixes, and non-HTTPS / credentialed URLs
 *     are scrubbed before leaving the service.
 */

import prisma from '../../../config/database';
import { AppError } from '../../../middleware/app-error';
import { buildApprovalPreview, type ApprovalPreview } from '../action-rules/approval-preview';
import { humanizeCron } from '../coding/cron-next';
import {
  FINDING_KINDS,
  PROACTIVE_LIMITS,
  isProactivePassPrompt,
  type FindingKind,
} from '../named-agents/proactive/proactive-limits';
import { listPendingConfirmationsForUser } from '../platform/pending-confirmations';
import { invalidateCommitmentsCacheForUser } from '../memory/commitments-cache';

// ── Bounds ───────────────────────────────────────────────────────────────────

export const TASK_BOARD_LIMITS = Object.freeze({
  runningMax: 25,
  confirmationsMax: 30,
  findingsMax: 30,
  scheduledMax: 30,
  doneMax: 15,
  doneWindowHours: 48,
  activeChatLookbackHours: 24,
  activeChatCandidatesMax: 50,
  titleMax: 140,
  summaryMax: 200,
  promptMax: 260,
  checklistMaxItems: 8,
  checklistItemMax: 180,
  prepMax: 400,
  draftSubjectMax: 180,
  draftBodyMax: 1200,
  urlMax: 512,
});

// ── Public DTOs ──────────────────────────────────────────────────────────────

export interface TaskBoardRunningItem {
  id: string;
  chatId: string;
  title: string;
  startedAt: string;
  summary: string;
  source: 'chat' | 'coding';
}

export interface TaskBoardConfirmationItem {
  itemType: 'confirmation';
  id: string;
  chatId: string;
  chatTitle: string;
  tool: string;
  summary: string;
  createdAt: string;
  expiresAt: string;
  stale: boolean;
  triggeredBy?: string;
  approvalPreview: ApprovalPreview;
}

export interface TaskBoardFindingDraft {
  state?: string;
  provider?: string;
  to?: string[];
  subject?: string;
  body?: string;
  link?: string;
  links?: Record<string, string>;
  confirmationId?: string;
}

export interface TaskBoardFindingAction {
  draft?: TaskBoardFindingDraft;
  checklist?: string[];
  prep?: string;
  link?: string;
}

export interface TaskBoardFindingItem {
  itemType: 'finding';
  id: string;
  agentId: string;
  agentName?: string;
  agentEmoji?: string | null;
  chatId?: string | null;
  /** Dedicated 1-chat-per-card thread opened from this finding, if created yet. */
  threadChatId?: string | null;
  kind: FindingKind;
  source: string;
  title: string;
  summary: string;
  dueAt: string | null;
  createdAt: string;
  action: TaskBoardFindingAction | null;
}

export type TaskBoardWaitingItem = TaskBoardConfirmationItem | TaskBoardFindingItem;

export interface TaskBoardScheduledItem {
  id: string;
  name: string | null;
  prompt: string;
  kind: 'once' | 'recurring';
  intervalSec: number | null;
  cronExpr: string | null;
  cronHuman: string | null;
  timezone: string | null;
  nextRunAt: string;
  lastFiredAt: string | null;
  lastStatus: string | null;
  consecFailures: number;
  sessionId: string;
  chatTitle: string;
  enabled: boolean;
}

export interface TaskBoardDoneItem {
  id: string;
  itemType: 'run' | 'finding';
  title: string;
  summary: string;
  completedAt: string;
  chatId?: string | null;
  agentId?: string | null;
  kind?: FindingKind;
  source?: string;
}

export interface TaskBoardResponse {
  running: TaskBoardRunningItem[];
  waitingOnYou: TaskBoardWaitingItem[];
  scheduled: TaskBoardScheduledItem[];
  done: TaskBoardDoneItem[];
  counts: {
    running: number;
    waitingOnYou: number;
    scheduled: number;
    done: number;
  };
  generatedAt: string;
}

export type TaskBoardFindingActionName = 'done' | 'dismiss' | 'snooze';

export interface TaskBoardFindingActionResult {
  id: string;
  agentId: string;
  status: 'done' | 'dismissed' | 'snoozed';
  snoozedUntil: string | null;
  resolvedAt: string | null;
}

export interface TaskBoardViewer {
  userId: string;
  isAdmin?: boolean;
}

export interface TaskBoardDeps {
  now?: Date;
  getBusyChatIds?: (chatIds: string[]) => Promise<Set<string>>;
  listPendingConfirmations?: (userId: string) => Promise<any[]>;
}

// ── Pure sanitization helpers ────────────────────────────────────────────────

const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const INTERNAL_ID_RE = /\b(?:cf|oq|br|cr|run)_[0-9a-z-]{6,}\b/gi;
const HARNESS_PREFIX_RE = /^(?:\[(?:PROACTIVE PASS|SCHEDULED(?:\s+RUN)?|SYSTEM|HARNESS|WAKE|AUTO)[^\]]*\]\s*)+/i;
const MARKDOWN_PREFIX_RE = /^(?:#+\s+|[-*•]\s+)/;

/** Remove internal harness prefixes, raw UUIDs, and redundant whitespace. Pure. */
export function cleanHumanText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  let text = raw
    .replace(/\r?\n+/g, ' ')
    .replace(HARNESS_PREFIX_RE, '')
    .replace(MARKDOWN_PREFIX_RE, '')
    .replace(UUID_RE, '')
    .replace(INTERNAL_ID_RE, '')
    .replace(/[`*_~]+/g, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s·—–:,-]+|[\s·—–:,-]+$/g, '')
    .trim();
  if (!text) return '';
  if (text.length <= maxLen) return text;
  return `${text.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

/** Validate a user-clickable external HTTPS URL (no credentials, no loopback). Pure. */
export function sanitizeSafeHttpsUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > TASK_BOARD_LIMITS.urlMax) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    const host = parsed.hostname.toLowerCase();
    if (!host || host === 'localhost' || host === '127.0.0.1' || host === '::1') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function normalizeFindingKind(raw: unknown): FindingKind {
  if (typeof raw === 'string' && (FINDING_KINDS as readonly string[]).includes(raw)) {
    return raw as FindingKind;
  }
  return 'open_loop';
}

/** Normalize a stored `NamedAgentFinding.action` JSON into a bounded, safe UI payload. Pure. */
export function normalizeFindingAction(raw: unknown): TaskBoardFindingAction | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const out: TaskBoardFindingAction = {};

  if (obj.draft && typeof obj.draft === 'object' && !Array.isArray(obj.draft)) {
    const d = obj.draft as Record<string, unknown>;
    const draft: TaskBoardFindingDraft = {};
    if (typeof d.state === 'string' && d.state.trim()) draft.state = d.state.trim().slice(0, 32);
    if (typeof d.provider === 'string' && d.provider.trim()) draft.provider = d.provider.trim().slice(0, 32);
    if (Array.isArray(d.to)) {
      const recipients = d.to
        .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
        .map((x) => x.trim().slice(0, 120))
        .slice(0, 5);
      if (recipients.length) draft.to = recipients;
    }
    if (typeof d.subject === 'string' && d.subject.trim()) {
      draft.subject = d.subject.trim().slice(0, TASK_BOARD_LIMITS.draftSubjectMax);
    }
    if (typeof d.body === 'string' && d.body.trim()) {
      draft.body = d.body.trim().slice(0, TASK_BOARD_LIMITS.draftBodyMax);
    }
    const safeDraftLink = sanitizeSafeHttpsUrl(d.link);
    if (safeDraftLink) draft.link = safeDraftLink;
    if (d.links && typeof d.links === 'object' && !Array.isArray(d.links)) {
      const safeLinks: Record<string, string> = {};
      for (const [k, v] of Object.entries(d.links as Record<string, unknown>)) {
        const safe = sanitizeSafeHttpsUrl(v);
        if (safe && k.trim()) safeLinks[k.trim().slice(0, 32)] = safe;
      }
      if (Object.keys(safeLinks).length) draft.links = safeLinks;
    }
    if (typeof d.confirmationId === 'string' && d.confirmationId.trim()) {
      draft.confirmationId = d.confirmationId.trim().slice(0, 80);
    }
    if (Object.keys(draft).length) out.draft = draft;
  }

  if (Array.isArray(obj.checklist)) {
    const list = obj.checklist
      .map((item) => cleanHumanText(item, TASK_BOARD_LIMITS.checklistItemMax))
      .filter(Boolean)
      .slice(0, TASK_BOARD_LIMITS.checklistMaxItems);
    if (list.length) out.checklist = list;
  }

  if (typeof obj.prep === 'string') {
    const prep = cleanHumanText(obj.prep, TASK_BOARD_LIMITS.prepMax);
    if (prep) out.prep = prep;
  }

  const directLink = sanitizeSafeHttpsUrl(obj.link);
  const draftFirstMapLink = out.draft?.links ? Object.values(out.draft.links)[0] ?? null : null;
  const resolvedLink = directLink ?? out.draft?.link ?? draftFirstMapLink;
  if (resolvedLink) out.link = resolvedLink;

  return Object.keys(out).length ? out : null;
}

/** Extract a concise, user-facing summary for an active or completed run. Pure. */
export function extractRunSummary(input: unknown, titleStep?: string | null): string {
  const stepText = cleanHumanText(titleStep, TASK_BOARD_LIMITS.summaryMax);
  if (stepText) return stepText;
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    const obj = input as Record<string, unknown>;
    const candidate = obj.prompt ?? obj.message ?? obj.goal ?? obj.task;
    const cleaned = cleanHumanText(candidate, TASK_BOARD_LIMITS.summaryMax);
    if (cleaned) return cleaned;
  }
  return '';
}

function toIso(d: Date | string | null | undefined, fallback: Date): string {
  if (d instanceof Date && Number.isFinite(d.getTime())) return d.toISOString();
  if (typeof d === 'string') {
    const parsed = new Date(d);
    if (Number.isFinite(parsed.getTime())) return parsed.toISOString();
  }
  return fallback.toISOString();
}

function toNullableIso(d: Date | string | null | undefined): string | null {
  if (!d) return null;
  if (d instanceof Date && Number.isFinite(d.getTime())) return d.toISOString();
  if (typeof d === 'string') {
    const parsed = new Date(d);
    if (Number.isFinite(parsed.getTime())) return parsed.toISOString();
  }
  return null;
}

/**
 * Keyless-safe wrapper around `chat-busy.getBusyChatIds` (which statically
 * imports `config/redis`). Under Jest without `REDIS_URL`, skip the Redis
 * import so hermetic unit tests never trip `config/env` process.exit(1).
 */
async function defaultGetBusyChatIds(chatIds: string[]): Promise<Set<string>> {
  if (chatIds.length === 0) return new Set();
  if (process.env.JEST_WORKER_ID && !process.env.REDIS_URL) return new Set();
  try {
    const mod = await import('../chat-agent/chat-busy');
    return await mod.getBusyChatIds(chatIds);
  } catch {
    return new Set();
  }
}

// ── Public API: getTaskBoard ─────────────────────────────────────────────────

export async function getTaskBoard(
  viewer: TaskBoardViewer,
  deps: TaskBoardDeps = {},
): Promise<TaskBoardResponse> {
  const userId = viewer.userId;
  const isAdmin = viewer.isAdmin === true;
  const now = deps.now ?? new Date();
  const doneSince = new Date(now.getTime() - TASK_BOARD_LIMITS.doneWindowHours * 3_600_000);
  const activeChatCutoff = new Date(now.getTime() - TASK_BOARD_LIMITS.activeChatLookbackHours * 3_600_000);

  const chatScopeWhere = {
    userId,
    archivedAt: null,
    NOT: { codingState: { status: 'archived' } },
    ...(!isAdmin ? { isSupervisor: false, isProjectSupervisor: false } : {}),
  };

  // Wake any snoozed findings whose snooze window elapsed (scoped strictly to ownerId).
  await prisma.namedAgentFinding
    .updateMany({
      where: { ownerId: userId, status: 'snoozed', snoozedUntil: { lte: now } },
      data: { status: 'open', snoozedUntil: null },
    })
    .catch(() => {});

  const listConfirmations = deps.listPendingConfirmations ?? listPendingConfirmationsForUser;
  const resolveBusyIds = deps.getBusyChatIds ?? defaultGetBusyChatIds;

  const [
    activeAgentRuns,
    recentCandidateChats,
    pendingConfirmations,
    openFindings,
    scheduledRows,
    recentDoneRuns,
    recentDoneFindings,
  ] = await Promise.all([
    prisma.agentRun
      .findMany({
        where: {
          state: { chat: chatScopeWhere },
          OR: [
            { status: 'running', leaseExpiresAt: { gt: now } },
            { status: 'queued', OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lt: now } }] },
          ],
        },
        orderBy: { createdAt: 'desc' },
        take: TASK_BOARD_LIMITS.runningMax,
        select: {
          id: true,
          sessionId: true,
          status: true,
          startedAt: true,
          createdAt: true,
          input: true,
          state: {
            select: {
              chat: {
                select: {
                  id: true,
                  title: true,
                  titleStep: true,
                },
              },
            },
          },
        },
      })
      .catch(() => [] as any[]),

    prisma.crossModelChat
      .findMany({
        where: {
          ...chatScopeWhere,
          updatedAt: { gte: activeChatCutoff },
        },
        orderBy: { updatedAt: 'desc' },
        take: TASK_BOARD_LIMITS.activeChatCandidatesMax,
        select: {
          id: true,
          title: true,
          titleStep: true,
          updatedAt: true,
        },
      })
      .catch(() => [] as any[]),

    listConfirmations(userId).catch(() => [] as any[]),

    prisma.namedAgentFinding
      .findMany({
        where: {
          ownerId: userId,
          status: 'open',
          agent: { archivedAt: null },
        },
        orderBy: [{ createdAt: 'desc' }],
        take: TASK_BOARD_LIMITS.findingsMax,
        select: {
          id: true,
          agentId: true,
          kind: true,
          source: true,
          title: true,
          summary: true,
          dueAt: true,
          action: true,
          createdAt: true,
          agent: {
            select: {
              name: true,
              emoji: true,
              homeChatId: true,
            },
          },
        },
      })
      .catch(() => [] as any[]),

    prisma.chatSchedule
      .findMany({
        where: {
          userId,
          enabled: true,
          chat: chatScopeWhere,
        },
        orderBy: { nextRunAt: 'asc' },
        take: TASK_BOARD_LIMITS.scheduledMax,
        select: {
          id: true,
          sessionId: true,
          name: true,
          prompt: true,
          kind: true,
          intervalSec: true,
          cronExpr: true,
          timezone: true,
          nextRunAt: true,
          lastFiredAt: true,
          lastStatus: true,
          consecFailures: true,
          enabled: true,
          promptSetBy: true,
          ownerSubscribed: true,
          chat: {
            select: {
              title: true,
              isSupervisor: true,
              isProjectSupervisor: true,
            },
          },
        },
      })
      .catch(() => [] as any[]),

    prisma.agentRun
      .findMany({
        where: {
          status: 'completed',
          finishedAt: { gte: doneSince },
          state: { chat: chatScopeWhere },
        },
        orderBy: { finishedAt: 'desc' },
        take: TASK_BOARD_LIMITS.doneMax,
        select: {
          id: true,
          sessionId: true,
          finishedAt: true,
          input: true,
          state: {
            select: {
              chat: {
                select: {
                  id: true,
                  title: true,
                  titleStep: true,
                },
              },
            },
          },
        },
      })
      .catch(() => [] as any[]),

    prisma.namedAgentFinding
      .findMany({
        where: {
          ownerId: userId,
          status: 'done',
          resolvedAt: { gte: doneSince },
        },
        orderBy: { resolvedAt: 'desc' },
        take: TASK_BOARD_LIMITS.doneMax,
        select: {
          id: true,
          agentId: true,
          kind: true,
          source: true,
          title: true,
          summary: true,
          resolvedAt: true,
          agent: {
            select: {
              homeChatId: true,
            },
          },
        },
      })
      .catch(() => [] as any[]),
  ]);

  // ── 1. Running bucket ──────────────────────────────────────────────────────
  const runningByChat = new Map<string, TaskBoardRunningItem>();

  for (const run of activeAgentRuns) {
    const chat = run.state?.chat;
    const chatId = chat?.id ?? run.sessionId;
    if (!chatId || runningByChat.has(chatId)) continue;
    runningByChat.set(chatId, {
      id: run.id,
      chatId,
      title: cleanHumanText(chat?.title, TASK_BOARD_LIMITS.titleMax) || 'Chat',
      startedAt: toIso(run.startedAt ?? run.createdAt, now),
      summary: extractRunSummary(run.input, chat?.titleStep),
      source: 'coding',
    });
  }

  const candidateIdsForBusy = recentCandidateChats
    .map((c: any) => c.id as string)
    .filter((id: string) => id && !runningByChat.has(id));

  // Secondary parallel lookups: live plain-chat busy ids, confirmation chat metadata, done run journals.
  const confirmChatIds = [
    ...new Set(
      pendingConfirmations
        .map((c: any) => (typeof c.chatId === 'string' ? c.chatId : ''))
        .filter((id: string) => id && !id.startsWith('anon-') && !id.startsWith('chatless-')),
    ),
  ];

  const doneRunIds = recentDoneRuns.map((r: any) => r.id as string).filter(Boolean);

  const [busyChatIds, confirmChats, doneJournals] = await Promise.all([
    candidateIdsForBusy.length > 0 ? resolveBusyIds(candidateIdsForBusy).catch(() => new Set<string>()) : Promise.resolve(new Set<string>()),

    confirmChatIds.length > 0
      ? prisma.crossModelChat
          .findMany({
            where: { id: { in: confirmChatIds }, userId },
            select: {
              id: true,
              title: true,
              archivedAt: true,
              isSupervisor: true,
              isProjectSupervisor: true,
              codingState: { select: { status: true } },
            },
          })
          .catch(() => [] as any[])
      : Promise.resolve([] as any[]),

    doneRunIds.length > 0
      ? prisma.runJournalEntry
          .findMany({
            where: { runId: { in: doneRunIds }, chat: { userId } },
            select: { runId: true, goal: true, outcome: true },
          })
          .catch(() => [] as any[])
      : Promise.resolve([] as any[]),
  ]);

  for (const chat of recentCandidateChats) {
    if (!busyChatIds.has(chat.id) || runningByChat.has(chat.id)) continue;
    runningByChat.set(chat.id, {
      id: chat.id,
      chatId: chat.id,
      title: cleanHumanText(chat.title, TASK_BOARD_LIMITS.titleMax) || 'Chat',
      startedAt: toIso(chat.updatedAt, now),
      summary: cleanHumanText(chat.titleStep, TASK_BOARD_LIMITS.summaryMax),
      source: 'chat',
    });
  }

  const running: TaskBoardRunningItem[] = [...runningByChat.values()]
    .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))
    .slice(0, TASK_BOARD_LIMITS.runningMax);

  // ── 2. Waiting on you bucket ───────────────────────────────────────────────
  const confirmChatById = new Map<string, any>(confirmChats.map((c: any) => [c.id, c]));
  const freshConfirmations: TaskBoardConfirmationItem[] = [];
  const staleConfirmations: TaskBoardConfirmationItem[] = [];

  for (const row of pendingConfirmations.slice(0, TASK_BOARD_LIMITS.confirmationsMax)) {
    if (row.userId && row.userId !== userId) continue;
    const chat = confirmChatById.get(row.chatId);
    if (chat) {
      if (chat.archivedAt || chat.codingState?.status === 'archived') continue;
      if (!isAdmin && (chat.isSupervisor || chat.isProjectSupervisor)) continue;
    }
    const expiresDate = row.expiresAt instanceof Date ? row.expiresAt : new Date(row.expiresAt);
    const stale = Number.isFinite(expiresDate.getTime()) && expiresDate.getTime() <= now.getTime();
    const argsObj = row.args && typeof row.args === 'object' && !Array.isArray(row.args)
      ? (row.args as Record<string, unknown>)
      : {};
    const approvalPreview = buildApprovalPreview(String(row.tool ?? ''), argsObj);
    const item: TaskBoardConfirmationItem = {
      itemType: 'confirmation',
      id: String(row.id),
      chatId: String(row.chatId ?? ''),
      chatTitle: cleanHumanText(chat?.title, TASK_BOARD_LIMITS.titleMax) || 'Chat',
      tool: String(row.tool ?? ''),
      summary: cleanHumanText(row.summary, TASK_BOARD_LIMITS.summaryMax) || approvalPreview.whatChanges,
      createdAt: toIso(row.createdAt, now),
      expiresAt: toIso(row.expiresAt, now),
      stale,
      ...(typeof row.triggeredBy === 'string' && row.triggeredBy.trim()
        ? { triggeredBy: cleanHumanText(row.triggeredBy, 160) }
        : {}),
      approvalPreview,
    };
    if (stale) staleConfirmations.push(item);
    else freshConfirmations.push(item);
  }

  const findingItems: TaskBoardFindingItem[] = openFindings.map((f: any) => {
    const rawAction = f.action && typeof f.action === 'object' && !Array.isArray(f.action)
      ? (f.action as Record<string, unknown>)
      : null;
    const threadChatId = typeof rawAction?.threadChatId === 'string' && rawAction.threadChatId.trim()
      ? rawAction.threadChatId.trim()
      : null;
    return {
      itemType: 'finding' as const,
      id: String(f.id),
      agentId: String(f.agentId),
      ...(typeof f.agent?.name === 'string' && f.agent.name.trim()
        ? { agentName: cleanHumanText(f.agent.name, 80) }
        : {}),
      ...(f.agent && 'emoji' in f.agent ? { agentEmoji: f.agent.emoji ?? null } : {}),
      ...(f.agent && 'homeChatId' in f.agent ? { chatId: f.agent.homeChatId ?? null } : {}),
      ...(threadChatId ? { threadChatId } : {}),
      kind: normalizeFindingKind(f.kind),
      source: String(f.source ?? ''),
      title: cleanHumanText(f.title, TASK_BOARD_LIMITS.titleMax) || 'Open item',
      summary: cleanHumanText(f.summary, TASK_BOARD_LIMITS.summaryMax),
      dueAt: toNullableIso(f.dueAt),
      createdAt: toIso(f.createdAt, now),
      action: normalizeFindingAction(f.action),
    };
  });

  // Due-soon findings first, then newest findings.
  findingItems.sort((a, b) => {
    const aDue = a.dueAt ? Date.parse(a.dueAt) : Number.POSITIVE_INFINITY;
    const bDue = b.dueAt ? Date.parse(b.dueAt) : Number.POSITIVE_INFINITY;
    if (aDue !== bDue) return aDue - bDue;
    return Date.parse(b.createdAt) - Date.parse(a.createdAt);
  });

  const waitingOnYou: TaskBoardWaitingItem[] = [
    ...freshConfirmations,
    ...findingItems,
    ...staleConfirmations,
  ];

  // ── 3. Scheduled bucket ────────────────────────────────────────────────────
  const scheduled: TaskBoardScheduledItem[] = [];
  for (const s of scheduledRows) {
    if (!isAdmin) {
      if (s.chat?.isSupervisor || s.chat?.isProjectSupervisor) continue;
      if (s.promptSetBy === 'system' && s.ownerSubscribed !== true && !isProactivePassPrompt(s.prompt)) {
        continue;
      }
    }
    const cronExpr = typeof s.cronExpr === 'string' && s.cronExpr.trim() ? s.cronExpr.trim() : null;
    const timezone = typeof s.timezone === 'string' && s.timezone.trim() ? s.timezone.trim() : null;
    const cronHuman = cronExpr ? humanizeCron(cronExpr, timezone ?? 'UTC') : null;
    const cleanName = cleanHumanText(s.name, TASK_BOARD_LIMITS.titleMax);
    scheduled.push({
      id: String(s.id),
      name: cleanName || null,
      prompt: cleanHumanText(s.prompt, TASK_BOARD_LIMITS.promptMax),
      kind: s.kind === 'once' ? 'once' : 'recurring',
      intervalSec: typeof s.intervalSec === 'number' ? s.intervalSec : null,
      cronExpr,
      cronHuman,
      timezone,
      nextRunAt: toIso(s.nextRunAt, now),
      lastFiredAt: toNullableIso(s.lastFiredAt),
      lastStatus: typeof s.lastStatus === 'string' ? s.lastStatus : null,
      consecFailures: typeof s.consecFailures === 'number' ? s.consecFailures : 0,
      sessionId: String(s.sessionId),
      chatTitle: cleanHumanText(s.chat?.title, TASK_BOARD_LIMITS.titleMax) || 'Chat',
      enabled: Boolean(s.enabled),
    });
  }

  // ── 4. Done bucket (last 48h, bounded <= 15) ───────────────────────────────
  const journalByRunId = new Map<string, { goal?: string; outcome?: string }>(
    doneJournals
      .filter((j: any) => typeof j.runId === 'string' && j.runId)
      .map((j: any) => [j.runId as string, { goal: j.goal, outcome: j.outcome }]),
  );

  const doneRuns: TaskBoardDoneItem[] = recentDoneRuns.map((r: any) => {
    const chat = r.state?.chat;
    const chatId = chat?.id ?? r.sessionId ?? null;
    const journal = journalByRunId.get(r.id);
    const summary =
      cleanHumanText(journal?.outcome, TASK_BOARD_LIMITS.summaryMax) ||
      cleanHumanText(journal?.goal, TASK_BOARD_LIMITS.summaryMax) ||
      extractRunSummary(r.input, chat?.titleStep);
    return {
      id: String(r.id),
      itemType: 'run',
      title: cleanHumanText(chat?.title, TASK_BOARD_LIMITS.titleMax) || 'Chat',
      summary,
      completedAt: toIso(r.finishedAt, now),
      chatId,
    };
  });

  const doneFindings: TaskBoardDoneItem[] = recentDoneFindings.map((f: any) => ({
    id: String(f.id),
    itemType: 'finding',
    title: cleanHumanText(f.title, TASK_BOARD_LIMITS.titleMax) || 'Completed item',
    summary: cleanHumanText(f.summary, TASK_BOARD_LIMITS.summaryMax),
    completedAt: toIso(f.resolvedAt, now),
    chatId: f.agent?.homeChatId ?? null,
    agentId: String(f.agentId),
    kind: normalizeFindingKind(f.kind),
    source: String(f.source ?? ''),
  }));

  const done: TaskBoardDoneItem[] = [...doneRuns, ...doneFindings]
    .sort((a, b) => Date.parse(b.completedAt) - Date.parse(a.completedAt))
    .slice(0, TASK_BOARD_LIMITS.doneMax);

  return {
    running,
    waitingOnYou,
    scheduled,
    done,
    counts: {
      running: running.length,
      waitingOnYou: waitingOnYou.length,
      scheduled: scheduled.length,
      done: done.length,
    },
    generatedAt: now.toISOString(),
  };
}

// ── Public API: 1-tap finding action ─────────────────────────────────────────

export async function actOnTaskBoardFinding(
  userId: string,
  findingId: string,
  input: { action: TaskBoardFindingActionName; snoozeHours?: number },
  opts: { now?: Date } = {},
): Promise<TaskBoardFindingActionResult> {
  const existing = await prisma.namedAgentFinding.findFirst({
    where: { id: findingId, ownerId: userId },
    select: { id: true, agentId: true },
  });
  if (!existing) throw new AppError(404, 'Finding not found');

  const now = opts.now ?? new Date();
  let status: 'done' | 'dismissed' | 'snoozed';
  let data: Record<string, unknown>;

  switch (input.action) {
    case 'done':
      status = 'done';
      data = { status: 'done', resolvedAt: now, snoozedUntil: null };
      break;
    case 'dismiss':
      status = 'dismissed';
      data = { status: 'dismissed', resolvedAt: now, snoozedUntil: null };
      break;
    case 'snooze': {
      const hours = Number(input.snoozeHours ?? 24);
      if (
        !Number.isFinite(hours) ||
        !Number.isInteger(hours) ||
        hours < PROACTIVE_LIMITS.snoozeMinHours ||
        hours > PROACTIVE_LIMITS.snoozeMaxHours
      ) {
        throw new AppError(
          400,
          `Snooze must be between ${PROACTIVE_LIMITS.snoozeMinHours} hour and ${PROACTIVE_LIMITS.snoozeMaxHours / 24} days.`,
        );
      }
      status = 'snoozed';
      data = {
        status: 'snoozed',
        snoozedUntil: new Date(now.getTime() + hours * 3_600_000),
        resolvedAt: null,
      };
      break;
    }
    default:
      throw new AppError(400, 'Unknown finding action');
  }

  const { count } = await prisma.namedAgentFinding.updateMany({
    where: { id: findingId, ownerId: userId },
    data,
  });
  if (count === 0) throw new AppError(404, 'Finding not found');

  // Keep cross-chat active commitments awareness fresh immediately after resolution.
  invalidateCommitmentsCacheForUser(userId);

  return {
    id: existing.id,
    agentId: existing.agentId,
    status,
    snoozedUntil: data.snoozedUntil instanceof Date ? data.snoozedUntil.toISOString() : null,
    resolvedAt: data.resolvedAt instanceof Date ? data.resolvedAt.toISOString() : null,
  };
}

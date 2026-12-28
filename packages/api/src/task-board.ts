/**
 * Task Board & Home 1-Tap Action Feed API client (/api/digby/task-board).
 *
 * Pure TypeScript (no React, no platform APIs). Matches the server DTOs in
 * task-board.service.ts:
 *
 *   GET  /api/digby/task-board                       → { running, waitingOnYou, scheduled, done, counts, generatedAt }
 *   POST /api/digby/task-board/findings/:id/action   → 1-tap done / dismiss / snooze
 *   POST /api/digby/confirmations/:id/confirm        → execute staged action (in-app only, after device auth)
 *   POST /api/digby/confirmations/:id/cancel         → reject / dismiss staged action
 */

import type { ApiEnvelope, DigbyApiClient } from './client';

export interface ApprovalPreview {
  who?: string;
  where: string;
  whatChanges: string;
  amount?: string;
  reversible: boolean;
}

export interface ExternalReceipt {
  url?: string;
  recordId?: string;
  label: string;
}

export type TaskBoardFindingKind = 'open_loop' | 'deadline' | 'meeting' | 'decision';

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
  /** Dedicated 1-chat-per-card thread opened from this finding, if created. */
  threadChatId?: string | null;
  kind: TaskBoardFindingKind;
  source: string;
  title: string;
  summary: string;
  dueAt: string | null;
  createdAt: string;
  action: TaskBoardFindingAction | null;
}

export interface OpenFindingChatResult {
  chatId: string;
  created: boolean;
  findingId: string;
  title: string;
  status: string;
  hydrated: boolean;
}

export interface FindingChatStatusDto {
  id: string;
  status: string;
  kind: TaskBoardFindingKind;
  source: string;
  title: string;
  dueAt: string | null;
  link: string | null;
  isDraft: boolean;
  threadChatId: string | null;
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
  kind?: TaskBoardFindingKind;
  source?: string;
}

export interface TaskBoardCounts {
  running: number;
  waitingOnYou: number;
  scheduled: number;
  done: number;
}

export interface TaskBoardResponse {
  running: TaskBoardRunningItem[];
  waitingOnYou: TaskBoardWaitingItem[];
  scheduled: TaskBoardScheduledItem[];
  done: TaskBoardDoneItem[];
  counts: TaskBoardCounts;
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

export interface TaskBoardConfirmResult {
  success: boolean;
  result?: string;
  receipt?: ExternalReceipt;
  error?: string;
  reason?: string;
}

const VALID_FINDING_KINDS: ReadonlySet<string> = new Set<TaskBoardFindingKind>([
  'open_loop',
  'deadline',
  'meeting',
  'decision',
]);

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function asStr(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function asOptStr(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v : undefined;
}

function asNullableStr(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v : null;
}

function normalizeFindingKind(raw: unknown): TaskBoardFindingKind {
  return typeof raw === 'string' && VALID_FINDING_KINDS.has(raw)
    ? (raw as TaskBoardFindingKind)
    : 'open_loop';
}

function normalizeApprovalPreview(raw: unknown, fallbackSummary: string): ApprovalPreview {
  if (!isRecord(raw)) {
    return {
      where: 'External service',
      whatChanges: fallbackSummary || 'Staged action',
      reversible: false,
    };
  }
  const out: ApprovalPreview = {
    where: asOptStr(raw.where) ?? 'External service',
    whatChanges: asOptStr(raw.whatChanges) ?? (fallbackSummary || 'Staged action'),
    reversible: Boolean(raw.reversible),
  };
  const who = asOptStr(raw.who);
  if (who) out.who = who;
  const amount = asOptStr(raw.amount);
  if (amount) out.amount = amount;
  return out;
}

function normalizeFindingAction(raw: unknown): TaskBoardFindingAction | null {
  if (!isRecord(raw)) return null;
  const out: TaskBoardFindingAction = {};

  if (isRecord(raw.draft)) {
    const d = raw.draft;
    const draft: TaskBoardFindingDraft = {};
    if (asOptStr(d.state)) draft.state = asOptStr(d.state);
    if (asOptStr(d.provider)) draft.provider = asOptStr(d.provider);
    if (Array.isArray(d.to)) {
      const to = d.to.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
      if (to.length) draft.to = to;
    }
    if (asOptStr(d.subject)) draft.subject = asOptStr(d.subject);
    if (asOptStr(d.body)) draft.body = asOptStr(d.body);
    if (asOptStr(d.link)) draft.link = asOptStr(d.link);
    if (isRecord(d.links)) {
      const links: Record<string, string> = {};
      for (const [k, v] of Object.entries(d.links)) {
        if (k.trim() && typeof v === 'string' && v.trim()) {
          links[k.trim()] = v.trim();
        }
      }
      if (Object.keys(links).length) draft.links = links;
    }
    if (asOptStr(d.confirmationId)) draft.confirmationId = asOptStr(d.confirmationId);
    if (Object.keys(draft).length) out.draft = draft;
  }

  if (Array.isArray(raw.checklist)) {
    const list = raw.checklist.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
    if (list.length) out.checklist = list;
  }
  if (asOptStr(raw.prep)) out.prep = asOptStr(raw.prep);
  if (asOptStr(raw.link)) out.link = asOptStr(raw.link);

  return Object.keys(out).length ? out : null;
}

function normalizeRunningItem(raw: unknown): TaskBoardRunningItem | null {
  if (!isRecord(raw)) return null;
  const id = asOptStr(raw.id);
  const chatId = asOptStr(raw.chatId);
  if (!id || !chatId) return null;
  return {
    id,
    chatId,
    title: asOptStr(raw.title) ?? 'Chat',
    startedAt: asStr(raw.startedAt),
    summary: asStr(raw.summary),
    source: raw.source === 'coding' ? 'coding' : 'chat',
  };
}

function normalizeWaitingItem(raw: unknown): TaskBoardWaitingItem | null {
  if (!isRecord(raw)) return null;
  const id = asOptStr(raw.id);
  if (!id) return null;

  if (raw.itemType === 'confirmation') {
    const summary = asStr(raw.summary);
    return {
      itemType: 'confirmation',
      id,
      chatId: asStr(raw.chatId),
      chatTitle: asOptStr(raw.chatTitle) ?? 'Chat',
      tool: asStr(raw.tool),
      summary,
      createdAt: asStr(raw.createdAt),
      expiresAt: asStr(raw.expiresAt),
      stale: Boolean(raw.stale),
      ...(asOptStr(raw.triggeredBy) ? { triggeredBy: asOptStr(raw.triggeredBy) } : {}),
      approvalPreview: normalizeApprovalPreview(raw.approvalPreview, summary),
    };
  }

  if (raw.itemType === 'finding') {
    const agentId = asStr(raw.agentId);
    const threadChatId = asNullableStr(raw.threadChatId);
    return {
      itemType: 'finding',
      id,
      agentId,
      ...(asOptStr(raw.agentName) ? { agentName: asOptStr(raw.agentName) } : {}),
      ...('agentEmoji' in raw ? { agentEmoji: asNullableStr(raw.agentEmoji) } : {}),
      ...('chatId' in raw ? { chatId: asNullableStr(raw.chatId) } : {}),
      ...(threadChatId ? { threadChatId } : {}),
      kind: normalizeFindingKind(raw.kind),
      source: asStr(raw.source),
      title: asOptStr(raw.title) ?? 'Open item',
      summary: asStr(raw.summary),
      dueAt: asNullableStr(raw.dueAt),
      createdAt: asStr(raw.createdAt),
      action: normalizeFindingAction(raw.action),
    };
  }

  return null;
}

function normalizeScheduledItem(raw: unknown): TaskBoardScheduledItem | null {
  if (!isRecord(raw)) return null;
  const id = asOptStr(raw.id);
  const sessionId = asOptStr(raw.sessionId);
  if (!id || !sessionId) return null;
  return {
    id,
    name: asNullableStr(raw.name),
    prompt: asStr(raw.prompt),
    kind: raw.kind === 'once' ? 'once' : 'recurring',
    intervalSec: typeof raw.intervalSec === 'number' && Number.isFinite(raw.intervalSec) ? raw.intervalSec : null,
    cronExpr: asNullableStr(raw.cronExpr),
    cronHuman: asNullableStr(raw.cronHuman),
    timezone: asNullableStr(raw.timezone),
    nextRunAt: asStr(raw.nextRunAt),
    lastFiredAt: asNullableStr(raw.lastFiredAt),
    lastStatus: asNullableStr(raw.lastStatus),
    consecFailures: typeof raw.consecFailures === 'number' && Number.isFinite(raw.consecFailures) ? raw.consecFailures : 0,
    sessionId,
    chatTitle: asOptStr(raw.chatTitle) ?? 'Chat',
    enabled: Boolean(raw.enabled),
  };
}

function normalizeDoneItem(raw: unknown): TaskBoardDoneItem | null {
  if (!isRecord(raw)) return null;
  const id = asOptStr(raw.id);
  if (!id) return null;
  return {
    id,
    itemType: raw.itemType === 'finding' ? 'finding' : 'run',
    title: asOptStr(raw.title) ?? 'Completed item',
    summary: asStr(raw.summary),
    completedAt: asStr(raw.completedAt),
    chatId: asNullableStr(raw.chatId),
    agentId: asNullableStr(raw.agentId),
    ...(raw.kind !== undefined ? { kind: normalizeFindingKind(raw.kind) } : {}),
    ...(asOptStr(raw.source) ? { source: asOptStr(raw.source) } : {}),
  };
}

/** Defensively normalize a task-board response payload into bounded, typed buckets. Pure. */
export function normalizeTaskBoardResponse(raw: unknown): TaskBoardResponse {
  const obj = isRecord(raw) ? raw : {};
  const running = Array.isArray(obj.running)
    ? obj.running.map(normalizeRunningItem).filter((x): x is TaskBoardRunningItem => x !== null)
    : [];
  const waitingOnYou = Array.isArray(obj.waitingOnYou)
    ? obj.waitingOnYou.map(normalizeWaitingItem).filter((x): x is TaskBoardWaitingItem => x !== null)
    : [];
  const scheduled = Array.isArray(obj.scheduled)
    ? obj.scheduled.map(normalizeScheduledItem).filter((x): x is TaskBoardScheduledItem => x !== null)
    : [];
  const done = Array.isArray(obj.done)
    ? obj.done.map(normalizeDoneItem).filter((x): x is TaskBoardDoneItem => x !== null)
    : [];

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
    generatedAt: asOptStr(obj.generatedAt) ?? new Date().toISOString(),
  };
}

const enc = encodeURIComponent;

export function taskBoardApi(client: DigbyApiClient) {
  return {
    /** GET /api/digby/task-board — state-only buckets for the signed-in user. */
    async get(): Promise<TaskBoardResponse> {
      const raw = await client.request<ApiEnvelope<unknown>>('/api/digby/task-board');
      return normalizeTaskBoardResponse(raw?.data);
    },

    /** POST /api/digby/task-board/findings/:id/open-chat — open or reuse a dedicated focused card chat. */
    async openFindingChat(findingId: string): Promise<OpenFindingChatResult> {
      const raw = await client.request<ApiEnvelope<OpenFindingChatResult>>(
        `/api/digby/task-board/findings/${enc(findingId)}/open-chat`,
        { method: 'POST', body: {} }
      );
      return raw.data;
    },

    /** GET /api/digby/task-board/findings/:id — live status for the sticky bar inside a card chat. */
    async getFindingStatus(findingId: string): Promise<FindingChatStatusDto> {
      const raw = await client.request<ApiEnvelope<FindingChatStatusDto>>(
        `/api/digby/task-board/findings/${enc(findingId)}`
      );
      return raw.data;
    },

    /** POST /api/digby/task-board/findings/:id/action — 1-tap done / dismiss / snooze. */
    async actOnFinding(
      findingId: string,
      body: { action: TaskBoardFindingActionName; snoozeHours?: number }
    ): Promise<TaskBoardFindingActionResult> {
      const raw = await client.request<ApiEnvelope<TaskBoardFindingActionResult>>(
        `/api/digby/task-board/findings/${enc(findingId)}/action`,
        { method: 'POST', body }
      );
      return raw.data;
    },

    /**
     * POST /api/digby/confirmations/:id/confirm — execute a staged action.
     * Mobile callers MUST gate this behind in-app device authentication first.
     */
    async confirmAction(confirmationId: string): Promise<TaskBoardConfirmResult> {
      return client.request<TaskBoardConfirmResult>(
        `/api/digby/confirmations/${enc(confirmationId)}/confirm`,
        { method: 'POST', body: {} }
      );
    },

    /** POST /api/digby/confirmations/:id/cancel — reject or dismiss a staged action. */
    async cancelAction(confirmationId: string): Promise<{ success: boolean; error?: string }> {
      return client.request<{ success: boolean; error?: string }>(
        `/api/digby/confirmations/${enc(confirmationId)}/cancel`,
        { method: 'POST', body: {} }
      );
    },
  };
}

export const fetchTaskBoard = taskBoardApi;

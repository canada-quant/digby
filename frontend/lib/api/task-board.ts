/**
 * G10 — State-Only User Task Board & Home 1-Tap Action Feed API client.
 *
 * Kept in its own module (leaving lib/api/digby.ts untouched to avoid
 * cross-PR merge conflicts).
 *
 *   GET   /digby/task-board                       → TaskBoardData
 *   POST  /digby/task-board/findings/:id/action   → TaskBoardFindingActionResult
 *   POST  /digby/confirmations/:id/confirm        → confirmation outcome + optional ExternalReceipt
 *   POST  /digby/confirmations/:id/cancel         → cancellation outcome
 *   POST  /digby/jobs/:id/run                     → run scheduled job now
 *   PATCH /digby/jobs/:id                         → pause / resume scheduled job
 */

import apiClient from '../api-client';
import type { ApprovalPreview, ExternalReceipt } from './digby';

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

export interface TaskBoardData {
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

export interface TaskBoardConfirmResult {
  success: boolean;
  result?: string;
  receipt?: ExternalReceipt;
  error?: string;
  reason?: string;
}

export const taskBoardApi = {
  get: async (opts?: { signal?: AbortSignal }): Promise<TaskBoardData> => {
    const res = await apiClient.get('/digby/task-board', { signal: opts?.signal });
    return res.data.data;
  },

  actOnFinding: async (
    findingId: string,
    body: { action: TaskBoardFindingActionName; snoozeHours?: number },
  ): Promise<TaskBoardFindingActionResult> => {
    const res = await apiClient.post(
      `/digby/task-board/findings/${encodeURIComponent(findingId)}/action`,
      body,
    );
    return res.data.data;
  },

  openFindingChat: async (findingId: string): Promise<OpenFindingChatResult> => {
    const res = await apiClient.post(
      `/digby/task-board/findings/${encodeURIComponent(findingId)}/open-chat`,
    );
    return res.data.data;
  },

  getFindingStatus: async (findingId: string): Promise<FindingChatStatusDto> => {
    const res = await apiClient.get(
      `/digby/task-board/findings/${encodeURIComponent(findingId)}`,
    );
    return res.data.data;
  },

  confirmAction: async (confirmationId: string): Promise<TaskBoardConfirmResult> => {
    const res = await apiClient.post(
      `/digby/confirmations/${encodeURIComponent(confirmationId)}/confirm`,
    );
    return res.data;
  },

  cancelAction: async (confirmationId: string): Promise<{ success: boolean; error?: string }> => {
    const res = await apiClient.post(
      `/digby/confirmations/${encodeURIComponent(confirmationId)}/cancel`,
    );
    return res.data;
  },

  runJobNow: async (jobId: string): Promise<{ started?: boolean; status?: string }> => {
    const res = await apiClient.post(`/digby/jobs/${encodeURIComponent(jobId)}/run`);
    return res.data.data ?? {};
  },

  setJobEnabled: async (jobId: string, enabled: boolean): Promise<{ job?: unknown }> => {
    const res = await apiClient.patch(`/digby/jobs/${encodeURIComponent(jobId)}`, { enabled });
    return res.data.data ?? {};
  },
};

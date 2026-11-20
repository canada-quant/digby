/**
 * The inbox (SUP-1 approvals + "needs you") — what the mobile Inbox shows.
 *
 * Backend: backend/src/modules/crossmodel/confirmations.controller.ts.
 *   GET  /api/crossmodel/confirmations/pending          { pending: InboxEntry[] }
 *   POST /api/crossmodel/confirmations/:id/confirm      execute the STORED action (server-side args)
 *   POST /api/crossmodel/confirmations/:id/cancel       discard it
 *   POST /api/crossmodel/owner-questions/:id/answer     { answer }
 *   POST /api/crossmodel/owner-questions/:id/dismiss
 *
 * `confirm` is the only call here that makes Digby DO something. The mobile app
 * calls it only from inside the app, after device authentication
 * (apps/mobile/lib/device-auth.ts) — never from a notification action, a
 * widget or a Shortcut.
 */

import { DigbyApiClient } from './client';

export type InboxKind = 'question' | 'approval' | 'confirmation' | 'owner_question';

export interface InboxEntry {
  chatId: string;
  /** The chat's title. */
  title: string;
  kind: InboxKind;
  id: string;
  /** The question, or the staged action's one-line summary. */
  question: string;
  options: string[];
  tool?: string;
  ts: number;
  expiresAt?: number;
  /** Confirmations: lapsed without a decision — a non-actionable trace. */
  expired?: boolean;
  /** Confirmations: still pending but past the freshness horizon — Confirm would refuse; offer Dismiss. */
  stale?: boolean;
  /** Owner questions: in the supervisor's first-responder window (not counted as "needs you"). */
  triaged?: boolean;
  triggeredBy?: string;
  needsCredential?: boolean;
  context?: string;
}

/** A resolve endpoint's answer: success, or a reason the action did not happen. */
export interface InboxActionResult {
  success: boolean;
  error?: string;
  message?: string;
  result?: unknown;
}

const enc = encodeURIComponent;

export function fetchInbox(client: DigbyApiClient) {
  return {
    /** Every pending approval and question across my chats. */
    async pending(): Promise<InboxEntry[]> {
      const res = await client.request<{ pending?: InboxEntry[] }>('/api/crossmodel/confirmations/pending');
      return Array.isArray(res.pending) ? res.pending : [];
    },

    /** Confirm a staged action — it runs with the args stored when it was staged. In-app only, after device auth. */
    async confirm(id: string): Promise<InboxActionResult> {
      return client.request<InboxActionResult>(`/api/crossmodel/confirmations/${enc(id)}/confirm`, { method: 'POST', body: {} });
    },

    /** Discard a staged action. */
    async cancel(id: string): Promise<InboxActionResult> {
      return client.request<InboxActionResult>(`/api/crossmodel/confirmations/${enc(id)}/cancel`, { method: 'POST', body: {} });
    },

    /** Answer a "needs you" question (an option label or free text). */
    async answerQuestion(id: string, answer: string): Promise<InboxActionResult> {
      return client.request<InboxActionResult>(`/api/crossmodel/owner-questions/${enc(id)}/answer`, { method: 'POST', body: { answer } });
    },

    /** Dismiss a "needs you" question. */
    async dismissQuestion(id: string): Promise<InboxActionResult> {
      return client.request<InboxActionResult>(`/api/crossmodel/owner-questions/${enc(id)}/dismiss`, { method: 'POST', body: {} });
    },
  };
}

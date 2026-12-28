/**
 * The inbox (SUP-1 approvals + "needs you") — what the mobile Inbox shows.
 *
 * Backend: backend/src/modules/crossmodel/confirmations.controller.ts.
 *   GET  /api/digby/confirmations/pending          { pending: InboxEntry[] }
 *   POST /api/digby/confirmations/:id/confirm      execute the STORED action (server-side args)
 *   POST /api/digby/confirmations/:id/cancel       discard it
 *   POST /api/digby/owner-questions/:id/answer     { answer }
 *   POST /api/digby/owner-questions/:id/dismiss
 *
 * `confirm` is the only call here that makes Digby DO something. The mobile app
 * calls it only from inside the app, after device authentication
 * (apps/mobile/lib/device-auth.ts) — never from a notification action, a
 * widget or a Shortcut.
 */

import { DigbyApiClient } from './client';

export type InboxKind = 'question' | 'approval' | 'confirmation' | 'owner_question';

export interface OwnerQuestionSecretMeta {
  ordinal: number;
  label: string;
  hint?: string;
}

export interface InboxEntry {
  chatId: string;
  /** The chat's title. */
  title: string;
  kind: InboxKind;
  id: string;
  /** The question, or the staged action's one-line summary. */
  question: string;
  options: string[];
  optionsRequiringText?: string[];
  tool?: string;
  args?: Record<string, unknown>;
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
  consoleAction?: boolean;
  context?: string;
  secrets?: OwnerQuestionSecretMeta[];
  recordedReply?: { text: string; at?: string; reason?: string };
  priorReplyFold?: { text: string; at?: string };
}

/** A resolve endpoint's answer: success, or a reason the action did not happen. */
export interface InboxActionResult {
  success: boolean;
  error?: string;
  message?: string;
  result?: unknown;
  pasteRefused?: boolean;
}

const enc = encodeURIComponent;

export function fetchInbox(client: DigbyApiClient) {
  return {
    /** Every pending approval and question across my chats. */
    async pending(): Promise<InboxEntry[]> {
      const res = await client.request<{ pending?: InboxEntry[] }>('/api/digby/confirmations/pending');
      return Array.isArray(res.pending) ? res.pending : [];
    },

    /** Confirm a staged action — it runs with the args stored when it was staged. In-app only, after device auth. */
    async confirm(id: string): Promise<InboxActionResult> {
      return client.request<InboxActionResult>(`/api/digby/confirmations/${enc(id)}/confirm`, { method: 'POST', body: {} });
    },

    /** Discard a staged action. */
    async cancel(id: string): Promise<InboxActionResult> {
      return client.request<InboxActionResult>(`/api/digby/confirmations/${enc(id)}/cancel`, { method: 'POST', body: {} });
    },

    /** Answer a "needs you" question (an option label, free text, or vaulted credential paste). */
    async answerQuestion(
      id: string,
      answer: string,
      opts?: { credentialPaste?: boolean; note?: string }
    ): Promise<InboxActionResult> {
      return client.request<InboxActionResult>(`/api/digby/owner-questions/${enc(id)}/answer`, {
        method: 'POST',
        body: {
          answer,
          ...(opts?.credentialPaste ? { credentialPaste: true } : {}),
          ...(opts?.note ? { note: opts.note } : {}),
        },
      });
    },

    /** Dismiss a "needs you" question. */
    async dismissQuestion(id: string): Promise<InboxActionResult> {
      return client.request<InboxActionResult>(`/api/digby/owner-questions/${enc(id)}/dismiss`, { method: 'POST', body: {} });
    },

    /** Reveal a secret delivered on an owner question (on-demand, never sent in list payloads). */
    async revealOwnerQuestionSecret(id: string, ordinal: number): Promise<{ value: string }> {
      return client.request<{ value: string }>(
        `/api/digby/owner-questions/${enc(id)}/secrets/${ordinal}/reveal`,
        { method: 'POST', body: {} }
      );
    },

    /** Answer a live in-chat `ask_user` prompt on a plain chat run. */
    async answerChatQuestion(chatId: string, questionId: string, answer: string): Promise<InboxActionResult> {
      return client.request<InboxActionResult>(
        `/api/digby/chats/${enc(chatId)}/questions/${enc(questionId)}`,
        { method: 'POST', body: { answer } }
      );
    },

    /** Answer a live `ask_user` prompt on a coding session run. */
    async answerCodingQuestion(questionId: string, answer: string): Promise<InboxActionResult> {
      return client.request<InboxActionResult>(
        `/api/digby/coding/questions/${enc(questionId)}`,
        { method: 'POST', body: { answer } }
      );
    },

    /** Respond to a live coding `permission_request` approval card. */
    async respondApproval(approvalId: string, decision: 'allow' | 'always' | 'deny'): Promise<InboxActionResult> {
      return client.request<InboxActionResult>(
        `/api/digby/coding/approvals/${enc(approvalId)}`,
        { method: 'POST', body: { decision } }
      );
    },
  };
}

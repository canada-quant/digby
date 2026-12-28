/**
 * In-chat interactive action APIs for @digby/api:
 *   - Google Gmail drafts & email send (ticket b6952bd4 + legacy [SEND_EMAIL])
 *   - iMessage confirm-before-send & decline telemetry
 *   - Assistant message thumbs up / thumbs down feedback
 *   - Live Browser Agent run cards (saved-login confirmation + private credential submit)
 *   - Entity reference resolution (#ref:<kind>:<id>)
 *
 * Pure TypeScript, zero platform APIs, Bearer-authenticated via DigbyApiClient.
 */

import type { DigbyApiClient, ApiEnvelope } from './client';
import type { EmailSentMeta } from './types';

const enc = encodeURIComponent;

// ── Google Gmail Accounts, Drafts & Email Send ──────────────────────────────

export interface GoogleAccount {
  id: string;
  label: string;
  email?: string | null;
  connectedAt?: string;
}

export interface GmailDraftAttachment {
  filename: string;
  mimeType?: string;
  sizeLabel?: string;
  attachmentId?: string;
}

export interface GmailDraftView {
  draftId: string;
  messageId?: string;
  to: string;
  cc?: string;
  subject: string;
  body: string;
  attachments: GmailDraftAttachment[];
  /** True when Gmail's attachment set could not be read — editing is refused so attachments are never stripped. */
  attachmentsReadFailed?: boolean;
}

export interface GmailDraftResult {
  success: boolean;
  draft?: GmailDraftView;
  error?: string;
}

export interface SendEmailPayload {
  to: string;
  subject: string;
  body: string;
  cc?: string;
  bcc?: string;
  label?: string;
  chatId?: string;
  messageId?: string;
}

export interface SendEmailResult {
  success: boolean;
  messageId?: string;
  label?: string | null;
  emailSent?: EmailSentMeta;
  error?: string;
}

export interface UpdateGmailDraftPayload {
  draftId: string;
  label?: string;
  to?: string;
  subject?: string;
  body?: string;
  cc?: string;
  bcc?: string;
  attachments?: Record<string, unknown>[];
  dropAttachments?: string[];
}

export interface SendGmailDraftPayload {
  draftId: string;
  label?: string;
  chatId?: string;
  messageId?: string;
}

export function fetchGoogle(client: DigbyApiClient) {
  return {
    /** GET /api/digby/google/accounts */
    async listAccounts(): Promise<GoogleAccount[]> {
      const res = await client.request<ApiEnvelope<GoogleAccount[]>>('/api/digby/google/accounts');
      return Array.isArray(res?.data) ? res.data : [];
    },

    /** POST /api/digby/google/send-email — in-band [SEND_EMAIL] card send */
    async sendEmail(payload: SendEmailPayload): Promise<SendEmailResult> {
      return client.request<SendEmailResult>('/api/digby/google/send-email', {
        method: 'POST',
        body: payload,
      });
    },

    /** GET /api/digby/google/draft — authoritative content + attachments of a real Gmail draft */
    async getDraft(draftId: string, label?: string): Promise<GmailDraftResult> {
      const qs = label
        ? `draftId=${enc(draftId)}&label=${enc(label)}`
        : `draftId=${enc(draftId)}`;
      return client.request<GmailDraftResult>(`/api/digby/google/draft?${qs}`);
    },

    /** POST /api/digby/google/draft — round-trip edits onto the real Gmail draft */
    async updateDraft(payload: UpdateGmailDraftPayload): Promise<GmailDraftResult> {
      return client.request<GmailDraftResult>('/api/digby/google/draft', {
        method: 'POST',
        body: payload,
      });
    },

    /** POST /api/digby/google/send-draft — send the real Gmail draft + stamp metadata.emailSent */
    async sendDraft(payload: SendGmailDraftPayload): Promise<SendEmailResult> {
      return client.request<SendEmailResult>('/api/digby/google/send-draft', {
        method: 'POST',
        body: payload,
      });
    },
  };
}

// ── iMessage Draft Confirm / Decline ────────────────────────────────────────

export interface ImessageSendResult {
  sent: boolean;
  to?: string;
  device?: string;
}

export function fetchImessage(client: DigbyApiClient) {
  return {
    /** POST /api/digby/imessage/send */
    async send(
      to: string,
      text: string,
      opts?: { device?: string; decisionId?: string }
    ): Promise<ImessageSendResult> {
      const res = await client.request<ApiEnvelope<ImessageSendResult>>('/api/digby/imessage/send', {
        method: 'POST',
        body: {
          to,
          text,
          ...(opts?.device ? { device: opts.device } : {}),
          ...(opts?.decisionId ? { decisionId: opts.decisionId } : {}),
        },
      });
      return res.data;
    },

    /** POST /api/digby/imessage/draft-outcome */
    async draftOutcome(decisionId: string, outcome: 'declined'): Promise<{ recorded: boolean }> {
      const res = await client.request<ApiEnvelope<{ recorded: boolean }>>(
        '/api/digby/imessage/draft-outcome',
        { method: 'POST', body: { decisionId, outcome } }
      );
      return res.data;
    },
  };
}

// ── Message Feedback (Thumbs Up / Thumbs Down) ──────────────────────────────

export type FeedbackType = 'thumbs_up' | 'thumbs_down';
export type FeedbackReason = 'wrong' | 'incomplete' | 'slow' | 'formatting' | 'harmful' | 'other';

export interface FeedbackPayload {
  type: FeedbackType;
  reason?: FeedbackReason;
  comment?: string;
  chatId?: string;
  messageId?: string;
  query?: string;
  responsePreview?: string;
}

export function fetchFeedback(client: DigbyApiClient) {
  return {
    /** POST /api/digby/feedback */
    async submit(payload: FeedbackPayload): Promise<{ id?: string }> {
      // /feedback uses optionalAuthenticate, so ensure a fresh token first.
      await client.freshAccessToken().catch(() => undefined);
      const res = await client.request<{ data?: { id?: string }; id?: string }>('/api/digby/feedback', {
        method: 'POST',
        body: payload,
      });
      return { id: res?.data?.id ?? res?.id };
    },
  };
}

// ── Your suggestions (own feature-request tickets) (9fb40fc7) ──────────────

export type FeatureRequestType = 'feature_request' | 'bug_report' | 'general_feedback' | 'mishap' | 'enhancement' | 'research_idea';
export type FeatureRequestStatus =
  | 'open'
  | 'queued'
  | 'in_progress'
  | 'done'
  | 'awaiting_verification'
  | 'deployed_verified'
  | 'reopened';

export interface FeatureRequest {
  id: string;
  type: FeatureRequestType;
  title: string;
  description: string;
  status: FeatureRequestStatus;
  priority: number;
  adminNote?: string | null;
  source?: 'user' | 'agent' | 'agent-harness';
  occurrences?: number;
  createdAt: string;
  updatedAt?: string;
}

export interface FeatureRequestCounts {
  total: number;
  open: number;
  in_progress: number;
  done: number;
  queued?: number;
  awaiting_verification?: number;
  deployed_verified?: number;
  reopened?: number;
}

export interface FeatureRequestListResult {
  requests: FeatureRequest[];
  counts?: FeatureRequestCounts;
  /** true when the user has more tickets than the returned page. */
  truncated?: boolean;
}

export function fetchFeatureRequests(client: DigbyApiClient) {
  return {
    /** GET /api/digby/feature-requests — the caller's own submissions, newest first. */
    async list(): Promise<FeatureRequestListResult> {
      const res = await client.request<
        ApiEnvelope<FeatureRequest[]> & {
          counts?: FeatureRequestCounts;
          truncated?: boolean;
        }
      >('/api/digby/feature-requests');
      return { requests: res?.data ?? [], counts: res?.counts, truncated: res?.truncated };
    },
  };
}

// ── Live Browser Agent Run Cards (AGT-4) ────────────────────────────────────

export type SavedLoginDecision = 'once' | 'always' | 'deny';
export type BrowserCredentialField = 'username' | 'email' | 'password' | 'otp';

export function fetchBrowserRunCards(client: DigbyApiClient) {
  return {
    /** POST /api/digby/browser-agent/saved-login-confirmations/:id */
    async answerSavedLogin(
      confirmationId: string,
      decision: SavedLoginDecision
    ): Promise<{ ok?: boolean; resolved?: boolean }> {
      return client.request<{ ok?: boolean; resolved?: boolean }>(
        `/api/digby/browser-agent/saved-login-confirmations/${enc(confirmationId)}`,
        { method: 'POST', body: { decision } }
      );
    },

    /** POST /api/digby/browser-agent/runs/:runId/credentials */
    async submitCredentials(
      runId: string,
      payload: { requestId: string; token: string; values: Record<string, string>; save: boolean }
    ): Promise<{ ok?: boolean }> {
      return client.request<{ ok?: boolean }>(
        `/api/digby/browser-agent/runs/${enc(runId)}/credentials`,
        { method: 'POST', body: payload }
      );
    },

    /** POST /api/digby/browser-agent/runs/:runId/credentials/cancel */
    async cancelCredentials(
      runId: string,
      payload: { requestId: string; token: string }
    ): Promise<{ ok?: boolean }> {
      return client.request<{ ok?: boolean }>(
        `/api/digby/browser-agent/runs/${enc(runId)}/credentials/cancel`,
        { method: 'POST', body: payload }
      );
    },
  };
}

// ── Entity References (#ref:<kind>:<id>) ────────────────────────────────────

export interface ResolvedEntityRef {
  kind: string;
  id: string;
  title?: string;
  open?: { type: 'chat'; chatId: string } | { type: 'project'; projectId: string };
}

export function fetchEntityRefs(client: DigbyApiClient) {
  return {
    /** GET /api/digby/refs/:kind/:id */
    async resolve(kind: string, id: string): Promise<ResolvedEntityRef | null> {
      const res = await client.request<ApiEnvelope<ResolvedEntityRef> | ResolvedEntityRef>(
        `/api/digby/refs/${enc(kind)}/${enc(id)}`
      );
      if (res && typeof res === 'object' && 'data' in res) {
        return (res as ApiEnvelope<ResolvedEntityRef>).data ?? null;
      }
      return (res as ResolvedEntityRef) ?? null;
    },
  };
}

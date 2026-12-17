/**
 * Real-Time Push Event Triggers API (`/api/crossmodel/event-watches/*`).
 *
 * Typed client for Gmail Pub/Sub, Google Calendar, and Microsoft Graph push
 * watch channels backed by `backend/src/modules/crossmodel/push-triggers/event-watch.routes.ts`.
 * Verification secrets are never returned by list/renew endpoints.
 */

import apiClient from '../api-client';

export type EventWatchProvider = 'gmail' | 'google_calendar' | 'microsoft_graph';

export interface EventWatch {
  provider: EventWatchProvider;
  channelId: string;
  targetChatId: string;
  name?: string | null;
  label: string | null;
  resource: string;
  externalId: string | null;
  accountEmail: string | null;
  debounceMs: number;
  expiresAt: string | null;
  lastFiredAt: string | null;
  suppressedCount: number;
  createdAt: string;
  updatedAt: string;
  lastRenewedAt: string | null;
  renewalError: string | null;
}

export interface RegisterEventWatchInput {
  provider: EventWatchProvider;
  targetChatId: string;
  name?: string | null;
  label?: string | null;
  topicName?: string;
  labelIds?: string[];
  accountEmail?: string | null;
  calendarId?: string;
  ttlSeconds?: number;
  resource?: string;
  changeType?: string;
  expirationMinutes?: number;
  promptTemplate?: string;
  debounceMs?: number;
}

export interface RegisterEventWatchResult {
  watch: EventWatch;
  /** Returned once at creation time; Digby stores only its SHA-256 hash. */
  verificationToken: string;
}

export function eventWatchApiErrorMessage(err: unknown, fallback: string): string {
  const e = err as { response?: { data?: { error?: string; message?: string } }; message?: string } | null;
  const serverMsg = e?.response?.data?.error || e?.response?.data?.message;
  if (typeof serverMsg === 'string' && serverMsg.trim()) return serverMsg.trim();
  return fallback;
}

export const eventWatchesApi = {
  list: async (): Promise<EventWatch[]> => {
    const res = await apiClient.get('/crossmodel/event-watches');
    return (res.data?.data?.watches ?? []) as EventWatch[];
  },

  register: async (input: RegisterEventWatchInput): Promise<RegisterEventWatchResult> => {
    const res = await apiClient.post('/crossmodel/event-watches', input);
    return res.data.data as RegisterEventWatchResult;
  },

  renew: async (provider: EventWatchProvider, channelId: string): Promise<EventWatch> => {
    const res = await apiClient.post(
      `/crossmodel/event-watches/${encodeURIComponent(provider)}/${encodeURIComponent(channelId)}/renew`,
    );
    return res.data.data.watch as EventWatch;
  },

  remove: async (provider: EventWatchProvider, channelId: string): Promise<void> => {
    await apiClient.delete(
      `/crossmodel/event-watches/${encodeURIComponent(provider)}/${encodeURIComponent(channelId)}`,
    );
  },
};

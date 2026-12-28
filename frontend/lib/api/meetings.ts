/**
 * Meetings (SUP-4) — API client.
 *
 *   GET  /digby/meetings/meta                          → availability, platforms, limits, announce setting
 *   PUT  /digby/meetings/admin                         → { announceOnJoin } (admins)
 *   GET  /digby/named-agents/:id/meetings              → { meetings, nextBefore }  (before, limit)
 *   POST /digby/named-agents/:id/meetings              → the meeting (201)  { url, title? }
 *   GET  /digby/named-agents/:id/meetings/upcoming     → { autoJoin, events, sources }
 *   GET  /digby/named-agents/:id/meeting-settings      → the agent's meeting settings
 *   PUT  /digby/named-agents/:id/meeting-settings      → the agent's meeting settings
 *   GET  /digby/meetings/:meetingId?after=             → the meeting with its transcript page
 *   POST /digby/meetings/:meetingId/leave              → the meeting  { postSummary? }
 *   POST /digby/meetings/local/start                   → local capture session (201) + whispers
 *   POST /digby/meetings/local/:id/lines               → ingest local transcript lines + whispers
 *   POST /digby/meetings/local/:id/finish              → end local capture & queue finalization
 *
 * Every route is owner-only server-side; child accounts are refused. Join links
 * come back only in their redacted form.
 */

import apiClient from '../api-client';

export type MeetingPlatform = 'meet' | 'zoom' | 'teams' | 'local';
export type MeetingState = 'joining' | 'lobby' | 'joined' | 'in_meeting' | 'leaving' | 'ended' | 'failed';

export interface MeetingSummary {
  id: string;
  agentId: string;
  chatId: string | null;
  platform: MeetingPlatform;
  platformLabel: string;
  title: string;
  urlRedacted: string;
  source: 'manual' | 'calendar';
  scheduledStart: string | null;
  state: MeetingState;
  live: boolean;
  endReason: string | null;
  endSentence: string | null;
  error: string | null;
  participantCount: number;
  actionItemCount: number;
  transcriptLineCount: number;
  hasSummary: boolean;
  captionsSource: string;
  joinedAt: string | null;
  endedAt: string | null;
  createdAt: string;
}

export interface TranscriptLine {
  seq: number;
  speaker: string;
  text: string;
  source: 'captions' | 'chat' | 'audio' | string;
  spokenAt: string;
}

export interface MeetingDetail extends MeetingSummary {
  participants: Array<{ name: string; firstSeenAt: string }>;
  actionItems: Array<{ text: string; owner: string | null }>;
  decisions: string[];
  openQuestions: string[];
  summary: string | null;
  summaryPostedAt: string | null;
  answersCount: number;
  transcript: { lines: TranscriptLine[]; after: number; nextAfter: number; hasMore: boolean };
}

export interface MeetingSettings {
  autoJoin: boolean;
  leadMinutes: number;
  onlyIfOrganizer: boolean;
  onlyWithExternal: boolean;
  keyword: string;
  answerQuestions: boolean;
  postSummaryInMeeting: boolean;
  emailSummary: boolean;
  allowConnectors: boolean;
  allowOwnerMemory: boolean;
  audioFallback: boolean;
}

export interface MeetingsMeta {
  available: boolean;
  unavailableReason: string | null;
  platforms: Array<{ id: MeetingPlatform; label: string }>;
  announceOnJoin: boolean;
  audioFallbackAvailable: boolean;
  sovereign: boolean;
  isAdmin: boolean;
  limits: { leadMinutesMin: number; leadMinutesMax: number; keywordMax: number; titleMax: number; urlMax: number; lobbyTimeoutMinutes: number };
}

export interface UpcomingAutoJoin {
  title: string;
  start: string;
  platform: MeetingPlatform | null;
  urlRedacted: string | null;
  willJoin: boolean;
  joinAt: string | null;
  reason: string | null;
  provider: 'google' | 'microsoft';
}

const enc = encodeURIComponent;
const agents = '/digby/named-agents';

export const meetingsApi = {
  meta: async (): Promise<MeetingsMeta> => (await apiClient.get('/digby/meetings/meta')).data.data,

  setAdmin: async (input: { announceOnJoin: boolean }): Promise<{ announceOnJoin: boolean }> =>
    (await apiClient.put('/digby/meetings/admin', input)).data.data,

  list: async (agentId: string, params: { before?: string | null; limit?: number } = {}): Promise<{ meetings: MeetingSummary[]; nextBefore: string | null }> => {
    const qs = new URLSearchParams();
    if (params.before) qs.set('before', params.before);
    if (params.limit) qs.set('limit', String(params.limit));
    const suffix = qs.toString() ? `?${qs}` : '';
    return (await apiClient.get(`${agents}/${enc(agentId)}/meetings${suffix}`)).data.data;
  },

  start: async (agentId: string, input: { url: string; title?: string }): Promise<MeetingDetail> =>
    (await apiClient.post(`${agents}/${enc(agentId)}/meetings`, input)).data.data,

  upcoming: async (agentId: string): Promise<{ autoJoin: boolean; events: UpcomingAutoJoin[]; sources: string[] }> =>
    (await apiClient.get(`${agents}/${enc(agentId)}/meetings/upcoming`)).data.data,

  settings: async (agentId: string): Promise<MeetingSettings> => (await apiClient.get(`${agents}/${enc(agentId)}/meeting-settings`)).data.data,

  updateSettings: async (agentId: string, patch: Partial<MeetingSettings>): Promise<MeetingSettings> =>
    (await apiClient.put(`${agents}/${enc(agentId)}/meeting-settings`, patch)).data.data,

  get: async (meetingId: string, after = 0): Promise<MeetingDetail> =>
    (await apiClient.get(`/digby/meetings/${enc(meetingId)}${after ? `?after=${after}` : ''}`)).data.data,

  leave: async (meetingId: string, input: { postSummary?: boolean } = {}): Promise<MeetingDetail> =>
    (await apiClient.post(`/digby/meetings/${enc(meetingId)}/leave`, input)).data.data,

  finishLocal: async (meetingId: string): Promise<{
    id: string;
    agentId: string;
    chatId: string | null;
    title: string;
    state: MeetingState;
    endReason: string | null;
    endedAt: string | null;
    transcriptLineCount: number;
    summary: string | null;
    finalized: 'delivered' | 'notice' | 'skipped' | 'failed' | 'queued';
  }> => (await apiClient.post(`/digby/meetings/local/${enc(meetingId)}/finish`, {})).data.data,
};

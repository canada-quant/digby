/**
 * SUP-4 meetings — the backend's HTTP client for the browser service's
 * meeting sessions (browser-service/src/meeting/http.ts).
 *
 * Same auth as every other browser-service call: the per-session bearer
 * token HMAC(BROWSER_SERVICE_SECRET, "ctx:" + sessionKey), derived by the
 * existing session-browser client. The session key is `meeting:<meeting id>`.
 * Nothing here logs a URL, a caption or a chat line; errors are reduced to a
 * status and a short reason with any URL redacted.
 *
 * Injectable (`__setMeetingClientForTests`) so the pump and the service are
 * tested without a browser service.
 */

import axios from 'axios';
import { BROWSER_SERVICE_URL, sessionBrowserToken } from '../browser-agent/session-browser-client';
import { redactUrlsInText, type MeetingPlatform } from './meeting-shared';

export const meetingSessionKey = (meetingId: string) => `meeting:${meetingId}`;

export interface MeetingStartPayload {
  platform: MeetingPlatform;
  url: string;
  botName: string;
  announce: string | null;
  wakeWords: string[];
  lobbyTimeoutMs: number;
  aloneTimeoutMs: number;
  emptyTimeoutMs: number;
  maxDurationMs: number;
  captions: boolean;
  audioFallback: boolean;
}

/** One event from the browser service (browser-service/src/meeting/session.ts MeetingEvent). */
export type BrowserMeetingEvent = { seq: number; at: number } & (
  | { type: 'state'; state: 'navigating' | 'prejoin' | 'lobby' | 'joined' | 'leaving' }
  | { type: 'ended'; reason: string; detail?: string }
  | { type: 'caption'; speaker: string; text: string; startedAt: number; endedAt: number }
  | { type: 'chat'; sender: string; text: string; self: boolean }
  | { type: 'participants'; count: number | null; names: string[] }
  | { type: 'audio'; mime: string; dataBase64: string; durationMs: number; startedAt: number }
  | { type: 'notice'; code: string; detail?: string }
);

export interface MeetingEventsPage {
  state: string;
  ended: boolean;
  endReason: string | null;
  selectorVersion: string | null;
  events: BrowserMeetingEvent[];
  nextSeq: number;
  gap: boolean;
}

export type ClientResult<T> = { ok: true; data: T } | { ok: false; status: number | null; error: string };

export interface MeetingClient {
  start(meetingId: string, payload: MeetingStartPayload): Promise<ClientResult<{ state: string; existing: boolean }>>;
  events(meetingId: string, after: number): Promise<ClientResult<MeetingEventsPage>>;
  chat(meetingId: string, text: string): Promise<ClientResult<{ ok: true }>>;
  leave(meetingId: string, opts?: { message?: string | null }): Promise<ClientResult<{ ok: true }>>;
}

function fail(e: unknown): { ok: false; status: number | null; error: string } {
  const err = e as { response?: { status?: number; data?: { error?: string } }; message?: string };
  const status = err.response?.status ?? null;
  const reason = err.response?.data?.error || err.message || String(e);
  return { ok: false, status, error: redactUrlsInText(String(reason)).slice(0, 300) };
}

async function post<T>(meetingId: string, path: string, body: Record<string, unknown>, timeoutMs: number): Promise<ClientResult<T>> {
  const key = meetingSessionKey(meetingId);
  const token = sessionBrowserToken(key);
  if (!token) return { ok: false, status: null, error: 'the browser service has no secret configured (BROWSER_SERVICE_SECRET)' };
  try {
    const res = await axios.post(`${BROWSER_SERVICE_URL()}${path}`, { sessionId: key, ...body }, {
      timeout: timeoutMs,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      maxContentLength: 50 * 1024 * 1024,
    });
    return { ok: true, data: res.data as T };
  } catch (e) {
    return fail(e);
  }
}

const httpClient: MeetingClient = {
  start: (id, payload) => post(id, '/v1/meeting/start', payload as unknown as Record<string, unknown>, 20_000),
  events: (id, after) => post(id, '/v1/meeting/events', { after }, 20_000),
  chat: (id, text) => post(id, '/v1/meeting/chat', { text }, 30_000),
  leave: (id, opts) => post(id, '/v1/meeting/leave', { ...(opts?.message ? { message: opts.message } : {}) }, 15_000),
};

let override: MeetingClient | null = null;

export function meetingClient(): MeetingClient {
  return override ?? httpClient;
}

export function __setMeetingClientForTests(c: MeetingClient | null): void {
  override = c;
}

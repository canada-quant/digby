/**
 * Browser agent (AGT-4) — API client for saved logins, the private sign-in
 * form, the saved-login confirm card and in-app takeover.
 *
 *   GET    /crossmodel/browser-agent/saved-logins                       → { logins }
 *   DELETE /crossmodel/browser-agent/saved-logins/:id
 *   POST   /crossmodel/browser-agent/saved-logins/:id/ask-every-time    → { revoked }
 *   POST   /crossmodel/browser-agent/saved-login-confirmations/:id      { decision }
 *   POST   /crossmodel/browser-agent/runs/:runId/credentials            { requestId, token, values, save }
 *   POST   /crossmodel/browser-agent/runs/:runId/credentials/cancel     { requestId, token }
 *   GET    /crossmodel/browser-agent/runs/:runId/takeover               → { capable, state, idleMs }
 *   POST   /crossmodel/browser-agent/runs/:runId/takeover               → { state }
 *   POST   /crossmodel/browser-agent/runs/:runId/takeover/input         one input event → { ok, frame? }
 *   GET    /crossmodel/browser-agent/runs/:runId/takeover/frame         → { frame }
 *   POST   /crossmodel/browser-agent/runs/:runId/takeover/hand-back     → { state }
 *
 * Everything is owner-only server-side; child accounts get 403. Sign-in values
 * go straight into the POST body and are never kept anywhere in the client.
 */

import apiClient from '../api-client';

export interface SavedLogin {
  id: string;
  origin: string;
  host: string;
  username: string;
  createdAt: string;
  lastUsedAt: string | null;
  /** "Always for this site" is on — Digby signs in without asking. */
  alwaysAllowed: boolean;
}

export type CredentialField = 'username' | 'email' | 'password' | 'otp';
export type SavedLoginDecision = 'once' | 'always' | 'deny';
export type TakeoverState = 'none' | 'requested' | 'active' | 'handed_back';

export interface TakeoverFrame {
  screenshotBase64: string;
  mime: string;
  url?: string;
}

export type TakeoverInput =
  | { type: 'click'; x: number; y: number; button?: 'left' | 'right' | 'middle'; clickCount?: number }
  | { type: 'move' | 'down' | 'up'; x: number; y: number; button?: 'left' | 'right' | 'middle' }
  | { type: 'wheel'; x?: number; y?: number; dx: number; dy: number }
  | { type: 'key'; key: string }
  | { type: 'text'; text: string };

const run = (runId: string) => `/crossmodel/browser-agent/runs/${encodeURIComponent(runId)}`;

export const browserAgentApi = {
  listSavedLogins: async (): Promise<SavedLogin[]> => {
    const response = await apiClient.get('/crossmodel/browser-agent/saved-logins');
    return response.data.data.logins;
  },

  deleteSavedLogin: async (id: string): Promise<void> => {
    await apiClient.delete(`/crossmodel/browser-agent/saved-logins/${encodeURIComponent(id)}`);
  },

  askEveryTime: async (id: string): Promise<void> => {
    await apiClient.post(`/crossmodel/browser-agent/saved-logins/${encodeURIComponent(id)}/ask-every-time`);
  },

  answerSavedLogin: async (confirmationId: string, decision: SavedLoginDecision): Promise<void> => {
    await apiClient.post(`/crossmodel/browser-agent/saved-login-confirmations/${encodeURIComponent(confirmationId)}`, { decision });
  },

  submitCredentials: async (
    runId: string,
    body: { requestId: string; token: string; values: Partial<Record<CredentialField, string>>; save: boolean },
  ): Promise<{ accepted: boolean; saved: boolean }> => {
    const response = await apiClient.post(`${run(runId)}/credentials`, body);
    return response.data.data;
  },

  cancelCredentials: async (runId: string, body: { requestId: string; token: string }): Promise<void> => {
    await apiClient.post(`${run(runId)}/credentials/cancel`, body);
  },

  takeoverState: async (runId: string): Promise<{ capable: boolean; state: TakeoverState; idleMs: number }> => {
    const response = await apiClient.get(`${run(runId)}/takeover`);
    return response.data.data;
  },

  requestTakeover: async (runId: string): Promise<TakeoverState> => {
    const response = await apiClient.post(`${run(runId)}/takeover`);
    return response.data.data.state;
  },

  sendInput: async (runId: string, input: TakeoverInput): Promise<TakeoverFrame | null> => {
    const response = await apiClient.post(`${run(runId)}/takeover/input`, input);
    return response.data.data.frame ?? null;
  },

  frame: async (runId: string): Promise<TakeoverFrame | null> => {
    const response = await apiClient.get(`${run(runId)}/takeover/frame`);
    return response.data.data.frame ?? null;
  },

  handBack: async (runId: string): Promise<TakeoverState> => {
    const response = await apiClient.post(`${run(runId)}/takeover/hand-back`);
    return response.data.data.state;
  },
};

/** The server's own sentence for a refused request, else the fallback. */
export function browserAgentErrorMessage(err: unknown, fallback: string): string {
  const data = (err as { response?: { data?: { error?: unknown } } })?.response?.data;
  return typeof data?.error === 'string' && data.error ? data.error : fallback;
}

export const httpStatus = (err: unknown) => (err as { response?: { status?: number } })?.response?.status;

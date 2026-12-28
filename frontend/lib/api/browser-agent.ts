/**
 * Browser agent (AGT-4) — API client for saved logins, the private sign-in
 * form, the saved-login confirm card and in-app takeover.
 *
 *   GET    /crossmodel/browser-agent/saved-logins                       → { logins }
 *   DELETE /crossmodel/browser-agent/saved-logins/:id
 *   POST   /crossmodel/browser-agent/saved-logins/:id/ask-every-time    → { revoked }
 *   POST   /crossmodel/browser-agent/saved-logins/:id/unattended        { allow } → { allowUnattended }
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
  /** The explicit allow for unattended runs (schedules, other agents' wakes) —
   *  off: such a run never types this login. */
  allowUnattended: boolean;
}

export type CredentialField = 'username' | 'email' | 'password' | 'otp';
export type SavedLoginDecision = 'once' | 'always' | 'deny';
export type TakeoverState = 'none' | 'requested' | 'active' | 'handed_back';

export interface BrowserTabInfo {
  index: number;
  id?: string;
  url: string;
  title: string;
  active: boolean;
  isLoading?: boolean;
  agentDriving?: boolean;
}

export interface DesktopSidebarClientEntry {
  clientId: string;
  version: string;
  platform: string;
  deviceName?: string;
  connectedAt: number;
}

export interface BrowserRoutingPreference {
  mode: 'auto' | 'cloud' | 'client';
  clientId?: string;
}

export interface DesktopSidebarStatus {
  connected: boolean;
  presence: { version: string; platform: string; deviceName?: string; connectedAt: number } | null;
  clients?: DesktopSidebarClientEntry[];
  preference?: BrowserRoutingPreference;
  activeClient?: {
    surface: 'mac_app' | 'ios' | 'ipados' | 'android' | 'web';
    browserClientId?: string;
    deviceName?: string;
  } | null;
}

export interface TakeoverFrame {
  screenshotBase64: string;
  mime: string;
  url?: string;
  tabs?: BrowserTabInfo[];
  proxyUsed?: boolean;
}

export type TakeoverNavAction =
  | { action: 'goto'; url: string; useProxy?: boolean }
  | { action: 'back' | 'forward' | 'reload' }
  | { action: 'switch_tab' | 'close_tab'; tabIndex: number };

export interface CloudBrowserStatus {
  enabled: boolean;
  available: boolean;
  profileScope: 'user';
  url: string | null;
  tabs: BrowserTabInfo[];
  proxyUsed?: boolean;
}

export interface CloudBrowserPageResult {
  ok: boolean;
  url?: string | null;
  tabs?: BrowserTabInfo[];
  frame?: TakeoverFrame | null;
  proxyUsed?: boolean;
  proxyEscalated?: boolean;
  proxyReason?: string;
}

export type TakeoverInput =
  | { type: 'click'; x: number; y: number; button?: 'left' | 'right' | 'middle'; clickCount?: number }
  | { type: 'move' | 'down' | 'up'; x: number; y: number; button?: 'left' | 'right' | 'middle' }
  | { type: 'wheel'; x?: number; y?: number; dx: number; dy: number }
  | { type: 'key'; key: string }
  | { type: 'text'; text: string };

export interface DesktopSidebarCommandEvent {
  cmdId: string;
  action: Record<string, unknown>;
}

export interface DesktopSidebarResultPayload {
  cmdId: string;
  ok: boolean;
  result?: Record<string, unknown>;
  error?: string;
}

/** Subscribe to authenticated SSE commands for Digby.app's native macOS sidebar browser. */
function subscribeDesktopSidebarStream(
  opts: { clientId: string; version: string; platform: string; deviceName?: string },
  onCommand: (cmd: DesktopSidebarCommandEvent) => void,
  onEnd?: (status?: number) => void,
): () => void {
  if (typeof window === 'undefined' || typeof fetch !== 'function') return () => {};
  const ac = new AbortController();
  let stopped = false;

  void (async () => {
    let endStatus: number | undefined;
    try {
      const token = (() => { try { return localStorage.getItem('accessToken'); } catch { return null; } })();
      const headers: Record<string, string> = { Accept: 'text/event-stream' };
      if (token) headers.Authorization = `Bearer ${token}`;
      const qs = new URLSearchParams({
        clientId: opts.clientId,
        version: opts.version,
        platform: opts.platform,
        ...(opts.deviceName ? { deviceName: opts.deviceName } : {}),
      });
      const res = await fetch(`/api/crossmodel/browser-agent/desktop-sidebar/stream?${qs.toString()}`, {
        method: 'GET',
        credentials: 'include',
        headers,
        signal: ac.signal,
      });
      endStatus = res.status;
      if (!res.ok || !res.body) {
        if (!stopped) onEnd?.(endStatus);
        return;
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done || stopped) break;
        buf += decoder.decode(value, { stream: true });
        for (;;) {
          const sep = buf.indexOf('\n\n');
          if (sep < 0) break;
          const block = buf.slice(0, sep);
          buf = buf.slice(sep + 2);
          let eventName = 'message';
          const dataLines: string[] = [];
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) eventName = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          if (eventName !== 'command' || !dataLines.length) continue;
          try {
            const parsed = JSON.parse(dataLines.join('\n')) as DesktopSidebarCommandEvent;
            if (parsed?.cmdId && parsed?.action && !stopped) onCommand(parsed);
          } catch { /* ignore malformed command */ }
        }
      }
    } catch {
      /* aborted or network error */
    } finally {
      if (!stopped) onEnd?.(endStatus);
    }
  })();

  return () => {
    stopped = true;
    ac.abort();
  };
}

const run = (runId: string) => `/crossmodel/browser-agent/runs/${encodeURIComponent(runId)}`;

/**
 * Subscribe to an authenticated SSE stream of live JPEG screencast frames.
 * `onEnd` fires EXACTLY ONCE per subscription, carrying the handshake's HTTP
 * status when the stream was rejected outright (undefined when it closed
 * cleanly or the network dropped it) — the viewer state (ticket 6fd8edd6)
 * reads that status to tell "service unavailable" from "stream ended".
 */
function subscribeFrameStream(
  apiPath: string,
  onFrame: (frame: TakeoverFrame) => void,
  onEnd?: (status?: number) => void,
): () => void {
  if (typeof window === 'undefined' || typeof fetch !== 'function') return () => {};
  const ac = new AbortController();
  let stopped = false;

  void (async () => {
    let endStatus: number | undefined;
    try {
      const token = (() => { try { return localStorage.getItem('accessToken'); } catch { return null; } })();
      const headers: Record<string, string> = { Accept: 'text/event-stream' };
      if (token) headers.Authorization = `Bearer ${token}`;
      const res = await fetch(`/api${apiPath}`, {
        method: 'GET',
        credentials: 'include',
        headers,
        signal: ac.signal,
      });
      if (!res.ok || !res.body) {
        endStatus = res.status;
        return;
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done || stopped) break;
        buf += decoder.decode(value, { stream: true });
        for (;;) {
          const sep = buf.indexOf('\n\n');
          if (sep < 0) break;
          const block = buf.slice(0, sep);
          buf = buf.slice(sep + 2);
          const dataLines = block
            .split('\n')
            .filter((l) => l.startsWith('data:'))
            .map((l) => l.slice(5).trim());
          if (!dataLines.length) continue;
          try {
            const parsed = JSON.parse(dataLines.join('\n')) as TakeoverFrame;
            if (parsed?.screenshotBase64 && !stopped) onFrame(parsed);
          } catch { /* ignore malformed frame */ }
        }
      }
    } catch {
      /* aborted or network error */
    } finally {
      if (!stopped) onEnd?.(endStatus);
    }
  })();

  return () => {
    stopped = true;
    ac.abort();
  };
}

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

  setUnattended: async (id: string, allow: boolean): Promise<void> => {
    await apiClient.post(`/crossmodel/browser-agent/saved-logins/${encodeURIComponent(id)}/unattended`, { allow });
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

  navigateTakeover: async (runId: string, nav: TakeoverNavAction): Promise<CloudBrowserPageResult> => {
    const response = await apiClient.post(`${run(runId)}/takeover/navigate`, nav);
    return response.data.data;
  },

  frame: async (runId: string, signal?: AbortSignal): Promise<TakeoverFrame | null> => {
    const response = await apiClient.get(`${run(runId)}/takeover/frame`, { signal });
    return response.data.data.frame ?? null;
  },

  streamTakeover: (runId: string, onFrame: (frame: TakeoverFrame) => void, onEnd?: (status?: number) => void): (() => void) =>
    subscribeFrameStream(`${run(runId)}/takeover/stream`, onFrame, onEnd),

  handBack: async (runId: string): Promise<TakeoverState> => {
    const response = await apiClient.post(`${run(runId)}/takeover/hand-back`);
    return response.data.data.state;
  },

  // ── Standalone Interactive Cloud Browser (per-user persistent sidebar session) ─
  sessionStatus: async (): Promise<CloudBrowserStatus> => {
    const response = await apiClient.get('/crossmodel/browser-agent/session/status');
    return response.data.data;
  },

  sessionOpen: async (url?: string): Promise<CloudBrowserPageResult> => {
    const response = await apiClient.post('/crossmodel/browser-agent/session/open', url ? { url } : {});
    return response.data.data;
  },

  sessionNavigate: async (nav: TakeoverNavAction): Promise<CloudBrowserPageResult> => {
    const response = await apiClient.post('/crossmodel/browser-agent/session/navigate', nav);
    return response.data.data;
  },

  sessionInput: async (input: TakeoverInput, opts?: { noFrame?: boolean }): Promise<CloudBrowserPageResult> => {
    const response = await apiClient.post('/crossmodel/browser-agent/session/input', opts?.noFrame ? { ...input, noFrame: true } : input);
    return response.data.data;
  },

  sessionFrame: async (signal?: AbortSignal): Promise<{ frame: TakeoverFrame | null; url: string | null; tabs: BrowserTabInfo[] }> => {
    const response = await apiClient.get('/crossmodel/browser-agent/session/frame', { signal });
    return response.data.data;
  },

  streamSession: (onFrame: (frame: TakeoverFrame) => void, onEnd?: (status?: number) => void): (() => void) =>
    subscribeFrameStream('/crossmodel/browser-agent/session/stream', onFrame, onEnd),

  sessionReset: async (): Promise<void> => {
    await apiClient.post('/crossmodel/browser-agent/session/reset');
  },

  // ── Native macOS Desktop Sidebar Browser Relay (Digby.app ≥ 0.2.1) ──────────
  desktopSidebarStatus: async (): Promise<DesktopSidebarStatus> => {
    const response = await apiClient.get('/crossmodel/browser-agent/desktop-sidebar/status');
    return response.data.data;
  },

  setRoutingPreference: async (pref: BrowserRoutingPreference): Promise<{ preference: BrowserRoutingPreference }> => {
    const response = await apiClient.put('/crossmodel/browser-agent/routing-preference', pref);
    return response.data.data;
  },

  subscribeDesktopSidebarCommands: (
    opts: { clientId: string; version: string; platform: string; deviceName?: string },
    onCommand: (cmd: DesktopSidebarCommandEvent) => void,
    onEnd?: (status?: number) => void,
  ): (() => void) => subscribeDesktopSidebarStream(opts, onCommand, onEnd),

  submitDesktopSidebarResult: async (payload: DesktopSidebarResultPayload): Promise<void> => {
    await apiClient.post('/crossmodel/browser-agent/desktop-sidebar/result', payload);
  },
};

/** The server's own sentence for a refused request, else the fallback. */
export function browserAgentErrorMessage(err: unknown, fallback: string): string {
  const data = (err as { response?: { data?: { error?: unknown } } })?.response?.data;
  return typeof data?.error === 'string' && data.error ? data.error : fallback;
}

export const httpStatus = (err: unknown) => (err as { response?: { status?: number } })?.response?.status;

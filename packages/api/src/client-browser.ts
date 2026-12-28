/**
 * Client Browser Relay & Live Cloud Screencast APIs for @digby/api.
 *
 * Pure TypeScript (injectable fetch, zero platform dependencies). Powers:
 *   1. Native on-device agentic browser relay (iOS WKWebView / Android WebView)
 *      via the shared Redis-backed SSE stream (`/browser-agent/desktop-sidebar/*`).
 *   2. Live takeover control (`requestTakeover`, `handBack`).
 *   3. Real-time Cloud Browser CDP screencast SSE (`/browser-agent/session/stream`).
 *   4. iOS ActivityKit Live Activity remote push token registration.
 */

import type { DigbyApiClient } from './client';
import { openStream, type SseEvent, type StreamHandle } from './streaming';
import type { BrowserTabInfo, CloudBrowserFrame } from './workspace';

export interface ClientBrowserCommandPayload {
  cmdId: string;
  action: {
    name: string;
    url?: string;
    format?: 'text' | 'html' | 'snapshot';
    selector?: string;
    ref?: string;
    element?: string;
    text?: string;
    clear?: boolean;
    submit?: boolean;
    value?: string;
    label?: string;
    index?: number;
    key?: string;
    modifiers?: string[];
    seconds?: number;
    direction?: 'up' | 'down' | 'top' | 'bottom';
    amount?: number;
    instruction?: string;
    reasoning?: string;
    imageFormat?: 'jpeg' | 'png';
    quality?: number;
    mode?: 'driving' | 'takeover' | 'idle';
    runId?: string;
    reason?: string;
    tabIndex?: number;
    tabId?: string;
    activate?: boolean;
    newTab?: boolean;
    background?: boolean;
  };
}

export interface ClientBrowserResultPayload {
  cmdId: string;
  ok: boolean;
  result?: {
    url?: string;
    title?: string;
    content?: string;
    links?: Array<{ text: string; href: string }>;
    screenshotBase64?: string;
    screenshotMime?: string;
    truncated?: boolean;
    health?: { jsAlive: boolean; isLoading: boolean; estimatedProgress: number };
    restarted?: boolean;
    tabs?: Array<{
      index: number;
      id?: string;
      url: string;
      title: string;
      active: boolean;
      isLoading?: boolean;
      agentDriving?: boolean;
    }>;
    activeTabIndex?: number;
  };
  error?: string;
}

export interface ClientBrowserSubscribeOptions {
  clientId: string;
  version: string;
  platform: 'ios' | 'ipados' | 'android' | 'mac';
  deviceName?: string;
}

export interface BrowserRoutingPreference {
  mode: 'auto' | 'cloud' | 'client';
  clientId?: string;
}

export interface ClientBrowserStreamHandlers {
  onConnected?: (clientId: string) => void;
  onCommand: (cmd: ClientBrowserCommandPayload) => void;
  onError?: (info: { status?: number; message: string; transport?: boolean }) => void;
}

/**
 * Subscribe to the authenticated SSE command stream for this device's native
 * in-app browser. Closing/disposing the returned handle drops presence
 * immediately on the server (important when iOS/Android moves to background).
 */
export function subscribeClientBrowserCommands(
  client: DigbyApiClient,
  opts: ClientBrowserSubscribeOptions,
  handlers: ClientBrowserStreamHandlers,
): Promise<StreamHandle> {
  const qs =
    `clientId=${encodeURIComponent(opts.clientId)}` +
    `&version=${encodeURIComponent(opts.version)}` +
    `&platform=${encodeURIComponent(opts.platform)}` +
    (opts.deviceName ? `&deviceName=${encodeURIComponent(opts.deviceName)}` : '');
  return openStream(client, `/api/digby/browser-agent/desktop-sidebar/stream?${qs}`, {
    onEvent: (ev: SseEvent) => {
      if (ev.type === 'connected') {
        const d = (ev.data ?? {}) as { clientId?: string };
        handlers.onConnected?.(typeof d.clientId === 'string' ? d.clientId : opts.clientId);
        return;
      }
      if (ev.type === 'command') {
        const d = (ev.data ?? {}) as Partial<ClientBrowserCommandPayload>;
        if (typeof d.cmdId === 'string' && d.action && typeof d.action === 'object') {
          handlers.onCommand({ cmdId: d.cmdId, action: d.action });
        }
        return;
      }
      if (ev.type === 'error') {
        const d = (ev.data ?? {}) as { status?: number; message?: string; transport?: boolean };
        handlers.onError?.({
          status: typeof d.status === 'number' ? d.status : undefined,
          message: typeof d.message === 'string' ? d.message : 'Client browser stream error',
          transport: Boolean(d.transport),
        });
      }
    },
  });
}

/** POST one command execution result from the native in-app WebView. */
export async function submitClientBrowserResult(
  client: DigbyApiClient,
  payload: ClientBrowserResultPayload,
): Promise<{ accepted: boolean }> {
  const res = await client.request<{ data?: { accepted?: boolean }; accepted?: boolean }>(
    '/api/digby/browser-agent/desktop-sidebar/result',
    { method: 'POST', body: payload },
  );
  return { accepted: Boolean(res?.data?.accepted ?? res?.accepted) };
}

/** Request interactive human takeover for a live browser agent run. */
export async function requestBrowserTakeover(
  client: DigbyApiClient,
  runId: string,
): Promise<{ ok: boolean }> {
  await client.request<unknown>(
    `/api/digby/browser-agent/runs/${encodeURIComponent(runId)}/takeover`,
    { method: 'POST', body: {} },
  );
  return { ok: true };
}

/** Hand interactive control of the browser back to Digby. */
export async function handBackBrowserTakeover(
  client: DigbyApiClient,
  runId: string,
): Promise<{ ok: boolean }> {
  await client.request<unknown>(
    `/api/digby/browser-agent/runs/${encodeURIComponent(runId)}/takeover/hand-back`,
    { method: 'POST', body: {} },
  );
  return { ok: true };
}

/** Set the user's preferred browser surface ('auto' | 'cloud' | 'client'). */
export async function setBrowserRoutingPreference(
  client: DigbyApiClient,
  pref: BrowserRoutingPreference,
): Promise<{ preference: BrowserRoutingPreference }> {
  const res = await client.request<{ data?: { preference?: BrowserRoutingPreference }; preference?: BrowserRoutingPreference }>(
    '/api/digby/browser-agent/routing-preference',
    { method: 'PUT', body: pref },
  );
  return { preference: res?.data?.preference ?? res?.preference ?? pref };
}

/** Register an iOS ActivityKit Live Activity push token for a live browser run. */
export async function registerBrowserLiveActivity(
  client: DigbyApiClient,
  runId: string,
  token: string,
): Promise<{ registered: boolean }> {
  const res = await client.request<{ data?: { registered?: boolean }; registered?: boolean }>(
    `/api/digby/browser-agent/runs/${encodeURIComponent(runId)}/live-activity`,
    { method: 'POST', body: { token } },
  );
  return { registered: Boolean(res?.data?.registered ?? res?.registered) };
}

/**
 * Subscribe to real-time JPEG frames from Digby's persistent Hosted Cloud
 * Browser (`/browser-agent/session/stream`), replacing manual polling on mobile.
 */
export function streamCloudBrowserFrames(
  client: DigbyApiClient,
  handlers: {
    onFrame: (frame: CloudBrowserFrame) => void;
    onError?: (message: string) => void;
  },
  opts?: { quality?: number },
): Promise<StreamHandle> {
  const q = typeof opts?.quality === 'number' ? Math.max(30, Math.min(95, Math.round(opts.quality))) : 68;
  return openStream(client, `/api/digby/browser-agent/session/stream?quality=${q}`, {
    onEvent: (ev: SseEvent) => {
      if (ev.type === 'frame') {
        const d = (ev.data ?? {}) as Partial<CloudBrowserFrame> & { tabs?: BrowserTabInfo[] };
        if (typeof d.screenshotBase64 === 'string' && d.screenshotBase64.length > 0) {
          handlers.onFrame({
            screenshotBase64: d.screenshotBase64,
            mime: typeof d.mime === 'string' ? d.mime : 'image/jpeg',
            url: typeof d.url === 'string' ? d.url : undefined,
            tabs: Array.isArray(d.tabs) ? d.tabs : undefined,
            proxyUsed: typeof d.proxyUsed === 'boolean' ? d.proxyUsed : undefined,
          });
        }
        return;
      }
      if (ev.type === 'error') {
        const d = (ev.data ?? {}) as { message?: string };
        handlers.onError?.(typeof d.message === 'string' ? d.message : 'Cloud browser stream ended');
      }
    },
  });
}

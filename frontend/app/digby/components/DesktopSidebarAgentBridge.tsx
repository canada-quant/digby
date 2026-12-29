'use client';

/**
 * Native macOS Desktop Sidebar Browser Agent Bridge (Digby.app ≥ 0.2.1).
 *
 * Completely inert on normal web browsers, iOS/PWA, and older desktop shells:
 * only activates when the native shell advertises `window.__digbyDesktop.canSidebarAgent`.
 *
 * When active inside Digby.app:
 *   1. Maintains an authenticated SSE subscription to
 *      `/api/digby/browser-agent/desktop-sidebar/stream` (registers live
 *      presence in Redis so the backend browser router prefers this native
 *      Safari/WebKit sidebar over cloud/hosted browsers).
 *   2. Forwards each agent command (`navigate`, `get_content`, `click`, `type`,
 *      `scroll`, `screenshot`, `set_agent_status`) to native Swift via
 *      `window.webkit.messageHandlers.digby.postMessage({ type: 'browserAgent', ... })`.
 *   3. Listens for `digby:sidebar-agent-result` events from Swift and POSTs
 *      results back to `/api/digby/browser-agent/desktop-sidebar/result`.
 *   4. Listens for `digby:sidebar-agent-control` events from the native sidebar
 *      banner buttons ("Take over" / "Hand back to Digby") and calls the
 *      existing takeover API endpoints.
 */

import { useEffect } from 'react';
import apiClient from '@/lib/api-client';
import { browserAgentApi, type DesktopSidebarResultPayload } from '@/lib/api/browser-agent';

export const SIDEBAR_AGENT_RESULT_EVENT = 'digby:sidebar-agent-result';
export const SIDEBAR_AGENT_CONTROL_EVENT = 'digby:sidebar-agent-control';

export function desktopShellCanSidebarAgent(): boolean {
  if (typeof window === 'undefined') return false;
  const w = window as any;
  return Boolean(w.__digbyDesktop?.canSidebarAgent) && Boolean(w.webkit?.messageHandlers?.digby?.postMessage);
}

export function dispatchDesktopSidebarAction(cmdId: string, action: Record<string, unknown>): boolean {
  if (!desktopShellCanSidebarAgent()) return false;
  try {
    (window as any).webkit.messageHandlers.digby.postMessage({
      type: 'browserAgent',
      cmdId,
      action,
    });
    return true;
  } catch {
    return false;
  }
}

function makeClientId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `ds_${crypto.randomUUID()}`;
    }
  } catch { /* fallback below */ }
  return `ds_${Math.random().toString(36).slice(2)}_${Date.now().toString(36)}`;
}

let activeDesktopSidebarClientId: string | null = null;

/** Live clientId of the mounted Digby.app native sidebar relay, if active. */
export function getActiveDesktopSidebarClientId(): string | null {
  if (activeDesktopSidebarClientId) return activeDesktopSidebarClientId;
  if (typeof window !== 'undefined') {
    const wId = (window as any).__digbyActiveBrowserClientId;
    if (typeof wId === 'string' && wId) return wId;
  }
  return null;
}

export default function DesktopSidebarAgentBridge() {
  useEffect(() => {
    if (!desktopShellCanSidebarAgent()) return;

    const desktop = (window as any).__digbyDesktop || {};
    const version = typeof desktop.version === 'string' ? desktop.version : '0.2.1';
    const platform = typeof desktop.platform === 'string' ? desktop.platform : 'mac';
    const deviceName = typeof desktop.deviceName === 'string' && desktop.deviceName.trim()
      ? desktop.deviceName.trim().slice(0, 80)
      : undefined;
    const clientId = makeClientId();
    activeDesktopSidebarClientId = clientId;
    (window as any).__digbyActiveBrowserClientId = clientId;

    let disposed = false;
    let unsubscribe: (() => void) | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let retryMs = 2000;

    const onResult = (e: Event) => {
      const detail = (e as CustomEvent<DesktopSidebarResultPayload>).detail;
      if (!detail || typeof detail.cmdId !== 'string') return;
      // Ticket bb89fe35: a dropped result POST is indistinguishable from a
      // hung sidebar web view upstream — the awaiting driver just times out.
      // Retry once after 1.5s (the backend polls for 25-35s, so one retry fits
      // comfortably inside the window) and log when it fails twice, instead of
      // swallowing the error silently.
      browserAgentApi.submitDesktopSidebarResult(detail).catch((err: unknown) => {
        console.error('[digby] desktop sidebar result POST failed — retrying once', err);
        setTimeout(() => {
          browserAgentApi.submitDesktopSidebarResult(detail).catch((err2: unknown) => {
            console.error('[digby] desktop sidebar result POST failed twice — the awaiting agent run will see a timeout (bb89fe35)', err2);
          });
        }, 1500);
      });
    };

    const onControl = (e: Event) => {
      const detail = (e as CustomEvent<{ action?: string; runId?: string }>).detail;
      if (!detail || typeof detail.runId !== 'string' || !detail.runId) return;
      if (detail.action === 'takeOver') {
        void browserAgentApi.requestTakeover(detail.runId).catch(() => {});
      } else if (detail.action === 'handBack') {
        void browserAgentApi.handBack(detail.runId).catch(() => {});
      }
    };

    window.addEventListener(SIDEBAR_AGENT_RESULT_EVENT, onResult);
    window.addEventListener(SIDEBAR_AGENT_CONTROL_EVENT, onControl);

    const scheduleReconnect = (delayMs: number) => {
      if (disposed) return;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = setTimeout(() => {
        retryTimer = null;
        connect();
      }, delayMs);
    };

    const connect = () => {
      if (disposed) return;
      unsubscribe?.();
      unsubscribe = browserAgentApi.subscribeDesktopSidebarCommands(
        { clientId, version, platform, ...(deviceName ? { deviceName } : {}) },
        (cmd) => {
          retryMs = 2000;
          const ok = dispatchDesktopSidebarAction(cmd.cmdId, cmd.action);
          if (!ok) {
            void browserAgentApi.submitDesktopSidebarResult({
              cmdId: cmd.cmdId,
              ok: false,
              error: 'Native Digby sidebar bridge unavailable.',
            }).catch(() => {});
          }
        },
        (status) => {
          unsubscribe = null;
          if (disposed) return;
          // Raw fetch() SSE does not run Axios's 401 refresh interceptor: when an
          // access token expires, probe /auth/me through apiClient so single-flight
          // refresh rotates the token and the sidebar reconnects immediately.
          if (status === 401) {
            const before = (() => { try { return localStorage.getItem('accessToken'); } catch { return null; } })();
            if (before) {
              void apiClient.get('/auth/me').catch(() => {}).finally(() => {
                if (disposed) return;
                const after = (() => { try { return localStorage.getItem('accessToken'); } catch { return null; } })();
                scheduleReconnect(after && after !== before ? 1000 : 15_000);
              });
              return;
            }
            scheduleReconnect(15_000);
            return;
          }
          if (status === 403) {
            scheduleReconnect(15_000);
            return;
          }
          const delay = retryMs;
          retryMs = Math.min(retryMs * 2, 15_000);
          scheduleReconnect(delay);
        },
      );
    };

    const onFocusOrVisible = () => {
      if (disposed || unsubscribe || document.visibilityState === 'hidden') return;
      retryMs = 2000;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      connect();
    };

    window.addEventListener('focus', onFocusOrVisible);
    document.addEventListener('visibilitychange', onFocusOrVisible);
    connect();

    return () => {
      disposed = true;
      if (activeDesktopSidebarClientId === clientId) activeDesktopSidebarClientId = null;
      if ((window as any).__digbyActiveBrowserClientId === clientId) {
        delete (window as any).__digbyActiveBrowserClientId;
      }
      if (retryTimer) clearTimeout(retryTimer);
      unsubscribe?.();
      window.removeEventListener(SIDEBAR_AGENT_RESULT_EVENT, onResult);
      window.removeEventListener(SIDEBAR_AGENT_CONTROL_EVENT, onControl);
      window.removeEventListener('focus', onFocusOrVisible);
      document.removeEventListener('visibilitychange', onFocusOrVisible);
    };
  }, []);

  return null;
}

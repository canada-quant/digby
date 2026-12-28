/**
 * Pure state machine & helpers for Digby's native mobile agentic browser
 * (iOS WKWebView + Android WebView + Hosted Cloud Browser hybrid).
 *
 * Kept React-Native-free so every transition, URL sanitizer, foreground
 * presence gate, and native result parser is unit-tested in Node.
 */

export type MobileBrowserPlatform = 'ios' | 'ipados' | 'android';
export type MobileBrowserMode = 'native' | 'cloud';
export type MobileBrowserDetent = 'closed' | 'peek' | 'full';
export type MobileBrowserAgentStatus = 'idle' | 'driving' | 'takeover' | 'parked';

export interface MobileBrowserState {
  mode: MobileBrowserMode;
  detent: MobileBrowserDetent;
  agentStatus: MobileBrowserAgentStatus;
  activeRunId: string | null;
  /** Run id the last run-ended park applied to, so a new run's live observations can be told from a late stale one. */
  parkedRunId: string | null;
  agentReason: string | null;
  stepCount: number;
  url: string;
  title: string;
  loading: boolean;
  progress: number;
  canGoBack: boolean;
  canGoForward: boolean;
  desktopSite: boolean;
  connected: boolean;
  oauthBlockedProvider: string | null;
  oauthBlockedUrl: string | null;
}

export const INITIAL_MOBILE_BROWSER_STATE: MobileBrowserState = {
  mode: 'native',
  detent: 'closed',
  agentStatus: 'idle',
  activeRunId: null,
  parkedRunId: null,
  agentReason: null,
  stepCount: 0,
  url: '',
  title: '',
  loading: false,
  progress: 0,
  canGoBack: false,
  canGoForward: false,
  desktopSite: false,
  connected: false,
  oauthBlockedProvider: null,
  oauthBlockedUrl: null,
};

export function detectMobileBrowserPlatform(
  os: string,
  isPad = false,
): MobileBrowserPlatform {
  if (os === 'ios') return isPad ? 'ipados' : 'ios';
  return 'android';
}

export function makeMobileBrowserClientId(randomHex?: string): string {
  const suffix = (randomHex || Math.random().toString(36).slice(2) + Date.now().toString(36))
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 40);
  return `mb_${suffix.length >= 6 ? suffix : `${suffix}000000`}`;
}

export function normalizeUserBrowserUrl(raw: string): string | null {
  const trimmed = (raw || '').trim();
  if (!trimmed) return null;
  const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    const proto = parsed.protocol.toLowerCase();
    if (proto !== 'http:' && proto !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function domainFromUrl(rawUrl?: string | null): string {
  const s = (rawUrl || '').trim();
  if (!s) return 'Digby Browser';
  try {
    const host = new URL(s).hostname.replace(/^www\./i, '');
    return host || 'Digby Browser';
  } catch {
    return 'Digby Browser';
  }
}

/**
 * Foreground-only presence gate: iOS suspends WKWebView & SSE seconds after
 * backgrounding, so mobile MUST only hold active client-browser presence while
 * signed in, foregrounded (`active`), and mounted with a native WebView.
 */
export function shouldMaintainMobileBrowserPresence(opts: {
  signedIn: boolean;
  appState: string;
  hasNativeBrowser: boolean;
}): boolean {
  return opts.signedIn && opts.appState === 'active' && opts.hasNativeBrowser;
}

/** Keep screen awake strictly while the agent is actively driving on-device. */
export function shouldKeepMobileScreenAwake(state: Pick<MobileBrowserState, 'agentStatus' | 'mode'>): boolean {
  return state.mode === 'native' && state.agentStatus === 'driving';
}

/**
 * Ticket f5af66c9 — the browser observation a stream recorded, keyed to the
 * chat and stream generation that recorded it.
 */
export interface MobileBrowserObservationMarker {
  runId: string;
  chatId: string | null;
  gen: number | undefined;
}

/**
 * Ticket f5af66c9 — park only the browser run the ENDING stream itself
 * recorded. The marker is keyed to (chatId, stream generation): switching
 * chats or a pre-send rollback tears the local stream down while the server
 * run lives on, and a handed-off run's marker must not be consumed by a later
 * unrelated completion. A marker is consumed only when the ending stream is
 * the same (chat, generation) — otherwise it is left in place, since a marker
 * whose generation is gone will never be parked from the stream side.
 */
export function shouldParkObservedBrowserRun(
  marker: MobileBrowserObservationMarker,
  ended: { chatId: string | null; gen: number | undefined },
): boolean {
  return marker.chatId === ended.chatId && marker.gen === ended.gen;
}

export interface ParsedNativeAgentResult {
  ok: boolean;
  result?: Record<string, unknown>;
  error?: string;
}

export function parseNativeAgentResult(rawJson: string): ParsedNativeAgentResult {
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') {
      return { ok: false, error: 'Malformed native browser result.' };
    }
    return {
      ok: Boolean(parsed.ok),
      result: parsed.result && typeof parsed.result === 'object' ? (parsed.result as Record<string, unknown>) : undefined,
      error: typeof parsed.error === 'string' ? parsed.error : undefined,
    };
  } catch {
    return { ok: false, error: 'Failed to parse native browser result JSON.' };
  }
}

export type MobileBrowserReducerEvent =
  | { type: 'set_connected'; connected: boolean }
  | { type: 'set_mode'; mode: MobileBrowserMode }
  | { type: 'set_detent'; detent: MobileBrowserDetent }
  | { type: 'toggle_desktop_site' }
  | {
    type: 'native_state';
    url: string;
    title: string;
    loading: boolean;
    progress: number;
    canGoBack: boolean;
    canGoForward: boolean;
  }
  | {
    type: 'agent_status';
    status: MobileBrowserAgentStatus;
    runId?: string | null;
    reason?: string | null;
  }
  | { type: 'agent_command'; name: string; url?: string }
  | { type: 'oauth_blocked'; provider: string; url: string }
  | { type: 'clear_oauth_blocked' }
  | {
    type: 'cloud_observation';
    runId?: string | null;
    driver?: string;
    url?: string;
    takeoverState?: 'offered' | 'active' | 'ended';
    takeoverReason?: string | null;
  };

export function reduceMobileBrowserState(
  prev: MobileBrowserState,
  event: MobileBrowserReducerEvent,
): MobileBrowserState {
  switch (event.type) {
    case 'set_connected':
      return { ...prev, connected: event.connected };
    case 'set_mode':
      return {
        ...prev,
        mode: event.mode,
        oauthBlockedProvider: event.mode === 'cloud' ? null : prev.oauthBlockedProvider,
        oauthBlockedUrl: event.mode === 'cloud' ? null : prev.oauthBlockedUrl,
      };
    case 'set_detent':
      return { ...prev, detent: event.detent };
    case 'toggle_desktop_site':
      return { ...prev, desktopSite: !prev.desktopSite };
    case 'native_state':
      return {
        ...prev,
        url: event.url || prev.url,
        title: event.title,
        loading: event.loading,
        progress: event.progress,
        canGoBack: event.canGoBack,
        canGoForward: event.canGoForward,
      };
    case 'agent_status': {
      // Ticket f5af66c9 — a run-ended park only applies to the browser run that
      // was actually driving: an idle banner (text-only turn) stays idle, and a
      // park for a different run id than the active one is not this run's end.
      if (event.status === 'parked' && (prev.agentStatus === 'idle' || (Boolean(event.runId) && event.runId !== prev.activeRunId))) {
        return prev;
      }
      const settled = event.status === 'idle' || event.status === 'parked';
      const nextRunId = settled ? null : (event.runId || prev.activeRunId);
      const nextDetent: MobileBrowserDetent =
        event.status === 'takeover'
          ? 'full'
          : event.status === 'parked'
            ? prev.detent
            : event.status === 'driving' && prev.detent === 'closed'
              ? 'peek'
              : prev.detent;
      return {
        ...prev,
        mode: settled ? prev.mode : 'native',
        agentStatus: event.status,
        activeRunId: nextRunId,
        parkedRunId: event.status === 'parked' ? (event.runId || prev.activeRunId) : null,
        agentReason: settled ? null : (event.reason ?? prev.agentReason),
        stepCount: settled ? 0 : prev.stepCount,
        detent: nextDetent,
      };
    }
    case 'agent_command': {
      if (event.name === 'set_agent_status' || event.name === 'ping' || event.name === 'screenshot') {
        return prev;
      }
      return {
        ...prev,
        mode: 'native',
        agentStatus: prev.agentStatus === 'takeover' ? 'takeover' : 'driving',
        stepCount: prev.stepCount + 1,
        url: event.url || prev.url,
      };
    }
    case 'oauth_blocked':
      return {
        ...prev,
        oauthBlockedProvider: event.provider || 'google',
        oauthBlockedUrl: event.url,
        detent: 'full',
      };
    case 'clear_oauth_blocked':
      return {
        ...prev,
        oauthBlockedProvider: null,
        oauthBlockedUrl: null,
      };
    case 'cloud_observation': {
      const isHosted = event.driver === 'hosted';
      const nextRunId = event.runId ?? prev.activeRunId;
      // Ticket f5af66c9 — a run that has been parked is FINISHED. An observation
      // that still names it arrives on the same channel as every other state, so
      // it is dropped whole BEFORE any takeover-state branch: a late 'offered' /
      // 'active' must not restore the hand-back button for a dead run, and a late
      // 'ended' must not flip the parked banner back to driving. Only an
      // observation naming a different (new) run may change state. An observation
      // that carries NO run id is anonymous (the adapter drops a non-string
      // data.runId) and cannot prove it is new, so while parked it is dropped
      // too — only a non-empty, different run id may take over.
      if (prev.agentStatus === 'parked' && !nextRunId) {
        return prev;
      }
      if (prev.agentStatus === 'parked' && Boolean(nextRunId) && nextRunId === prev.parkedRunId) {
        return prev;
      }
      if (event.takeoverState === 'offered' || event.takeoverState === 'active') {
        return {
          ...prev,
          mode: isHosted ? 'cloud' : prev.mode,
          agentStatus: 'takeover',
          activeRunId: nextRunId,
          agentReason: event.takeoverReason ?? prev.agentReason,
          url: event.url || prev.url,
          detent: 'full',
        };
      }
      if (event.takeoverState === 'ended') {
        return {
          ...prev,
          agentStatus: 'driving',
          agentReason: null,
          activeRunId: nextRunId,
        };
      }
      // A live observation naming a run other than the parked one is a NEW
      // browser run — the previous run's "ended" banner must not outlive it. A
      // late observation that still names the parked run keeps the park.
      const unpark = prev.agentStatus === 'parked' && Boolean(nextRunId) && nextRunId !== prev.parkedRunId;
      return {
        ...prev,
        ...(isHosted ? { mode: 'cloud' as const } : {}),
        agentStatus: unpark ? 'driving' : prev.agentStatus,
        parkedRunId: unpark ? null : prev.parkedRunId,
        activeRunId: nextRunId,
        url: event.url || prev.url,
      };
    }
  }
}

/** Choose a crisp mobile viewport for Digby's Hosted Cloud Browser based on screen width. */
export function recommendedCloudViewport(screenWidth: number, screenHeight: number): { width: number; height: number } {
  if (screenWidth >= 900) {
    return { width: 1280, height: 900 };
  }
  const width = Math.max(360, Math.min(430, Math.round(screenWidth || 390)));
  const height = Math.max(640, Math.min(860, Math.round((screenHeight || 844) * 0.85)));
  return { width, height };
}

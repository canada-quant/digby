/**
 * Cloud-browser live-view state (ticket 6fd8edd6) — the PURE derivation behind
 * InteractiveBrowserSurface's "what is the viewer showing right now".
 *
 * Before this the surface had ONE state for "no frame yet": an unbounded
 * spinner. Every failure path fell into it — a stream handshake the service
 * rejected, a frame fetch that errored or answered "no page" (200 with
 * `frame: null`), a fetch that never answered — so a viewer that could never
 * attach looked identical to one that was mid-connect, and the only way out
 * was a page reload.
 *
 * The surface reports raw SIGNALS (stream handshake state, latest frame-fetch
 * outcome, when the last frame arrived, when this attach began) and this
 * module derives one of six phases:
 *
 *   connecting — inside the attach budget and nothing has settled against it
 *                (the only phase that legitimately spins).
 *   live       — frames are arriving over the SSE stream.
 *   polling    — the stream ended; frames still arrive by polling.
 *   empty      — attached, but the session has no page (the fetch answered
 *                `frame: null`): say so instead of spinning.
 *   stale      — a frame arrived once, but none for VIEWER_STALE_AFTER_MS. The
 *                browser service re-sends a frame at least every ~1.5 s even
 *                on a static page (browser-service static-page refresh), so
 *                silence that long IS a frozen view.
 *   failed     — no frame and this attach cannot succeed: the hosted service
 *                is down (503), the session is gone (404), the frame fetch
 *                keeps erroring, or the attach budget ran out.
 *
 * `failed` carries a reason so the UI can say what happened and offer the
 * right way out (Retry re-attaches; a standalone session also offers "Start a
 * new session"). `nextViewerDeadline` tells the surface when the derived phase
 * can next change on its own, so a timeout fires from ONE timer instead of a
 * re-render loop.
 *
 * Pure and clock-injected (`now`) so every path is unit-testable.
 */

export type ViewerStream = 'idle' | 'connecting' | 'live' | 'ended' | 'failed';
export type ViewerFetch = 'pending' | 'frame' | 'empty' | 'error';
export type ViewerFailReason = 'unavailable' | 'ended' | 'timeout' | 'error';

export interface ViewerSignals {
  /** SSE stream: idle = not subscribed; connecting = handshake in flight / open
   *  with no frame yet; live = at least one frame arrived over it; ended =
   *  closed cleanly; failed = handshake answered non-2xx or the network dropped. */
  stream: ViewerStream;
  /** Latest frame-fetch outcome. `empty` = HTTP 200 with `frame: null`. */
  fetch: ViewerFetch;
  /** HTTP status of the latest `empty` / `error` fetch, when one was answered. */
  fetchStatus?: number | null;
  /** When the current `empty` / `error` streak began (ms since the epoch). */
  fetchSettledAt?: number | null;
  /** When the last frame arrived in this attach (ms since the epoch), else null. */
  lastFrameAt: number | null;
  /** HTTP status the stream handshake answered when it REJECTED the stream
 *  (non-2xx) — `stream: 'failed'`. Kept whole so a frame-less attach that
 *  outlives its budget is named for the reason the stream gave instead of
 *  reading as a timeout. */
  streamStatus?: number | null;
  /** When this attach attempt began (ms since the epoch). */
  attachStartedAt: number;
  /** Clock, injected by the caller (ms since the epoch). */
  now: number;
}

export type ViewerState =
  | { phase: 'connecting' }
  | { phase: 'live' }
  | { phase: 'polling' }
  | { phase: 'empty' }
  | { phase: 'stale' }
  | { phase: 'failed'; reason: ViewerFailReason };

/** How long a frame-less attach may spin before it is declared failed. */
export const VIEWER_ATTACH_TIMEOUT_MS = 25_000;
/** No frame for this long after having had one = the view is frozen. */
export const VIEWER_STALE_AFTER_MS = 20_000;
/**
 * How long an `empty` / `error` fetch outcome must stand before it is
 * believed: one failed poll (a transient blip) must not flash an error, and a
 * just-opened session's first frame may still be in flight.
 */
export const VIEWER_SETTLE_GRACE_MS = 2_000;

const CONNECTING: ViewerState = { phase: 'connecting' };
const LIVE: ViewerState = { phase: 'live' };
const POLLING: ViewerState = { phase: 'polling' };
const EMPTY: ViewerState = { phase: 'empty' };
const STALE: ViewerState = { phase: 'stale' };

/** Map an HTTP status to the failure reason that explains it to the user. */
export function viewerFailReason(status?: number | null): ViewerFailReason {
  if (status === 503) return 'unavailable';
  if (status === 404) return 'ended';
  return 'error';
}

/** The `chat` catalog keys that explain a failed or frozen view. */
export type ViewerNoticeKey =
  | 'browserViewerStale'
  | 'browserViewerUnavailable'
  | 'browserViewerEnded'
  | 'browserViewerTimeout'
  | 'browserViewerFailed';

/** The message key for a failed / frozen view; null when there is nothing to explain. */
export function viewerNoticeKey(view: ViewerState): ViewerNoticeKey | null {
  if (view.phase === 'stale') return 'browserViewerStale';
  if (view.phase !== 'failed') return null;
  switch (view.reason) {
    case 'unavailable': return 'browserViewerUnavailable';
    case 'ended': return 'browserViewerEnded';
    case 'timeout': return 'browserViewerTimeout';
    default: return 'browserViewerFailed';
  }
}

/**
 * The message key a panel HEADER shows for a phase: the notice for a failed /
 * frozen view, the connecting / empty sentence for those, and null for the
 * healthy phases (live / polling) — the caller has its own "Live" label.
 */
export function viewerHeaderKey(view: ViewerState): ViewerNoticeKey | 'browserViewerConnecting' | 'browserViewerEmpty' | null {
  const notice = viewerNoticeKey(view);
  if (notice) return notice;
  if (view.phase === 'connecting') return 'browserViewerConnecting';
  if (view.phase === 'empty') return 'browserViewerEmpty';
  return null;
}

/**
 * The sentence a screen reader announces when the phase changes (conductor
 * review of ticket 6fd8edd6). The failed / frozen / empty phases already speak
 * through their own visible live regions (an alert, a status), so only the
 * phases with no announcement of their own carry one here. Null = say nothing.
 */
export function viewerAnnounceKey(view: ViewerState): 'browserViewerConnecting' | 'browserViewerLive' | 'browserViewerPolling' | null {
  if (view.phase === 'connecting') return 'browserViewerConnecting';
  if (view.phase === 'live') return 'browserViewerLive';
  if (view.phase === 'polling') return 'browserViewerPolling';
  return null;
}

/** True when the view is showing a session that is alive (frames flowing or polled). */
export function viewerIsHealthy(view: ViewerState): boolean {
  return view.phase === 'live' || view.phase === 'polling';
}

/** Derive the viewer phase from the raw signals. Pure. */
export function deriveViewerState(s: ViewerSignals): ViewerState {
  const streamUp = s.stream === 'live' || s.stream === 'connecting';

  // A frame arrived in this attach: the question is only whether it is still flowing.
  if (s.lastFrameAt !== null) {
    const quiet = Math.max(0, s.now - s.lastFrameAt);
    if (quiet >= VIEWER_STALE_AFTER_MS) return STALE;
    return streamUp ? LIVE : POLLING;
  }

  // No frame yet.
  const settledFor = s.fetchSettledAt == null ? 0 : Math.max(0, s.now - s.fetchSettledAt);
  const overBudget = Math.max(0, s.now - s.attachStartedAt) >= VIEWER_ATTACH_TIMEOUT_MS;
  // Inside the attach budget a settled failure gets the settle grace (it may be
  // one blip). Once the budget is spent the view is a failure either way, so
  // the answer is taken as it stands: a reason that just changed (500 → 503)
  // replaces the old one. Otherwise it would read "did not connect in time" —
  // a final phase that arms no timer, so nothing would ever re-derive it
  // (second review of ticket 6fd8edd6).
  const settled = settledFor >= VIEWER_SETTLE_GRACE_MS || overBudget;
  if (s.fetch === 'error') {
    return settled ? { phase: 'failed', reason: viewerFailReason(s.fetchStatus) } : CONNECTING;
  }
  // The backend answered without a frame (200, frame: null) and the stream is
  // not still mid-handshake: there is nothing left to wait for.
  if (s.fetch === 'empty' && s.stream !== 'connecting' && settled) return EMPTY;
  if (!overBudget) return CONNECTING;
  // The budget ran out with no frame. When the stream handshake was rejected
  // outright, THAT is what happened — say so, not "did not connect in time"
  // (conductor review of ticket 6fd8edd6: an outage followed by a slow frame
  // read as a timeout). A stream that merely closed is not a reason: polling
  // may still be in flight, so that stays a timeout.
  if (s.stream === 'failed') return { phase: 'failed', reason: viewerFailReason(s.streamStatus) };
  return { phase: 'failed', reason: 'timeout' };
}

/**
 * Milliseconds from `s.now` until the derived phase can next change WITHOUT a
 * new signal (a frame, a fetch outcome, a stream event) — null when it cannot
 * (the phase is already final for this attach). The surface arms one timer for
 * this delay; a phase that is reached is never re-armed, so there is no loop.
 */
export function nextViewerDeadline(s: ViewerSignals): number | null {
  const state = deriveViewerState(s);
  if (state.phase !== 'connecting' && state.phase !== 'live' && state.phase !== 'polling') return null;
  if (s.lastFrameAt !== null) {
    return Math.max(0, VIEWER_STALE_AFTER_MS - Math.max(0, s.now - s.lastFrameAt));
  }
  const waits: number[] = [VIEWER_ATTACH_TIMEOUT_MS - Math.max(0, s.now - s.attachStartedAt)];
  const settles = s.fetch === 'error' || (s.fetch === 'empty' && s.stream !== 'connecting');
  if (settles && s.fetchSettledAt != null) {
    waits.push(VIEWER_SETTLE_GRACE_MS - Math.max(0, s.now - s.fetchSettledAt));
  }
  return Math.max(0, Math.min(...waits));
}

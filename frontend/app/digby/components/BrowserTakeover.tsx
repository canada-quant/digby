'use client';

/**
 * AGT-4 + Enhanced Cloud Browser — in-app interactive browser surface,
 * shared by both mid-run agent takeover ("Take over" / "Hand back") and the
 * standalone per-user Cloud Browser in the Browser sidebar.
 *
 * Upgraded transport:
 *   - Real-time SSE CDP screencast stream (fast JPEG frames) with automatic
 *     fallback to periodic frame polling when SSE is unavailable.
 *   - Interactive browser chrome: Back / Forward / Reload, editable address
 *     bar, and multi-tab strip (surfaces OAuth popups like "Continue with Google").
 *   - Pointer (click/double-click/drag/right-click), wheel, keyboard, paste,
 *     and a hidden password-safe text box for long/mobile input.
 *
 * Nothing typed here is logged or kept: inputs go straight into the request.
 */

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Eye,
  EyeOff,
  Globe,
  Hand,
  Loader2,
  MousePointerClick,
  RotateCw,
  SendHorizontal,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { useT } from '@/lib/i18n/client';
import {
  browserAgentApi,
  browserAgentErrorMessage,
  httpStatus,
  type BrowserTabInfo,
  type TakeoverFrame,
  type TakeoverInput,
  type TakeoverNavAction,
} from '@/lib/api/browser-agent';
import { DRAG_THRESHOLD, framePoint, keyToInput, wheelInput } from '@/lib/browser-takeover';
import {
  deriveViewerState,
  nextViewerDeadline,
  viewerAnnounceKey,
  viewerNoticeKey,
  type ViewerFetch,
  type ViewerSignals,
  type ViewerState,
  type ViewerStream,
} from '@/lib/browser-viewer-state';
import { browserHost, type BrowserActivityState } from '@/lib/browser-activity';

const FRAME_POLL_MS = 1000;
const MOVE_THROTTLE_MS = 50;

/**
 * Ticket 6fd8edd6 — a frame-less attach starts here. `attachStartedAt` is
 * stamped when the attach effect runs, so the attach budget (25 s) is measured
 * from the real attempt and never from a default epoch.
 */
const FRESH_ATTACH = {
  stream: 'idle' as ViewerStream,
  fetch: 'pending' as ViewerFetch,
  fetchStatus: null as number | null,
  fetchSettledAt: null as number | null,
  streamStatus: null as number | null,
  lastFrameAt: null as number | null,
};

/**
 * True when an event began in one of the surface's own controls (a button, a
 * link, a text field). Those keys, clicks and pastes belong to the control,
 * never to the remote page (conductor review of ticket 6fd8edd6: Enter on a
 * focused Retry was typed into the remote page instead of pressing the button,
 * because this surface forwards every key it knows and cancels the default).
 */
const CONTROL_SELECTOR = 'button, a, input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="button"], [role="tab"]';
function beganInControl(target: EventTarget | null): boolean {
  const el = target as { closest?: (selectors: string) => Element | null } | null;
  return typeof el?.closest === 'function' && !!el.closest(CONTROL_SELECTOR);
}

const BTN_PRIMARY = 'inline-flex items-center gap-1.5 rounded-full bg-send px-3 py-1.5 text-[12.5px] font-medium text-send-ink transition active:scale-[0.97] disabled:opacity-50';
const BTN_GHOST = 'inline-flex items-center gap-1.5 rounded-full border border-line px-3 py-1.5 text-[12.5px] text-ink-2 transition-colors hover:border-line-2 hover:bg-hover disabled:opacity-50';

type Phase = 'idle' | 'requesting' | 'active' | 'handing_back';

/**
 * The takeover bar + (while active) the interactive frame. Renders nothing for
 * a run that cannot be taken over. Once the run is no longer live the run's
 * hosted tab is closed (hosted-driver close) and its record expires, so a
 * run-scoped takeover is impossible: instead a parked bar says so and offers
 * to reopen the page in the user's persistent browser session, where the
 * run's saved cookies still apply (ticket f5af66c9).
 */
export function BrowserTakeover({ activity, live, fallbackSrc, onReopen }: {
  activity: BrowserActivityState;
  live?: boolean;
  /** The live view's latest screenshot — shown until the first takeover frame. */
  fallbackSrc?: string;
  /** Ticket f5af66c9 — reopen a parked page in the owner's persistent browser
   *  session. Absent where no such session can be opened (the bar only labels). */
  onReopen?: (url: string) => void | Promise<unknown>;
}) {
  const t = useT('chat');
  const run = activity.run;
  const serverState = run?.takeover ?? 'none';
  const [phase, setPhase] = useState<Phase>(serverState === 'active' ? 'active' : 'idle');
  const [error, setError] = useState<string | null>(null);

  // A new run starts clean (declared first: on mount it must not undo the
  // server-state effect below).
  useEffect(() => { setPhase(serverState === 'active' ? 'active' : 'idle'); setError(null); }, [run?.runId]); // eslint-disable-line react-hooks/exhaustive-deps

  // The run's own frames are the truth: 'active' → in control; back to 'none' → done.
  useEffect(() => {
    if (serverState === 'active') setPhase('active');
    else if (phase === 'active' || phase === 'handing_back') setPhase('idle');
  }, [serverState]); // eslint-disable-line react-hooks/exhaustive-deps

  // While waiting for the run to pause, poll its state too (a dropped frame must not strand the UI).
  useEffect(() => {
    if (phase !== 'requesting' || !run) return;
    const timer = setInterval(() => {
      browserAgentApi.takeoverState(run.runId)
        .then((s) => { if (s.state === 'active') setPhase('active'); else if (s.state === 'none') setPhase('idle'); })
        .catch((err) => { if (httpStatus(err) === 404) { setPhase('idle'); setError(t('browserSessionEnded')); } });
    }, 1500);
    return () => clearInterval(timer);
  }, [phase, run, t]);

  if (!run?.takeoverCapable || activity.currentDriver === 'computer') return null;
  // Only the hosted driver closes its tab on run end; the desktop sidebar
  // driver is takeover-capable too but keeps its native tab open.
  if (!live) return activity.currentDriver === 'hosted' ? <BrowserParkedBar url={activity.currentUrl ?? undefined} onReopen={onReopen} /> : null;

  const takeOver = async () => {
    setError(null);
    setPhase('requesting');
    try {
      const st = await browserAgentApi.requestTakeover(run.runId);
      if (st === 'active') setPhase('active');
    } catch (err) {
      setPhase('idle');
      setError(httpStatus(err) === 404 ? t('browserSessionEnded') : browserAgentErrorMessage(err, t('browserTakeoverFailed')));
    }
  };
  const handBack = async () => {
    setPhase('handing_back');
    try {
      const st = await browserAgentApi.handBack(run.runId);
      if (st === 'none') setPhase('idle');
    } catch (err) {
      setPhase('idle');
      if (httpStatus(err) !== 404) setError(browserAgentErrorMessage(err, t('browserHandBackFailed')));
    }
  };

  if (phase === 'active' || phase === 'handing_back') {
    const isNativeDesktop = activity.currentDriver === 'desktop';
    const canNav = typeof browserAgentApi.navigateTakeover === 'function';
    const canStream = typeof browserAgentApi.streamTakeover === 'function';
    return (
      <div data-browser-takeover="active" className="border-b border-border">
        <div role="status" aria-live="polite" className="flex items-center gap-2 bg-warn/10 px-2.5 py-2">
          <Hand className="size-3.5 shrink-0 text-warn" aria-hidden="true" />
          <span className="min-w-0 flex-1 text-[12px] font-medium text-ink">
            {isNativeDesktop ? t('browserDesktopSidebarInControl') : t('browserInControl')}
          </span>
          <button type="button" onClick={() => void handBack()} disabled={phase === 'handing_back'} className={BTN_PRIMARY}>
            {phase === 'handing_back' ? <Loader2 className="size-3.5 animate-spin" /> : <Undo2 className="size-3.5" />} {t('browserHandBack')}
          </button>
        </div>
        {isNativeDesktop ? (
          <div className="px-3 py-2.5 text-[11.5px] text-muted-foreground bg-card/40">
            {t('browserDesktopSidebarTakeoverHint')}
          </div>
        ) : (
          <InteractiveBrowserSurface
            sessionKey={run.runId}
            initialUrl={activity.currentUrl || undefined}
            fallbackSrc={fallbackSrc}
            onSendInput={(input) => browserAgentApi.sendInput(run.runId, input)}
            onFetchFrame={(signal) => browserAgentApi.frame(run.runId, signal)}
            onNavigate={canNav ? (nav) => browserAgentApi.navigateTakeover(run.runId, nav).then((r) => ({ frame: r.frame ?? null, url: r.url ?? undefined, tabs: r.tabs })) : undefined}
            onSubscribeStream={canStream ? (onFrame, onEnd) => browserAgentApi.streamTakeover(run.runId, onFrame, onEnd) : undefined}
          />
        )}
      </div>
    );
  }

  const offered = serverState === 'offered';
  const customReason = offered && run.takeoverReason && run.takeoverReason !== 'captcha' ? run.takeoverReason : null;
  return (
    <div data-browser-takeover={offered ? 'offered' : 'available'} className={cn('flex flex-wrap items-center gap-2 border-b border-border px-2.5 py-2', offered && 'bg-warn/10')}>
      <span className="min-w-0 flex-1 text-[11.5px] text-muted-foreground">
        {customReason ?? (offered ? t('browserHumanCheckPrompt') : t('browserTakeoverPrompt'))}
      </span>
      <button type="button" onClick={() => void takeOver()} disabled={phase === 'requesting'} className={offered ? BTN_PRIMARY : BTN_GHOST}>
        {phase === 'requesting'
          ? <><Loader2 className="size-3.5 animate-spin" /> {t('browserPausingDigby')}</>
          : <><MousePointerClick className="size-3.5" /> {t('browserTakeOver')}</>}
      </button>
      {error && <p role="alert" className="w-full text-[11.5px] text-destructive">{error}</p>}
    </div>
  );
}

/**
 * Ticket f5af66c9 — the bar for a takeover-capable run that is no longer
 * live. The run's hosted tab was closed when the run ended and its run record
 * expires, so there is nothing to attach to: the panel says so instead of
 * silently dropping the control, and (given a handler) reopens the page in
 * the owner's persistent browser session, where the run's cookies persist.
 */
export function BrowserParkedBar({ url, onReopen }: { url?: string; onReopen?: (url: string) => void | Promise<unknown> }) {
  const t = useT('chat');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reopen = async () => {
    if (!url) return;
    setBusy(true);
    setError(null);
    try { await onReopen?.(url); } catch (err) { setError(browserAgentErrorMessage(err, t('browserTakeoverFailed'))); }
    finally { setBusy(false); }
  };
  return (
    <div data-browser-takeover="parked" className="flex flex-wrap items-center gap-2 border-b border-border px-2.5 py-2">
      <span className="min-w-0 flex-1 text-[11.5px] text-muted-foreground">
        {url && onReopen ? t('browserParkedPrompt') : t('browserParkedNoUrl')}
      </span>
      {url && onReopen && (
        <button type="button" onClick={() => void reopen()} disabled={busy} className={BTN_GHOST}>
          {busy
            ? <><Loader2 className="size-3.5 animate-spin" /> {t('browserPausingDigby')}</>
            : <><MousePointerClick className="size-3.5" /> {t('browserParkedReopen')}</>}
        </button>
      )}
      {error && <p role="alert" className="w-full text-[11.5px] text-destructive">{error}</p>}
    </div>
  );
}

export interface InteractiveBrowserSurfaceProps {
  sessionKey: string;
  initialUrl?: string;
  initialTabs?: BrowserTabInfo[];
  fallbackSrc?: string;
  onSendInput: (input: TakeoverInput) => Promise<TakeoverFrame | null>;
  /** Resolves the FRAME itself (or null when the backend answers without
   *  one). Receives the attach's cancel signal: a request still in flight when
   *  the attach ends (Retry, a new session, unmount) must not outlive the view. */
  onFetchFrame: (signal?: AbortSignal) => Promise<TakeoverFrame | null>;
  onNavigate?: (nav: TakeoverNavAction) => Promise<{ frame?: TakeoverFrame | null; url?: string; tabs?: BrowserTabInfo[] }>;
  onSubscribeStream?: (onFrame: (f: TakeoverFrame) => void, onEnd: (status?: number) => void) => () => void;
  onResetSession?: () => Promise<void>;
  /** Ticket 6fd8edd6 — (re)create the session this view shows; offered as
   *  "Reopen session" wherever the view cannot attach. */
  onNewSession?: () => void | Promise<void>;
  /** Ticket 6fd8edd6 — reports the derived viewer phase (connecting / live /
   *  polling / empty / stale / failed) so a panel header can say what is showing. */
  onViewerStateChange?: (state: ViewerState) => void;
  showChrome?: boolean;
}

/** Shared interactive viewport: real-time SSE screencast (with polling fallback),
 *  navigation chrome, OAuth popup tab strip, pointer/wheel/keyboard/paste, and
 *  password-safe text entry. */
export function InteractiveBrowserSurface({
  sessionKey,
  initialUrl,
  initialTabs,
  fallbackSrc,
  onSendInput,
  onFetchFrame,
  onNavigate,
  onSubscribeStream,
  onResetSession,
  onNewSession,
  onViewerStateChange,
  showChrome = true,
}: InteractiveBrowserSurfaceProps) {
  const t = useT('chat');
  const ids = useId();
  const [src, setSrc] = useState<string | undefined>(fallbackSrc);
  const [currentUrl, setCurrentUrl] = useState<string>(initialUrl || '');
  const [urlInput, setUrlInput] = useState<string>(initialUrl || '');
  const [tabs, setTabs] = useState<BrowserTabInfo[]>(initialTabs || []);
  const [navBusy, setNavBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [infoNotice, setInfoNotice] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [showText, setShowText] = useState(false);
  const urlFocusedRef = useRef(false);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const press = useRef<{ x: number; y: number; dragging: boolean; lastMove: number } | null>(null);
  const wheel = useRef<{ dx: number; dy: number; at: { x: number; y: number } | null; timer: ReturnType<typeof setTimeout> | null }>({ dx: 0, dy: 0, at: null, timer: null });

  // Ticket 6fd8edd6 — everything the surface does to attach is recorded in
  // `progress`, and lib/browser-viewer-state derives ONE viewer phase from it
  // (connecting / live / polling / empty / stale / failed), so "still
  // connecting" and "will never connect" can no longer look the same. The
  // surface used to have a single state for "no frame yet" — an unbounded
  // spinner that every failure path fell into.
  const [progress, setProgress] = useState({ ...FRESH_ATTACH, attachStartedAt: Date.now() });
  // Bumped to re-attach from scratch (Retry, a new session, a reset).
  const [attachKey, setAttachKey] = useState(0);
  // Bumped by the deadline timer so the phase is re-derived when the clock alone changes it.
  const [viewTick, setViewTick] = useState(0);

  const attachFetchRef = useRef(onFetchFrame);
  const attachStreamRef = useRef(onSubscribeStream);
  // Ticket a8eb224d — the attach effect must not depend on the callbacks'
  // identity: a parent that re-creates them on every render (BrowserTakeover,
  // BrowserPanel) re-attached on each re-render, tearing down the SSE stream
  // and the in-flight frame request, so the picture froze on the fallback and
  // a click that DID land looked ignored. Read them through refs instead.
  attachFetchRef.current = onFetchFrame;
  attachStreamRef.current = onSubscribeStream;

  useEffect(() => { surfaceRef.current?.focus(); }, []);

  // Cancel any pending debounced wheel timer on unmount or session change.
  useEffect(() => () => {
    const w = wheel.current;
    if (w.timer) {
      clearTimeout(w.timer);
      w.timer = null;
    }
    w.dx = 0;
    w.dy = 0;
    w.at = null;
  }, [sessionKey]);

  const showFrame = useCallback((f: TakeoverFrame | null) => {
    if (!f) return;
    if (f.screenshotBase64) setSrc(`data:${f.mime || 'image/jpeg'};base64,${f.screenshotBase64}`);
    if (f.url) {
      setCurrentUrl(f.url);
      if (!urlFocusedRef.current) setUrlInput(f.url);
    }
    if (Array.isArray(f.tabs)) setTabs(f.tabs);
    if (f.screenshotBase64) {
      // A frame is proof the session is alive: it ends any failed-fetch streak
      // and restarts the frozen-view clock. (Throttled: a 15 fps screencast must
      // not re-render for the bookkeeping alone.)
      const now = Date.now();
      setProgress((p) => (p.lastFrameAt != null && now - p.lastFrameAt < 250 && p.fetch === 'frame' && p.fetchSettledAt == null && p.fetchStatus == null)
        ? p
        : { ...p, lastFrameAt: now, fetch: 'frame', fetchStatus: null, fetchSettledAt: null });
    }
  }, []);

  // Live frames: prefer real-time SSE CDP screencast; fall back to polling if unavailable or ended.
  useEffect(() => {
    let stop = false;
    let pollTimer: ReturnType<typeof setTimeout> | null = null;
    // ONE frame request per attach (second review of ticket 6fd8edd6): the seed
    // and every poll share this guard, so a hanging request is never joined by
    // another, and it is cancelled when the attach ends.
    const ac = new AbortController();
    let inFlight = false;
    let polling = false;
    const requestFrame = () => {
      if (stop || inFlight) return;
      inFlight = true;
      void attachFetchRef.current(ac.signal)
        .then((f) => { if (!stop) { showFrame(f); recordFetch(f ? 'frame' : 'empty'); } })
        .catch((err) => { if (!stop) recordFetchError(httpStatus(err) ?? null); })
        .finally(() => {
          inFlight = false;
          if (!stop && polling) pollTimer = setTimeout(requestFrame, FRAME_POLL_MS);
        });
    };
    // A fresh attempt: its own budget, and no memory of the last one's failures.
    setProgress({ ...FRESH_ATTACH, stream: attachStreamRef.current ? 'connecting' : 'idle', attachStartedAt: Date.now() });

    // `fetchSettledAt` opens a streak the first time an outcome differs from the
    // one before it, so the settle grace measures how long the SAME answer has stood.
    const recordFetch = (outcome: 'frame' | 'empty') => {
      if (stop) return;
      const now = Date.now();
      setProgress((p) => (outcome === p.fetch && p.fetchSettledAt != null)
        ? p
        : { ...p, fetch: outcome, fetchStatus: null, fetchSettledAt: outcome === 'empty' ? now : null });
    };
    const recordFetchError = (status: number | null) => {
      if (stop) return;
      const now = Date.now();
      setProgress((p) => (p.fetch === 'error' && p.fetchSettledAt != null && p.fetchStatus === status)
        ? p
        : { ...p, fetch: 'error', fetchStatus: status, fetchSettledAt: now });
    };
    const startPolling = () => {
      if (stop || polling) return;
      polling = true;
      requestFrame();
    };

    let unsub: (() => void) | null = null;
    const subscribe = attachStreamRef.current;
    if (subscribe) {
      // Seed an immediate frame while the stream connects, then stream live.
      requestFrame();
      unsub = subscribe(
        (f) => { if (!stop) showFrame(f); },
        // `status` is set when the handshake answered non-2xx; undefined means
        // the stream closed cleanly or the network dropped it. Either way the
        // view keeps refreshing by polling — the phase derivation decides
        // whether that is enough. The status itself is kept whole (not just
        // "failed"): if the attach then runs out of budget with no frame, it
        // is the reason.
        (status) => {
          if (stop) return;
          setProgress((p) => ({ ...p, stream: status ? 'failed' : 'ended', streamStatus: status ?? null }));
          startPolling();
        },
      );
    } else {
      startPolling();
    }

    return () => {
      stop = true;
      // Cancel the request still in flight (its rejection is ignored: `stop` is set).
      ac.abort();
      unsub?.();
      if (pollTimer) clearTimeout(pollTimer);
    };
  }, [attachKey, sessionKey, showFrame]); // callbacks are read through refs (ticket a8eb224d)

  const signals: ViewerSignals = { ...progress, now: Date.now() };
  const view = deriveViewerState(signals);
  const viewKey: string = view.phase === 'failed' ? `failed:${view.reason}` : view.phase;
  // An empty result drops the picture kept from the last attach (conductor
  // review of ticket 6fd8edd6). The `src` branch below outranks the empty
  // placeholder, which is the ONLY place that holds Retry and "Reopen
  // session" — so a retained picture hid both exactly when they were needed,
  // under a header saying there is no picture. The backend has said it has no
  // frame: show none.
  useEffect(() => {
    if (view.phase === 'empty') setSrc(undefined);
  }, [view.phase]);

  // ONE timer for the next phase change the clock alone can cause (the attach
  // budget, the settle grace, the frozen-view threshold). A final phase arms
  // nothing, so there is no timer loop.
  useEffect(() => {
    const wait = nextViewerDeadline({ ...progress, now: Date.now() });
    if (wait == null || !Number.isFinite(wait)) return;
    const id = setTimeout(() => setViewTick((n) => n + 1), wait + 5);
    return () => clearTimeout(id);
  }, [progress, viewTick]);

  // Tell the panel header what the view is doing.
  useEffect(() => {
    onViewerStateChange?.(view);
  }, [onViewerStateChange, viewKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const send = useCallback(async (input: TakeoverInput) => {
    try {
      showFrame(await onSendInput(input));
      setNotice(null);
    } catch (err) {
      setNotice(httpStatus(err) === 409 ? t('browserControlLost') : browserAgentErrorMessage(err, t('browserInputFailed')));
    }
  }, [onSendInput, showFrame, t]);

  const runNav = useCallback(async (nav: TakeoverNavAction) => {
    if (!onNavigate) return;
    setNavBusy(true);
    setNotice(null);
    setInfoNotice(null);
    try {
      const res = await onNavigate(nav);
      if (res.frame) showFrame(res.frame);
      if (res.url) {
        setCurrentUrl(res.url);
        if (!urlFocusedRef.current) setUrlInput(res.url);
      }
      if (Array.isArray(res.tabs)) setTabs(res.tabs);
    } catch (err) {
      setNotice(browserAgentErrorMessage(err, t('browserNavFailed')));
    } finally {
      setNavBusy(false);
    }
  }, [onNavigate, showFrame, t]);

  const onUrlSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = urlInput.trim();
    if (!trimmed) return;
    urlFocusedRef.current = false;
    void runNav({ action: 'goto', url: trimmed });
  };

  const handleReset = async () => {
    if (!onResetSession) return;
    setNavBusy(true);
    setNotice(null);
    try {
      await onResetSession();
      setTabs([]);
      setCurrentUrl('');
      setUrlInput('');
      setSrc(undefined);
      setInfoNotice(t('browserResetDone'));
      // The old session's stream is gone with its cookies: attach to the new one.
      retryAttach();
    } catch (err) {
      setNotice(browserAgentErrorMessage(err, t('browserNavFailed')));
    } finally {
      setNavBusy(false);
    }
  };

  /** Re-run the attach from scratch: a fresh handshake, a fresh frame fetch, a fresh budget. */
  const retryAttach = useCallback(() => setAttachKey((k) => k + 1), []);

  const startNewSession = async () => {
    if (!onNewSession) return;
    setNavBusy(true);
    setNotice(null);
    try {
      await onNewSession();
      retryAttach();
    } catch (err) {
      setNotice(browserAgentErrorMessage(err, t('browserTakeoverFailed')));
    } finally {
      setNavBusy(false);
    }
  };

  const pointAt = (e: { clientX: number; clientY: number }) => {
    const img = imgRef.current;
    if (!img) return null;
    const r = img.getBoundingClientRect();
    return framePoint(e.clientX, e.clientY, { left: r.left, top: r.top, width: r.width, height: r.height }, { width: img.naturalWidth, height: img.naturalHeight });
  };

  const onPointerDown = (e: React.PointerEvent) => {
    if (beganInControl(e.target)) return;
    const p = pointAt(e);
    if (!p) return;
    if (e.button === 2) {
      void send({ type: 'click', x: p.x, y: p.y, button: 'right' });
      return;
    }
    if (e.button !== 0) return;
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    press.current = { ...p, dragging: false, lastMove: 0 };
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const st = press.current;
    if (!st) return;
    const p = pointAt(e);
    if (!p) return;
    if (!st.dragging && Math.hypot(p.x - st.x, p.y - st.y) > DRAG_THRESHOLD) {
      st.dragging = true;
      void send({ type: 'down', x: st.x, y: st.y });
    }
    if (st.dragging && Date.now() - st.lastMove > MOVE_THROTTLE_MS) {
      st.lastMove = Date.now();
      void send({ type: 'move', x: p.x, y: p.y });
    }
  };
  const onPointerUp = (e: React.PointerEvent) => {
    const st = press.current;
    press.current = null;
    if (!st) return;
    const p = pointAt(e) ?? { x: st.x, y: st.y };
    if (st.dragging) void send({ type: 'up', x: p.x, y: p.y });
    else void send({ type: 'click', x: st.x, y: st.y, ...(e.detail === 2 ? { clickCount: 2 } : {}) });
  };
  const onWheel = (e: React.WheelEvent) => {
    const w = wheel.current;
    w.dx += e.deltaX;
    w.dy += e.deltaY;
    w.at = pointAt(e);
    if (w.timer) return;
    w.timer = setTimeout(() => {
      const input = wheelInput(w.dx, w.dy, w.at);
      w.dx = 0; w.dy = 0; w.timer = null;
      void send(input);
    }, 120);
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (beganInControl(e.target)) return;
    const input = keyToInput({ key: e.key, ctrlKey: e.ctrlKey, metaKey: e.metaKey, altKey: e.altKey, shiftKey: e.shiftKey, isComposing: e.nativeEvent.isComposing });
    if (!input) return;
    e.preventDefault();
    void send(input);
  };
  const onPaste = (e: React.ClipboardEvent) => {
    if (beganInControl(e.target)) return;
    const txt = e.clipboardData.getData('text');
    if (!txt) return;
    e.preventDefault();
    void send({ type: 'text', text: txt.slice(0, 2000) });
  };
  const sendText = async (e: React.FormEvent) => {
    e.preventDefault();
    const txt = text;
    setText(''); // never kept
    if (txt) await send({ type: 'text', text: txt.slice(0, 2000) });
  };

  const viewNoticeKeyVal = viewerNoticeKey(view);
  const viewAnnounceKey = viewerAnnounceKey(view);
  // The way out of a view that has no picture: re-attach, and (where a session
  // can be reopened) resume / recreate it. Reopen re-attaches only on success.
  const viewActions = (
    <div className="flex flex-wrap items-center justify-center gap-1.5">
      <button type="button" disabled={navBusy} onClick={retryAttach} className={BTN_PRIMARY}>
        <RotateCw className="size-3.5" aria-hidden="true" />
        {t('browserViewerRetry')}
      </button>
      {onNewSession && (
        <button type="button" disabled={navBusy} onClick={() => void startNewSession()} className={BTN_GHOST}>
          {t('browserViewerNewSession')}
        </button>
      )}
    </div>
  );
  // The one sentence that explains a failed or frozen view, with the way out.
  const viewNotice = viewNoticeKeyVal ? (
    <div
      role="alert"
      data-browser-viewer-notice={viewKey}
      className="flex w-full flex-col items-center gap-1.5 rounded-lg border border-border bg-muted/40 px-2.5 py-2 text-center"
    >
      <p className="text-[11.5px] text-foreground">{t(viewNoticeKeyVal)}</p>
      {viewActions}
    </div>
  ) : null;

  return (
    <div className="p-2" data-browser-viewer={viewKey}>
      {/* Always in the DOM so a change of text is what gets announced (a region
          mounted with its text already set is not): connecting, live and polling
          have no visible live region of their own; the other phases speak
          through their notice / placeholder, so this stays silent for them. */}
      <span role="status" data-browser-viewer-announce={viewKey} className="sr-only">
        {viewAnnounceKey ? t(viewAnnounceKey) : ''}
      </span>
      {showChrome && onNavigate && (
        <div className="mb-1.5 flex items-center gap-1">
          <button
            type="button"
            disabled={navBusy}
            onClick={() => void runNav({ action: 'back' })}
            aria-label={t('browserNavBack')}
            title={t('browserNavBack')}
            className="rounded p-1 text-muted-foreground hover:bg-muted disabled:opacity-40"
          >
            <ArrowLeft className="size-3.5" />
          </button>
          <button
            type="button"
            disabled={navBusy}
            onClick={() => void runNav({ action: 'forward' })}
            aria-label={t('browserNavForward')}
            title={t('browserNavForward')}
            className="rounded p-1 text-muted-foreground hover:bg-muted disabled:opacity-40"
          >
            <ArrowRight className="size-3.5" />
          </button>
          <button
            type="button"
            disabled={navBusy}
            onClick={() => void runNav({ action: 'reload' })}
            aria-label={t('browserNavReload')}
            title={t('browserNavReload')}
            className="rounded p-1 text-muted-foreground hover:bg-muted disabled:opacity-40"
          >
            <RotateCw className={cn('size-3.5', navBusy && 'animate-spin')} />
          </button>
          <form onSubmit={onUrlSubmit} className="flex min-w-0 flex-1 items-center gap-1">
            <input
              type="text"
              value={urlInput}
              onFocus={() => { urlFocusedRef.current = true; }}
              onBlur={() => { urlFocusedRef.current = false; if (!urlInput.trim() && currentUrl) setUrlInput(currentUrl); }}
              onChange={(e) => setUrlInput(e.target.value)}
              placeholder={t('browserUrlPlaceholder')}
              aria-label={t('browserUrlPlaceholder')}
              spellCheck={false}
              autoComplete="off"
              className="min-w-0 flex-1 rounded-full border border-border bg-muted/40 px-2.5 py-1 text-[11px] text-foreground outline-none focus:border-brand-ring"
            />
            <button
              type="submit"
              disabled={navBusy || !urlInput.trim()}
              className="rounded-full border border-border px-2 py-1 text-[10.5px] font-medium text-ink-2 hover:bg-muted disabled:opacity-40"
            >
              {t('browserUrlGo')}
            </button>
          </form>
          {onResetSession && (
            <button
              type="button"
              disabled={navBusy}
              onClick={() => void handleReset()}
              aria-label={t('browserResetSession')}
              title={t('browserResetSession')}
              className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-destructive disabled:opacity-40"
            >
              <Trash2 className="size-3.5" />
            </button>
          )}
        </div>
      )}

      {tabs.length > 1 && onNavigate && (
        <div role="tablist" aria-label={t('browserTabsAria')} className="mb-1.5 flex items-center gap-1 overflow-x-auto pb-0.5">
          {tabs.map((tab) => {
            const label = tab.title || browserHost(tab.url) || `${t('browserNewTabLabel')} ${tab.index + 1}`;
            return (
              <div
                key={tab.index}
                className={cn(
                  'inline-flex max-w-40 shrink-0 items-center gap-1 rounded-md border px-2 py-0.5 text-[11px]',
                  tab.active ? 'border-brand-ring bg-muted text-foreground font-medium' : 'border-border bg-background text-muted-foreground hover:bg-muted/50',
                )}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab.active}
                  onClick={() => void runNav({ action: 'switch_tab', tabIndex: tab.index })}
                  className="flex min-w-0 items-center gap-1 truncate"
                >
                  <Globe className="size-3 shrink-0 opacity-70" />
                  <span className="truncate">{label}</span>
                </button>
                <button
                  type="button"
                  onClick={() => void runNav({ action: 'close_tab', tabIndex: tab.index })}
                  aria-label={t('browserCloseTab')}
                  className="rounded p-0.5 opacity-60 hover:bg-muted hover:opacity-100"
                >
                  <X className="size-2.5" />
                </button>
              </div>
            );
          })}
        </div>
      )}

      <div
        ref={surfaceRef}
        tabIndex={0}
        role="application"
        aria-label={t('browserSurfaceAria')}
        aria-describedby={`${ids}-help`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={() => { press.current = null; }}
        onWheel={onWheel}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
        onContextMenu={(e) => e.preventDefault()}
        className="relative cursor-crosshair touch-none select-none rounded-lg outline-none ring-2 ring-warn/60 focus-visible:ring-warn"
      >
        {src ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img ref={imgRef} src={src} alt={t('browserPageAlt')} draggable={false} className="max-h-[60vh] w-full rounded-lg border border-border bg-white object-contain" />
        ) : view.phase === 'connecting' ? (
          // The ONLY state that legitimately spins, and only inside the attach budget.
          <div data-browser-viewer-placeholder="connecting" className="flex h-40 flex-col items-center justify-center gap-2 px-3 text-center text-muted-foreground">
            <Loader2 className="size-5 animate-spin" />
            <p className="text-[11.5px]">{t('browserViewerConnecting')}</p>
          </div>
        ) : view.phase === 'empty' ? (
          // Attached, but no picture. The backend answers `frame: null` with a
          // 200 BOTH when no page is open AND when the capture itself failed
          // (review of ticket 6fd8edd6) — so the state says exactly that and
          // keeps the way out instead of claiming the session is empty.
          <div data-browser-viewer-placeholder="empty" role="status" className="flex h-40 flex-col items-center justify-center gap-2 px-3 text-center text-muted-foreground">
            <Globe className="size-5 opacity-60" />
            <p className="text-[11.5px]">{t('browserViewerEmpty')}</p>
            {viewActions}
          </div>
        ) : (
          // Failed with no frame to show: the notice stands in for the viewport.
          <div className="flex h-40 items-center justify-center p-1">{viewNotice}</div>
        )}
      </div>
      {/* A failed or frozen re-attach keeps the last frame on screen; the notice goes under it. */}
      {src && viewNotice}
      <p id={`${ids}-help`} className="mt-1 text-[10.5px] text-muted-foreground">
        {t('browserSurfaceHelp')}
      </p>
      <form onSubmit={(e) => void sendText(e)} className="mt-1.5 flex items-center gap-1.5" aria-label={t('browserTypeFormAria')}>
        <label htmlFor={`${ids}-text`} className="sr-only">{t('browserTypeLabelSr')}</label>
        <input
          id={`${ids}-text`}
          type={showText ? 'text' : 'password'}
          autoComplete="off"
          spellCheck={false}
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={t('browserTypePlaceholder')}
          className="min-w-0 flex-1 rounded-md border border-border bg-transparent px-2.5 py-1.5 text-xs outline-none focus:border-brand-ring"
        />
        <button type="button" onClick={() => setShowText((v) => !v)} aria-label={showText ? t('browserHideText') : t('browserShowText')} aria-pressed={showText} className="rounded p-1.5 text-muted-foreground hover:bg-muted">
          {showText ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
        </button>
        <button type="submit" disabled={!text} aria-label={t('browserTypeSubmit')} className="rounded p-1.5 text-muted-foreground hover:bg-muted disabled:opacity-40">
          <SendHorizontal className="size-3.5" />
        </button>
        <button type="button" onClick={() => void send({ type: 'key', key: 'Enter' })} className="rounded-md border border-border px-2 py-1 text-[11px] text-muted-foreground hover:bg-muted">
          {t('browserKeyEnter')}
        </button>
      </form>
      {infoNotice && <p className="mt-1 text-[11px] text-muted-foreground">{infoNotice}</p>}
      {notice && <p role="alert" className="mt-1 text-[11.5px] text-destructive">{notice}</p>}
    </div>
  );
}

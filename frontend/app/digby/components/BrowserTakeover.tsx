'use client';

/**
 * AGT-4 — in-app live takeover of the agent's browser (the live view's
 * "Take over" / "Hand back" controls and the interactive surface).
 *
 * Only a takeover-capable run (the hosted browser — its frames carry
 * run.takeoverCapable) shows the control. The flow:
 *   1. "Take over" → POST …/takeover. Until the run pauses we show "Pausing
 *      Digby…"; the run's own `takeover` frame (state 'active') flips the view.
 *   2. While active the frame becomes interactive: clicks, drags, wheel and
 *      key presses go to the remote page (POST …/takeover/input returns the
 *      page after each event; frames are also polled), and a bar says you are
 *      in control. A hidden text box types longer text (and works on phones).
 *   3. "Hand back" → POST …/takeover/hand-back; the run resumes with a fresh look
 *      at the page. It also hands itself back after a few idle minutes.
 *
 * Nothing typed here is logged or kept: inputs go straight into the request.
 */

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Eye, EyeOff, Hand, Loader2, MousePointerClick, SendHorizontal, Undo2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import { browserAgentApi, browserAgentErrorMessage, httpStatus, type TakeoverInput } from '@/lib/api/browser-agent';
import { DRAG_THRESHOLD, framePoint, keyToInput, wheelInput } from '@/lib/browser-takeover';
import type { BrowserActivityState } from '@/lib/browser-activity';

const FRAME_POLL_MS = 1000;
const MOVE_THROTTLE_MS = 50;

const BTN_PRIMARY = 'inline-flex items-center gap-1.5 rounded-full bg-send px-3 py-1.5 text-[12.5px] font-medium text-send-ink transition active:scale-[0.97] disabled:opacity-50';
const BTN_GHOST = 'inline-flex items-center gap-1.5 rounded-full border border-line px-3 py-1.5 text-[12.5px] text-ink-2 transition-colors hover:border-line-2 hover:bg-hover disabled:opacity-50';

type Phase = 'idle' | 'requesting' | 'active' | 'handing_back';

/**
 * The takeover bar + (while active) the interactive frame. Renders nothing for
 * a run that cannot be taken over, or once the run is no longer live.
 */
export function BrowserTakeover({ activity, live, fallbackSrc }: {
  activity: BrowserActivityState;
  live?: boolean;
  /** The live view's latest screenshot — shown until the first takeover frame. */
  fallbackSrc?: string;
}) {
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
    const t = setInterval(() => {
      browserAgentApi.takeoverState(run.runId)
        .then((s) => { if (s.state === 'active') setPhase('active'); else if (s.state === 'none') setPhase('idle'); })
        .catch((err) => { if (httpStatus(err) === 404) { setPhase('idle'); setError('This browser session has ended.'); } });
    }, 1500);
    return () => clearInterval(t);
  }, [phase, run]);

  if (!run?.takeoverCapable || !live) return null;

  const takeOver = async () => {
    setError(null);
    setPhase('requesting');
    try {
      const st = await browserAgentApi.requestTakeover(run.runId);
      if (st === 'active') setPhase('active');
    } catch (err) {
      setPhase('idle');
      setError(httpStatus(err) === 404 ? 'This browser session has ended.' : browserAgentErrorMessage(err, 'Could not take over the browser.'));
    }
  };
  const handBack = async () => {
    setPhase('handing_back');
    try {
      const st = await browserAgentApi.handBack(run.runId);
      if (st === 'none') setPhase('idle');
    } catch (err) {
      setPhase('idle');
      if (httpStatus(err) !== 404) setError(browserAgentErrorMessage(err, 'Could not hand the browser back.'));
    }
  };

  if (phase === 'active' || phase === 'handing_back') {
    return (
      <div data-browser-takeover="active" className="border-b border-border">
        <div role="status" aria-live="polite" className="flex items-center gap-2 bg-warn/10 px-2.5 py-2">
          <Hand className="size-3.5 shrink-0 text-warn" aria-hidden="true" />
          <span className="min-w-0 flex-1 text-[12px] font-medium text-ink">You&apos;re in control — Digby is paused</span>
          <button type="button" onClick={() => void handBack()} disabled={phase === 'handing_back'} className={BTN_PRIMARY}>
            {phase === 'handing_back' ? <Loader2 className="size-3.5 animate-spin" /> : <Undo2 className="size-3.5" />} Hand back
          </button>
        </div>
        <TakeoverSurface runId={run.runId} fallbackSrc={fallbackSrc} />
      </div>
    );
  }

  const offered = serverState === 'offered';
  return (
    <div data-browser-takeover={offered ? 'offered' : 'available'} className={cn('flex flex-wrap items-center gap-2 border-b border-border px-2.5 py-2', offered && 'bg-warn/10')}>
      <span className="min-w-0 flex-1 text-[11.5px] text-muted-foreground">
        {offered
          ? 'This site wants a human check. Take over to complete it — Digby is waiting.'
          : 'Need to do something yourself (a sign-in, a check)? Take over the browser.'}
      </span>
      <button type="button" onClick={() => void takeOver()} disabled={phase === 'requesting'} className={offered ? BTN_PRIMARY : BTN_GHOST}>
        {phase === 'requesting' ? <><Loader2 className="size-3.5 animate-spin" /> Pausing Digby…</> : <><MousePointerClick className="size-3.5" /> Take over</>}
      </button>
      {error && <p role="alert" className="w-full text-[11.5px] text-destructive">{error}</p>}
    </div>
  );
}

/** The interactive frame: pointer, wheel and keys go to the remote page. */
function TakeoverSurface({ runId, fallbackSrc }: { runId: string; fallbackSrc?: string }) {
  const ids = useId();
  const [src, setSrc] = useState<string | undefined>(fallbackSrc);
  const [notice, setNotice] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [showText, setShowText] = useState(false);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const press = useRef<{ x: number; y: number; dragging: boolean; lastMove: number } | null>(null);
  const wheel = useRef<{ dx: number; dy: number; at: { x: number; y: number } | null; timer: ReturnType<typeof setTimeout> | null }>({ dx: 0, dy: 0, at: null, timer: null });

  useEffect(() => { surfaceRef.current?.focus(); }, []);

  const showFrame = useCallback((f: { screenshotBase64: string; mime: string } | null) => {
    if (f?.screenshotBase64) setSrc(`data:${f.mime || 'image/png'};base64,${f.screenshotBase64}`);
  }, []);

  // Frames: poll while in control (the page can change on its own).
  useEffect(() => {
    let stop = false;
    const tick = () => browserAgentApi.frame(runId).then((f) => { if (!stop) showFrame(f); }).catch(() => {});
    void tick();
    const t = setInterval(tick, FRAME_POLL_MS);
    return () => { stop = true; clearInterval(t); };
  }, [runId, showFrame]);

  const send = useCallback(async (input: TakeoverInput) => {
    try {
      showFrame(await browserAgentApi.sendInput(runId, input));
      setNotice(null);
    } catch (err) {
      setNotice(httpStatus(err) === 409 ? 'You are no longer in control of this browser.' : browserAgentErrorMessage(err, 'That input did not reach the browser.'));
    }
  }, [runId, showFrame]);

  const pointAt = (e: { clientX: number; clientY: number }) => {
    const img = imgRef.current;
    if (!img) return null;
    const r = img.getBoundingClientRect();
    return framePoint(e.clientX, e.clientY, { left: r.left, top: r.top, width: r.width, height: r.height }, { width: img.naturalWidth, height: img.naturalHeight });
  };

  const onPointerDown = (e: React.PointerEvent) => {
    const p = pointAt(e);
    if (!p || e.button !== 0) return;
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
    const input = keyToInput({ key: e.key, ctrlKey: e.ctrlKey, metaKey: e.metaKey, altKey: e.altKey, shiftKey: e.shiftKey, isComposing: e.nativeEvent.isComposing });
    if (!input) return;
    e.preventDefault();
    void send(input);
  };
  const onPaste = (e: React.ClipboardEvent) => {
    const t = e.clipboardData.getData('text');
    if (!t) return;
    e.preventDefault();
    void send({ type: 'text', text: t.slice(0, 2000) });
  };
  const sendText = async (e: React.FormEvent) => {
    e.preventDefault();
    const t = text;
    setText(''); // never kept
    if (t) await send({ type: 'text', text: t.slice(0, 2000) });
  };

  return (
    <div className="p-2">
      <div
        ref={surfaceRef}
        tabIndex={0}
        role="application"
        aria-label="Remote browser. You are in control: click to interact; keys you press go to the page."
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
          <img ref={imgRef} src={src} alt="The page you are controlling" draggable={false} className="max-h-[60vh] w-full rounded-lg border border-border bg-white object-contain" />
        ) : (
          <div className="flex h-40 items-center justify-center text-muted-foreground"><Loader2 className="size-5 animate-spin" /></div>
        )}
      </div>
      <p id={`${ids}-help`} className="mt-1 text-[10.5px] text-muted-foreground">
        Click, drag and scroll on the picture; keys you press go to the page. Digby does not see what you type.
      </p>
      <form onSubmit={(e) => void sendText(e)} className="mt-1.5 flex items-center gap-1.5" aria-label="Type into the page">
        <label htmlFor={`${ids}-text`} className="sr-only">Text to type into the page</label>
        <input
          id={`${ids}-text`}
          type={showText ? 'text' : 'password'}
          autoComplete="off"
          spellCheck={false}
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="Type into the page…"
          className="min-w-0 flex-1 rounded-md border border-border bg-transparent px-2.5 py-1.5 text-xs outline-none focus:border-brand-ring"
        />
        <button type="button" onClick={() => setShowText((v) => !v)} aria-label={showText ? 'Hide text' : 'Show text'} aria-pressed={showText} className="rounded p-1.5 text-muted-foreground hover:bg-muted">
          {showText ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
        </button>
        <button type="submit" disabled={!text} aria-label="Type it" className="rounded p-1.5 text-muted-foreground hover:bg-muted disabled:opacity-40">
          <SendHorizontal className="size-3.5" />
        </button>
        <button type="button" onClick={() => void send({ type: 'key', key: 'Enter' })} className="rounded-md border border-border px-2 py-1 text-[11px] text-muted-foreground hover:bg-muted">
          Enter
        </button>
      </form>
      {notice && <p role="alert" className="mt-1 text-[11.5px] text-destructive">{notice}</p>}
    </div>
  );
}

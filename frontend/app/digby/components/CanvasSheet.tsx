'use client';

/**
 * CanvasSheet — ticket c4ea78dc: the mobile (<md) home for an OPEN canvas.
 *
 * The workspace aside below md is a right-side slide-over drawer
 * (w-[85vw] max-w-sm) — a portrait page-shaped artifact rendered in ~320px is
 * unreadable and there is no zoom. This sheet replaces that treatment for an
 * open document:
 *
 *   - 3 snap points over --app-height: peek (15%), half (55%), near-full
 *     (92%); landscape phones / short tablets open (and rotate) straight to
 *     FULL screen.
 *   - Drag handle: live follow (down drags translate, up drags grow the
 *     sheet), then snap on release — a downward fling drops one snap, and a
 *     fling (or collapse) at peek DISMISSES the sheet; the reopen pill
 *     (FilesPane) brings it back.
 *   - Near-full is full bleed: the sheet spans inset-x-0 of the viewport and
 *     the canvas content sizes itself from the SHEET width; the doc body's
 *     desktop gutters drop via the `[data-canvas-sheet='full'] [data-canvas-doc-body]`
 *     rule in globals.css.
 *   - Zoom: pinch (two fingers), double-tap, and +/−/reset buttons. The
 *     buttons matter as much as the gestures — the sandboxed HTML preview
 *     iframe never forwards touches to us, and WCAG wants a visible zoom path
 *     — so every canvas type has an obvious, labelable zoom affordance.
 *   - Dismiss: swipe down from the handle, the backdrop, the chevron button,
 *     or Escape (when the Escape is not aimed at a field inside the canvas).
 *
 * Desktop is untouched twice over: the whole sheet renders under `md:hidden`
 * AND FilesPane only mounts it when useNarrowViewport() is true. The sheet is
 * a DOM descendant of the aside, so the aside's display:none / inert (panel
 * closed) hides and disables it exactly as it does the panel itself — the
 * containment fix in globals.css ([data-workspace-panel]) is what lets these
 * fixed-position children span the viewport from inside the panel subtree.
 *
 * PAN MODEL (the part the first review cut got wrong, and the reason the
 * zoomable keeps a DEFINITE height): CanvasPanel is built for a
 * definite-height column — its ScrollArea owns the document's scroll range,
 * and no transform can reach content beyond that range. So at 1x the surface
 * is `touch-action: pan-x pan-y` and the canvas's own scrollers scroll
 * natively (identical to the panel today); while ZOOMED the surface is
 * `touch-action: none` and a single finger drives a manual SCROLL CHAIN —
 * the innermost scrollable under the pointer first (the ScrollArea — this is
 * what makes a long zoomed document reachable), outward, and only the residue
 * pans the zoom window (controller.panBy, clamped so the window never shows
 * dead space). Pinches and double-taps stay the controller's.
 *
 * All geometry/gesture math lives in lib/canvas-sheet.ts (pure, tested); this
 * file is the wiring: measure → feed the controller → apply the returned
 * ZoomState.
 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { ChevronDown, Minus, Plus, RotateCcw } from 'lucide-react';
import {
  CANVAS_SHEET_LANDSCAPE_MEDIA,
  CANVAS_ZOOM_STEP,
  CanvasZoomController,
  ZOOM_RESET,
  initialCanvasSnap,
  recentVelocityPxPerSec,
  screenToLayoutDelta,
  scrollResidue,
  sheetHeightFraction,
  sheetSnapAfterDrag,
  type CanvasSnapId,
  type ZoomState,
} from '@/lib/canvas-sheet';

const SHEET_CONTROL_BTN =
  'flex size-7 items-center justify-center rounded-lg text-ink-3 transition-colors hover:bg-hover hover:text-ink';

/** Escape aimed at a field inside the canvas belongs to that field. */
const ESCAPE_FIELD_SELECTOR = 'input, textarea, [contenteditable="true"], [contenteditable=""]';

export function CanvasSheet({ open, onDismiss, children }: {
  /** Sheet visible? (FilesPane owns the open/dismissed state machine.) */
  open: boolean;
  /** Dismiss the sheet — the canvas STAYS open; the reopen pill takes over. */
  onDismiss: () => void;
  /** The canvas panel node (FilesPane's docNode). */
  children?: ReactNode;
}) {
  const [snap, setSnap] = useState<CanvasSnapId>('half');
  // Client-only mount (the sheet never renders during SSR — FilesPane's
  // narrow gate is false server-side): reading matchMedia in the initializer
  // is hydration-safe here and keeps the md:hidden wrapper from flashing the
  // sheet away for a frame on a landscape phone, which is md+ WIDE (review
  // D3, round 3) — there the wrapper must not carry md:hidden at all.
  const [landscapeShort, setLandscapeShort] = useState(() =>
    typeof window !== 'undefined' && window.matchMedia(CANVAS_SHEET_LANDSCAPE_MEDIA).matches
  );
  const [zoom, setZoom] = useState<ZoomState>(ZOOM_RESET);
  /** Handle-drag offset in px: positive = pulled down, negative = pushed up. */
  const [dragY, setDragY] = useState(0);

  const sheetRef = useRef<HTMLDivElement>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const zoomableRef = useRef<HTMLDivElement>(null);
  const ctrlRef = useRef<CanvasZoomController | null>(null);
  if (ctrlRef.current === null) ctrlRef.current = new CanvasZoomController();

  const draggingRef = useRef(false);
  const dragStartYRef = useRef(0);
  /** Sheet height at drag START — the snap math divides by the base height,
   *  not the live-grown one (up-drags grow the sheet; dividing by the grown
   *  height biased the fraction toward promotion — review note). */
  const dragBaseHeightRef = useRef(0);
  const dragSamplesRef = useRef<Array<{ y: number; t: number }>>([]);
  /** Last client position per pointer, for the zoomed single-finger pan. */
  const panLastRef = useRef<Map<number, { x: number; y: number }>>(new Map());

  // Orientation + opening snap: portrait opens at half (reading height),
  // landscape/short opens full (the ticket's landscape rule) — and a sheet
  // already open when the device rotates to landscape expands to full too.
  useEffect(() => {
    if (!open) return;
    const lq = window.matchMedia(CANVAS_SHEET_LANDSCAPE_MEDIA);
    const update = () => {
      const short = lq.matches;
      setLandscapeShort(short);
      if (short) setSnap('full');
    };
    update();
    lq.addEventListener('change', update);
    setSnap(initialCanvasSnap(lq.matches));
    setZoom(ZOOM_RESET);
    // Re-review (e): reset the CONTROLLER too — the React state reset above
    // alone would leave a stale zoom/gesture machine under a reopened sheet.
    ctrlRef.current?.reset();
    panLastRef.current.clear();
    return () => lq.removeEventListener('change', update);
  }, [open]);

  // Escape dismisses — unless the Escape is aimed at a field inside the
  // canvas (e.g. cancelling a title rename: that field keeps its Escape).
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      const t = e.target as HTMLElement | null;
      if (t?.closest?.(ESCAPE_FIELD_SELECTOR)) return;
      onDismiss();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onDismiss]);

  /** Fresh clamp sizes for the controller: the zoomable's UNSCALED layout
   *  size (offsetWidth/Height ignore the transform) and the visible surface. */
  const measure = useCallback(() => {
    const surface = surfaceRef.current;
    const zoomable = zoomableRef.current;
    if (!surface || !zoomable) return;
    ctrlRef.current!.setSizes(
      { w: zoomable.offsetWidth, h: zoomable.offsetHeight },
      { w: surface.clientWidth, h: surface.clientHeight },
    );
  }, []);

  useEffect(() => { if (open) measure(); }, [open, snap, zoom.scale, measure]);

  // Non-passive multi-touch guard: while 2+ touches are on the surface the
  // browser must not claim them for scrolling (React's synthetic touchstart/
  // touchmove are passive, so preventDefault needs manual listeners on the
  // surface node). React pointer events still fire alongside — they carry the
  // gesture math.
  useEffect(() => {
    const surface = surfaceRef.current;
    if (!surface || !open) return;
    const guard = (e: TouchEvent) => {
      if (e.touches.length >= 2 || ctrlRef.current!.activePointers >= 2) e.preventDefault();
    };
    surface.addEventListener('touchstart', guard, { passive: false });
    surface.addEventListener('touchmove', guard, { passive: false });
    return () => {
      surface.removeEventListener('touchstart', guard);
      surface.removeEventListener('touchmove', guard);
    };
  }, [open]);

  // Gesture pointers that END outside the surface (a finger lifted over the
  // controls row, or the gesture stolen) never reach the surface's React
  // handlers — clean them up at the window (capture phase, before React's
  // bubbling handlers, but only for targets OUTSIDE the surface so nothing is
  // processed twice) so no ghost pointer poisons the next pinch.
  useEffect(() => {
    if (!open) return;
    const clean = (e: PointerEvent) => {
      const surface = surfaceRef.current;
      if (!surface) return;
      if (e.target instanceof Node && surface.contains(e.target)) return;
      ctrlRef.current!.pointerCancel(e.pointerId);
      panLastRef.current.delete(e.pointerId);
    };
    window.addEventListener('pointerup', clean, true);
    window.addEventListener('pointercancel', clean, true);
    return () => {
      window.removeEventListener('pointerup', clean, true);
      window.removeEventListener('pointercancel', clean, true);
    };
  }, [open]);

  const applyZoom = useCallback((z: ZoomState | null) => { if (z) setZoom(z); }, []);

  /** Pointer coords in the surface's content space — the space the zoom
   *  transform lives in. (The surface itself never scrolls: overflow-hidden.) */
  const localPoint = useCallback((e: ReactPointerEvent) => {
    const s = surfaceRef.current!;
    const r = s.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }, []);

  /**
   * Manual scroll chain for the zoomed single-finger pan (review D1, round 3 —
   * direct manipulation): the content point under the finger follows the
   * finger 1:1 on screen. scrollTop/Left are UNSCALED layout space under the
   * zoom transform, so a screen delta maps to a layout delta of −d/s, and the
   * screen-space residue after a scroller absorbs `applied` layout px is
   * d + s·applied (pure fns screenToLayoutDelta/scrollResidue). Feed the
   * innermost scrollable under the pointer first (the canvas's ScrollArea —
   * the document's scroll range is what makes a long zoomed doc reachable),
   * then outward; only the residue pans the zoom window. touch-action is
   * `none` while zoomed, so the browser will not do any of this itself.
   */
  const panWithChain = useCallback((target: Element | null, dx: number, dy: number) => {
    const s = ctrlRef.current!.zoom.scale;
    let rx = dx;
    let ry = dy;
    const surface = surfaceRef.current;
    let el: Element | null = target;
    while (el && el !== surface && (rx !== 0 || ry !== 0)) {
      if (el instanceof HTMLElement) {
        if (ry !== 0 && el.scrollHeight > el.clientHeight + 1) {
          const before = el.scrollTop;
          el.scrollTop = Math.max(0, Math.min(el.scrollHeight - el.clientHeight, before + screenToLayoutDelta(ry, s)));
          ry = scrollResidue(ry, el.scrollTop - before, s);
        }
        if (rx !== 0 && el.scrollWidth > el.clientWidth + 1) {
          const before = el.scrollLeft;
          el.scrollLeft = Math.max(0, Math.min(el.scrollWidth - el.clientWidth, before + screenToLayoutDelta(rx, s)));
          rx = scrollResidue(rx, el.scrollLeft - before, s);
        }
      }
      el = el.parentElement;
    }
    if (rx !== 0 || ry !== 0) applyZoom(ctrlRef.current!.panBy(rx, ry));
  }, [applyZoom]);

  // ── Zoom surface pointer wiring ───────────────────────────────────────────
  const onSurfacePointerDown = (e: ReactPointerEvent) => {
    measure();
    panLastRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const p = localPoint(e);
    applyZoom(ctrlRef.current!.pointerDown(e.pointerId, p.x, p.y, e.timeStamp));
  };
  const onSurfacePointerMove = (e: ReactPointerEvent) => {
    const last = panLastRef.current.get(e.pointerId);
    panLastRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    // Single finger while ZOOMED: the scroll chain (inner scrollers first,
    // residue to the zoom window). At 1x native scrolling owns drags
    // (touch-action: pan-x pan-y) and a 2-pointer move is the controller's
    // pinch math.
    if (last && ctrlRef.current!.zoom.scale > 1 && ctrlRef.current!.activePointers === 1) {
      panWithChain(e.target as Element | null, e.clientX - last.x, e.clientY - last.y);
      return;
    }
    const p = localPoint(e);
    applyZoom(ctrlRef.current!.pointerMove(e.pointerId, p.x, p.y));
  };
  const onSurfacePointerUp = (e: ReactPointerEvent) => {
    panLastRef.current.delete(e.pointerId);
    const p = localPoint(e);
    applyZoom(ctrlRef.current!.pointerUp(e.pointerId, p.x, p.y, e.timeStamp));
  };
  const onSurfacePointerCancel = (e: ReactPointerEvent) => {
    panLastRef.current.delete(e.pointerId);
    ctrlRef.current!.pointerCancel(e.pointerId);
  };

  // ── Handle drag wiring ────────────────────────────────────────────────────
  const onHandlePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.currentTarget.setPointerCapture?.(e.pointerId);
    draggingRef.current = true;
    dragStartYRef.current = e.clientY;
    dragBaseHeightRef.current = sheetRef.current?.offsetHeight ?? 0;
    dragSamplesRef.current = [{ y: e.clientY, t: e.timeStamp }];
    setDragY(0);
  };
  const onHandlePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    dragSamplesRef.current.push({ y: e.clientY, t: e.timeStamp });
    if (dragSamplesRef.current.length > 8) dragSamplesRef.current.shift();
    setDragY(e.clientY - dragStartYRef.current);
  };
  const endHandleDrag = () => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    const sheetHeightPx = dragBaseHeightRef.current || sheetRef.current?.offsetHeight || 0;
    const velocity = recentVelocityPxPerSec(dragSamplesRef.current);
    const dragFraction = sheetHeightPx > 0 ? dragY / sheetHeightPx : 0;
    const target = sheetSnapAfterDrag(snap, dragFraction, velocity, sheetHeightPx);
    setDragY(0);
    if (target === 'dismiss') onDismiss();
    else setSnap(target);
  };

  // Dismissed ≠ unmounted (review D2, round 3): the canvas subtree stays
  // MOUNTED-but-hidden so an unsaved edit draft (CanvasEditor keeps
  // editContent / title in local state) survives dismissal — the same
  // guarantee the desktop panel gives by swapping lists with display:none.
  // The reopen pill (FilesPane) shows while this hidden state is up.
  if (!open) return <div className="hidden" aria-hidden="true">{children}</div>;

  const fraction = sheetHeightFraction(snap, landscapeShort);
  const dragging = draggingRef.current;
  // Live drag: pulled DOWN → translate down; pushed UP → the sheet's height
  // GROWS by the push (a real preview of the taller snap, no gap under it).
  const height = `calc(var(--app-height, 100dvh) * ${fraction}${dragY < 0 ? ` + ${-dragY}px` : ''})`;
  const transform = dragY > 0 ? `translateY(${dragY}px)` : undefined;

  return (
    /* md:hidden only when NOT landscape-short: a landscape phone is md+ wide
       but takes the sheet (the ticket's landscape clause); its wrapper must
       not hide it at md+. Portrait-narrow keeps md:hidden as the CSS twin of
       the JS viewport gate. */
    <div className={landscapeShort ? undefined : 'md:hidden'}>
      {/* Backdrop — tap to dismiss (same visual-viewport pinning as every
          other drawer: --app-height/--app-top from the layout hook). */}
      <div
        className="fixed inset-0 bg-black/40 z-(--z-overlay-backdrop)"
        style={{ height: 'var(--app-height, 100dvh)', top: 'var(--app-top, 0px)' }}
        onClick={onDismiss}
        aria-hidden="true"
        data-testid="canvas-sheet-backdrop"
      />
      <div
        ref={sheetRef}
        role="dialog"
        aria-label="Canvas viewer"
        data-canvas-sheet={snap}
        data-testid="canvas-sheet"
        className="fixed inset-x-0 bottom-0 z-(--z-overlay) flex max-w-full flex-col rounded-t-2xl border-t border-line bg-background shadow-2xl animate-in slide-in-from-bottom-3"
        style={{
          height,
          transform,
          transition: dragging ? 'none' : 'height 240ms cubic-bezier(0.2, 0.8, 0.2, 1), transform 240ms cubic-bezier(0.2, 0.8, 0.2, 1)',
        }}
      >
        {/* Drag handle — the sheet's resize affordance. touch-none: the drag
            owns these touches outright; the content surface below keeps
            pan-x pan-y at 1x so the canvas's own scroller stays native. */}
        <div className="flex shrink-0 touch-none select-none justify-center pt-2.5 pb-1">
          <div
            role="button"
            tabIndex={0}
            aria-label="Resize canvas sheet"
            data-testid="canvas-sheet-handle"
            className="h-1.5 w-10 cursor-grab rounded-full bg-muted-foreground/30"
            onPointerDown={onHandlePointerDown}
            onPointerMove={onHandlePointerMove}
            onPointerUp={endHandleDrag}
            onPointerCancel={endHandleDrag}
            onKeyDown={(e) => {
              // Keyboard snap stepping: up climbs, down descends and at peek dismisses.
              if (e.key === 'ArrowUp') setSnap(s => (s === 'peek' ? 'half' : 'full'));
              else if (e.key === 'ArrowDown') {
                if (snap === 'peek') onDismiss();
                else setSnap(s => (s === 'full' ? 'half' : 'peek'));
              }
            }}
          />
        </div>

        {/* Sheet controls: zoom (buttons work where gestures cannot — the
            sandboxed HTML iframe never forwards touches) + dismiss. */}
        <div className="flex shrink-0 items-center gap-0.5 px-2.5 pb-1.5">
          {zoom.scale > 1 && (
            <button
              type="button"
              onClick={() => applyZoom(ctrlRef.current!.reset())}
              className="rounded-full bg-hover px-2 py-0.5 text-[11px] font-medium text-ink-2 tabular-nums"
              aria-label={`Zoom ${Math.round(zoom.scale * 100)} percent, tap to reset`}
              data-testid="canvas-sheet-zoom-level"
            >
              {Math.round(zoom.scale * 100)}%
            </button>
          )}
          <div className="ml-auto flex items-center gap-0.5">
            <button
              type="button"
              className={SHEET_CONTROL_BTN}
              onClick={() => applyZoom(ctrlRef.current!.step(1 / CANVAS_ZOOM_STEP))}
              aria-label="Zoom out"
              data-testid="canvas-sheet-zoom-out"
            >
              <Minus className="size-4" strokeWidth={1.75} />
            </button>
            <button
              type="button"
              className={SHEET_CONTROL_BTN}
              onClick={() => applyZoom(ctrlRef.current!.step(CANVAS_ZOOM_STEP))}
              aria-label="Zoom in"
              data-testid="canvas-sheet-zoom-in"
            >
              <Plus className="size-4" strokeWidth={1.75} />
            </button>
            {zoom.scale > 1 && (
              <button
                type="button"
                className={SHEET_CONTROL_BTN}
                onClick={() => applyZoom(ctrlRef.current!.reset())}
                aria-label="Reset zoom"
                data-testid="canvas-sheet-zoom-reset"
              >
                <RotateCcw className="size-4" strokeWidth={1.75} />
              </button>
            )}
            <button
              type="button"
              className={SHEET_CONTROL_BTN}
              onClick={onDismiss}
              aria-label="Close canvas sheet"
              data-testid="canvas-sheet-close"
            >
              <ChevronDown className="size-4" strokeWidth={1.75} />
            </button>
          </div>
        </div>

        {/* The zoom surface. overflow-hidden always (the canvas panel scrolls
            itself); touch-action pan-x pan-y at 1x hands drags to the canvas's
            own scrollers, none while zoomed so the scroll chain is ours. The
            zoomable is h-full — CanvasPanel is built for a definite-height
            column (its ScrollArea owns the document scroll range), so the
            sheet gives it one. */}
        <div
          ref={surfaceRef}
          data-zoom-surface
          /* data-zoomed (review N1): while zoomed, EVERY descendant must be
             touch-action:none — the pointer-events spec consults touch-action
             only up to the nearest scroll container between the hit-tested
             element and it, so the surface's own `none` never reaches touches
             that land on the canvas's ScrollArea viewport. The globals.css
             rule [data-zoom-surface][data-zoomed] * enforces it. */
          data-zoomed={zoom.scale > 1 ? 'true' : undefined}
          className="relative min-h-0 flex-1 overflow-hidden"
          style={{ touchAction: zoom.scale > 1 ? 'none' : 'pan-x pan-y' }}
          onPointerDown={onSurfacePointerDown}
          onPointerMove={onSurfacePointerMove}
          onPointerUp={onSurfacePointerUp}
          onPointerCancel={onSurfacePointerCancel}
        >
          <div
            ref={zoomableRef}
            data-zoom-content
            className="h-full w-full"
            style={{
              transform: zoom.scale > 1 ? `translate(${zoom.tx}px, ${zoom.ty}px) scale(${zoom.scale})` : undefined,
              transformOrigin: '0 0',
              willChange: zoom.scale > 1 ? 'transform' : undefined,
            }}
          >
            {children}
          </div>
        </div>

        {/* Home-indicator safe area (iOS). */}
        <div className="shrink-0" style={{ height: 'env(safe-area-inset-bottom, 0px)' }} />
      </div>
    </div>
  );
}

export default CanvasSheet;

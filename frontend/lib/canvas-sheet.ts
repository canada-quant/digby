/**
 * Ticket c4ea78dc — the mobile canvas bottom sheet: PURE snap/zoom geometry
 * and the pointer-gesture controller. No React and no DOM: every rule here is
 * unit-testable in the node environment, and
 * app/crossmodel/components/CanvasSheet.tsx is a thin wiring layer over this.
 *
 * WHY A SHEET. Below md the workspace aside is a right-side slide-over drawer
 * (w-[85vw] max-w-sm): a portrait page-shaped artifact — comic page, deck
 * slide, print-spec document, diagram — renders in ~320px and is unreadable,
 * with no zoom affordance at all. The sheet gives the OPEN canvas the full
 * device width, three snap points (peek / half / near-full), pinch + double-tap
 * zoom, and a swipe-down dismiss; the files LIST keeps the aside (it is the
 * navigation surface behind the sheet's backdrop). md+ never renders any of
 * this (CanvasSheet is md:hidden AND gated by useNarrowViewport) — the
 * desktop panel is untouched.
 *
 * GESTURE OWNERSHIP (why the split at scale 1):
 *  - At 1x the surface is `touch-action: pan-x pan-y`: the canvas's own
 *    scrollers own single-finger drags in BOTH axes (native momentum,
 *    ScrollArea, everything as today).
 *  - Two-finger pinches are OURS at every scale: the component installs a
 *    non-passive touchstart/touchmove guard that blocks the browser from
 *    stealing multi-touch while 2+ touches are down (React attaches synthetic
 *    touch listeners passively — preventDefault needs a manual listener).
 *  - While zoomed (>1x) the surface AND every descendant flip to
 *    `touch-action: none` (the globals.css [data-zoomed] rule — the spec
 *    consults touch-action only up to the nearest scroll container, so the
 *    surface alone cannot reach a finger on the ScrollArea viewport) and a
 *    single finger pans through the component's manual scroll chain.
 */

/** Sheet snap points as a FRACTION of --app-height (the visual viewport). */
export const CANVAS_SHEET_SNAPS = { peek: 0.15, half: 0.55, full: 0.92 } as const;
export type CanvasSnapId = keyof typeof CANVAS_SHEET_SNAPS;
export const CANVAS_SHEET_SNAP_IDS = ['peek', 'half', 'full'] as const;

/** Below-md media query (Tailwind md = 48rem = 768px) — mirrors `md:hidden`. */
export const CANVAS_SHEET_MEDIA = '(max-width: 767.98px)';

/** The full sheet-viewport gate (review D3, round 3): narrow portrait OR any
 *  landscape phone / short viewport (a 844×390 landscape phone is md+ wide —
 *  the ticket's landscape clause says it gets the full-screen sheet, not the
 *  side panel). useNarrowViewport listens to THIS query; the globals.css
 *  containment rule mirrors it. */
export const CANVAS_SHEET_VIEWPORT_MEDIA =
  '(max-width: 767.98px), (orientation: landscape) and (max-height: 480px)';

/** Landscape phone / small tablet (short side): the sheet goes FULL screen
 *  instead of a side panel (the ticket's landscape rule). */
export const CANVAS_SHEET_LANDSCAPE_MEDIA = '(orientation: landscape) and (max-height: 480px)';

/** Zoom clamps and affordances. */
export const CANVAS_ZOOM_MAX = 6;
export const CANVAS_ZOOM_DOUBLE_TAP = 2.5;
export const CANVAS_ZOOM_STEP = 1.25;

export interface ZoomState { scale: number; tx: number; ty: number }
export const ZOOM_RESET: ZoomState = { scale: 1, tx: 0, ty: 0 };

/** A size in CSS pixels. */
export interface Box { w: number; h: number }

/** Sheet height fraction for a snap; landscape short-viewport full = 100%. */
export function sheetHeightFraction(snap: CanvasSnapId, landscapeShort: boolean): number {
  if (snap === 'full' && landscapeShort) return 1;
  return CANVAS_SHEET_SNAPS[snap];
}

/** Default snap when the sheet opens: reading height in portrait, full in landscape. */
export function initialCanvasSnap(landscapeShort: boolean): CanvasSnapId {
  return landscapeShort ? 'full' : 'half';
}

/**
 * Which snap (or dismiss) a released handle-drag lands on.
 *  - `dragFraction`: downward drag distance ÷ current sheet height (negative
 *    when the sheet was pushed up). The sheet's live height fraction is
 *    `CANVAS_SHEET_SNAPS[start] - dragFraction`.
 *  - `velocityDownPxPerSec`: signed downward velocity at release (positive =
 *    moving down); `sheetHeightPx` is the sheet's rendered height.
 *
 * Rules (deliberately simple and deterministic):
 *  - A downward FLING (≥ 0.9 sheet-heights per second) drops exactly one snap;
 *    a fling at peek dismisses the sheet.
 *  - Otherwise the NEAREST snap wins.
 *  - Released below 55% of the peek height → dismiss (the sheet is visually
 *    gone already; the reopen pill takes over).
 */
export function sheetSnapAfterDrag(
  start: CanvasSnapId,
  dragFraction: number,
  velocityDownPxPerSec: number,
  sheetHeightPx: number,
): CanvasSnapId | 'dismiss' {
  const current = CANVAS_SHEET_SNAPS[start] - dragFraction;
  const fling =
    sheetHeightPx > 0 && velocityDownPxPerSec >= 0.9 * sheetHeightPx;
  if (fling) {
    if (start === 'peek') return 'dismiss';
    const idx = CANVAS_SHEET_SNAP_IDS.indexOf(start);
    return CANVAS_SHEET_SNAP_IDS[Math.max(0, idx - 1)];
  }
  let nearest: CanvasSnapId = 'peek';
  for (const id of CANVAS_SHEET_SNAP_IDS) {
    if (Math.abs(CANVAS_SHEET_SNAPS[id] - current) < Math.abs(CANVAS_SHEET_SNAPS[nearest] - current)) {
      nearest = id;
    }
  }
  if (nearest === 'peek' && current < CANVAS_SHEET_SNAPS.peek * 0.55) return 'dismiss';
  return nearest;
}

// ─── Sheet open/dismissed state machine (the browser-sheet shape) ────────────

export interface CanvasSheetState { open: boolean; dismissed: boolean }
export const CLOSED_CANVAS_SHEET: CanvasSheetState = { open: false, dismissed: false };
export type CanvasSheetEvent = 'doc-open' | 'dismiss' | 'open' | 'doc-close';

/**
 * `doc-open`: a document opened or SWITCHED — always (re)opens the sheet.
 * `dismiss`: sheet swiped/toggled away — sticks (the reopen pill shows) until
 * a different document opens.
 * `open`: the reopen pill.
 * `doc-close`: the document itself closed — sheet fully closed.
 */
export function nextCanvasSheetState(s: CanvasSheetState, ev: CanvasSheetEvent): CanvasSheetState {
  switch (ev) {
    case 'doc-open': return { open: true, dismissed: false };
    case 'dismiss': return { open: false, dismissed: true };
    case 'open': return { open: true, dismissed: false };
    case 'doc-close': return CLOSED_CANVAS_SHEET;
  }
}

/** Where does an open document render? Narrow viewport → the bottom sheet;
 *  wide viewport (and SSR, which renders the desktop markup) → in-pane. */
export type CanvasDocLayout = 'in-pane' | 'sheet';
export function canvasDocLayout(narrow: boolean, docOpen: boolean): CanvasDocLayout {
  return narrow && docOpen ? 'sheet' : 'in-pane';
}

// ─── Zoom geometry (pure) ─────────────────────────────────────────────────────

/**
 * Clamp a zoom state so the scaled content always covers the viewport when it
 * is larger than it (no dead space), and pins top-left otherwise. Scale 1 is
 * always the identity (translate forced to 0) so an unzoomed sheet renders
 * exactly like the panel content does today.
 */
export function clampZoom(z: ZoomState, content: Box, viewport: Box): ZoomState {
  const scale = Math.min(CANVAS_ZOOM_MAX, Math.max(1, z.scale));
  if (scale <= 1) return ZOOM_RESET;
  const maxX = Math.min(0, viewport.w - content.w * scale);
  const maxY = Math.min(0, viewport.h - content.h * scale);
  return {
    scale,
    tx: Math.max(maxX, Math.min(0, z.tx)),
    ty: Math.max(maxY, Math.min(0, z.ty)),
  };
}

/**
 * Zoom by `factor`, keeping the content point under `point` (surface coords)
 * fixed on screen: screen = t + s·local ⇒ local = (point − t)/s, and the new
 * translate keeps that local point at `point` for the new scale.
 */
export function zoomAtPoint(
  z: ZoomState,
  factor: number,
  point: { x: number; y: number },
  content: Box,
  viewport: Box,
): ZoomState {
  const scale = z.scale * factor;
  const next: ZoomState = {
    scale,
    tx: point.x - scale * ((point.x - z.tx) / z.scale),
    ty: point.y - scale * ((point.y - z.ty) / z.scale),
  };
  return clampZoom(next, content, viewport);
}

/** One-finger pan while zoomed. At scale 1 this is a no-op — the native
 *  scroller owns single-finger drags there (see the header note). */
export function panZoom(z: ZoomState, dx: number, dy: number, content: Box, viewport: Box): ZoomState {
  if (z.scale <= 1) return z;
  return clampZoom({ ...z, tx: z.tx + dx, ty: z.ty + dy }, content, viewport);
}

// ─── Direct-manipulation scroll math (review D1, round 3) ─────────────────────

/**
 * Screen-space finger delta → the UNSCALED layout delta that keeps the
 * content point under the finger following the finger 1:1. scrollTop/Left
 * live in layout space under `translate() scale(s)`, where one layout pixel
 * moves s screen pixels and scrolling Δ shows as −s·Δ on screen — so the
 * layout delta for a screen delta is its NEGATIVE divided by the scale.
 * (The first cut fed the screen delta straight into scrollTop: content moved
 * the WRONG way at s× speed. s ≤ 1 → 0: at 1x the native scroller owns it.)
 */
export function screenToLayoutDelta(screenDelta: number, scale: number): number {
  if (scale <= 1) return 0;
  return -screenDelta / scale;
}

/**
 * The SCREEN-space residue after a scroller absorbed `applied` layout pixels:
 * the finger asked for `screenDelta`; the absorbed part satisfied
 * −s·applied of it on screen; what is left (screen px) goes to the next
 * scroller in the chain and finally to the zoom-window pan.
 */
export function scrollResidue(screenDelta: number, applied: number, scale: number): number {
  return screenDelta + scale * applied;
}

/** Double-tap: 1x → CANVAS_ZOOM_DOUBLE_TAP anchored at the tap; zoomed → reset. */
export function doubleTapZoom(z: ZoomState, point: { x: number; y: number }, content: Box, viewport: Box): ZoomState {
  if (z.scale > 1) return ZOOM_RESET;
  return zoomAtPoint(z, CANVAS_ZOOM_DOUBLE_TAP, point, content, viewport);
}

// ─── Pointer-gesture controller ───────────────────────────────────────────────

interface PointerTrack {
  x: number;
  y: number;
  /** Position at pointerdown — tap detection compares against it. */
  downX: number;
  downY: number;
  downT: number;
  moved: number;
}

function dist(a: { x: number; y: number }, b: { x: number; y: number }): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function centroid(a: { x: number; y: number }, b: { x: number; y: number }): { x: number; y: number } {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

/**
 * CanvasZoomController — the pointer-gesture state machine over the pure
 * math above. The component feeds it pointer events (ids, surface-space
 * coords, timestamps); every method returns the NEXT ZoomState (already
 * clamped) or null when the gesture changed nothing, so the component only
 * ever does `if (z) setZoom(z)` — controller state and React state can never
 * drift apart.
 *
 * DIVISION OF LABOUR (review finding on the first cut): the controller owns
 * PINCH and DOUBLE-TAP (multi-pointer geometry it can see completely), plus
 * the button steps. Single-finger PANNING while zoomed is the component's:
 * it must first feed the canvas's own scrollers (a long document lives in the
 * ScrollArea's scroll range, which no transform can reach) and only hand the
 * residue to the zoom window via panBy() — that needs the DOM, so it lives in
 * the component. pointerMove with a single tracked pointer therefore returns
 * null: the component routes it.
 *
 * The component must call setSizes() with fresh measurements (the content's
 * unscaled layout size and the surface size) before/around gestures so
 * clamping has real numbers; tests do the same explicitly.
 */
export class CanvasZoomController {
  private zoomState: ZoomState = ZOOM_RESET;
  private pointers = new Map<number, PointerTrack>();
  private pinchBase: { dist: number; zoom: ZoomState } | null = null;
  private lastTap: { x: number; y: number; t: number } | null = null;
  private content: Box = { w: 0, h: 0 };
  private viewport: Box = { w: 0, h: 0 };

  get zoom(): ZoomState { return this.zoomState; }
  /** Touches/pointers currently tracked — the component's non-passive guard
   *  needs this to decide when to block native scrolling. */
  get activePointers(): number { return this.pointers.size; }

  setSizes(content: Box, viewport: Box): void {
    this.content = content;
    this.viewport = viewport;
  }

  private clamp(z: ZoomState): ZoomState {
    return clampZoom(z, this.content, this.viewport);
  }

  pointerDown(id: number, x: number, y: number, t: number): ZoomState | null {
    this.pointers.set(id, { x, y, downX: x, downY: y, downT: t, moved: 0 });
    if (this.pointers.size === 2) {
      const [a, b] = [...this.pointers.values()];
      this.pinchBase = { dist: dist(a, b), zoom: this.zoomState };
    }
    return null; // a down by itself never moves the transform
  }

  pointerMove(id: number, x: number, y: number): ZoomState | null {
    const p = this.pointers.get(id);
    if (!p) return null;
    p.moved = Math.max(p.moved, dist({ x, y }, { x: p.downX, y: p.downY }));
    p.x = x;
    p.y = y;

    if (this.pointers.size >= 2 && this.pinchBase) {
      const [a, b] = [...this.pointers.values()];
      const d = dist(a, b);
      if (this.pinchBase.dist > 0 && d > 0) {
        const factor = d / this.pinchBase.dist;
        this.zoomState = this.clamp(
          zoomAtPoint(this.pinchBase.zoom, factor, centroid(a, b), this.content, this.viewport),
        );
        return this.zoomState;
      }
      return null;
    }

    // Single pointer: the component routes it (scroll chain first, residue
    // via panBy) — see the class doc.
    return null;
  }

  pointerUp(id: number, x: number, y: number, t: number): ZoomState | null {
    const p = this.pointers.get(id);
    const wasMulti = this.pointers.size >= 2;
    this.pointers.delete(id);
    this.pinchBase = null;

    // Single quick tap that did not travel → double-tap bookkeeping.
    if (!wasMulti && p && t - p.downT <= 300 && p.moved <= 10) {
      if (
        this.lastTap &&
        t - this.lastTap.t <= 350 &&
        dist({ x, y }, this.lastTap) <= 40
      ) {
        this.lastTap = null;
        this.zoomState = this.clamp(
          doubleTapZoom(this.zoomState, { x, y }, this.content, this.viewport),
        );
        return this.zoomState;
      }
      this.lastTap = { x, y, t };
    }
    return null;
  }

  /** A pointer vanished without a clean up (browser stole the gesture, or it
   *  landed outside the surface — the component's window-level cleaner). */
  pointerCancel(id: number): void {
    this.pointers.delete(id);
    this.pinchBase = null;
  }

  /** Button zoom (the + / − affordances): anchored at the surface centre,
   *  works for every canvas type — including the sandboxed HTML preview
   *  whose iframe never forwards touch events to this surface. */
  step(factor: number): ZoomState {
    const point = { x: this.viewport.w / 2, y: this.viewport.h / 2 };
    this.zoomState = this.clamp(zoomAtPoint(this.zoomState, factor, point, this.content, this.viewport));
    return this.zoomState;
  }

  /** Pan the zoom window by a delta (the residue after the component fed the
   *  inner scrollers). No-op at 1x — clamped by the same cover rule. */
  panBy(dx: number, dy: number): ZoomState {
    this.zoomState = panZoom(this.zoomState, dx, dy, this.content, this.viewport);
    return this.zoomState;
  }

  reset(): ZoomState {
    this.zoomState = ZOOM_RESET;
    this.pinchBase = null;
    return this.zoomState;
  }
}

/**
 * Downward velocity (px/s, positive = moving DOWN the screen) from a drag's
 * recent samples `{y, t}` (t in ms). Uses the last sample and the newest
 * sample at least 8ms older, so one noisy 1ms delta cannot fabricate a fling;
 * no usable pair → 0.
 */
export function recentVelocityPxPerSec(samples: ReadonlyArray<{ y: number; t: number }>): number {
  if (samples.length < 2) return 0;
  const last = samples[samples.length - 1]!;
  for (let i = samples.length - 2; i >= 0; i--) {
    const s = samples[i]!;
    const dt = last.t - s.t;
    if (dt >= 8) {
      const dy = last.y - s.y;
      return (dy / dt) * 1000;
    }
  }
  return 0;
}

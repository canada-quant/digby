/**
 * Ticket c4ea78dc — the mobile canvas bottom sheet: PURE logic coverage.
 *
 * Every rule the sheet relies on lives in lib/canvas-sheet.ts (the component
 * is thin wiring); these tests pin the snap geometry, the drag/dismiss state
 * machine, and the zoom gesture controller (driven with synthetic pointer
 * sequences — the same "drive the real shipped logic, no DOM" idiom as the
 * 6d26bb48 canvas-preview tests).
 */
import { describe, it, expect } from 'vitest';
import {
  CANVAS_SHEET_SNAPS,
  CANVAS_SHEET_VIEWPORT_MEDIA,
  CANVAS_ZOOM_DOUBLE_TAP,
  CANVAS_ZOOM_MAX,
  CanvasZoomController,
  CLOSED_CANVAS_SHEET,
  ZOOM_RESET,
  canvasDocLayout,
  clampZoom,
  doubleTapZoom,
  initialCanvasSnap,
  nextCanvasSheetState,
  panZoom,
  recentVelocityPxPerSec,
  screenToLayoutDelta,
  scrollResidue,
  sheetHeightFraction,
  sheetSnapAfterDrag,
  zoomAtPoint,
  type Box,
} from '@/lib/canvas-sheet';

// A phone-ish sheet: content 390x800, viewport 390x520.
const CONTENT: Box = { w: 390, h: 800 };
const VIEWPORT: Box = { w: 390, h: 520 };

describe('canvas sheet snap geometry', () => {
  it('has the three ticket snap points ordered peek < half < full', () => {
    expect(CANVAS_SHEET_SNAPS.peek).toBeCloseTo(0.15);
    expect(CANVAS_SHEET_SNAPS.half).toBeCloseTo(0.55);
    expect(CANVAS_SHEET_SNAPS.full).toBeCloseTo(0.92);
    expect(CANVAS_SHEET_SNAPS.peek).toBeLessThan(CANVAS_SHEET_SNAPS.half);
    expect(CANVAS_SHEET_SNAPS.half).toBeLessThan(CANVAS_SHEET_SNAPS.full);
  });

  it('full snap covers the whole short landscape viewport, portrait keeps 92%', () => {
    expect(sheetHeightFraction('full', false)).toBeCloseTo(0.92);
    expect(sheetHeightFraction('full', true)).toBe(1);
    expect(sheetHeightFraction('half', true)).toBeCloseTo(0.55);
  });

  it('opens at half in portrait and full in landscape (the landscape rule)', () => {
    expect(initialCanvasSnap(false)).toBe('half');
    expect(initialCanvasSnap(true)).toBe('full');
  });
});

describe('sheetSnapAfterDrag', () => {
  const H = 520;

  it('a small drag lands on the nearest snap', () => {
    // half (0.55) dragged down 6% of height → 0.49, still nearest to half.
    expect(sheetSnapAfterDrag('half', 0.06, 0, H)).toBe('half');
  });

  it('a large slow drag drops to the next snap down', () => {
    // half dragged down 40% of height → 0.15 = peek exactly.
    expect(sheetSnapAfterDrag('half', 0.4, 0, H)).toBe('peek');
  });

  it('a large slow drag UP climbs to full', () => {
    // half dragged up 40% of height → 0.95, nearest full.
    expect(sheetSnapAfterDrag('half', -0.4, 0, H)).toBe('full');
  });

  it('a downward fling drops exactly one snap', () => {
    // 0.9*520 = 468 px/s downward.
    expect(sheetSnapAfterDrag('full', 0.05, 500, H)).toBe('half');
    expect(sheetSnapAfterDrag('half', 0.05, 500, H)).toBe('peek');
  });

  it('a downward fling at peek dismisses', () => {
    expect(sheetSnapAfterDrag('peek', 0.05, 500, H)).toBe('dismiss');
  });

  it('an upward velocity is not a downward fling', () => {
    expect(sheetSnapAfterDrag('half', 0.05, -500, H)).toBe('half');
  });

  it('released collapsed below 55% of peek dismisses', () => {
    // peek (0.15) dragged down 10% of height → 0.05 < 0.15*0.55.
    expect(sheetSnapAfterDrag('peek', 0.1, 0, H)).toBe('dismiss');
  });

  it('a short drag at peek stays at peek', () => {
    // 0.15 - 0.02 = 0.13 ≥ 0.0825 → peek.
    expect(sheetSnapAfterDrag('peek', 0.02, 0, H)).toBe('peek');
  });
});

describe('nextCanvasSheetState', () => {
  it('opening a doc always (re)opens the sheet', () => {
    expect(nextCanvasSheetState(CLOSED_CANVAS_SHEET, 'doc-open')).toEqual({ open: true, dismissed: false });
    expect(nextCanvasSheetState({ open: false, dismissed: true }, 'doc-open')).toEqual({ open: true, dismissed: false });
  });

  it('dismissal sticks and the pill reopens', () => {
    const dismissed = nextCanvasSheetState({ open: true, dismissed: false }, 'dismiss');
    expect(dismissed).toEqual({ open: false, dismissed: true });
    expect(nextCanvasSheetState(dismissed, 'open')).toEqual({ open: true, dismissed: false });
  });

  it('closing the doc fully closes the sheet', () => {
    expect(nextCanvasSheetState({ open: true, dismissed: false }, 'doc-close')).toEqual(CLOSED_CANVAS_SHEET);
    expect(nextCanvasSheetState({ open: false, dismissed: true }, 'doc-close')).toEqual(CLOSED_CANVAS_SHEET);
  });
});

describe('canvasDocLayout', () => {
  it('narrow + open doc → the sheet; everything else stays in-pane', () => {
    expect(canvasDocLayout(true, true)).toBe('sheet');
    expect(canvasDocLayout(true, false)).toBe('in-pane');
    expect(canvasDocLayout(false, true)).toBe('in-pane');
    expect(canvasDocLayout(false, false)).toBe('in-pane');
  });
});

describe('zoom geometry', () => {
  it('clamps scale into [1, MAX] and forces identity at 1', () => {
    expect(clampZoom({ scale: 0.5, tx: -50, ty: -50 }, CONTENT, VIEWPORT)).toEqual(ZOOM_RESET);
    expect(clampZoom({ scale: CANVAS_ZOOM_MAX + 1, tx: 0, ty: 0 }, CONTENT, VIEWPORT).scale).toBe(CANVAS_ZOOM_MAX);
  });

  it('keeps the zoomed content covering the viewport (no dead space)', () => {
    // 2x on a 390-wide doc = 780 > 390 → tx clamped to [390-780, 0] = [-390, 0].
    const z = clampZoom({ scale: 2, tx: 500, ty: 500 }, CONTENT, VIEWPORT);
    expect(z.tx).toBe(0);
    expect(z.ty).toBe(0);
    const z2 = clampZoom({ scale: 2, tx: -2000, ty: -2000 }, CONTENT, VIEWPORT);
    expect(z2.tx).toBe(VIEWPORT.w - CONTENT.w * 2);
    expect(z2.ty).toBe(VIEWPORT.h - CONTENT.h * 2);
  });

  it('zoomAtPoint keeps the anchor point fixed on screen', () => {
    const point = { x: 100, y: 200 };
    const z = zoomAtPoint(ZOOM_RESET, 2, point, CONTENT, VIEWPORT);
    // screen x of the content point that sat at 100: tx + scale*(100 - 0).
    expect(z.tx + z.scale * 100).toBeCloseTo(100);
    expect(z.ty + z.scale * 200).toBeCloseTo(200);
    expect(z.scale).toBe(2);
  });

  it('doubleTapZoom toggles 1x → DOUBLE_TAP → reset', () => {
    const at = { x: 50, y: 50 };
    const zoomed = doubleTapZoom(ZOOM_RESET, at, CONTENT, VIEWPORT);
    expect(zoomed.scale).toBe(CANVAS_ZOOM_DOUBLE_TAP);
    expect(doubleTapZoom(zoomed, at, CONTENT, VIEWPORT)).toEqual(ZOOM_RESET);
  });

  it('panZoom is a no-op at 1x (native scroll owns single-finger drags)', () => {
    expect(panZoom(ZOOM_RESET, -100, -100, CONTENT, VIEWPORT)).toBe(ZOOM_RESET);
  });

  it('panZoom pans and clamps while zoomed', () => {
    const zoomed = doubleTapZoom(ZOOM_RESET, { x: 10, y: 10 }, CONTENT, VIEWPORT);
    const panned = panZoom(zoomed, 500, 0, CONTENT, VIEWPORT);
    expect(panned.tx).toBe(0); // clamped at the right edge
    expect(panned.scale).toBe(zoomed.scale);
  });
});

describe('CanvasZoomController', () => {
  function fresh() {
    const c = new CanvasZoomController();
    c.setSizes(CONTENT, VIEWPORT);
    return c;
  }

  it('double-tap zooms in at the tap point, then resets on the next double-tap', () => {
    const c = fresh();
    // Tap 1: down (t=0) up (t=80) at (50,50).
    expect(c.pointerDown(1, 50, 50, 0)).toBeNull();
    expect(c.pointerUp(1, 50, 50, 80)).toBeNull();
    // Tap 2: down (t=200) up (t=280) — inside the 350ms/40px double-tap window.
    c.pointerDown(1, 52, 48, 200);
    const z = c.pointerUp(1, 52, 48, 280);
    expect(z).not.toBeNull();
    expect(z!.scale).toBe(CANVAS_ZOOM_DOUBLE_TAP);

    // Double-tap again (two MORE quick taps) → reset.
    c.pointerDown(1, 52, 48, 500);
    expect(c.pointerUp(1, 52, 48, 580)).toBeNull(); // first tap of the pair just arms
    c.pointerDown(1, 52, 48, 700);
    const z2 = c.pointerUp(1, 52, 48, 780);
    expect(z2).toEqual(ZOOM_RESET);
  });

  it('two slow taps that are NOT a double-tap (too far apart in time) do not zoom', () => {
    const c = fresh();
    c.pointerDown(1, 50, 50, 0);
    expect(c.pointerUp(1, 50, 50, 80)).toBeNull();
    c.pointerDown(1, 50, 50, 1000);
    expect(c.pointerUp(1, 50, 50, 1080)).toBeNull();
    expect(c.zoom).toEqual(ZOOM_RESET);
  });

  it('a dragging tap is not a tap', () => {
    const c = fresh();
    c.pointerDown(1, 50, 50, 0);
    c.pointerMove(1, 200, 300); // moved way past the 10px tap slop
    expect(c.pointerUp(1, 200, 300, 80)).toBeNull();
    expect(c.zoom).toEqual(ZOOM_RESET);
  });

  it('pinch: spreading two fingers from 100px to 200px doubles the scale', () => {
    const c = fresh();
    c.pointerDown(1, 100, 300, 0);
    c.pointerDown(2, 200, 300, 10); // 100px apart
    const z = c.pointerMove(2, 300, 300); // 200px apart → factor 2
    expect(z).not.toBeNull();
    expect(z!.scale).toBeCloseTo(2, 5);
    expect(c.zoom.scale).toBeCloseTo(2, 5);
  });

  it('pinch never clamps below 1x', () => {
    const c = fresh();
    c.pointerDown(1, 100, 300, 0);
    c.pointerDown(2, 200, 300, 10);
    const z = c.pointerMove(2, 110, 300); // 200px → 10px: factor 0.05
    expect(z).not.toBeNull();
    expect(z!.scale).toBe(1);
    expect(z).toEqual(ZOOM_RESET);
  });

  it('single-finger moves are the COMPONENT\'s to route (scroll chain first, residue via panBy) — the controller returns null', () => {
    const c = fresh();
    // At 1x: null (native scrolling owns single-finger drags).
    c.pointerDown(1, 100, 100, 0);
    expect(c.pointerMove(1, 0, 200)).toBeNull();
    c.pointerUp(1, 0, 200, 80); // traveled → not a tap, lastTap stays unarmed
    // Clean double-tap to zoom in.
    c.pointerDown(1, 50, 50, 200);
    c.pointerUp(1, 50, 50, 280);
    c.pointerDown(1, 52, 48, 500);
    const zoomed = c.pointerUp(1, 52, 48, 580)!;
    expect(zoomed.scale).toBeGreaterThan(1);
    // While zoomed: also null from the controller — the component feeds the
    // canvas's own scrollers and hands only the residue to panBy().
    c.pointerDown(1, 100, 100, 700);
    expect(c.pointerMove(1, 70, 140)).toBeNull();
    // panBy is the zoom-window driver: pans and clamps.
    const panned = c.panBy(-30, 40);
    expect(panned.scale).toBe(zoomed.scale);
    expect(panned.ty).toBeLessThanOrEqual(0);
  });

  it('panBy is a no-op at 1x', () => {
    const c = fresh();
    expect(c.panBy(-100, -100)).toEqual(ZOOM_RESET);
  });

  it('a pinch that sheds one finger leaves the survivor to the component\'s pan path (moves → null, panBy continues)', () => {
    const c = fresh();
    c.pointerDown(1, 100, 300, 0);
    c.pointerDown(2, 200, 300, 10);
    c.pointerMove(2, 300, 300); // zoom to ~2x
    c.pointerUp(2, 300, 300, 60); // one finger lifts
    // The survivor's moves return null (component routes them); the zoomed
    // state is intact and panBy keeps driving the window from it.
    expect(c.pointerMove(1, 100, 320)).toBeNull();
    expect(c.zoom.scale).toBeCloseTo(2, 5);
    const z = c.panBy(0, -20);
    expect(z.scale).toBeCloseTo(2, 5);
    expect(z.ty).toBeLessThanOrEqual(0);
  });

  it('step() zooms around the surface centre and clamps at MAX', () => {
    const c = fresh();
    const z1 = c.step(1.25);
    expect(z1.scale).toBeCloseTo(1.25, 5);
    let z = z1;
    for (let i = 0; i < 20; i++) z = c.step(1.25)!;
    expect(z.scale).toBe(CANVAS_ZOOM_MAX);
    const zOut = c.step(1 / 1.25)!;
    expect(zOut.scale).toBeCloseTo(CANVAS_ZOOM_MAX / 1.25, 5);
  });

  it('reset() returns to identity', () => {
    const c = fresh();
    c.pointerDown(1, 50, 50, 0);
    c.pointerUp(1, 50, 50, 80);
    c.pointerDown(1, 52, 48, 200);
    expect(c.pointerUp(1, 52, 48, 280)!.scale).toBeGreaterThan(1);
    expect(c.reset()).toEqual(ZOOM_RESET);
  });

  it('pointerCancel clears the gesture without corrupting zoom', () => {
    const c = fresh();
    c.pointerDown(1, 100, 300, 0);
    c.pointerDown(2, 200, 300, 10);
    c.pointerMove(2, 300, 300);
    c.pointerCancel(2);
    // Surviving finger must not move anything (its gesture died with the pinch).
    expect(c.pointerMove(1, 90, 310)).toBeNull();
    expect(c.zoom.scale).toBeCloseTo(2, 5);
    // The zoom state itself survives a cancel cleanly.
    const z = c.panBy(0, -10);
    expect(z.scale).toBeCloseTo(2, 5);
  });
});

describe('recentVelocityPxPerSec', () => {
  it('derives downward velocity from the last usable sample pair', () => {
    const v = recentVelocityPxPerSec([
      { y: 100, t: 0 },
      { y: 100, t: 100 },
      { y: 150, t: 110 }, // last: +50px in 10ms = 5000px/s... computed vs t=100 (10ms back)
    ]);
    expect(v).toBeCloseTo(5000, 3);
  });

  it('ignores sample pairs closer than 8ms (no fabricated flings)', () => {
    expect(recentVelocityPxPerSec([{ y: 0, t: 0 }, { y: 500, t: 5 }])).toBe(0);
    expect(recentVelocityPxPerSec([{ y: 0, t: 0 }])).toBe(0);
    expect(recentVelocityPxPerSec([])).toBe(0);
  });

  it('negative velocity = upward drag', () => {
    const v = recentVelocityPxPerSec([{ y: 200, t: 0 }, { y: 100, t: 100 }]);
    expect(v).toBe(-1000);
  });
});

describe('direct-manipulation scroll math (review D1, round 3)', () => {
  it('maps a screen-space finger delta to the UNSCALED layout delta (−d/s)', () => {
    // s=2, finger +30px down → layout −15, so the content follows the finger
    // 1:1 — the round-3 probe: the first cut fed +30 straight into scrollTop
    // and the content moved −60 (wrong direction, 2× speed).
    expect(screenToLayoutDelta(30, 2)).toBe(-15);
    expect(screenToLayoutDelta(-40, 2)).toBe(20);
    // At 1x the native scroller owns single-finger drags.
    expect(screenToLayoutDelta(10, 1)).toBe(0);
    expect(screenToLayoutDelta(10, 0)).toBe(0);
  });

  it('residue = screen delta + s·applied (0 fully absorbed; full delta at a boundary)', () => {
    expect(scrollResidue(30, -15, 2)).toBe(0);   // fully absorbed
    expect(scrollResidue(30, 0, 2)).toBe(30);    // clamped at the scroll edge → all residue
    expect(scrollResidue(30, -5, 2)).toBe(20);   // partially absorbed
    expect(scrollResidue(-24, 8, 2)).toBe(-8);   // upward, partially absorbed
    expect(scrollResidue(30, -15, 1)).toBe(15);  // degenerate scale: identity residue
  });

  it('the sheet-viewport gate covers portrait-narrow AND landscape phones (review D3)', () => {
    // A 844×390 landscape phone is md+ wide — it must still get the sheet.
    expect(CANVAS_SHEET_VIEWPORT_MEDIA).toContain('max-width: 767.98px');
    expect(CANVAS_SHEET_VIEWPORT_MEDIA).toContain('(orientation: landscape) and (max-height: 480px)');
  });
});

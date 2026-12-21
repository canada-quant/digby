/**
 * Pins for lib/transcript-pin.ts — the owner's 2026-09-18 recording: a slow
 * scroll-up during a streaming response must unpin on the FIRST upward move,
 * not only once it clears the 80px near-bottom band.
 */

import { describe, expect, it } from 'vitest';
import { decideCappedTurnScroll, decideTranscriptPin, followTarget, initialTranscriptPinState, isScrollbarPointerDown, isTempTurnKey, isTurnAnchorReleased, markProgrammaticScroll, NEAR_BOTTOM_PX, parseCssTranslateY, PROGRAMMATIC_SCROLL_WINDOW_MS, readLayoutOffset, shouldHoldCappedTurnAnchor, turnAnchorIndex, turnStageSpacerHeight, TURN_ANCHOR_GAP_PX, TURN_ANCHOR_MAX_QUESTION_PX, UP_GESTURE_WINDOW_MS, unpinOnUserUpwardIntent, USER_DOWN_GESTURE_WINDOW_MS } from './transcript-pin';

const H = 5000; // scrollHeight
const C = 800;  // clientHeight
const BOTTOM = H - C; // scrollTop when glued to the bottom
const sample = (scrollTop: number, now = 1_000) => ({ scrollTop, scrollHeight: H, clientHeight: C, now });

describe('decideTranscriptPin — the recording (slow wheel-up mid-stream)', () => {
  it('a 30px upward move from the bottom unpins immediately (was: stayed pinned under the 80px band)', () => {
    const glued = { ...initialTranscriptPinState(), lastTop: BOTTOM };
    const d = decideTranscriptPin(glued, sample(BOTTOM - 30));
    expect(d.next.pinned).toBe(false);
    expect(d.showJump).toBe(true);
    expect(d.next.upGestureUntil).toBe(1_000 + UP_GESTURE_WINDOW_MS);
  });

  it('a trailing near-bottom event inside the gesture window does NOT re-pin (momentum / anchoring bump)', () => {
    const glued = { ...initialTranscriptPinState(), lastTop: BOTTOM };
    const a = decideTranscriptPin(glued, sample(BOTTOM - 30, 1_000)).next;
    // content grew, the browser bumped scrollTop DOWN a little; still < 80px away
    const b = decideTranscriptPin(a, sample(BOTTOM - 20, 1_200));
    expect(b.next.pinned).toBe(false);
    expect(b.showJump).toBe(true);
  });

  it('a near-bottom landing AFTER the gesture window re-pins (the "scrolled back down to about the end" tolerance)', () => {
    const away = { pinned: false, lastTop: BOTTOM - 300, upGestureUntil: 1_400 };
    const d = decideTranscriptPin(away, sample(BOTTOM - (NEAR_BOTTOM_PX - 1), 5_000));
    expect(d.next.pinned).toBe(true);
    expect(d.showJump).toBe(false);
  });

  it('landing exactly at the bottom always re-pins, even inside the gesture window', () => {
    const away = { pinned: false, lastTop: BOTTOM - 300, upGestureUntil: 9_999 };
    const d = decideTranscriptPin(away, sample(BOTTOM, 1_100));
    expect(d.next.pinned).toBe(true);
    expect(d.showJump).toBe(false);
  });
});

describe('decideTranscriptPin — never over-unpin', () => {
  it('a scroller CLAMP (content shrank while glued — scrollTop drops but the view is still at the bottom) keeps the pin', () => {
    // Before: glued at 4200. Content shrank 20px → browser clamps scrollTop to
    // 4180 and dist is 0. Looks like an upward move; is not the user.
    const glued = { ...initialTranscriptPinState(), lastTop: BOTTOM };
    const d = decideTranscriptPin(glued, { scrollTop: BOTTOM - 20, scrollHeight: H - 20, clientHeight: C, now: 1_000 });
    expect(d.next.pinned).toBe(true);
    expect(d.showJump).toBe(false);
  });

  it('a downward move far from the bottom (anchoring bump / programmatic) keeps whatever pin state it had (PR #100)', () => {
    const reading = { pinned: false, lastTop: 1000, upGestureUntil: 0 };
    const d = decideTranscriptPin(reading, sample(1040));
    expect(d.next.pinned).toBe(false);
    expect(d.showJump).toBe(true);
    const pinnedFar = { pinned: true, lastTop: 1000, upGestureUntil: 0 };
    expect(decideTranscriptPin(pinnedFar, sample(1040)).next.pinned).toBe(true);
  });

  it('fractional-scroll noise (< 1px "upward") is not a user move', () => {
    const glued = { ...initialTranscriptPinState(), lastTop: BOTTOM - 50 };
    const d = decideTranscriptPin(glued, sample(BOTTOM - 50.5, 1_000));
    expect(d.next.pinned).toBe(true);
  });

  it('tracks lastTop on every event', () => {
    const d = decideTranscriptPin(initialTranscriptPinState(), sample(123));
    expect(d.next.lastTop).toBe(123);
  });

  it('ignores macOS WKWebView / iOS Safari rubber-band overscroll bounce at the bottom', () => {
    const glued = { ...initialTranscriptPinState(), lastTop: BOTTOM };
    // Elastic bounce past bottom (4235) then rebounding toward 4200
    const b1 = decideTranscriptPin(glued, sample(BOTTOM + 35, 1_000));
    expect(b1.next.pinned).toBe(true);
    expect(b1.next.lastTop).toBe(BOTTOM);
    const b2 = decideTranscriptPin(b1.next, sample(BOTTOM + 12, 1_020));
    expect(b2.next.pinned).toBe(true);
    expect(b2.showJump).toBe(false);
    const b3 = decideTranscriptPin(b2.next, sample(BOTTOM, 1_040));
    expect(b3.next.pinned).toBe(true);
    expect(b3.showJump).toBe(false);
  });

  it('never shows Jump to latest when the transcript fits without scrolling', () => {
    const d = decideTranscriptPin(initialTranscriptPinState(false), { scrollTop: 0, scrollHeight: 500, clientHeight: 800, now: 1_000 });
    expect(d.next.pinned).toBe(true);
    expect(d.showJump).toBe(false);
  });

  it('does not falsely unpin or re-pin during viewport height resize (keyboard / split view)', () => {
    const reading = { pinned: false, lastTop: BOTTOM - 40, upGestureUntil: 0, lastClientHeight: 800 };
    // Keyboard shrinks clientHeight from 800 to 500; should keep pinned:false without jumping
    const shrunk = decideTranscriptPin(reading, { scrollTop: BOTTOM - 40, scrollHeight: H, clientHeight: 500, now: 5_000 });
    expect(shrunk.next.pinned).toBe(false);
    // Programmatic scrollTo inside window never unpins
    const prog = markProgrammaticScroll(initialTranscriptPinState(true), 2000, 1_000, { pinned: true, clientHeight: C });
    const settle = decideTranscriptPin(prog, sample(1950, 1_000 + PROGRAMMATIC_SCROLL_WINDOW_MS - 10));
    expect(settle.next.pinned).toBe(true);
  });
});

describe('turn anchor (2026-10-07 — stop at the start of the reply)', () => {
  it('anchors the last user row while its reply streams or has landed', () => {
    expect(turnAnchorIndex(['user', 'assistant', 'user'])).toBe(2);
    expect(turnAnchorIndex(['user', 'assistant', 'user', 'assistant'])).toBe(2);
  });
  it('a later standalone post (2+ assistant rows after the question) anchors itself', () => {
    expect(turnAnchorIndex(['user', 'assistant', 'assistant'])).toBe(2);
  });
  it('no user row ⇒ newest row; no rows ⇒ -1', () => {
    expect(turnAnchorIndex(['assistant', 'assistant'])).toBe(1);
    expect(turnAnchorIndex([])).toBe(-1);
  });
  it('follows to the bottom until the anchor would leave the top, then stops on it', () => {
    // short content: bottom is above the stop line → plain follow
    expect(followTarget({ scrollHeight: 1000, clientHeight: 800 }, { top: 600, height: 40 })).toEqual({ top: 200, capped: false });
    // long reply: stop 16px above the question
    expect(followTarget({ scrollHeight: 3000, clientHeight: 800 }, { top: 600, height: 40 })).toEqual({ top: 600 - TURN_ANCHOR_GAP_PX, capped: true });
  });
  it('a tall question keeps only its last 120px above the reply', () => {
    const r = followTarget({ scrollHeight: 5000, clientHeight: 800 }, { top: 600, height: 900 });
    expect(r).toEqual({ top: 600 + 900 - TURN_ANCHOR_MAX_QUESTION_PX - TURN_ANCHOR_GAP_PX, capped: true });
  });
  it('no anchor ⇒ bottom', () => {
    expect(followTarget({ scrollHeight: 3000, clientHeight: 800 }, null)).toEqual({ top: 2200, capped: false });
  });
});

describe('unpinOnUserUpwardIntent (break continuous programmatic scroll window during streaming)', () => {
  it('immediately clears programmaticUntil and unpins when user scrolls up mid-stream', () => {
    const pinnedStreaming = markProgrammaticScroll(initialTranscriptPinState(true), 4200, 1000, {
      pinned: true,
      clientHeight: 800,
    });
    // 40ms later (well inside PROGRAMMATIC_SCROLL_WINDOW_MS = 180ms), user wheels up.
    const r = unpinOnUserUpwardIntent(pinnedStreaming, {
      scrollTop: 4200,
      scrollHeight: 5000,
      clientHeight: 800,
      now: 1040,
    });
    expect(r.next.pinned).toBe(false);
    expect(r.next.programmaticUntil).toBe(0);
    expect(r.next.upGestureUntil).toBe(1040 + UP_GESTURE_WINDOW_MS);
    expect(r.showJump).toBe(true);

    // Subsequent scroll event 20ms later (moved up 35px) stays unpinned inside upGestureUntil.
    const after = decideTranscriptPin(r.next, {
      scrollTop: 4165,
      scrollHeight: 5000,
      clientHeight: 800,
      now: 1060,
    });
    expect(after.next.pinned).toBe(false);
    expect(after.showJump).toBe(true);
  });

  it('keeps short non-scrollable transcripts pinned without flashing Jump to latest', () => {
    const r = unpinOnUserUpwardIntent(initialTranscriptPinState(true), {
      scrollTop: 0,
      scrollHeight: 400,
      clientHeight: 800,
      now: 1000,
    });
    expect(r.next.pinned).toBe(true);
    expect(r.next.programmaticUntil).toBe(0);
    expect(r.showJump).toBe(false);
  });
});

describe('consolidated turn-anchor hardening (transform-free, gesture-gated, multi-turn & background)', () => {
  it('parseCssTranslateY parses 2D matrix, 3D matrix3d, none, and invalid values cleanly', () => {
    expect(parseCssTranslateY('none')).toBe(0);
    expect(parseCssTranslateY(null)).toBe(0);
    expect(parseCssTranslateY('matrix(1, 0, 0, 1, 0, 8)')).toBe(8);
    expect(parseCssTranslateY('matrix(1, 0, 0, 1, 0, -4.5)')).toBe(-4.5);
    expect(parseCssTranslateY('matrix3d(1,0,0,0, 0,1,0,0, 0,0,1,0, 0,12,0,1)')).toBe(12);
    expect(parseCssTranslateY('garbage')).toBe(0);
  });

  it('readLayoutOffset subtracts active CSS translateY (.dg-rise) so anchor.top never drops when animation ends', () => {
    const origGetComputedStyle = globalThis.window?.getComputedStyle;
    const scroller = {
      scrollTop: 2000,
      getBoundingClientRect: () => ({ top: 60 } as DOMRect),
    };
    const row = {
      offsetHeight: 44,
      getBoundingClientRect: () => ({ top: 868, height: 44 } as DOMRect), // 860 layout + 8px dg-rise translateY
    } as unknown as HTMLElement;
    const win = globalThis.window ?? ({} as any);
    const hadWindow = typeof globalThis.window !== 'undefined';
    if (!hadWindow) (globalThis as any).window = win;
    win.getComputedStyle = () => ({ transform: 'matrix(1, 0, 0, 1, 0, 8)' }) as CSSStyleDeclaration;
    try {
      const box = readLayoutOffset(scroller, row);
      expect(box).toEqual({ top: 2800, height: 44 }); // 868 - 8 - 60 + 2000 = 2800 (transform-free!)
    } finally {
      if (hadWindow) win.getComputedStyle = origGetComputedStyle;
      else delete (globalThis as any).window;
    }
  });

  it('decideCappedTurnScroll NEVER releases the turn anchor on non-user layout/animation drift near the bottom', () => {
    // Reproduces the live desktop bug: capTop = 2814, scrollTop = 2818 (4px past cap
    // because a header collapsed or animation settled), dist = 32px (< NEAR_BOTTOM_PX).
    const now = 5_000;
    const pinDecision = decideTranscriptPin(
      { pinned: true, lastTop: 2818, upGestureUntil: 0, lastClientHeight: 800, programmaticUntil: 0 },
      { scrollTop: 2818, scrollHeight: 3650, clientHeight: 800, now },
    );
    const out = decideCappedTurnScroll({
      pinDecision,
      scrollTop: 2818,
      scrollHeight: 3650,
      clientHeight: 800,
      capTop: 2814,
      now,
      programmaticUntil: 0,
      downGestureUntil: 0, // NO downward user gesture
    });
    expect(out.releaseAnchor).toBe(false);
    expect(out.pinned).toBe(true);
  });

  it('decideCappedTurnScroll releases the turn anchor ONLY on an explicit downward user gesture reaching the bottom', () => {
    const now = 5_000;
    const pinDecision = decideTranscriptPin(
      { pinned: true, lastTop: 2814, upGestureUntil: 0, lastClientHeight: 800, programmaticUntil: 0 },
      { scrollTop: 3200, scrollHeight: 4050, clientHeight: 800, now },
    );
    // Explicit user downward scroll reaching dist = 50px (< 80px) outside programmatic window
    const released = decideCappedTurnScroll({
      pinDecision,
      scrollTop: 3200,
      scrollHeight: 4050,
      clientHeight: 800,
      capTop: 2814,
      now,
      programmaticUntil: 0,
      downGestureUntil: now + USER_DOWN_GESTURE_WINDOW_MS,
    });
    expect(released).toEqual({ pinned: true, showJump: false, releaseAnchor: true });

    // Explicit user downward scroll stopping mid-reply (dist = 400px) parks reader there without yanking
    const midReadPin = decideTranscriptPin(
      { pinned: true, lastTop: 2814, upGestureUntil: 0, lastClientHeight: 800, programmaticUntil: 0 },
      { scrollTop: 2950, scrollHeight: 4150, clientHeight: 800, now },
    );
    const midRead = decideCappedTurnScroll({
      pinDecision: midReadPin,
      scrollTop: 2950,
      scrollHeight: 4150,
      clientHeight: 800,
      capTop: 2814,
      now,
      programmaticUntil: 0,
      downGestureUntil: now + USER_DOWN_GESTURE_WINDOW_MS,
    });
    expect(midRead).toEqual({ pinned: false, showJump: true, releaseAnchor: false });
  });

  it('isTurnAnchorReleased survives tmp-* → persisted UUID swap but re-arms on any later standalone/background/child turn', () => {
    expect(isTempTurnKey('tmp-1234')).toBe(true);
    expect(isTempTurnKey('a-1700000000')).toBe(true);
    expect(isTempTurnKey('live-run')).toBe(true);
    expect(isTempTurnKey('optimistic-99')).toBe(true);
    expect(isTempTurnKey('0f1a2b3c-uuid')).toBe(false);

    const releasedTemp = { key: 'tmp-1234', index: 4, isTemp: true };
    // Same turn swapped to real UUID at same index: stays released
    expect(isTurnAnchorReleased(releasedTemp, { key: 'uuid-msg-4', index: 4 })).toBe(true);
    expect(isTurnAnchorReleased({ key: 'a-1700000000', index: 5, isTemp: true }, { key: 'uuid-msg-5', index: 5 })).toBe(true);
    // Later standalone background continuation / child completion at index 6: re-arms!
    expect(isTurnAnchorReleased(releasedTemp, { key: 'live-run', index: 6 })).toBe(false);
    // Later user turn at index 6: re-arms!
    expect(isTurnAnchorReleased({ key: 'uuid-msg-4', index: 4, isTemp: false }, { key: 'tmp-9999', index: 6 })).toBe(false);
  });

  it('turnStageSpacerHeight stages multi-turn sends at the top and self-collapses 1:1 to 0 as the response streams', () => {
    // Turn 1 already near top of viewport → 0 spacer
    expect(turnStageSpacerHeight({ clientHeight: 800, anchorTop: 12, contentHeightWithoutSpacer: 60, active: true })).toBe(0);
    // Historic chat open (not freshly sent) → 0 spacer
    expect(turnStageSpacerHeight({ clientHeight: 800, anchorTop: 4000, contentHeightWithoutSpacer: 4060, active: false })).toBe(0);
    // Turn 5 just sent (60px tall user bubble) → stages at top of 800px viewport
    expect(turnStageSpacerHeight({ clientHeight: 800, anchorTop: 4000, contentHeightWithoutSpacer: 4060, active: true })).toBe(724);
    // Midway through streaming (460px tall turn) → shrinks 1:1 so Line 1 never moves
    expect(turnStageSpacerHeight({ clientHeight: 800, anchorTop: 4000, contentHeightWithoutSpacer: 4460, active: true })).toBe(324);
    // Reply exceeds viewport (900px tall turn) → vanishes cleanly to 0px
    expect(turnStageSpacerHeight({ clientHeight: 800, anchorTop: 4000, contentHeightWithoutSpacer: 4900, active: true })).toBe(0);
    // Tall pasted prompt (400px tall) aligns spacer with followTarget's 120px question cap
    // start = 4000 + 400 - 120 = 4280; turnTail = 4460 - 4280 = 180; spacer = 800 - 16 - 180 = 604
    expect(turnStageSpacerHeight({ clientHeight: 800, anchorTop: 4000, anchorHeight: 400, contentHeightWithoutSpacer: 4460, active: true })).toBe(604);
  });

  it('shouldHoldCappedTurnAnchor prevents background/multi-spawn posts from yanking a reader mid-read while advancing on new user sends', () => {
    const parked = { key: 'child-1-uuid', index: 4, isTemp: false };
    // Same post growing → hold
    expect(shouldHoldCappedTurnAnchor(parked, { key: 'child-1-uuid', index: 4, role: 'assistant' })).toBe(true);
    // Child 2 background post arrives at index 5 while reader is still reading Child 1 → hold (do NOT yank!)
    expect(shouldHoldCappedTurnAnchor(parked, { key: 'child-2-uuid', index: 5, role: 'assistant' })).toBe(true);
    // User submits a new message at index 6 → advance immediately
    expect(shouldHoldCappedTurnAnchor(parked, { key: 'tmp-user-6', index: 6, role: 'user' })).toBe(false);
    // Optimistic user bubble swaps to persisted UUID at same index → hold (no jump on complete)
    const parkedTemp = { key: 'tmp-user-6', index: 6, isTemp: true };
    expect(shouldHoldCappedTurnAnchor(parkedTemp, { key: 'uuid-user-6', index: 6, role: 'user' })).toBe(true);
  });

  it('isScrollbarPointerDown returns true only for native/overlay scrollbar hits and false for message content clicks', () => {
    const scroller = {
      clientWidth: 985,
      getBoundingClientRect: () => ({ left: 100, right: 1100, width: 1000 } as DOMRect),
    } as unknown as HTMLElement;
    const childBtn = {} as unknown as EventTarget;
    // Clicking a button or text inside a message → false
    expect(isScrollbarPointerDown({ target: childBtn, currentTarget: scroller, clientX: 1090 })).toBe(false);
    // Clicking inside the scroller body (left of classic 15px scrollbar gutter) → false
    expect(isScrollbarPointerDown({ target: scroller, currentTarget: scroller, clientX: 500 })).toBe(false);
    // Grabbing the classic scrollbar thumb (clientX >= 100 + 985 = 1085) → true
    expect(isScrollbarPointerDown({ target: scroller, currentTarget: scroller, clientX: 1092 })).toBe(true);
    // Overlay scrollbar (gutter === 0): only trailing 18px edge counts
    const overlayScroller = {
      clientWidth: 1000,
      getBoundingClientRect: () => ({ left: 100, right: 1100, width: 1000 } as DOMRect),
    } as unknown as HTMLElement;
    expect(isScrollbarPointerDown({ target: overlayScroller, currentTarget: overlayScroller, clientX: 600 })).toBe(false);
    expect(isScrollbarPointerDown({ target: overlayScroller, currentTarget: overlayScroller, clientX: 1090 })).toBe(true);
  });
});

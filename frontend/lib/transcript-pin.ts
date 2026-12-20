/**
 * Transcript "pinned to the bottom" decision — ONE pure rule for every
 * streaming transcript (CodeSessionView's chat scroller, the supervisor
 * thread), so the scroll-up experience cannot drift between surfaces.
 *
 * Owner recording 2026-09-18 ("when responses are generating, if you try and
 * scroll up … it won't let you"): the old rule re-pinned on EVERY scroll event
 * that landed within 80px of the bottom, checked BEFORE the upward-move test.
 * A wheel or trackpad scroll-up starts with small moves (10–60px), so each of
 * those events re-pinned the view; the next content growth (a streamed chunk,
 * the once-a-second "1m 59s" elapsed clock re-render, an ad rotation) then
 * scrolled straight back to the bottom. Frame analysis of the recording shows
 * exactly that: content moves up 30–70px, snaps back within a second, five
 * times in a row, until one hard flick clears 80px inside a single tick.
 *
 * The rule now:
 *  1. An UPWARD move that leaves the view away from the bottom is the user
 *     reading — unpin at once, whatever the distance, and open a short gesture
 *     window so the trailing events of the same gesture (trackpad momentum,
 *     a following anchoring bump) cannot re-pin it.
 *  2. Landing EXACTLY at the bottom always re-pins (a wheel-down or fling
 *     clamps there; so does a scroller clamp after content shrinks — that one
 *     LOOKS like an upward move but leaves dist ≈ 0, which is why the
 *     at-bottom test is checked before treating it as a user scroll-up).
 *  3. Landing NEAR the bottom (< 80px) re-pins only outside the gesture window
 *     — the tolerance still covers "scrolled down to about the end" without
 *     fighting a scroll-up in progress.
 *  4. Anything else keeps the current pin (downward moves far from the bottom
 *     include Chrome scroll-anchoring bumps and programmatic scrolls — PR #100).
 */

export const NEAR_BOTTOM_PX = 80;
/** How long after the last upward user move a near-bottom landing may NOT re-pin. */
export const UP_GESTURE_WINDOW_MS = 400;
/** How long after a programmatic scrollTo trailing native scroll events must not unpin. */
export const PROGRAMMATIC_SCROLL_WINDOW_MS = 180;
/** dist ≤ this counts as "at the bottom" (fractional-scroll noise). */
const AT_BOTTOM_EPSILON_PX = 1;

export interface TranscriptPinState {
  pinned: boolean;
  /** Clamped scrollTop seen at the previous scroll event. */
  lastTop: number;
  /** Timestamp (ms) until which near-bottom landings must not re-pin. */
  upGestureUntil: number;
  /** Optional viewport height seen at the previous scroll event (resize immunity: keyboard / split view). */
  lastClientHeight?: number;
  /** Optional timestamp (ms) until which trailing scroll events came from our own programmatic scrollTo. */
  programmaticUntil?: number;
}

export interface TranscriptScrollSample {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  /** Date.now() at the event. */
  now: number;
}

export interface TranscriptPinDecision {
  next: TranscriptPinState;
  /** Whether the "Jump to latest" pill should be visible after this event. */
  showJump: boolean;
}

export function initialTranscriptPinState(pinned = true): TranscriptPinState {
  return { pinned, lastTop: 0, upGestureUntil: 0, programmaticUntil: 0 };
}

/** Sync pin state after a programmatic scrollTo so trailing native scroll events never read as a user scroll-up. */
export function markProgrammaticScroll(
  state: TranscriptPinState,
  targetTop: number,
  now: number,
  opts?: { pinned?: boolean; clientHeight?: number },
): TranscriptPinState {
  return {
    pinned: opts?.pinned ?? state.pinned,
    lastTop: Math.max(0, targetTop),
    upGestureUntil: opts?.pinned ? 0 : state.upGestureUntil,
    ...(opts?.clientHeight !== undefined ? { lastClientHeight: opts.clientHeight } : state.lastClientHeight !== undefined ? { lastClientHeight: state.lastClientHeight } : {}),
    programmaticUntil: now + PROGRAMMATIC_SCROLL_WINDOW_MS,
  };
}

export function decideTranscriptPin(state: TranscriptPinState, s: TranscriptScrollSample): TranscriptPinDecision {
  // Clamp against elastic rubber-band overscroll on macOS WKWebView & iOS Safari
  // (where scrollTop bounces < 0 at the top or > maxScroll at the bottom and then
  // rebounds — an unclamped rebound looked like an upward user scroll and unpinned).
  const maxScroll = Math.max(0, s.scrollHeight - s.clientHeight);
  const effectiveTop = Math.max(0, Math.min(s.scrollTop, maxScroll));
  const dist = maxScroll - effectiveTop;
  const nonScrollable = maxScroll <= AT_BOTTOM_EPSILON_PX;
  const atBottom = nonScrollable || dist <= AT_BOTTOM_EPSILON_PX;
  const viewportResized = state.lastClientHeight !== undefined && Math.abs(s.clientHeight - state.lastClientHeight) > 2;
  const inProgrammatic = state.programmaticUntil !== undefined && s.now < state.programmaticUntil;
  const movedUp = !viewportResized && !inProgrammatic && effectiveTop < state.lastTop - 1;
  const inUpGesture = s.now < state.upGestureUntil;

  let pinned = state.pinned;
  let upGestureUntil = state.upGestureUntil;
  if (atBottom) {
    pinned = true;
  } else if (movedUp) {
    pinned = false;
    upGestureUntil = s.now + UP_GESTURE_WINDOW_MS;
  } else if (dist < NEAR_BOTTOM_PX && !inUpGesture && !viewportResized && !inProgrammatic) {
    pinned = true;
  }
  return {
    next: {
      pinned,
      lastTop: effectiveTop,
      upGestureUntil,
      lastClientHeight: s.clientHeight,
      programmaticUntil: inProgrammatic ? state.programmaticUntil : 0,
    },
    showJump: !nonScrollable && !pinned,
  };
}

/**
 * Explicit user upward-scroll intent (wheel up, upward touch drag, PageUp /
 * ArrowUp / Home key). Immediately clears any active `programmaticUntil`
 * window and unpins when the scroller overflows so rapid streaming chunks
 * (~50 ms apart) never swallow a reader's upward scroll inside
 * `PROGRAMMATIC_SCROLL_WINDOW_MS`.
 */
export function unpinOnUserUpwardIntent(
  state: TranscriptPinState,
  s: TranscriptScrollSample,
): TranscriptPinDecision {
  const maxScroll = Math.max(0, s.scrollHeight - s.clientHeight);
  const nonScrollable = maxScroll <= AT_BOTTOM_EPSILON_PX;
  const effectiveTop = Math.max(0, Math.min(s.scrollTop, maxScroll));
  if (nonScrollable) {
    return {
      next: {
        ...state,
        pinned: true,
        lastTop: effectiveTop,
        lastClientHeight: s.clientHeight,
        programmaticUntil: 0,
      },
      showJump: false,
    };
  }
  return {
    next: {
      pinned: false,
      lastTop: effectiveTop,
      upGestureUntil: s.now + UP_GESTURE_WINDOW_MS,
      lastClientHeight: s.clientHeight,
      programmaticUntil: 0,
    },
    showJump: true,
  };
}

// ─── Initial anchor × snapshot-first load (ticket a2d4109b) ──────────────────
//
// A chat re-open paints a memory snapshot BEFORE the authoritative GET lands.
// The one-shot open anchor used to be consumed on that first paint, so when
// the fetched page replaced the rows (different heights, content-visibility
// placeholders) nothing re-anchored: the browser's clamp read as a scroll-up,
// the pin dropped, and the newest exchange sat below the fold with only a
// Jump pill. The anchor now holds through the snapshot stage and is consumed
// on the first SETTLED paint — the page the reader is actually left on.

export type InitialResumeStage = 'pending' | 'snapshot' | 'settled';

/**
 * Which landing the open anchor owes on THIS paint.
 *  - 'none': nothing to do (disarmed, no rows, or still waiting for a page).
 *  - 'preview': the FIRST snapshot pre-paint — land now but KEEP the one-shot
 *    armed, because the authoritative page replaces these rows. One-shot too:
 *    a later snapshot-stage commit must not yank the reader back down.
 *  - 'final': the settled page — land and consume the one-shot, unless the
 *    reader has already scrolled the snapshot themselves (then their position
 *    is the one to keep).
 */
export type InitialAnchorLanding = 'none' | 'preview' | 'final';

export function initialAnchorLanding(
  armed: boolean,
  stage: InitialResumeStage,
  hasRows: boolean,
  readerScrolledSincePreview: boolean,
  previewLanded: boolean,
): InitialAnchorLanding {
  if (!armed || !hasRows) return 'none';
  if (stage === 'snapshot') return readerScrolledSincePreview || previewLanded ? 'none' : 'preview';
  if (stage === 'settled') return readerScrolledSincePreview ? 'none' : 'final';
  return 'none';
}

/** A scroll event within this many px of a reference position is not a gesture. */
export const PREVIEW_SCROLL_EPSILON_PX = 2;

/**
 * Ticket a2d4109b: did the READER move a snapshot pre-paint (so the settled page
 * must not land over their position)? Only a real position change counts, only
 * while the open anchor is armed and the stage is the snapshot, and only outside
 * our own programmatic window. A trailing event from our own scrollTo (position
 * unchanged) and a clamp to the bottom after content shrank are not gestures —
 * reading either as intent would skip the settled landing and bring the
 * ticket's symptom back.
 *
 * Two events are never gestures either (review round 2):
 *  - a viewport resize while the snapshot request is in flight (keyboard,
 *    split view, window): the browser re-clamps scrollTop to the new maximum,
 *    which looks like a move away from the bottom;
 *  - a bottom rubber-band overscroll: raw scrollTop exceeds the maximum, so
 *    the distance is measured on the clamped position.
 */
export function isReaderPreviewScroll(s: {
  armed: boolean;
  stage: InitialResumeStage;
  now: number;
  programmaticUntil: number;
  lastTop: number | undefined;
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  /** Viewport height at the previous scroll event; a change > 2px is a resize, not a reader move. */
  lastClientHeight?: number;
}): boolean {
  if (!s.armed || s.stage !== 'snapshot' || s.now < s.programmaticUntil) return false;
  const maxScroll = Math.max(0, s.scrollHeight - s.clientHeight);
  const clampedTop = Math.max(0, Math.min(s.scrollTop, maxScroll));
  if (s.lastClientHeight !== undefined && Math.abs(s.clientHeight - s.lastClientHeight) > 2) return false;
  if (s.lastTop != null && Math.abs(clampedTop - s.lastTop) <= PREVIEW_SCROLL_EPSILON_PX) return false;
  return Math.abs(maxScroll - clampedTop) > PREVIEW_SCROLL_EPSILON_PX;
}

// ─── Turn anchor: stop following at the START of the newest turn ────────────
//
// Owner 2026-10-07: "when a session outputs a message it pulls the user to the
// bottom and they have to scroll all the way up to the beginning of the
// response". While pinned, the transcript now follows new content only until
// the newest turn's start (the user's question, or a standalone post) reaches
// the top of the viewport; after that the reader is left at the beginning of
// the reply and scrolls down at their own pace. Scrolling to the bottom by
// hand (or "Jump to latest") opts that turn back into full follow.

/** Breathing room kept above the anchor when the view stops on it. */
export const TURN_ANCHOR_GAP_PX = 16;
/** A long question keeps at most this much of itself above the reply. */
export const TURN_ANCHOR_MAX_QUESTION_PX = 120;

/**
 * Index of the row the newest turn starts at, from the rendered rows' roles in
 * order. The last user row anchors its own turn (its reply — live block or the
 * one appended assistant row — sits under it); two or more assistant rows after
 * it mean a later standalone post (a hand-off result, a background report), so
 * the newest row anchors. No user row ⇒ the newest row. -1 for no rows.
 */
export function turnAnchorIndex(roles: readonly string[]): number {
  if (roles.length === 0) return -1;
  const lastUser = roles.lastIndexOf('user');
  if (lastUser < 0) return roles.length - 1;
  return roles.length - 1 - lastUser >= 2 ? roles.length - 1 : lastUser;
}

/**
 * Where a pinned transcript should sit. `anchor` is the anchor row's box in
 * scroller coordinates (top / height, px); null ⇒ plain bottom-follow. The stop
 * line keeps at most TURN_ANCHOR_MAX_QUESTION_PX of a long question visible.
 */
export function followTarget(s: { scrollHeight: number; clientHeight: number }, anchor: { top: number; height: number } | null): { top: number; capped: boolean } {
  const bottom = Math.max(0, s.scrollHeight - s.clientHeight);
  if (!anchor) return { top: bottom, capped: false };
  const start = Math.max(anchor.top, anchor.top + anchor.height - TURN_ANCHOR_MAX_QUESTION_PX);
  const stop = Math.max(0, start - TURN_ANCHOR_GAP_PX);
  return stop < bottom ? { top: stop, capped: true } : { top: bottom, capped: false };
}

// ─── Consolidated turn-anchor hardening (transform-free, gesture-gated, per-turn) ──

/** How long after an explicit downward user scroll gesture a near-bottom landing may release the turn anchor. */
export const USER_DOWN_GESTURE_WINDOW_MS = 600;

/**
 * Extract the active CSS vertical translation (`translateY` in px) from a
 * `getComputedStyle(el).transform` string (`matrix(...)` / `matrix3d(...)`).
 * Pure so unit tests pin both 2D and 3D matrices.
 */
export function parseCssTranslateY(transform: string | null | undefined): number {
  if (!transform || transform === 'none') return 0;
  const m2d = /^matrix\(\s*[^,]+,\s*[^,]+,\s*[^,]+,\s*[^,]+,\s*[^,]+,\s*([^)]+)\)$/.exec(transform.trim());
  if (m2d) {
    const ty = Number.parseFloat(m2d[1]);
    return Number.isFinite(ty) ? ty : 0;
  }
  const m3d = /^matrix3d\(([^)]+)\)$/.exec(transform.trim());
  if (m3d) {
    const parts = m3d[1].split(',');
    if (parts.length === 16) {
      const ty = Number.parseFloat(parts[13]);
      return Number.isFinite(ty) ? ty : 0;
    }
  }
  return 0;
}

/**
 * Transform-free measurement of `row`'s box in `scroller` content coordinates.
 * Subtracting the element's active CSS `translateY` prevents entrance animations
 * (e.g. `.dg-rise` `translateY(8px) → none`) from shifting `anchor.top` downward
 * while mounting and then dropping `capTop` beneath `scrollTop` 420ms later.
 */
export function readLayoutOffset(
  scroller: Pick<HTMLElement, 'getBoundingClientRect' | 'scrollTop'>,
  row: HTMLElement,
): { top: number; height: number } {
  const sr = scroller.getBoundingClientRect();
  const rr = row.getBoundingClientRect();
  let translateY = 0;
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    try {
      translateY = parseCssTranslateY(window.getComputedStyle(row).transform);
    } catch {
      translateY = 0;
    }
  }
  const height = row.offsetHeight > 0 ? row.offsetHeight : rr.height;
  return {
    top: Math.max(0, rr.top - translateY - sr.top + scroller.scrollTop),
    height,
  };
}

/** Identity of a turn whose anchor the reader explicitly released (Jump to latest or scrolling down to bottom). */
export interface TurnAnchorRelease {
  key: string;
  /** Row index returned by `turnAnchorIndex` when released. */
  index: number;
  /** True when `key` was an optimistic local echo (`tmp-*` / `live-run` / `pending-*`) that will swap to a persisted id. */
  isTemp: boolean;
}

export function isTempTurnKey(key: string | null | undefined): boolean {
  if (!key) return false;
  return key === 'live-run' || key === '__live__' || key.startsWith('tmp-') || key.startsWith('pending-') || key.startsWith('optimistic-') || key.startsWith('steer-');
}

/**
 * Whether `current` belongs to the SAME turn that the reader explicitly released.
 *  - Same key ⇒ still released.
 *  - Optimistic echo (`tmp-*` / `live-run`) swapped to its persisted row at the
 *    SAME anchor index ⇒ still released (no sudden re-cap on `complete`).
 *  - A later turn (new user send, background continuation, spawned-child post,
 *    or autonomous wake at a higher anchor index or distinct persisted key) ⇒
 *    NOT released, so the new long response automatically anchors at its top.
 */
export function isTurnAnchorReleased(
  released: TurnAnchorRelease | null,
  current: { key: string; index: number } | null,
): boolean {
  if (!released || !current) return false;
  if (current.key === released.key) return true;
  if (released.isTemp && current.index === released.index) return true;
  return false;
}

/**
 * Whether an already-parked capped turn should stay parked while new content
 * arrives below the fold.
 *  - Same turn (including `tmp-*` → persisted UUID swap) ⇒ hold parked.
 *  - A later standalone assistant/background/child post while the reader is
 *    still reading the previous capped turn ⇒ hold parked so background posts
 *    never yank the reader away mid-read (the Jump pill updates instead).
 *  - A brand-new user turn (`role === 'user'` with a new key/index) ⇒ advance
 *    so the reader immediately sees their new question & reply from Line 1.
 */
export function shouldHoldCappedTurnAnchor(
  parked: TurnAnchorRelease | null,
  current: { key: string; index: number; role: string } | null,
): boolean {
  if (!parked || !current) return false;
  if (isTurnAnchorReleased(parked, current)) return true;
  return current.role !== 'user';
}

/**
 * Whether an active visible viewer has already reached the newest turn so its
 * read cursor should advance (preventing a spurious "New messages" divider from
 * inserting above the very reply the user is actively reading at `capTop`).
 *  - Uncapped while pinned & visible ⇒ true (at the bottom).
 *  - Parked at `capTop` on THIS exact turn while pinned & visible ⇒ true.
 *  - Parked on an EARLIER turn while a later standalone background/child post
 *    arrived below the fold ⇒ false (keeps the below-the-fold post unread).
 *  - Scrolled up (`!pinned`) or tab hidden (`!visible`) ⇒ false.
 */
export function shouldMarkCurrentTurnRead(s: {
  pinned: boolean;
  visible: boolean;
  capTop: number | null;
  parkedAnchor: TurnAnchorRelease | null;
  currentAnchor: { key: string; index: number } | null;
}): boolean {
  if (!s.pinned || !s.visible) return false;
  if (s.capTop == null) return true;
  return isTurnAnchorReleased(s.parkedAnchor, s.currentAnchor);
}

/**
 * True ONLY when a `pointerdown` lands on the scroller's own scrollbar gutter
 * or trailing overlay-scrollbar edge — never when clicking buttons, links,
 * disclosures, or selecting text inside transcript rows.
 */
export function isScrollbarPointerDown(e: {
  target: EventTarget | null;
  currentTarget: HTMLElement;
  clientX: number;
}): boolean {
  const el = e.currentTarget;
  if (e.target !== el) return false;
  const rect = el.getBoundingClientRect();
  const gutter = rect.width - el.clientWidth;
  if (gutter > 0) return e.clientX >= rect.left + el.clientWidth;
  return rect.right - e.clientX <= 18;
}

export interface CappedTurnScrollInput {
  pinDecision: TranscriptPinDecision;
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  /** Active turn-anchor stop line, or null when uncapped. */
  capTop: number | null;
  now: number;
  programmaticUntil: number;
  /** Timestamp (ms) until which a downward scroll is known to be an explicit user gesture. */
  downGestureUntil: number;
}

export interface CappedTurnScrollOutcome {
  pinned: boolean;
  showJump: boolean;
  /** True ONLY when the reader explicitly scrolled down past the cap to the live bottom. */
  releaseAnchor: boolean;
}

/**
 * Resolve the turn-anchor cap on a scroll event.
 *
 * Unlike the older unconditional `clampedTop > capTop + 2 ⇒ releaseTurnAnchor()`,
 * layout shifts, entrance animations settling, thinking-block collapses, and
 * trailing programmatic scrolls NEVER silently revoke the turn anchor. Only an
 * explicit user downward gesture (`now < downGestureUntil`, outside
 * `programmaticUntil`) that reaches near the bottom opts the turn into full
 * tail-follow; scrolling partway into the reply parks the reader in place.
 */
export function decideCappedTurnScroll(input: CappedTurnScrollInput): CappedTurnScrollOutcome {
  const { pinDecision, scrollTop, scrollHeight, clientHeight, capTop, now, programmaticUntil, downGestureUntil } = input;
  if (capTop == null) {
    return { pinned: pinDecision.next.pinned, showJump: pinDecision.showJump, releaseAnchor: false };
  }
  const maxScroll = Math.max(0, scrollHeight - clientHeight);
  const clampedTop = Math.max(0, Math.min(scrollTop, maxScroll));
  const dist = maxScroll - clampedTop;
  const inProgrammatic = now < programmaticUntil;
  const inDownGesture = now < downGestureUntil;

  if (clampedTop > capTop + 2) {
    if (!inProgrammatic && inDownGesture) {
      if (pinDecision.next.pinned && dist < NEAR_BOTTOM_PX) {
        return { pinned: true, showJump: false, releaseAnchor: true };
      }
      return { pinned: false, showJump: dist > NEAR_BOTTOM_PX, releaseAnchor: false };
    }
    // Non-user drift (animation settle, height shift, trailing programmatic event):
    // preserve the turn anchor instead of revoking it and yanking to the bottom.
    return { pinned: pinDecision.next.pinned, showJump: dist > NEAR_BOTTOM_PX, releaseAnchor: false };
  }

  if (pinDecision.next.pinned) {
    return { pinned: true, showJump: dist > NEAR_BOTTOM_PX, releaseAnchor: false };
  }
  return { pinned: false, showJump: true, releaseAnchor: false };
}

/**
 * Self-collapsing bottom spacer height (px) that stages a freshly sent turn in
 * a multi-turn conversation at the top of the viewport immediately on send,
 * shrinking 1:1 as the response streams so Line 1 never crawls upward across
 * the screen, and vanishing (`0px`) once the turn fills the viewport.
 */
export function turnStageSpacerHeight(s: {
  clientHeight: number;
  anchorTop: number;
  /** Optional anchor row height so tall pasted prompts stage to the exact `followTarget` stop line. */
  anchorHeight?: number;
  /** Content height EXCLUDING the spacer itself. */
  contentHeightWithoutSpacer: number;
  /** True only for a freshly sent/staged turn; false on historic chat opens. */
  active: boolean;
}): number {
  if (!s.active || s.clientHeight <= 0) return 0;
  const anchorHeight = s.anchorHeight ?? 0;
  const start = Math.max(s.anchorTop, s.anchorTop + anchorHeight - TURN_ANCHOR_MAX_QUESTION_PX);
  // First turn (or already near the top of the scroller): no spacer needed.
  if (start <= TURN_ANCHOR_GAP_PX + 24) return 0;
  const turnTail = Math.max(0, s.contentHeightWithoutSpacer - start);
  return Math.max(0, Math.round(s.clientHeight - TURN_ANCHOR_GAP_PX - turnTail));
}

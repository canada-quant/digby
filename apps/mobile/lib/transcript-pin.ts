/**
 * Transcript "pinned to the bottom" decision — the MOBILE twin of the web's
 * frontend/lib/transcript-pin.ts PIN RULE (same decision order, same
 * constants, RN scroll-event shape); that rule is kept in lockstep so the
 * scroll-up experience cannot drift between web, macOS, Windows, and mobile.
 *
 * Hardening (2026-12-08):
 *  - Clamps `contentOffset.y` to `[0, maxScroll]` so iOS UIScrollView elastic
 *    rubber-band overscroll at the bottom (`y = max + 25` rebounding to `max`)
 *    never reads as an upward user scroll and never falsely unpins or flashes
 *    "Jump to latest".
 *  - Guards non-scrollable short chats (`maxScroll <= 1`): always pinned, never
 *    shows a spurious "Jump to latest" pill.
 *  - Tracks `lastClientHeight` so iOS/Android keyboard open/close resizing
 *    `layoutMeasurement.height` never spuriously unpins or re-pins the reader.
 *  - Supports `markProgrammaticScroll` so our own `scrollToEnd` / `scrollToIndex`
 *    never misreads trailing native scroll events as user movement.
 */

export const NEAR_BOTTOM_PX = 80;
/** How long after the last upward user move a near-bottom landing may NOT re-pin. */
export const UP_GESTURE_WINDOW_MS = 400;
/** How long after a programmatic scroll trailing native scroll events must not unpin. */
export const PROGRAMMATIC_SCROLL_WINDOW_MS = 380;
/** dist ≤ this counts as "at the bottom" (fractional-scroll noise). */
const AT_BOTTOM_EPSILON_PX = 1;

/**
 * Guard against Fabric / VirtualizedList pre-layout frames that report `y === 0`
 * for non-zero indices before siblings settle: storing `{ top: 0 }` for index > 0
 * poisons `followTarget()` into capping the viewport at `y = 0`.
 */
export function isValidCellTop(index: number, y: number): boolean {
  if (!Number.isFinite(y)) return false;
  return index === 0 ? y >= 0 : y > 0;
}

/**
 * Decide whether `scheduleFollowBottom()` should issue `scrollToOffset(targetTop)`.
 * Compares against BOTH `actualScrollTop` (real native `onScroll` offset) and
 * `trackedLastTop` so a dropped/clamped native scroll frame on iOS Fabric always
 * self-heals instead of stalling at `y = 0`.
 */
export function shouldScrollToTarget(params: {
  targetTop: number;
  actualScrollTop: number;
  trackedLastTop: number;
  pendingSend: boolean;
}): boolean {
  const { targetTop, actualScrollTop, trackedLastTop, pendingSend } = params;
  if (!Number.isFinite(targetTop) || targetTop < 0) return false;
  if (pendingSend) {
    return Math.abs(targetTop - actualScrollTop) > 2;
  }
  return targetTop > Math.min(actualScrollTop, trackedLastTop) + 1;
}

export interface TranscriptPinState {
  pinned: boolean;
  /** Clamped contentOffset.y seen at the previous scroll event. */
  lastTop: number;
  /** Timestamp (ms) until which near-bottom landings must not re-pin. */
  upGestureUntil: number;
  /** Previous viewport height (keyboard open/close resize immunity). */
  lastClientHeight?: number;
  /** Timestamp (ms) until which scroll events belong to our own programmatic scroll. */
  programmaticUntil?: number;
}

/** One RN scroll-event sample (FlatList onScroll nativeEvent fields). */
export interface TranscriptScrollSample {
  /** nativeEvent.contentOffset.y */
  scrollTop: number;
  /** nativeEvent.contentSize.height */
  scrollHeight: number;
  /** nativeEvent.layoutMeasurement.height */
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

/** Record a programmatic scroll (scrollToEnd / scrollToIndex) so trailing events never flip pin state. */
export function markProgrammaticScroll(
  state: TranscriptPinState,
  targetTop: number,
  now: number,
  opts?: { pinned?: boolean; clientHeight?: number }
): TranscriptPinState {
  return {
    pinned: opts?.pinned ?? state.pinned,
    lastTop: Math.max(0, targetTop),
    upGestureUntil: opts?.pinned ? 0 : state.upGestureUntil,
    ...(opts?.clientHeight !== undefined
      ? { lastClientHeight: opts.clientHeight }
      : state.lastClientHeight !== undefined
        ? { lastClientHeight: state.lastClientHeight }
        : {}),
    programmaticUntil: now + PROGRAMMATIC_SCROLL_WINDOW_MS,
  };
}

export function decideTranscriptPin(state: TranscriptPinState, s: TranscriptScrollSample): TranscriptPinDecision {
  const maxScroll = Math.max(0, s.scrollHeight - s.clientHeight);
  const effectiveTop = Math.max(0, Math.min(s.scrollTop, maxScroll));
  const dist = maxScroll - effectiveTop;
  const nonScrollable = maxScroll <= AT_BOTTOM_EPSILON_PX;
  const atBottom = nonScrollable || dist <= AT_BOTTOM_EPSILON_PX;
  const viewportResized =
    state.lastClientHeight !== undefined && Math.abs(s.clientHeight - state.lastClientHeight) > 2;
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

/** The onContentSizeChange gate: content growth follows ONLY while pinned. */
export function followsContentGrowth(state: TranscriptPinState): boolean {
  return state.pinned;
}

// ─── Turn anchor: stop following at the START of the newest turn (web lockstep) ─

/** Breathing room kept above the anchor when the view stops on it. */
export const TURN_ANCHOR_GAP_PX = 16;
/** A long question keeps at most this much of itself above the reply. */
export const TURN_ANCHOR_MAX_QUESTION_PX = 120;
/** How long after an explicit downward drag a near-bottom landing may release the turn anchor. */
export const USER_DOWN_GESTURE_WINDOW_MS = 600;

export function turnAnchorIndex(roles: readonly string[]): number {
  if (roles.length === 0) return -1;
  const lastUser = roles.lastIndexOf('user');
  if (lastUser < 0) return roles.length - 1;
  return roles.length - 1 - lastUser >= 2 ? roles.length - 1 : lastUser;
}

export function followTarget(
  s: { scrollHeight: number; clientHeight: number },
  anchor: { top: number; height: number } | null
): { top: number; capped: boolean } {
  const bottom = Math.max(0, s.scrollHeight - s.clientHeight);
  if (!anchor) return { top: bottom, capped: false };
  const start = Math.max(anchor.top, anchor.top + anchor.height - TURN_ANCHOR_MAX_QUESTION_PX);
  const stop = Math.max(0, start - TURN_ANCHOR_GAP_PX);
  return stop < bottom ? { top: stop, capped: true } : { top: bottom, capped: false };
}

export interface TurnAnchorRelease {
  key: string;
  index: number;
  isTemp: boolean;
}

export function isTempTurnKey(key: string | null | undefined): boolean {
  if (!key) return false;
  return (
    key === 'live-run' ||
    key === '__live__' ||
    key.startsWith('u-') ||
    key.startsWith('live-') ||
    key.startsWith('tmp-') ||
    key.startsWith('pending-') ||
    key.startsWith('optimistic-') ||
    key.startsWith('steer-')
  );
}

export function isTurnAnchorReleased(
  released: TurnAnchorRelease | null,
  current: { key: string; index: number } | null
): boolean {
  if (!released || !current) return false;
  if (current.key === released.key) return true;
  if (released.isTemp && current.index === released.index) return true;
  return false;
}

export function shouldHoldCappedTurnAnchor(
  parked: TurnAnchorRelease | null,
  current: { key: string; index: number; role: string } | null
): boolean {
  if (!parked || !current) return false;
  if (isTurnAnchorReleased(parked, current)) return true;
  return current.role !== 'user';
}

export interface CappedTurnScrollInput {
  pinDecision: TranscriptPinDecision;
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  capTop: number | null;
  now: number;
  programmaticUntil: number;
  downGestureUntil: number;
}

export interface CappedTurnScrollOutcome {
  pinned: boolean;
  showJump: boolean;
  releaseAnchor: boolean;
}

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
    return { pinned: pinDecision.next.pinned, showJump: dist > NEAR_BOTTOM_PX, releaseAnchor: false };
  }

  if (pinDecision.next.pinned) {
    return { pinned: true, showJump: dist > NEAR_BOTTOM_PX, releaseAnchor: false };
  }
  return { pinned: false, showJump: true, releaseAnchor: false };
}

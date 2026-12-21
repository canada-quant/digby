'use client';

/**
 * Consolidated streaming-transcript scroll hook backed by `lib/transcript-pin.ts`.
 *
 * Shared by secondary chat/streaming surfaces (connected instance chat, profile
 * interview, AI chat) so every chat UI in Digby obeys the exact same hardened
 * rules as `CodeSessionView`:
 *   - stops at the TOP of the newest turn instead of dragging to the bottom;
 *   - measures transform-free layout offsets (`.dg-rise` safe);
 *   - stages freshly sent turns in multi-turn chats with a self-collapsing
 *     bottom spacer so Line 1 stays motionless from token 1;
 *   - unpins immediately on the first upward user gesture (wheel/touch/key);
 *   - only releases the turn anchor on explicit downward user scroll to bottom
 *     or clicking "Jump to latest";
 *   - never lets background assistant posts yank a reader away mid-read;
 *   - stays glued through async markdown/image growth via ResizeObserver
 *     (including conditionally mounted scrollers).
 */

import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import {
  decideCappedTurnScroll,
  decideTranscriptPin,
  followTarget,
  initialTranscriptPinState,
  isScrollbarPointerDown,
  isTempTurnKey,
  isTurnAnchorReleased,
  markProgrammaticScroll,
  NEAR_BOTTOM_PX,
  readLayoutOffset,
  shouldHoldCappedTurnAnchor,
  turnAnchorIndex,
  turnStageSpacerHeight,
  unpinOnUserUpwardIntent,
  USER_DOWN_GESTURE_WINDOW_MS,
  type TranscriptPinState,
  type TurnAnchorRelease,
} from './transcript-pin';

export interface UseTranscriptScrollOptions {
  /** Key identifying the active chat/thread — changing it resets pin & anchor state. */
  resetKey?: string | null;
  /** Values whose change should re-evaluate `followLatest` (e.g. messages, streamed text, running). */
  deps: readonly unknown[];
}

export interface UseTranscriptScrollResult {
  scrollerRef: RefObject<HTMLDivElement | null>;
  contentRef: RefObject<HTMLDivElement | null>;
  spacerRef: RefObject<HTMLDivElement | null>;
  showJumpToEnd: boolean;
  /** Call right before / on user message submit to stage the new turn at the top. */
  armNewTurn: () => void;
  /** Jump to the live bottom and opt the current turn into tail-follow. */
  jumpToEnd: () => void;
  /** Event handlers to spread onto the scroll container (`scrollerRef`). */
  scrollerHandlers: {
    onScroll: () => void;
    onWheel: (e: React.WheelEvent<HTMLDivElement>) => void;
    onTouchStart: (e: React.TouchEvent<HTMLDivElement>) => void;
    onTouchMove: (e: React.TouchEvent<HTMLDivElement>) => void;
    onPointerDown: (e: React.PointerEvent<HTMLDivElement>) => void;
    onKeyDown: (e: React.KeyboardEvent<HTMLDivElement>) => void;
  };
}

export function useTranscriptScroll({ resetKey, deps }: UseTranscriptScrollOptions): UseTranscriptScrollResult {
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const spacerRef = useRef<HTMLDivElement | null>(null);

  const pinRef = useRef<TranscriptPinState>(initialTranscriptPinState(true));
  const capTopRef = useRef<number | null>(null);
  const capAnchorRef = useRef<TurnAnchorRelease | null>(null);
  const capReleasedRef = useRef<TurnAnchorRelease | null>(null);
  const stageActiveTurnRef = useRef(false);
  const downGestureUntilRef = useRef(0);
  const scrollbarDraggingRef = useRef(false);
  const touchStartYRef = useRef<number | null>(null);
  const observedRef = useRef<{ scroller: HTMLElement | null; content: HTMLElement | null; ro: ResizeObserver | null }>({
    scroller: null,
    content: null,
    ro: null,
  });
  const [showJumpToEnd, setShowJumpToEnd] = useState(false);

  const syncSpacer = useCallback((el: HTMLElement, anchor: { top: number; height: number } | null) => {
    const spacer = spacerRef.current;
    if (!spacer) return;
    if (!stageActiveTurnRef.current || !anchor) {
      if (spacer.style.height !== '0px' && spacer.style.height !== '') spacer.style.height = '0px';
      return;
    }
    const currentSpacer = spacer.offsetHeight || 0;
    const contentWithout = Math.max(0, el.scrollHeight - currentSpacer);
    const next = turnStageSpacerHeight({
      clientHeight: el.clientHeight,
      anchorTop: anchor.top,
      anchorHeight: anchor.height,
      contentHeightWithoutSpacer: contentWithout,
      active: stageActiveTurnRef.current,
    });
    if (next <= 0) stageActiveTurnRef.current = false;
    const px = `${next}px`;
    if (spacer.style.height !== px) spacer.style.height = px;
  }, []);

  const readTurnAnchor = useCallback((): { key: string; role: string; top: number; height: number; index: number } | null => {
    const scroller = scrollerRef.current;
    const content = contentRef.current;
    if (!scroller || !content) return null;
    const rows = Array.from(content.querySelectorAll<HTMLElement>('[data-row-role]'));
    const i = turnAnchorIndex(rows.map((r) => r.dataset.rowRole || ''));
    if (i < 0) return null;
    const row = rows[i];
    const box = readLayoutOffset(scroller, row);
    return {
      key: row.dataset.msgId || `row-${i}`,
      role: row.dataset.rowRole || '',
      top: box.top,
      height: box.height,
      index: i,
    };
  }, []);

  const programmaticScrollTo = useCallback((el: HTMLElement, top: number, pinned?: boolean) => {
    const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
    const clamped = Math.max(0, Math.min(top, maxScroll));
    pinRef.current = markProgrammaticScroll(pinRef.current, clamped, Date.now(), {
      pinned,
      clientHeight: el.clientHeight,
    });
    el.scrollTo({ top: clamped });
  }, []);

  const releaseTurnAnchor = useCallback(() => {
    const a = readTurnAnchor();
    capReleasedRef.current = a ? { key: a.key, index: a.index, isTemp: isTempTurnKey(a.key) } : null;
    capTopRef.current = null;
    capAnchorRef.current = null;
    stageActiveTurnRef.current = false;
    if (spacerRef.current) spacerRef.current.style.height = '0px';
  }, [readTurnAnchor]);

  const followLatest = useCallback(() => {
    const el = scrollerRef.current;
    if (!el || !pinRef.current.pinned) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    const anchor = readTurnAnchor();
    const released = isTurnAnchorReleased(capReleasedRef.current, anchor);
    if (!released && capReleasedRef.current && anchor) {
      capReleasedRef.current = null;
    }
    syncSpacer(el, anchor && !released ? anchor : null);
    if (capTopRef.current != null && !released && shouldHoldCappedTurnAnchor(capAnchorRef.current, anchor)) {
      const dist = el.scrollHeight - el.clientHeight - el.scrollTop;
      setShowJumpToEnd(dist > NEAR_BOTTOM_PX);
      return;
    }
    const useAnchor = anchor && !released ? anchor : null;
    const t = followTarget(el, useAnchor);
    capTopRef.current = t.capped ? t.top : null;
    capAnchorRef.current = t.capped && anchor ? { key: anchor.key, index: anchor.index, isTemp: isTempTurnKey(anchor.key) } : null;
    if (t.top > el.scrollTop + 1) {
      programmaticScrollTo(el, t.top, true);
    }
    setShowJumpToEnd(t.capped && el.scrollHeight - el.clientHeight - Math.max(el.scrollTop, t.top) > NEAR_BOTTOM_PX);
  }, [programmaticScrollTo, readTurnAnchor, syncSpacer]);

  const followLatestRef = useRef(followLatest);
  followLatestRef.current = followLatest;

  // Reset on thread switch.
  useEffect(() => {
    pinRef.current = initialTranscriptPinState(true);
    capTopRef.current = null;
    capAnchorRef.current = null;
    capReleasedRef.current = null;
    stageActiveTurnRef.current = false;
    downGestureUntilRef.current = 0;
    scrollbarDraggingRef.current = false;
    if (spacerRef.current) spacerRef.current.style.height = '0px';
    setShowJumpToEnd(false);
  }, [resetKey]);

  // Attach/re-attach ResizeObserver (supports conditionally mounted scrollers)
  // and re-evaluate follow when caller deps update.
  useEffect(() => {
    const scroller = scrollerRef.current;
    const content = contentRef.current;
    const obs = observedRef.current;
    if (typeof ResizeObserver !== 'undefined' && (obs.scroller !== scroller || obs.content !== content)) {
      obs.ro?.disconnect();
      obs.ro = null;
      obs.scroller = scroller;
      obs.content = content;
      if (scroller && content) {
        const ro = new ResizeObserver(() => followLatestRef.current());
        ro.observe(content);
        ro.observe(scroller);
        obs.ro = ro;
      }
    }
    followLatest();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, resetKey, followLatest]);

  // Disconnect ResizeObserver on unmount.
  useEffect(() => () => {
    observedRef.current.ro?.disconnect();
    observedRef.current = { scroller: null, content: null, ro: null };
  }, []);

  const armNewTurn = useCallback(() => {
    pinRef.current = { ...pinRef.current, pinned: true, upGestureUntil: 0 };
    capTopRef.current = null;
    capAnchorRef.current = null;
    capReleasedRef.current = null;
    stageActiveTurnRef.current = true;
    setShowJumpToEnd(false);
  }, []);

  const jumpToEnd = useCallback(() => {
    releaseTurnAnchor();
    setShowJumpToEnd(false);
    const el = scrollerRef.current;
    if (el) programmaticScrollTo(el, el.scrollHeight, true);
  }, [programmaticScrollTo, releaseTurnAnchor]);

  const handleUpwardIntent = useCallback(() => {
    const el = scrollerRef.current;
    if (!el || !pinRef.current.pinned) return;
    const { next, showJump } = unpinOnUserUpwardIntent(pinRef.current, {
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      now: Date.now(),
    });
    pinRef.current = next;
    setShowJumpToEnd(showJump);
  }, []);

  const markDownwardIntent = useCallback(() => {
    downGestureUntilRef.current = Date.now() + USER_DOWN_GESTURE_WINDOW_MS;
  }, []);

  const onScroll = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const now = Date.now();
    const decision = decideTranscriptPin(pinRef.current, {
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      now,
    });
    const capped = decideCappedTurnScroll({
      pinDecision: decision,
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      capTop: capTopRef.current,
      now,
      programmaticUntil: pinRef.current.programmaticUntil ?? 0,
      downGestureUntil: scrollbarDraggingRef.current ? now + USER_DOWN_GESTURE_WINDOW_MS : downGestureUntilRef.current,
    });
    if (capped.releaseAnchor) releaseTurnAnchor();
    pinRef.current = { ...decision.next, pinned: capped.pinned };
    setShowJumpToEnd(capped.showJump);
  }, [releaseTurnAnchor]);

  const onWheel = useCallback((e: React.WheelEvent<HTMLDivElement>) => {
    if (e.deltaY < -1) handleUpwardIntent();
    else if (e.deltaY > 1) markDownwardIntent();
  }, [handleUpwardIntent, markDownwardIntent]);

  const onTouchStart = useCallback((e: React.TouchEvent<HTMLDivElement>) => {
    touchStartYRef.current = e.touches[0]?.clientY ?? null;
  }, []);

  const onTouchMove = useCallback((e: React.TouchEvent<HTMLDivElement>) => {
    const startY = touchStartYRef.current;
    const y = e.touches[0]?.clientY;
    if (startY == null || y == null) return;
    if (y - startY > 4) {
      handleUpwardIntent();
      touchStartYRef.current = y;
    } else if (startY - y > 4) {
      markDownwardIntent();
      touchStartYRef.current = y;
    }
  }, [handleUpwardIntent, markDownwardIntent]);

  const onPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (!isScrollbarPointerDown(e)) return;
    scrollbarDraggingRef.current = true;
    markDownwardIntent();
    const clear = () => {
      scrollbarDraggingRef.current = false;
      downGestureUntilRef.current = Date.now() + USER_DOWN_GESTURE_WINDOW_MS;
    };
    window.addEventListener('pointerup', clear, { once: true });
    window.addEventListener('pointercancel', clear, { once: true });
  }, [markDownwardIntent]);

  const onKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'ArrowUp' || e.key === 'PageUp' || e.key === 'Home') {
      handleUpwardIntent();
    } else if (e.key === 'ArrowDown' || e.key === 'PageDown' || e.key === 'End' || e.key === ' ') {
      markDownwardIntent();
    }
  }, [handleUpwardIntent, markDownwardIntent]);

  return {
    scrollerRef,
    contentRef,
    spacerRef,
    showJumpToEnd,
    armNewTurn,
    jumpToEnd,
    scrollerHandlers: { onScroll, onWheel, onTouchStart, onTouchMove, onPointerDown, onKeyDown },
  };
}

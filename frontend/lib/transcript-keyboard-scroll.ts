/**
 * Ticket db5dca7e — keyboard scrolling for the chat transcript (WCAG 2.1.1).
 *
 * Owner report (2026-12-01): a reader with motor/accessibility needs cannot
 * read long replies — the transcript's scrollbar is a ~10px lane the pointer
 * can barely grab (the scrollbar half of the fix is the `.scrollbar-lg`
 * utility in app/globals.css), and the arrow/PageUp/PageDown/Space keys move
 * nothing, because focus sits in the composer textarea after every send and
 * those keys act on the composer, not the transcript.
 *
 * This lib is the keyboard half: ONE pure rule deciding whether a keystroke
 * should page the transcript (the transcript-pin.ts pattern — pure, unit-
 * tested), plus the window-level hook that applies it. The decisions:
 *
 *  - PageUp / PageDown CHAIN (review B1): the composer is a textarea capped
 *    at 220px that scrolls once a draft outgrows the cap, so while the DRAFT
 *    itself can still page (scrolled down for PageUp, content still below
 *    for PageDown) the key stays the draft's; at the draft's scroll edges
 *    it chains to the transcript. An empty composer or body focus pages
 *    outright — "show me the rest of the answer" is what a reader pressing
 *    them wants.
 *  - Space and the arrow keys page ONLY when they are not typing keystrokes:
 *    when the composer is EMPTY (no text to navigate; a leading space is
 *    trimmed away by the composer's own emptiness rule anyway) or when focus
 *    is outside the composer entirely (body — after clicking a message row).
 *    With a draft in the box, typing wins: Space inserts a space, the arrows
 *    move the caret.
 *  - Home / End jump to the transcript's edges — the keyboard twin of the
 *    Jump-to-latest pill (End lands exactly on the last screen, which
 *    re-pins the view). With a draft they stay the composer's caret
 *    gestures (typing wins); Shift+Home / Shift+End are selection gestures
 *    and stay native everywhere.
 *  - IME composition owns every key while it is active (Space commits CJK
 *    composition; the arrows move the candidate window) — a hard gate.
 *  - Modifier chords (Ctrl/Cmd/Alt) belong to the platform and the app's
 *    shortcuts (Cmd+K search, Ctrl+Space IME toggle, Alt+Space window menu).
 *  - Shift+Space pages UP — the browser's own Space convention, kept.
 *
 * The hook only acts in the two focus contexts that need help: the composer
 * (the reported case — it holds focus after every send) and the focus-less
 * body. A keystroke aimed at any other element (search boxes, the ask_user
 * answer box, menus, modals) is left untouched; the focused scroller itself
 * scrolls natively (its tabIndex) and is skipped so it is never
 * double-handled; and a key the composer already consumed (slash picker
 * arrows, ghost suggestion, Enter submit — they all preventDefault) is
 * honored via the defaultPrevented check.
 *
 * Scrolling is a plain `scrollTop` assignment: instant, like the native key
 * scroll, and it flows through the scroller's onScroll → decideTranscriptPin,
 * so an upward page unpins the view and shows the "Jump to latest" pill
 * exactly like a wheel scroll-up does (see the transcript-pin.ts header).
 */

import { useEffect, type RefObject } from 'react';

/** One arrow-key press moves this many px (~three reading lines). */
export const TRANSCRIPT_ARROW_STEP_PX = 80;
/** PageUp/PageDown/Space move this fraction of the scroller's viewport. */
export const TRANSCRIPT_PAGE_FRACTION = 0.9;

export type TranscriptScrollDirection = 'up' | 'down';
export type TranscriptScrollMagnitude = 'line' | 'page' | 'edge';

export interface TranscriptKeyboardScroll {
  direction: TranscriptScrollDirection;
  magnitude: TranscriptScrollMagnitude;
}

/** The subset of KeyboardEvent the decision needs (test-friendly). */
export interface TranscriptKeyboardScrollEvent {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  /** True while an IME composition is active (KeyboardEvent.isComposing). */
  isComposing?: boolean;
}

export interface TranscriptKeyboardScrollOptions {
  /** True when the keystroke's target is the composer (the typing surface). */
  textEntry: boolean;
  /** True when the composer currently holds a draft. */
  hasText: boolean;
  /**
   * The composer's live scroll geometry — the page keys CHAIN (B1): the
   * composer is a textarea capped at 220px that scrolls once a draft
   * outgrows it, so a draft that can still page keeps the key. Absent /
   * unknown geometry also keeps the key with the draft — typing is
   * protected by default.
   */
  composer?: TranscriptScrollView | null;
}

/**
 * Decide whether this keystroke should page the transcript, and by how much.
 * Null ⇒ the keystroke is not ours (typing, composition, a chord, inert key).
 */
export function transcriptKeyboardScroll(
  e: TranscriptKeyboardScrollEvent,
  opts: TranscriptKeyboardScrollOptions,
): TranscriptKeyboardScroll | null {
  if (e.isComposing) return null;
  if (e.ctrlKey || e.metaKey || e.altKey) return null;
  // PageUp/PageDown chain with the draft (review B1): while the composer's
  // own text can still page, the key is the draft's; at the draft's scroll
  // edges it chains to the transcript.
  if (e.key === 'PageDown' || e.key === 'PageUp') {
    if (opts.textEntry && opts.hasText && composerHoldsPageKey(opts.composer, e.key)) return null;
    return e.key === 'PageDown'
      ? { direction: 'down', magnitude: 'page' }
      : { direction: 'up', magnitude: 'page' };
  }
  if (opts.textEntry && opts.hasText) return null;
  // Home/End jump to the transcript's edges (End lands exactly on the last
  // screen, so it re-pins the view like the Jump-to-latest pill). With a
  // draft they are the caret's line gestures — covered by the draft gate
  // above; Shift+Home/End are selection gestures and stay native.
  if (e.key === 'Home') return e.shiftKey ? null : { direction: 'up', magnitude: 'edge' };
  if (e.key === 'End') return e.shiftKey ? null : { direction: 'down', magnitude: 'edge' };
  if (e.key === ' ') return { direction: e.shiftKey ? 'up' : 'down', magnitude: 'page' };
  if (!e.shiftKey) {
    if (e.key === 'ArrowDown') return { direction: 'down', magnitude: 'line' };
    if (e.key === 'ArrowUp') return { direction: 'up', magnitude: 'line' };
  }
  return null;
}

/**
 * Does the drafting composer still have a use for this page key? (B1.) The
 * page keys CHAIN: PageUp is the draft's while the draft is scrolled down,
 * PageDown while content remains below. A draft that cannot scroll (shorter
 * than the composer's 220px cap) holds neither, so both keys chain straight
 * through. Unknown geometry (no composer element) keeps the key with the
 * draft — typing is protected by default.
 */
function composerHoldsPageKey(composer: TranscriptScrollView | null | undefined, key: string): boolean {
  if (!composer) return true;
  if (key === 'PageUp') return composer.scrollTop > 0;
  return composer.scrollTop + composer.clientHeight < composer.scrollHeight - 1;
}

export interface TranscriptScrollView {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

/**
 * Next scrollTop for a move, clamped to [0, scrollHeight - clientHeight] —
 * pure so tests pin the amounts and the clamping. The page amount never
 * drops below the arrow step, so Space still does something in a short view.
 */
export function nextTranscriptScrollTop(
  view: TranscriptScrollView,
  move: TranscriptKeyboardScroll,
): number {
  const max = Math.max(0, view.scrollHeight - view.clientHeight);
  // Home/End land exactly on the edge — End on the last screen, which is
  // the pin's at-the-bottom state (the pill's keyboard twin re-pins).
  if (move.magnitude === 'edge') return move.direction === 'up' ? 0 : max;
  const page = Math.max(TRANSCRIPT_ARROW_STEP_PX, Math.round(view.clientHeight * TRANSCRIPT_PAGE_FRACTION));
  const step = move.magnitude === 'page' ? page : TRANSCRIPT_ARROW_STEP_PX;
  const next = view.scrollTop + (move.direction === 'up' ? -step : step);
  return Math.min(max, Math.max(0, next));
}

/**
 * Wire the pure rule to the chat view. `scrollerRef` is the transcript's
 * scroll container; `composerTextareaRef` is the composer's textarea (the
 * `textareaRef` ChatComposer already forwards) — read live, so the empty/
 * drafting decision and the page-key chaining never go stale against the
 * draft store or the draft's own scroll.
 */
export function useTranscriptKeyboardScroll(
  scrollerRef: RefObject<HTMLElement | null>,
  composerTextareaRef: RefObject<HTMLTextAreaElement | null>,
  onUserMove?: (move: TranscriptKeyboardScroll) => void,
): void {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      // A key the composer already consumed (slash picker, ghost suggestion,
      // Enter submit) is not ours to reinterpret.
      if (e.defaultPrevented) return;
      const scroller = scrollerRef.current;
      if (!scroller) return;
      const composer = composerTextareaRef.current;
      const target = e.target as Element | null;
      // The focused scroller scrolls itself natively (tabIndex on the
      // transcript) — never double-handle it.
      if (target === scroller) return;
      const inComposer = !!composer && target === composer;
      // Focus-less document (body / html — e.g. right after clicking a
      // message row) has no typing to protect, so its keys page the
      // transcript like a plain page's would.
      const unfocused = target === document.body || target === document.documentElement;
      if (!inComposer && !unfocused) return;
      const move = transcriptKeyboardScroll(e, {
        textEntry: inComposer,
        hasText: !!composer && composer.value.trim().length > 0,
        // Live geometry, so the page-key chaining (B1) never goes stale
        // against the draft's own scroll.
        composer: composer
          ? { scrollTop: composer.scrollTop, scrollHeight: composer.scrollHeight, clientHeight: composer.clientHeight }
          : null,
      });
      if (!move) return;
      e.preventDefault();
      onUserMove?.(move);
      scroller.scrollTop = nextTranscriptScrollTop(scroller, move);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [scrollerRef, composerTextareaRef, onUserMove]);
}

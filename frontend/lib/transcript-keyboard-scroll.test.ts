/**
 * Ticket db5dca7e — the pure decision table for transcript keyboard
 * scrolling (arrows / PageUp / PageDown / Space / Home / End). The
 * window-level wiring and the source contracts (class strings, tabIndex,
 * the CSS lane) are pinned in app/digby/transcript-a11y.db5dca7e.test.tsx.
 */
import { describe, expect, it } from 'vitest';

import {
  nextTranscriptScrollTop,
  transcriptKeyboardScroll,
  TRANSCRIPT_ARROW_STEP_PX,
  TRANSCRIPT_PAGE_FRACTION,
  type TranscriptKeyboardScrollEvent,
} from './transcript-keyboard-scroll';

const key = (init: Partial<TranscriptKeyboardScrollEvent>): TranscriptKeyboardScrollEvent => ({
  key: '',
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  shiftKey: false,
  ...init,
});

/** Focus in the composer, no draft — the reported case after every send. */
const emptyComposer = { textEntry: true, hasText: false } as const;
/** Focus in the composer, mid-draft — typing must win. */
const drafting = { textEntry: true, hasText: true } as const;
/** Focus outside the composer (body) — no typing to protect. */
const elsewhere = { textEntry: false, hasText: true } as const;

describe('db5dca7e — which keystrokes page the transcript', () => {
  it('empty composer: the arrows, Space and Shift+Space all page', () => {
    expect(transcriptKeyboardScroll(key({ key: 'ArrowDown' }), emptyComposer)).toEqual({ direction: 'down', magnitude: 'line' });
    expect(transcriptKeyboardScroll(key({ key: 'ArrowUp' }), emptyComposer)).toEqual({ direction: 'up', magnitude: 'line' });
    expect(transcriptKeyboardScroll(key({ key: ' ' }), emptyComposer)).toEqual({ direction: 'down', magnitude: 'page' });
    expect(transcriptKeyboardScroll(key({ key: ' ', shiftKey: true }), emptyComposer)).toEqual({ direction: 'up', magnitude: 'page' });
  });

  it('PageUp/PageDown CHAIN with a drafting composer (B1): the draft keeps them while its own text can still page', () => {
    // A draft taller than the 220px composer cap, scrolled mid-way.
    const tallMid = { scrollTop: 100, scrollHeight: 800, clientHeight: 220 };
    expect(transcriptKeyboardScroll(key({ key: 'PageDown' }), { ...drafting, composer: tallMid })).toBeNull();
    expect(transcriptKeyboardScroll(key({ key: 'PageUp' }), { ...drafting, composer: tallMid })).toBeNull();
  });

  it('at the draft scroll edges the page keys chain through to the transcript (B1)', () => {
    const atTop = { scrollTop: 0, scrollHeight: 800, clientHeight: 220 };
    // PageUp at the draft top: nothing of the draft left to page — chains.
    expect(transcriptKeyboardScroll(key({ key: 'PageUp' }), { ...drafting, composer: atTop })).toEqual({ direction: 'up', magnitude: 'page' });
    // PageDown at the draft top: content still below — the draft key.
    expect(transcriptKeyboardScroll(key({ key: 'PageDown' }), { ...drafting, composer: atTop })).toBeNull();
    const atBottom = { scrollTop: 580, scrollHeight: 800, clientHeight: 220 };
    expect(transcriptKeyboardScroll(key({ key: 'PageDown' }), { ...drafting, composer: atBottom })).toEqual({ direction: 'down', magnitude: 'page' });
    expect(transcriptKeyboardScroll(key({ key: 'PageUp' }), { ...drafting, composer: atBottom })).toBeNull();
  });

  it('a short draft (no scroll of its own) chains both page keys straight through', () => {
    const short = { scrollTop: 0, scrollHeight: 200, clientHeight: 220 };
    expect(transcriptKeyboardScroll(key({ key: 'PageDown' }), { ...drafting, composer: short })).toEqual({ direction: 'down', magnitude: 'page' });
    expect(transcriptKeyboardScroll(key({ key: 'PageUp' }), { ...drafting, composer: short })).toEqual({ direction: 'up', magnitude: 'page' });
  });

  it('unknown composer geometry keeps the page keys with the draft (typing is protected by default)', () => {
    expect(transcriptKeyboardScroll(key({ key: 'PageDown' }), drafting)).toBeNull();
    expect(transcriptKeyboardScroll(key({ key: 'PageUp' }), drafting)).toBeNull();
  });

  it('a draft protects Space and the arrows — typing wins', () => {
    expect(transcriptKeyboardScroll(key({ key: ' ' }), drafting)).toBeNull();
    expect(transcriptKeyboardScroll(key({ key: ' ', shiftKey: true }), drafting)).toBeNull();
    expect(transcriptKeyboardScroll(key({ key: 'ArrowDown' }), drafting)).toBeNull();
    expect(transcriptKeyboardScroll(key({ key: 'ArrowUp' }), drafting)).toBeNull();
  });

  it('Home/End jump the transcript edges — End is the keyboard twin of the Jump-to-latest pill', () => {
    expect(transcriptKeyboardScroll(key({ key: 'Home' }), emptyComposer)).toEqual({ direction: 'up', magnitude: 'edge' });
    expect(transcriptKeyboardScroll(key({ key: 'End' }), emptyComposer)).toEqual({ direction: 'down', magnitude: 'edge' });
    expect(transcriptKeyboardScroll(key({ key: 'Home' }), elsewhere)).toEqual({ direction: 'up', magnitude: 'edge' });
    expect(transcriptKeyboardScroll(key({ key: 'End' }), elsewhere)).toEqual({ direction: 'down', magnitude: 'edge' });
  });

  it('Home/End with a draft stay the caret gestures; Shift+Home/End stay selection gestures', () => {
    expect(transcriptKeyboardScroll(key({ key: 'Home' }), drafting)).toBeNull();
    expect(transcriptKeyboardScroll(key({ key: 'End' }), drafting)).toBeNull();
    expect(transcriptKeyboardScroll(key({ key: 'Home' }), { ...drafting, composer: { scrollTop: 0, scrollHeight: 200, clientHeight: 220 } })).toBeNull();
    expect(transcriptKeyboardScroll(key({ key: 'Home', shiftKey: true }), emptyComposer)).toBeNull();
    expect(transcriptKeyboardScroll(key({ key: 'End', shiftKey: true }), elsewhere)).toBeNull();
  });

  it('focus outside the composer: the arrows and Space page (no typing to protect)', () => {
    expect(transcriptKeyboardScroll(key({ key: 'ArrowDown' }), elsewhere)).toEqual({ direction: 'down', magnitude: 'line' });
    expect(transcriptKeyboardScroll(key({ key: 'ArrowUp' }), elsewhere)).toEqual({ direction: 'up', magnitude: 'line' });
    expect(transcriptKeyboardScroll(key({ key: ' ' }), elsewhere)).toEqual({ direction: 'down', magnitude: 'page' });
  });

  it('IME composition owns every key (Space commits CJK composition; arrows move the candidate window)', () => {
    expect(transcriptKeyboardScroll(key({ key: ' ', isComposing: true }), emptyComposer)).toBeNull();
    expect(transcriptKeyboardScroll(key({ key: 'ArrowDown', isComposing: true }), emptyComposer)).toBeNull();
    expect(transcriptKeyboardScroll(key({ key: 'PageDown', isComposing: true }), drafting)).toBeNull();
  });

  it('modifier chords are never paging (Cmd+K search, Ctrl+Space IME toggle, Alt+Space window menu)', () => {
    expect(transcriptKeyboardScroll(key({ key: ' ', ctrlKey: true }), emptyComposer)).toBeNull();
    expect(transcriptKeyboardScroll(key({ key: ' ', metaKey: true }), emptyComposer)).toBeNull();
    expect(transcriptKeyboardScroll(key({ key: ' ', altKey: true }), emptyComposer)).toBeNull();
    expect(transcriptKeyboardScroll(key({ key: 'PageDown', altKey: true }), emptyComposer)).toBeNull();
  });

  it('Shift+Arrow stays a selection gesture; every other key is inert', () => {
    expect(transcriptKeyboardScroll(key({ key: 'ArrowDown', shiftKey: true }), emptyComposer)).toBeNull();
    expect(transcriptKeyboardScroll(key({ key: 'ArrowUp', shiftKey: true }), elsewhere)).toBeNull();
    expect(transcriptKeyboardScroll(key({ key: 'Enter' }), emptyComposer)).toBeNull();
    expect(transcriptKeyboardScroll(key({ key: 'a' }), emptyComposer)).toBeNull();
    expect(transcriptKeyboardScroll(key({ key: 'Escape' }), emptyComposer)).toBeNull();
  });
});

describe('db5dca7e — scroll amount and clamping', () => {
  const view = (scrollTop: number, clientHeight = 600, scrollHeight = 5000) => ({ scrollTop, clientHeight, scrollHeight });

  it('a line moves TRANSCRIPT_ARROW_STEP_PX', () => {
    expect(nextTranscriptScrollTop(view(1000), { direction: 'down', magnitude: 'line' })).toBe(1000 + TRANSCRIPT_ARROW_STEP_PX);
    expect(nextTranscriptScrollTop(view(1000), { direction: 'up', magnitude: 'line' })).toBe(1000 - TRANSCRIPT_ARROW_STEP_PX);
  });

  it('a page moves ~90% of the scroller viewport height', () => {
    expect(nextTranscriptScrollTop(view(1000), { direction: 'down', magnitude: 'page' })).toBe(1000 + Math.round(600 * TRANSCRIPT_PAGE_FRACTION));
    expect(nextTranscriptScrollTop(view(1000), { direction: 'up', magnitude: 'page' })).toBe(1000 - Math.round(600 * TRANSCRIPT_PAGE_FRACTION));
  });

  it('clamps at both ends — never negative, never past the last screen', () => {
    expect(nextTranscriptScrollTop(view(20), { direction: 'up', magnitude: 'page' })).toBe(0);
    expect(nextTranscriptScrollTop(view(4460), { direction: 'down', magnitude: 'page' })).toBe(4400);
  });

  it('an edge move (Home/End) lands exactly on the top / the last screen', () => {
    expect(nextTranscriptScrollTop(view(1000), { direction: 'up', magnitude: 'edge' })).toBe(0);
    expect(nextTranscriptScrollTop(view(1000), { direction: 'down', magnitude: 'edge' })).toBe(4400);
    // A degenerate view (nothing to scroll) stays at zero either way.
    expect(nextTranscriptScrollTop(view(0, 600, 600), { direction: 'down', magnitude: 'edge' })).toBe(0);
  });

  it('the page amount never drops below the arrow step, but a short scroller still clamps to zero', () => {
    // A 60px view would otherwise compute a 54px page — below the 80px floor.
    expect(nextTranscriptScrollTop(view(0, 60, 2000), { direction: 'down', magnitude: 'page' })).toBe(TRANSCRIPT_ARROW_STEP_PX);
    // Nothing to scroll: max is 0, so every move lands on 0.
    expect(nextTranscriptScrollTop(view(0, 120, 90), { direction: 'down', magnitude: 'page' })).toBe(0);
  });
});

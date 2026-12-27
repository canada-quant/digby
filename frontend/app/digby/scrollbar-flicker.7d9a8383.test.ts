/**
 * Ticket 7d9a8383 — "scroll bar appear reappear flickers on desktop".
 *
 * THE BUG: while a reply streams, the transcript's scrollbar visibly toggles
 * on/off, and every toggle shifts the whole column sideways.
 *
 * THE MECHANISM: globals.css styles the native scrollbar (`scrollbar-width:
 * thin` plus the `::-webkit-scrollbar` fallback), so Chromium paints a CLASSIC
 * scrollbar that occupies layout space rather than an overlay drawn on top of
 * the content. A scroller that does not reserve that lane loses width the
 * instant its content starts overflowing — so the transcript's centered
 * reading column re-wraps, which changes the column's HEIGHT, which moves the
 * very scrollHeight-vs-clientHeight comparison that decided to show the bar.
 * A mid-stream height change is thereby doubled into a bar pop PLUS a
 * horizontal re-wrap of the whole column. That is the reported flicker.
 *
 * THE FIX: reserve the gutter (`scrollbar-gutter: stable`) on the chat
 * transcript scrollers via the one documented utility `.scrollbar-stable`, so
 * the bar's presence is layout-neutral — it may come and go without touching
 * content width or re-wrapping the prose.
 *
 * SCOPE NOTE (honest): the gutter removes the *width/height coupling and the
 * re-wrap*, not the bar's existence. A transcript whose total height crosses
 * the overflow threshold still shows a bar. Reserving the lane is what makes
 * that crossing visually quiet instead of a whole-column shift.
 *
 * These are source pins — the repo's idiom for layout invariants only a real
 * browser can observe (see app/p2-measure-touch-pins.test.ts,
 * app/p3-token-guards.test.ts, and the class-string pin at
 * app/digby/c1-convergence-smoke.test.tsx:449). A jsdom test cannot
 * measure a scrollbar.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { fileURLToPath } from 'url';

// This file lives in app/digby/, so the frontend root is two levels up.
const FRONTEND_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const read = (rel: string): string => readFileSync(join(FRONTEND_ROOT, rel), 'utf8');

const GLOBALS = read('app/globals.css');
const VIEW = read('app/digby/components/CodeSessionView.tsx');
const QA_CARD = read('app/digby/components/ClarifyingQaCard.tsx');
const SUPERVISOR = read('app/digby/management/SupervisorChatTab.tsx');

describe('7d9a8383 — the chat scrollbar is layout-neutral (no flicker)', () => {
  it('globals.css defines .scrollbar-stable as scrollbar-gutter: stable', () => {
    const rule = /\.scrollbar-stable\s*\{[^}]*\}/.exec(GLOBALS);
    expect(rule, '.scrollbar-stable rule must exist in app/globals.css').not.toBeNull();
    expect(rule![0]).toContain('scrollbar-gutter: stable');
  });

  it('globals.css still draws a space-taking scrollbar (why the gutter is required)', () => {
    // If this ever becomes an overlay/no-space bar the gutter turns into a
    // 10px indent — but until then, removing the gutter restores the flicker.
    // If you change that styling, revisit BOTH this pin and .scrollbar-stable.
    expect(GLOBALS).toMatch(/::-webkit-scrollbar\s*\{[^}]*width:\s*10px/);
  });

  it('the main transcript scroller reserves the gutter', () => {
    // Pin the whole class string (the c1-convergence-smoke idiom) rather than
    // slicing JSX up to the next '>', which a `=>` handler would truncate.
    expect(VIEW).toContain('overflow-y-auto overflow-x-hidden scrollbar-stable scrollbar-lg px-4 sm:px-6 pb-16');
  });

  it('the supervisor thread scroller reserves the gutter', () => {
    expect(SUPERVISOR).toContain('overflow-y-auto rounded-md border border-border bg-muted/20 px-3 py-3 scrollbar-stable');
  });

  it('the supervisor live-parts cap reserves the gutter (it streams inside the thread)', () => {
    // AssistantParts renders here WHILE the run streams — the same toggle, one
    // max-h-64 away from the thread scroller above it.
    expect(SUPERVISOR).toContain('max-h-64 overflow-y-auto scrollbar-stable pr-1');
  });

  it('the ask_user question card reserves the gutter (streamed markdown under a cap)', () => {
    expect(QA_CARD).toContain('max-h-[45vh] overflow-y-auto scrollbar-stable px-4 pb-1');
    expect(QA_CARD).toContain('max-h-[45vh] divide-y divide-line/60 overflow-y-auto scrollbar-stable px-4 py-2');
  });

  it('the utility is a real gutter, not overridden back to auto', () => {
    // A `scrollbar-gutter: auto` or a Tailwind scrollbar-gutter-auto utility
    // would neuter the reservation without touching the class names above.
    for (const source of [GLOBALS, VIEW, SUPERVISOR, QA_CARD]) {
      expect(source).not.toContain('scrollbar-gutter: auto');
      expect(source).not.toContain('scrollbar-gutter-auto');
    }
  });
});
/**
 * DepthPill / DepthChipRow render pins (Depth UX, 2026-09-26 — Module C).
 * Same react-dom/server idiom as PatiencePicker.test.tsx (node-environment
 * vitest, no jsdom): the SSR markup is what these pins target; the state
 * machine itself is pinned in lib/depth-ux.test.ts.
 */

import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { DepthChipRow, DepthPill, MinimalRevisionNote } from './DepthPill';
import { ESCALATE_LABEL, SIGNIN_DEEPER_LABEL } from '@/lib/depth-ux';

const MSG = '11111111-1111-4111-8111-111111111111';
const pill = (props: Parameters<typeof DepthPill>[0]) => renderToStaticMarkup(createElement(DepthPill, props));
const chips = (props: Parameters<typeof DepthChipRow>[0]) => renderToStaticMarkup(createElement(DepthChipRow, props));

describe('DepthPill — one pill, four visible states', () => {
  it('null state renders nothing (legacy backend / skipped)', () => {
    expect(pill({ state: null })).toBe('');
  });

  it('a Quick-lane answer renders the quiet Quick pill (fixed copy, no button)', () => {
    const html = pill({ state: { kind: 'quick' } });
    expect(html).toContain('data-depth-pill="quick"');
    expect(html).toContain('Quick answer');
    expect(html).not.toContain('<button');
  });

  it('checking / checked / interrupted carry their fixed copy and data-depth-pill markers', () => {
    expect(pill({ state: { kind: 'checking' } })).toContain('data-depth-pill="checking"');
    expect(pill({ state: { kind: 'checking' } })).toContain('Checking…');
    expect(pill({ state: { kind: 'checked' } })).toContain('data-depth-pill="checked"');
    expect(pill({ state: { kind: 'checked' } })).toContain('Checked ✓');
    const interrupted = pill({ state: { kind: 'interrupted' }, onDigDeeper: () => {} });
    expect(interrupted).toContain('data-depth-pill="interrupted"');
    expect(interrupted).toContain('Check didn’t finish');
    expect(interrupted).toContain('Dig deeper to retry');
    // no retry handler ⇒ no retry link
    expect(pill({ state: { kind: 'interrupted' } })).not.toContain('Dig deeper to retry');
  });

  it('updated counts corrections and offers "what changed" only when there is something to show', () => {
    const two = pill({ state: { kind: 'updated', changed: ['price 12 → 14', 'date'] }, previousContent: 'old', currentContent: 'new' });
    expect(two).toContain('data-depth-pill="updated"');
    expect(two).toContain('Updated');
    expect(two).toContain('2 corrections');
    expect(two).toContain('what changed');
    expect(two).toContain('aria-expanded="false"'); // collapsed until tapped
    const one = pill({ state: { kind: 'updated', changed: ['x'] } });
    expect(one).toContain('1 correction');
    // legacy revision rows: no changed list and no previous content → nothing to expand
    const bare = pill({ state: { kind: 'updated', changed: [] } });
    expect(bare).not.toContain('what changed');
  });

  it('the checker is named by SEAT label, never a vendor', () => {
    const html = pill({ state: { kind: 'checking' }, checkerLabel: 'Double Checker' });
    expect(html).toContain('Double Checker is still working');
    expect(html).not.toMatch(/deepseek|glm|kimi/i);
  });
});

/**
 * Ticket dd6c9096 (owner report 2026-11-07): during an Ensemble run the landed
 * answer is reconciled IN PLACE (chat-agent/late-crosscheck.ts). Full mode
 * named that swap via TransparencyPill — which CodeSessionView gates on
 * `!minimal`, and minimal is what every non-admin sees. So the reader who
 * complained got a silent mutation. MinimalRevisionNote is that audience's
 * marker: it names the revision and shows the diff, and it must NOT leak the
 * harness machinery the minimal view deliberately withholds.
 */
describe('MinimalRevisionNote — the minimal viewer\'s revision marker (dd6c9096)', () => {
  const note = (props: Parameters<typeof MinimalRevisionNote>[0]) => renderToStaticMarkup(createElement(MinimalRevisionNote, props));

  it('nothing at all unless the answer was actually REVISED', () => {
    expect(note({ state: null })).toBe('');
    // Nothing changed yet / the answer the reader has is the one that shipped.
    expect(note({ state: { kind: 'checking' } })).toBe('');
    expect(note({ state: { kind: 'checked' } })).toBe('');
    expect(note({ state: { kind: 'quick' } })).toBe('');
    expect(note({ state: { kind: 'interrupted' } })).toBe('');
  });

  it('a revised answer says so, in plain words, collapsed until tapped', () => {
    const html = note({ state: { kind: 'updated', changed: [] }, previousContent: 'old text', currentContent: 'new text' });
    expect(html).toContain('data-revision-note');
    expect(html).toContain('Updated after it appeared');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('data-revision-diff'); // expanded only on tap
  });

  it('one correction and the before/now pair are reachable from the marker', () => {
    const html = note({ state: { kind: 'updated', changed: ['price 12 → 14'] }, previousContent: 'old text', currentContent: 'new text', defaultOpen: true });
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('data-revision-diff');
    expect(html).toContain('<li>price 12 → 14</li>');
    expect(html).toContain('Before');
    expect(html).toContain('Now');
    expect(html).toContain('old text');
    expect(html).toContain('new text');
  });

  it('an expanded revision with ONLY a changed-list renders the list and no empty Before/Now pair', () => {
    const html = note({ state: { kind: 'updated', changed: ['x'] }, defaultOpen: true });
    expect(html).toContain('<li>x</li>');
    expect(html).not.toContain('Before');
  });

  it('a revision with neither a changed-list nor previous content renders no dead expander', () => {
    const html = note({ state: { kind: 'updated', changed: [] } });
    expect(html).toContain('Updated after it appeared');
    expect(html).toContain('disabled=""');
    expect(html).not.toContain('aria-expanded');
  });

  it('never leaks model / seat / harness machinery into a minimal surface', () => {
    const html = note({ state: { kind: 'updated', changed: ['x'] }, previousContent: 'a', currentContent: 'b' });
    expect(html).not.toMatch(/deepseek|glm|kimi|qwen/i);
    expect(html).not.toMatch(/Double Checker|Triple Checker|models?\b|tokens?|spend|cost/i);
  });
});

describe('DepthChipRow — the single Dig deeper control', () => {
  it('renders nothing without a chip', () => {
    expect(chips({ chip: null })).toBe('');
  });

  it('escalate chip: label, rung marker, eta + quota hint on the research rung', () => {
    const html = chips({
      chip: { kind: 'escalate', label: ESCALATE_LABEL, escalationOf: MSG, nextRung: 'research', etaText: 'as long as it needs' },
      quota: { remaining: 1, limit: 2, allowed: true, authenticated: true },
    });
    expect(html).toContain('data-depth-chip="escalate"');
    expect(html).toContain('data-next-rung="research"');
    expect(html).toContain(ESCALATE_LABEL);
    expect(html).toContain('as long as it needs');
    expect(html).toContain('1/2 deeper looks left today');
    expect(html).not.toContain('disabled=""');
  });

  it('the research rung is disabled when the daily quota is exhausted; verify never is', () => {
    const out = { remaining: 0, limit: 2, allowed: false, authenticated: true };
    expect(chips({ chip: { kind: 'escalate', label: ESCALATE_LABEL, escalationOf: MSG, nextRung: 'research' }, quota: out })).toContain('disabled=""');
    expect(chips({ chip: { kind: 'escalate', label: ESCALATE_LABEL, escalationOf: MSG, nextRung: 'verify' }, quota: out })).not.toContain('disabled=""');
    // and while a turn streams
    expect(chips({ chip: { kind: 'escalate', label: ESCALATE_LABEL, escalationOf: MSG, nextRung: 'verify' }, disabled: true })).toContain('disabled=""');
  });

  it('guests get the sign-in affordance as a link to the login page', () => {
    const html = chips({ chip: { kind: 'signin_deeper', label: SIGNIN_DEEPER_LABEL } });
    expect(html).toContain('data-depth-chip="signin_deeper"');
    expect(html).toContain('href="/login"');
    expect(html).toContain(SIGNIN_DEEPER_LABEL);
    expect(html).not.toContain(ESCALATE_LABEL);
  });

  it('the pill labels never wrap onto a second line (ticket e7be64e7)', () => {
    // A pill is a fixed-height capsule: "Sign in for a deeper look" is 25
    // characters, and without whitespace-nowrap a phone-width bubble splits it
    // across two lines — the cramped-pill class the owner reported as "very
    // poor ui design". Pinned on the RENDERED pill, not the source string.
    const signin = chips({ chip: { kind: 'signin_deeper', label: SIGNIN_DEEPER_LABEL } });
    const anchor = signin.match(/<a [^>]*href="\/login"[^>]*>/);
    expect(anchor, `no signin pill anchor in: ${signin}`).not.toBeNull();
    expect(anchor![0]).toContain('whitespace-nowrap');

    // The status pill carries the same contract (its copy is short today, but
    // the class is what keeps a future longer label on one line).
    const quick = pill({ state: { kind: 'quick' } });
    const span = quick.match(/<span [^>]*>/);
    expect(span, `no status pill span in: ${quick}`).not.toBeNull();
    expect(span![0]).toContain('whitespace-nowrap');
  });
});

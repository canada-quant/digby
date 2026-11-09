/**
 * Guest sign-up CTA typography (feedback ticket e7be64e7 — "the word create in
 * this guest chat wraps to the next line").
 *
 * WHAT BROKE: every anonymous chat answers an account-gated request with the
 * doctrine's one-sentence CTA, which IS this markdown link —
 * `[Create a free account](/login?signup=true)` (backend
 * capability-doctrine.ts GUEST_SIGNUP_LINK). markdown-content.tsx rendered
 * prose anchors with Tailwind `break-all` = `word-break: break-all`, which
 * permits a line break between ANY two characters: in a narrow guest bubble the
 * label was chopped ("Create" isolated / split) instead of wrapping at its
 * spaces. Prose must break at SPACES; only an unbreakable token (a bare URL)
 * may break mid-word, and `overflow-wrap: break-word` gives exactly that.
 *
 * SECOND DEFECT, same CTA: `/login` was not an in-app link, so the sign-up CTA
 * fell through to the external branch (`target="_blank"`) — it spawned a whole
 * second copy of the app instead of navigating in the current tab. `/login` is
 * an in-app route and belongs in the same-tab branch. (Note: same tab only —
 * the CTA carries no `redirect`/guest-session id, so a guest still lands on the
 * chat home and the server-side guest context does not follow them across the
 * sign-up; that continuity gap is pre-existing and NOT addressed here.)
 *
 * Mutation-checked: restoring `break-all` on the anchor fails the wrap cases;
 * dropping `login` from INTERNAL_APP_LINK_RE fails the same-tab cases.
 *
 * SCOPE HONESTY: these pin the rendered CLASS CONTRACT and the link-target
 * branch. They do not observe layout (no browser in this suite) — the layout
 * claim rests on the CSS: `word-break: break-all` (removed) permits a break
 * between any two characters; `overflow-wrap: break-word` only breaks a word
 * that cannot fit a line by itself, so a multi-word label wraps at its spaces.
 */

import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { MarkdownContent } from './markdown-content';
import { isInternalAppLink } from '@/lib/session-links';

const render = (md: string) =>
  renderToStaticMarkup(createElement(MarkdownContent, null, md));

/** The doctrine's exact CTA, in the sentence shape the model emits. */
const GUEST_CTA_MD =
  "To set up a recurring message I'll need you signed in — [Create a free account](/login?signup=true), it takes a few seconds.";

/** The anchor for the CTA, whatever else the renderer puts around it. */
function ctaAnchor(html: string): string {
  const m = html.match(/<a [^>]*href="\/login\?signup=true"[^>]*>/);
  expect(m, `no CTA anchor in: ${html}`).not.toBeNull();
  return m![0];
}

describe('guest sign-up CTA — prose links wrap at spaces (ticket e7be64e7)', () => {
  it('the CTA label is rendered whole, never pre-broken', () => {
    const html = render(GUEST_CTA_MD);
    // Guards the JOIN: the label is ONE text node, so a renderer change that
    // split the label into per-word nodes/injected elements (which would let a
    // wrapper pick its own break points) is caught here. The WRAPPING itself is
    // CSS, asserted by the class-contract cases below — this case cannot and
    // does not prove layout.
    expect(html).toContain('>Create a free account</a>');
  });

  it('the prose anchor does NOT use word-break: break-all (which splits words mid-character)', () => {
    const html = render(GUEST_CTA_MD);
    const anchor = ctaAnchor(html);
    // break-all is the defect: it allows a break between any two characters,
    // so "Create" can be isolated or cut in a narrow guest bubble.
    expect(anchor).not.toContain('break-all');
    // Space-respecting wrapping instead. break-word still lets a lone
    // unbreakable token (a bare URL) break rather than overflow the bubble
    // (ticket 36714dda — the overflow bug break-all was introduced to fix).
    expect(anchor).toContain('[overflow-wrap:break-word]');
  });

  it('every prose anchor inherits the same wrap contract (internal + external)', () => {
    const html = render(
      'See [the account page](/account) and [external docs](https://example.com/docs), then [help](/help).',
    );
    const anchors = html.match(/<a [^>]*>/g) ?? [];
    expect(anchors.length).toBe(3);
    for (const a of anchors) {
      expect(a, `anchor missing the wrap contract: ${a}`).toContain('[overflow-wrap:break-word]');
      expect(a, `anchor still uses break-all: ${a}`).not.toContain('break-all');
    }
  });

  it('a code span keeps break-all (a long token must not stretch the bubble)', () => {
    // The inline-code style is deliberately break-all and is NOT part of this
    // fix — pinning it stops a later "remove all break-all" sweep from
    // reintroducing the mobile overflow (36714dda).
    const html = render('`aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`');
    expect(html).toContain('break-all');
  });
});

describe('guest sign-up CTA — same tab, no duplicate app (ticket e7be64e7)', () => {
  it('/login is an in-app route', () => {
    expect(isInternalAppLink('/login')).toBe(true);
    expect(isInternalAppLink('/login?signup=true')).toBe(true);
    expect(isInternalAppLink('/login#signup')).toBe(true);
  });

  it('a lookalike path is NOT swallowed by the /login rule', () => {
    expect(isInternalAppLink('/loginfoo')).toBe(false);
    expect(isInternalAppLink('/login-help')).toBe(false);
    expect(isInternalAppLink('https://evil.example/login')).toBe(false);
  });

  it('the CTA renders as a same-tab anchor (no target=_blank)', () => {
    const anchor = ctaAnchor(render(GUEST_CTA_MD));
    expect(anchor).not.toContain('target="_blank"');
    expect(anchor).not.toContain('noopener');
    expect(anchor).toContain('href="/login?signup=true"');
  });

  it('a genuinely external link still opens a new tab', () => {
    const html = render('[docs](https://example.com/docs)');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
  });
});
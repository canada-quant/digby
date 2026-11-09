/**
 * Ticket ba5cee97 — "i clicked send and then it said sent then when i went to a
 * new chat and back here it doesn't show sent anymore… also another duplicate
 * chat spawned or it sent the message again in a new session???"
 *
 * TWO INDEPENDENT DEFECTS, ONE REPORT. This file is the frontend half.
 *
 *   (1) VOLATILE "SENT". The email confirm card's `cardState` was useState, and
 *       the send route persisted nothing, so every remount re-parsed the
 *       [SEND_EMAIL] draft out of the stored message and offered Send AGAIN
 *       over an email that had already gone out.
 *
 *       The FIRST attempt at this fix seeded the state from the prop
 *       (`useState(sentAt ? 'sent' : 'preview')`) and an independent review
 *       correctly refuted it: the card lives inside a row keyed by the message
 *       id, so the component instance SURVIVES a data refresh and the
 *       initializer only ever runs once — against the first paint's `sentAt`.
 *       That first paint is routinely the unstamped one (the plain transcript
 *       snapshot paints the PRE-send rows before the authoritative fetch
 *       replaces them), so the seed reproduced the very bug it was meant to fix.
 *       The state is now DERIVED (`resolveEmailCardState`), and this file tests
 *       that function behaviourally — not by matching source text.
 *
 *   (2) DUPLICATE CHAT. `handleSendMessageInner` awaits POST /chats before it
 *       clears the draft, and the home composer passes no `submitPending`, so
 *       the Send button stayed live through the whole await: a second
 *       click/Enter re-entered the create path and produced a SECOND chat from
 *       the same text. That half is a wiring property of a 5,900-line page, so
 *       it is pinned with SOURCE anchors (the p1-shell-pins idiom — stable
 *       identifiers, never line numbers).
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';

import { resolveEmailCardState } from './components/code-transcript';

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

function region(src: string, from: string, to: string): string {
  const a = src.indexOf(from);
  expect(a, `anchor ${JSON.stringify(from)} missing`).toBeGreaterThanOrEqual(0);
  const b = src.indexOf(to, a + from.length);
  expect(b, `anchor ${JSON.stringify(to)} missing after ${JSON.stringify(from)}`).toBeGreaterThan(a);
  return src.slice(a, b);
}

describe('resolveEmailCardState — the persisted stamp, not a one-shot seed (ba5cee97)', () => {
  const STAMP = '2026-11-08T07:10:16.000Z';

  it('an unstamped card with no interaction is the ORIGINAL preview — behaviour unchanged', () => {
    expect(resolveEmailCardState(undefined, null)).toBe('preview');
  });

  it('a persisted stamp opens the card in "sent" on every render', () => {
    expect(resolveEmailCardState(STAMP, null)).toBe('sent');
    // The regression: called again with the same inputs (what a re-render does)
    // it must STILL be 'sent'. A useState seed would have frozen the first
    // answer and this assertion is what makes the difference observable.
    expect(resolveEmailCardState(STAMP, null)).toBe('sent');
  });

  it('the stamp ARRIVING LATE promotes the card — the snapshot-first paint case', () => {
    // This is the sequence the snapshot cache produces: the row paints without
    // a stamp, then the authoritative fetch lands with one. Deriving means the
    // second call sees the new prop; seeding meant it never did.
    expect(resolveEmailCardState(undefined, null)).toBe('preview');
    expect(resolveEmailCardState(STAMP, null)).toBe('sent');
  });

  it('a local interaction in THIS mount wins over the stamp (it is newer information)', () => {
    // The user just clicked Send — show "sending" while the request is out,
    // even though the row has no stamp yet.
    expect(resolveEmailCardState(undefined, 'sending')).toBe('sending');
    expect(resolveEmailCardState(undefined, 'sent')).toBe('sent');
    expect(resolveEmailCardState(undefined, 'editing')).toBe('editing');
    expect(resolveEmailCardState(undefined, 'cancelled')).toBe('cancelled');
    // …and it still wins once the stamp lands, so a cancelled draft never
    // suddenly flips back to "Email sent!".
    expect(resolveEmailCardState(STAMP, 'cancelled')).toBe('cancelled');
  });

  it('a FAILED send falls back to preview rather than claiming a send', () => {
    // The send handler resets to 'preview' on throw; the row has no stamp, so
    // the card must not read as sent.
    expect(resolveEmailCardState(undefined, 'preview')).toBe('preview');
  });
});

describe('the card reads the stamp and forwards provenance (ba5cee97)', () => {
  const TRANSCRIPT = read('./components/code-transcript.tsx');
  const CARD = region(TRANSCRIPT, 'export function PlainEmailCard({', 'export function PlainSourcesRow(');

  it('the card DERIVES its state — it must not seed useState from the prop', () => {
    expect(CARD).toContain('resolveEmailCardState(sentAt, localCardState)');
    // The regression that review caught: a useState initializer reading sentAt.
    expect(CARD).not.toMatch(/useState<[^>]*>\(sentAt \?/);
  });

  it('the card forwards the drafting row provenance so the backend can stamp it', () => {
    expect(CARD).toContain('chatId, messageId');
    expect(CARD).toMatch(/\.\.\.\(chatId && \{ chatId \}\)/);
    expect(CARD).toMatch(/\.\.\.\(messageId && \{ messageId \}\)/);
  });
});

describe('every render site passes the provenance and the stamp (ba5cee97)', () => {
  const VIEW = read('./components/CodeSessionView.tsx');

  it('BOTH render paths pass chatId/messageId/sentAt — a card reached via parts is not exempt', () => {
    const CARD_TAG = /<PlainEmailCard\b[^>]*\/>/;
    const fromParts = region(VIEW, 'const { parts: shownParts, emailDraft } = extractEmailFromParts', '})()');
    const partsCard = fromParts.match(CARD_TAG)?.[0];
    expect(partsCard, 'the parts render path lost its email card').toBeTruthy();
    expect(partsCard).toMatch(/chatId=\{chatId/);
    expect(partsCard).toMatch(/messageId=\{m\.id\}/);
    expect(partsCard).toMatch(/sentAt=\{m\.plainMeta\?\.emailSent\?\.at/);

    const fromContent = region(VIEW, 'const { cleanText, emailDraft } = parseEmailDraft(m.content);', '})()');
    const contentCard = fromContent.match(CARD_TAG)?.[0];
    expect(contentCard, 'the content render path lost its email card').toBeTruthy();
    expect(contentCard).toMatch(/chatId=\{chatId/);
    expect(contentCard).toMatch(/messageId=\{m\.id\}/);
    expect(contentCard).toMatch(/sentAt=\{m\.plainMeta\?\.emailSent\?\.at/);
  });

  it('NO bare card remains (any form) — a card without the stamp re-offers Send', () => {
    // Deliberately tolerant of formatting: catch a card with NO props beyond
    // the draft, whether it is one line or several.
    const everyCard = VIEW.match(/<PlainEmailCard\b[\s\S]*?\/>/g) || [];
    expect(everyCard.length, 'expected both render sites to be found').toBeGreaterThanOrEqual(2);
    const missing = everyCard.filter(c => !/sentAt=/.test(c));
    expect(missing, `a card without sentAt re-offers Send over a sent email: ${missing.join(' | ')}`).toEqual([]);
  });
});

describe('home-composer send is one-shot — the duplicate-chat spawn (ba5cee97)', () => {
  const PAGE = read('./page.tsx');
  const SEND = region(PAGE, 'const handleSendMessage = useCallback(', '// Fire pending news prompt');

  it('latches BEFORE dispatching and releases in `finally` (never a stuck latch)', () => {
    const guard = SEND.indexOf('if (sendInFlightRef.current) return;');
    const dispatch = SEND.indexOf('await handleSendMessageInner(');
    expect(guard, 'the re-entrancy guard is missing from the send wrapper').toBeGreaterThanOrEqual(0);
    expect(dispatch).toBeGreaterThan(guard);
    expect(SEND).toContain('sendInFlightRef.current = true;');
    // A throw must re-open the composer, or one failed send freezes it for the
    // rest of the session.
    expect(SEND).toMatch(/finally\s*\{\s*sendInFlightRef\.current = false;/);
  });

  it('the latch is a ref, not state — state is async and would race the second click', () => {
    expect(PAGE).toContain('const sendInFlightRef = useRef(false);');
    expect(SEND).toContain('sendInFlightRef.current');
    expect(PAGE).not.toContain('setSendInFlight');
  });

  it('the non-gesture dispatch (pending news follow-up) rides the same latched wrapper', () => {
    const news = region(PAGE, '// Fire pending news prompt after startNewChat()', '// (C3 deletion pass');
    expect(news).toContain('handleSendMessage(');
    expect(news).not.toContain('handleSendMessageInner(');
  });
});

describe('the wire carries the provenance the stamp needs (ba5cee97)', () => {
  const API = read('../../lib/api/crossmodel.ts');
  const CODING = read('../../lib/api/coding.ts');

  it('sendEmail accepts chatId/messageId', () => {
    const fn = region(API, 'sendEmail: async (payload: {', 'const response = await apiClient.post');
    expect(fn).toContain('chatId?:');
    expect(fn).toContain('messageId?:');
  });

  it('PlainMessageMeta carries the persisted emailSent stamp the view reads', () => {
    expect(CODING).toMatch(/emailSent\?: \{ at: string;/);
  });
});
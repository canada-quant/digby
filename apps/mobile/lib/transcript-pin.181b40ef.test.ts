/// <reference types="node" />
/**
 * Ticket 181b40ef — REPLAY of the mobile chat screen's streaming-scroll
 * defect. Owner report: "when i try and read this chat as it generates it
 * jumps all around and i can't read it as it continues". The pre-fix FlatList
 * ran `onContentSizeChange → scrollToEnd({animated:true})` UNCONDITIONALLY, so
 * every streamed chunk (and every markdown re-render that grew the live row)
 * force-landed the viewport on the newest token: a reader scrolled up was
 * yanked back within a second, and the per-chunk animated scroll fought the
 * reader's own pan gesture. These tests replay that session's decision
 * sequence against the pin rule (apps/mobile/lib/transcript-pin.ts — the
 * mobile twin of the web's frontend/lib/transcript-pin.ts, whose constants
 * and decision order this file pins in lockstep).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  NEAR_BOTTOM_PX,
  PROGRAMMATIC_SCROLL_WINDOW_MS,
  UP_GESTURE_WINDOW_MS,
  USER_DOWN_GESTURE_WINDOW_MS,
  decideCappedTurnScroll,
  decideTranscriptPin,
  followTarget,
  followsContentGrowth,
  initialTranscriptPinState,
  isTempTurnKey,
  isTurnAnchorReleased,
  isValidCellTop,
  markProgrammaticScroll,
  shouldHoldCappedTurnAnchor,
  shouldScrollToTarget,
  turnAnchorIndex,
  type TranscriptPinState,
} from './transcript-pin';

/** A scroll-event sample (viewport 800px on a 5000px transcript: bottom = 4200). */
const S = (scrollTop: number, scrollHeight = 5000, now = 0) => ({
  scrollTop,
  scrollHeight,
  clientHeight: 800,
  now,
});

/** Seed a PINNED reader sitting at the bottom (how a streaming session starts). */
const pinnedAtBottom = (scrollHeight = 5000, now = 0): TranscriptPinState =>
  decideTranscriptPin(initialTranscriptPinState(true), S(scrollHeight - 800, scrollHeight, now)).next;

test('REGRESSION (181b40ef): a streamed chunk never follows once the reader scrolled up', () => {
  // The screen opens pinned (the initial layout lands at the bottom of history).
  let st = pinnedAtBottom(5000);
  assert.equal(followsContentGrowth(st), true, 'a pinned reader follows the stream');

  // A chunk arrives while pinned: content grows to 5010, the screen follows,
  // and the follow's own scroll event lands at the (new) bottom — still pinned.
  st = decideTranscriptPin(st, S(5010 - 800, 5010, 500)).next;
  assert.equal(st.pinned, true, 'our own programmatic follow never unpins');

  // THE REPORT: the reader scrolls UP 300px to re-read. Unpin at once.
  const reading = decideTranscriptPin(st, S(3910, 5010, 900));
  st = reading.next;
  assert.equal(reading.next.pinned, false, 'an upward move unpins immediately');
  assert.equal(reading.showJump, true, 'the Jump-to-latest pill appears');

  // Five more chunks land (each grows the live row ~40px). None may follow —
  // this is the pre-fix defect inverted: the old screen scrolled to the end
  // on EVERY onContentSizeChange.
  for (let i = 1; i <= 5; i++) {
    assert.equal(followsContentGrowth(st), false, `chunk ${i} must NOT scroll to the end`);
    // Growth below the reader moves nothing above her — no scroll event fires.
    st = decideTranscriptPin(st, S(3910, 5010 + i * 40, 1000 + i * 100)).next;
    assert.equal(st.pinned, false, 'content growth alone never re-pins');
  }

  // The reader finishes and drags to the exact bottom: re-pin, pill hides.
  const landed = decideTranscriptPin(st, S(5210 - 800, 5210, 3000));
  assert.equal(landed.next.pinned, true, 'landing at the bottom re-arms the follow');
  assert.equal(landed.showJump, false);
  assert.equal(followsContentGrowth(landed.next), true);
});

test('momentum trailing events near the bottom cannot re-pin inside the gesture window', () => {
  // The 2026-09-18 owner-recording failure mode (web twin): a slow scroll-up
  // emits trailing events that land in the near-bottom band; if they re-pin,
  // the next chunk yanks the reader back — "it won't let you scroll up".
  let st = decideTranscriptPin(pinnedAtBottom(), S(3000, 5000, 10_000)).next;
  assert.equal(st.pinned, false, 'scrolled up: unpinned');

  // 100ms later a momentum/bounce-settle event lands 60px from the bottom
  // (inside NEAR_BOTTOM_PX, inside UP_GESTURE_WINDOW_MS): no re-pin.
  const trailing = decideTranscriptPin(st, S(4140, 5000, 10_100)); // dist 60
  assert.equal(trailing.next.pinned, false, 'the trailing event of the same gesture must not re-pin');
  assert.equal(trailing.showJump, true);

  // The same landing OUTSIDE the window re-pins ("scrolled down to about the
  // end" is a reader who wants to resume following).
  const later = decideTranscriptPin(trailing.next, S(4140, 5000, 10_100 + UP_GESTURE_WINDOW_MS + 50));
  assert.equal(later.next.pinned, true);
});

test('landing exactly at the bottom always re-pins — even mid-gesture', () => {
  const reading = decideTranscriptPin(pinnedAtBottom(), S(3000, 5000, 10_000));
  assert.equal(reading.next.pinned, false);
  // 5ms later — still inside the gesture window — a fling clamps dead-bottom.
  const landed = decideTranscriptPin(reading.next, S(4200, 5000, 10_005));
  assert.equal(landed.next.pinned, true, 'at-bottom wins over the gesture window (a clamp is not a gesture)');
  assert.equal(landed.showJump, false);
});

test('a downward move far from the bottom never changes the pin (our own follow)', () => {
  // Pinned: a big content growth (a resync burst) lands at once; our follow
  // jumps scrollTop UP toward the new bottom and mid-flight dist is still
  // large — that must not unpin (else the follow stutters and re-arms per event).
  let st = pinnedAtBottom(5000);
  st = decideTranscriptPin(st, S(4500, 6000, 100)).next; // mid-flight: dist 700
  assert.equal(st.pinned, true, 'programmatic follow must not unpin');
  st = decideTranscriptPin(st, S(6000 - 800, 6000, 150)).next;
  assert.equal(st.pinned, true, 'the follow lands at the new bottom, still pinned');
  // Unpinned: a downward move (content above grew, everything shifts down)
  // keeps the reading state.
  let read = decideTranscriptPin(pinnedAtBottom(), S(3000, 5000, 0)).next;
  read = decideTranscriptPin(read, S(3200, 5000, 100)).next;
  assert.equal(read.pinned, false, 'still reading');
});

test('a send re-arms the follow — the reader asked for the reply they just typed', () => {
  let st = decideTranscriptPin(pinnedAtBottom(), S(2000, 5000, 0)).next;
  assert.equal(followsContentGrowth(st), false, 'was reading history');
  st = initialTranscriptPinState(true); // what send() applies
  assert.equal(followsContentGrowth(st), true, 'the optimistic user row + stream land on screen');
});

test('sub-pixel jitter is not an upward gesture (movedUp needs > 1px)', () => {
  // Pinned at the bottom: a 0.4px fractional drift lands at dist 0.4 ≤ the
  // at-bottom epsilon — stays pinned (noise never unpins a following reader).
  let st = pinnedAtBottom(5000);
  st = decideTranscriptPin(st, S(4200 - 0.4, 5000, 10)).next;
  assert.equal(st.pinned, true, 'fractional noise at the bottom keeps the pin');
  // Reading at 3000: a 0.4px jitter is not a scroll-up (< 1px) and 1200px from
  // the bottom is not the near-bottom band — the reading state is untouched.
  let read = decideTranscriptPin(pinnedAtBottom(), S(3000, 5000, 0)).next;
  read = decideTranscriptPin(read, S(3000 - 0.4, 5000, 10)).next;
  assert.equal(read.pinned, false, 'sub-pixel jitter does not change the state');
  // Constant parity with the web rule — both clients use the same numbers.
  assert.equal(NEAR_BOTTOM_PX, 80);
  assert.equal(UP_GESTURE_WINDOW_MS, 400);
});

test('iOS rubber-band overscroll bounce at the bottom never unpins or flashes Jump to latest', () => {
  const st = pinnedAtBottom(5000);
  const b1 = decideTranscriptPin(st, S(4230, 5000, 100)); // overscrolled past 4200
  assert.equal(b1.next.pinned, true);
  assert.equal(b1.next.lastTop, 4200);
  const b2 = decideTranscriptPin(b1.next, S(4212, 5000, 120)); // rebounding
  assert.equal(b2.next.pinned, true);
  assert.equal(b2.showJump, false);
  const b3 = decideTranscriptPin(b2.next, S(4200, 5000, 140));
  assert.equal(b3.next.pinned, true);
  assert.equal(b3.showJump, false);
});

test('short non-scrollable chats never show Jump to latest, and keyboard resizes / programmatic scrolls preserve pin', () => {
  const short = decideTranscriptPin(initialTranscriptPinState(false), {
    scrollTop: 0,
    scrollHeight: 400,
    clientHeight: 800,
    now: 100,
  });
  assert.equal(short.next.pinned, true);
  assert.equal(short.showJump, false);

  const reading = { pinned: false, lastTop: 4160, upGestureUntil: 0, lastClientHeight: 800 };
  const resized = decideTranscriptPin(reading, {
    scrollTop: 4160,
    scrollHeight: 5000,
    clientHeight: 500,
    now: 5000,
  });
  assert.equal(resized.next.pinned, false);

  const prog = markProgrammaticScroll(initialTranscriptPinState(true), 2000, 1000, {
    pinned: true,
    clientHeight: 800,
  });
  const trailing = decideTranscriptPin(prog, S(1960, 5000, 1000 + PROGRAMMATIC_SCROLL_WINDOW_MS - 10));
  assert.equal(trailing.next.pinned, true);
});

test('mobile turn-anchor lockstep: caps long streaming replies at turn start, preserves cap across layout drift, and holds mid-read on background posts', () => {
  assert.equal(turnAnchorIndex(['user', 'assistant']), 0);
  assert.equal(turnAnchorIndex(['user', 'assistant', 'assistant']), 2);
  assert.deepEqual(followTarget({ scrollHeight: 4000, clientHeight: 800 }, { top: 2000, height: 60 }), {
    top: 1984,
    capped: true,
  });

  // Non-user layout drift slightly past cap never revokes the turn anchor
  const now = 5_000;
  const pinDecision = decideTranscriptPin(
    { pinned: true, lastTop: 1988, upGestureUntil: 0, lastClientHeight: 800, programmaticUntil: 0 },
    { scrollTop: 1988, scrollHeight: 2820, clientHeight: 800, now }
  );
  const drift = decideCappedTurnScroll({
    pinDecision,
    scrollTop: 1988,
    scrollHeight: 2820,
    clientHeight: 800,
    capTop: 1984,
    now,
    programmaticUntil: 0,
    downGestureUntil: 0,
  });
  assert.equal(drift.releaseAnchor, false);

  // Explicit downward user drag reaching bottom releases the anchor
  const released = decideCappedTurnScroll({
    pinDecision,
    scrollTop: 1988,
    scrollHeight: 2820,
    clientHeight: 800,
    capTop: 1984,
    now,
    programmaticUntil: 0,
    downGestureUntil: now + USER_DOWN_GESTURE_WINDOW_MS,
  });
  assert.deepEqual(released, { pinned: true, showJump: false, releaseAnchor: true });

  // Temp key continuity + background post hold
  assert.equal(isTempTurnKey('u-1700000001'), true);
  assert.equal(isTempTurnKey('live-1700000002'), true);
  assert.equal(isTurnAnchorReleased({ key: 'u-1', index: 2, isTemp: true }, { key: 'srv-3', index: 2 }), true);
  assert.equal(isTurnAnchorReleased({ key: 'u-1', index: 2, isTemp: true }, { key: 'srv-5', index: 4 }), false);
  assert.equal(
    shouldHoldCappedTurnAnchor({ key: 'child-1', index: 4, isTemp: false }, { key: 'child-2', index: 5, role: 'assistant' }),
    true
  );
  assert.equal(
    shouldHoldCappedTurnAnchor({ key: 'child-1', index: 4, isTemp: false }, { key: 'u-6', index: 6, role: 'user' }),
    false
  );

  // Pin FrontierWorkspace wiring
  const ws = readFileSync(fileURLToPath(new URL('../components/FrontierWorkspace.tsx', import.meta.url)), 'utf8');
  assert.ok(ws.includes('CellRendererComponent={renderTranscriptCell}'));
  assert.ok(ws.includes('decideCappedTurnScroll({'));
  assert.ok(ws.includes('shouldHoldCappedTurnAnchor(capAnchorRef.current, anchor)'));
  assert.ok(ws.includes('followTarget('));
  assert.ok(ws.includes('isValidCellTop(index, y)'));
  assert.ok(ws.includes('shouldScrollToTarget({'));
  assert.ok(ws.includes('pendingSendKeyRef'));
  assert.ok(ws.includes('actualScrollTopRef'));
});

test('REGRESSION (1.0.4 scroll-to-sent): rejects pre-layout y=0 on index>0 and retries dropped native scrolls', () => {
  assert.equal(isValidCellTop(0, 0), true);
  assert.equal(isValidCellTop(3, 0), false, 'Fabric pre-layout y=0 for non-zero cell must never poison cellLayoutsRef');
  assert.equal(isValidCellTop(3, 1420), true);

  // If an optimistic programmatic scroll updated trackedLastTop=1550 while
  // native UIScrollView stayed at actualScrollTop=0, shouldScrollToTarget must
  // still return true so the viewport moves to the user’s newly sent message.
  assert.equal(
    shouldScrollToTarget({
      targetTop: 1550,
      actualScrollTop: 0,
      trackedLastTop: 1550,
      pendingSend: false,
    }),
    true
  );
  assert.equal(
    shouldScrollToTarget({
      targetTop: 1550,
      actualScrollTop: 0,
      trackedLastTop: 1550,
      pendingSend: true,
    }),
    true
  );
  assert.equal(
    shouldScrollToTarget({
      targetTop: 1550,
      actualScrollTop: 1550,
      trackedLastTop: 1550,
      pendingSend: false,
    }),
    false
  );
  // Regression: when a stale trackedLastTop < targetTop < actualScrollTop (e.g. capped
  // turn anchor above current viewport), shouldScrollToTarget must NEVER yank backwards.
  assert.equal(
    shouldScrollToTarget({
      targetTop: 1500,
      actualScrollTop: 1920,
      trackedLastTop: 1200,
      pendingSend: false,
    }),
    false
  );
});

test('REGRESSION (1.0.4 iOS typography): Georgia serif wordmarks use fontWeight 400 (never 500/700 which snaps to Georgia-Bold on iOS CoreText)', () => {
  const sidebar = readFileSync(fileURLToPath(new URL('../components/FrontierSidebar.tsx', import.meta.url)), 'utf8');
  const home = readFileSync(fileURLToPath(new URL('../components/FrontierHomeFeed.tsx', import.meta.url)), 'utf8');
  const signIn = readFileSync(fileURLToPath(new URL('../app/sign-in.tsx', import.meta.url)), 'utf8');

  assert.match(sidebar, /brandName:\s*\{[^}]*Georgia[^}]*fontWeight:\s*'400'/s);
  assert.match(home, /heroGreeting:\s*\{[^}]*Georgia[^}]*fontWeight:\s*'400'/s);
  assert.match(signIn, /brandName:\s*\{[^}]*Georgia[^}]*fontWeight:\s*'400'/s);
});

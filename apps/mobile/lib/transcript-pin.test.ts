/// <reference types="node" />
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
  markProgrammaticScroll,
  shouldHoldCappedTurnAnchor,
  turnAnchorIndex,
  type TranscriptPinState,
} from './transcript-pin';

const S = (scrollTop: number, scrollHeight = 5000, now = 0) => ({
  scrollTop,
  scrollHeight,
  clientHeight: 800,
  now,
});

const pinnedAtBottom = (scrollHeight = 5000, now = 0): TranscriptPinState =>
  decideTranscriptPin(initialTranscriptPinState(true), S(scrollHeight - 800, scrollHeight, now)).next;

test('streamed chunk never follows once the reader scrolled up', () => {
  let st = pinnedAtBottom(5000);
  assert.equal(followsContentGrowth(st), true);

  const reading = decideTranscriptPin(st, S(3910, 5010, 900));
  st = reading.next;
  assert.equal(st.pinned, false);
  assert.equal(reading.showJump, true);

  for (let i = 1; i <= 5; i++) {
    assert.equal(followsContentGrowth(st), false);
    st = decideTranscriptPin(st, S(3910, 5010 + i * 40, 1000 + i * 100)).next;
    assert.equal(st.pinned, false);
  }

  const landed = decideTranscriptPin(st, S(5210 - 800, 5210, 3000));
  assert.equal(landed.next.pinned, true);
  assert.equal(landed.showJump, false);
});

test('iOS rubber-band bounce, keyboard resize, and programmatic scrolls preserve pin state', () => {
  assert.equal(NEAR_BOTTOM_PX, 80);
  assert.equal(UP_GESTURE_WINDOW_MS, 400);

  const st = pinnedAtBottom(5000);
  const b1 = decideTranscriptPin(st, S(4230, 5000, 100));
  assert.equal(b1.next.pinned, true);
  const b2 = decideTranscriptPin(b1.next, S(4212, 5000, 120));
  assert.equal(b2.next.pinned, true);
  assert.equal(b2.showJump, false);

  const prog = markProgrammaticScroll(initialTranscriptPinState(true), 2000, 1000, {
    pinned: true,
    clientHeight: 800,
  });
  const trailing = decideTranscriptPin(prog, S(1960, 5000, 1000 + PROGRAMMATIC_SCROLL_WINDOW_MS - 10));
  assert.equal(trailing.next.pinned, true);
});

test('mobile turn-anchor lockstep caps long streaming replies at turn start and protects readers mid-read', () => {
  assert.equal(turnAnchorIndex(['user', 'assistant']), 0);
  assert.equal(turnAnchorIndex(['user', 'assistant', 'assistant']), 2);
  assert.deepEqual(followTarget({ scrollHeight: 4000, clientHeight: 800 }, { top: 2000, height: 60 }), {
    top: 1984,
    capped: true,
  });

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

  const chatSrc = readFileSync(fileURLToPath(new URL('../app/chat/[id].tsx', import.meta.url)), 'utf8');
  assert.ok(!chatSrc.includes('scrollToEnd({ animated: true })'), 'must not chase streaming with unconditional animated scrollToEnd');
  assert.ok(chatSrc.includes('CellRendererComponent={renderTranscriptCell}'));
  assert.ok(chatSrc.includes('decideCappedTurnScroll({'));
  assert.ok(chatSrc.includes('followTarget('));
});

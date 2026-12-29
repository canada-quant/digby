/// <reference types="node" />
/**
 * Mount-time run re-attach pins — ticket d63ac05c defect 2 ("when i leave a
 * chat and come back mid response i dont see the current progress"): the
 * chat screen mounted with transcript-only hydration; the `running` field
 * the GET already carries was never read, and the only re-attach (AppState
 * foreground) is gated on a ref that is FALSE on every fresh mount. These
 * pins hold the web-parity (5060c3d2) decision contract the screen wiring
 * consumes.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPlaceholderChatTitle,
  decideMountAttach,
  decidePreSendChatCreation,
  nextStreamReconnectDelayMs,
  normalizeCompleteDurationMs,
  prepareMountAttach,
  shouldAttemptStreamRecovery,
  shouldResyncOnComplete,
  STREAM_RECONNECT_DELAYS_MS,
} from './chat-run-attach';

test('REGRESSION (d63ac05c): a chat whose GET says running:true attaches on mount', () => {
  // THE reported scenario: leave a chat mid-run, come back — the fresh mount
  // reads server truth and tails the live run instead of showing a dead
  // transcript.
  assert.equal(decideMountAttach({ running: true }), 'attach');
});

test('running undefined (older backend / deploy skew) does NOT attach — behaviour preserved', () => {
  // Same strict === true rule the web pinned in 5060c3d2: the field absent is
  // not "no run" nor "run" — pre-fix behaviour kept exactly.
  assert.equal(decideMountAttach({}), 'skip');
  assert.equal(decideMountAttach({ running: undefined }), 'skip');
});

test('running false (no live run) does NOT attach — an idle chat opens cold', () => {
  assert.equal(decideMountAttach({ running: false }), 'skip');
});

test('REGRESSION (d63ac05c): the live key is seeded BEFORE the attach resolves (replayed chunks are not dropped)', () => {
  // The chunk handler drops every event while the live key is null; the SSE
  // replay starts delivering chunks the moment the stream opens. The prep
  // must be produced SYNCHRONOUSLY (no await) and carry everything the
  // component applies before awaiting attachChatStream.
  const before = Date.now();
  const prep = prepareMountAttach();
  const after = Date.now();
  assert.match(prep.liveKey, /^live-\d+$/, 'same live-<ts> shape the send path uses');
  assert.ok(Number(prep.liveKey.slice(5)) >= before && Number(prep.liveKey.slice(5)) <= after, 'timestamp from this call');
  assert.equal(prep.chatRunActive, true, 'chatRunActive seeded — the AppState foreground re-attach can tail this run too');
  assert.equal(prep.attachMode, true, 'attachMode seeded — the complete handler knows this turn was an attach');
  // Deterministic seeding for the component: the same `now` yields the same key.
  assert.deepEqual(prepareMountAttach(12345), { liveKey: 'live-12345', chatRunActive: true, attachMode: true });
});

test('REGRESSION (d63ac05c): an attach-terminal complete re-syncs the transcript (truncated replay is not the truth)', () => {
  // The cross-instance mirror caps coalesced events — the live row's
  // accumulated text may be TRUNCATED on attach. The web reloads the session
  // on attach-complete; mobile must re-sync too, even when the complete
  // carries a messageId (that is exactly the case the pre-fix handler skipped).
  assert.equal(shouldResyncOnComplete({ wasAttach: true, hasMessageId: true }), true, 'attach + messageId → resync (the NEW case)');
  assert.equal(shouldResyncOnComplete({ wasAttach: true, hasMessageId: false }), true, 'attach + no messageId → resync');
  assert.equal(shouldResyncOnComplete({ wasAttach: false, hasMessageId: false }), true, 'send + no messageId → resync (pre-existing rule)');
  assert.equal(shouldResyncOnComplete({ wasAttach: false, hasMessageId: true }), false, 'send + messageId → NO resync (today’s behaviour, kept)');
});

test('REGRESSION (2026-12-04 iOS Home disappear): every Home send without an activeChatId creates a persistent chat first', () => {
  assert.equal(decidePreSendChatCreation({ activeChatId: null, activeFolderId: null }), 'direct');
  assert.equal(decidePreSendChatCreation({ activeChatId: undefined, activeFolderId: undefined }), 'direct');
  assert.equal(decidePreSendChatCreation({ activeChatId: null, activeFolderId: 'proj-1' }), 'folder');
  assert.equal(decidePreSendChatCreation({ activeChatId: 'chat-1', activeFolderId: 'proj-1' }), 'existing');
  assert.equal(decidePreSendChatCreation({ activeChatId: 'chat-1', activeFolderId: null }), 'existing');
});

test('buildPlaceholderChatTitle collapses whitespace, truncates long prompts at 60 chars, and falls back when empty', () => {
  assert.equal(buildPlaceholderChatTitle('  where can i\nget a big carrot cake  ', 'New chat'), 'where can i get a big carrot cake');
  assert.equal(buildPlaceholderChatTitle('   ', 'New chat'), 'New chat');
  const long = 'a'.repeat(80);
  const title = buildPlaceholderChatTitle(long, 'New chat');
  assert.equal(title, `${'a'.repeat(60)}…`);
});

test('REGRESSION (2026-12-04 mid-stream drop): bounded auto-recovery retries persisted chats only until exhausted', () => {
  assert.equal(STREAM_RECONNECT_DELAYS_MS.length, 5);
  assert.equal(nextStreamReconnectDelayMs(0), 1200);
  assert.equal(nextStreamReconnectDelayMs(4), 12000);
  assert.equal(nextStreamReconnectDelayMs(5), null);
  assert.equal(nextStreamReconnectDelayMs(-1), null);

  assert.equal(shouldAttemptStreamRecovery({ streamTerminated: false, targetChatId: 'chat-1', attempt: 0 }), true);
  assert.equal(shouldAttemptStreamRecovery({ streamTerminated: false, targetChatId: 'chat-1', attempt: 4 }), true);
  assert.equal(shouldAttemptStreamRecovery({ streamTerminated: false, targetChatId: 'chat-1', attempt: 5 }), false);
  assert.equal(shouldAttemptStreamRecovery({ streamTerminated: true, targetChatId: 'chat-1', attempt: 0 }), false);
  assert.equal(shouldAttemptStreamRecovery({ streamTerminated: false, targetChatId: null, attempt: 0 }), false);
});

test('normalizeCompleteDurationMs converts backend whole-second totalTime to milliseconds without double-scaling', () => {
  assert.equal(normalizeCompleteDurationMs(36), 36000);
  assert.equal(normalizeCompleteDurationMs(1), 1000);
  assert.equal(normalizeCompleteDurationMs(4500), 4500);
  assert.equal(normalizeCompleteDurationMs(0), undefined);
  assert.equal(normalizeCompleteDurationMs(undefined), undefined);
});

/// <reference types="node" />
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  acquireOutboxWorkerToken,
  applyQuestionAnsweredToOutbox,
  applyQueuedEventToOutbox,
  applyUserMessageEvent,
  beginPrimarySendBarrier,
  buildDisplayQueue,
  chatBucketKey,
  decideDrainPollAction,
  decideForegroundRecoveryAction,
  defaultAttachmentPrompt,
  demoteSendingItemToQueuedLocal,
  DRAIN_ATTACH_DELAYS_MS,
  extractServerPendingMessages,
  getOrCreateChatOutboxState,
  hasPendingOrDrainingOutbox,
  hasServerBackedOutbox,
  HOME_CHAT_KEY,
  initialRunMachineState,
  isRunBusy,
  migrateChatOutboxState,
  normalizePendingId,
  normalizeQueueItems,
  prepareRowsForLiveAttach,
  promoteDrainingToTail,
  reconcileChatSnapshot,
  reconcilePendingInteractiveCards,
  reconcileQueueOnlySnapshot,
  releaseOutboxWorkerToken,
  restoreComposerDraft,
  saveComposerDraft,
  transitionRunToDraining,
  transitionRunToIdle,
  transitionRunToStarting,
  transitionRunToStreaming,
  type ChatOutboxState,
  type ComposerDraftState,
  type LocalOutboxItem,
  type ServerPendingMessage,
} from '../chat-turn-machine';
import type { ReconcilableTranscriptRow } from '../transcript-stability';

const readMobile = (rel: string) =>
  readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), 'utf8');

function makeOutbox(overrides: Partial<LocalOutboxItem> = {}): LocalOutboxItem {
  return {
    localId: 'u-100',
    chatId: 'chat-1',
    phase: 'queued_server',
    text: 'Follow-up message',
    wireText: 'Follow-up message',
    localImages: [],
    localAttachments: [],
    uploadIds: [],
    createdAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe('chat-turn-machine (unified outbox + turn FSM + single-source reconciler)', () => {
  it('Bug #1: started_immediately draining item stays visible with images and reconciles cleanly to queued_server or persisted', () => {
    const q2 = makeOutbox({
      localId: 'u-q2',
      phase: 'draining',
      text: 'Check this screenshot too',
      wireText: 'Check this screenshot too',
      localImages: [{ uri: 'file:///shot2.jpg', uploadId: 'up-2' }],
      uploadIds: ['up-2'],
      confirmedAtSeq: 3,
      createdAt: 1_700_000_005_000,
    });

    // While Turn 1 is still streaming (Q1 already above live-1), draining Q2 renders at tail (never vanishes).
    const rowsTurn1Live: ReconcilableTranscriptRow[] = [
      { key: 'msg-1', messageId: 'msg-1', role: 'user', text: 'First question' },
      { key: 'live-1', role: 'assistant', text: 'Answering first...', streaming: true },
    ];
    const promotedDuringTurn1 = promoteDrainingToTail(rowsTurn1Live, [q2], 'live-1');
    assert.equal(promotedDuringTurn1.length, 3);
    assert.equal(promotedDuringTurn1[2].key, 'u-q2');
    assert.deepEqual(promotedDuringTurn1[2].images, [{ uri: 'file:///shot2.jpg' }]);

    // If a pre-PR-1 `routing` race actually queued Q2 on server, queue poll smoothly moves it back to `queued_server`.
    const queueRes = reconcileQueueOnlySnapshot({
      localOutbox: [q2],
      serverPending: [
        {
          id: 'pending-pq2',
          content: 'Check this screenshot too',
          position: 1,
          uploadIds: ['up-2'],
        },
      ],
      serverRunning: true,
      reqSeq: 4,
      latestAppliedSeq: 3,
    });
    assert.equal(queueRes.applied, true);
    assert.equal(queueRes.nextOutbox.length, 1);
    assert.equal(queueRes.nextOutbox[0].phase, 'queued_server');
    assert.equal(queueRes.nextOutbox[0].serverPendingId, 'pq2');
    assert.equal(queueRes.nextOutbox[0].localImages[0].uri, 'file:///shot2.jpg');

    // When Turn 2 has started streaming without a preceding user row yet, draining Q2 sits right ABOVE live-2.
    const rowsTurn2Live: ReconcilableTranscriptRow[] = [
      { key: 'msg-1', messageId: 'msg-1', role: 'user', text: 'First question' },
      { key: 'msg-2', messageId: 'msg-2', role: 'assistant', text: 'First answer' },
      { key: 'live-2', role: 'assistant', text: 'Analyzing screenshot...', streaming: true },
    ];
    const promotedTurn2 = promoteDrainingToTail(rowsTurn2Live, [q2], 'live-2');
    assert.deepEqual(
      promotedTurn2.map((r) => r.key),
      ['msg-1', 'msg-2', 'u-q2', 'live-2']
    );
  });

  it('Bug #2: defaultAttachmentPrompt matches web fallbacks and uploadIds intersection matches image-only sends authoritatively', () => {
    assert.equal(defaultAttachmentPrompt([]), '');
    assert.equal(
      defaultAttachmentPrompt([{ mimeType: 'image/jpeg' }]),
      'Describe and analyze the attached image(s).'
    );
    assert.equal(
      defaultAttachmentPrompt([{ mimeType: 'audio/m4a' }]),
      'Analyze the attached audio clip(s).'
    );
    assert.equal(
      defaultAttachmentPrompt([{ mimeType: 'application/pdf' }]),
      'Analyze the attached file(s).'
    );
    // Image takes precedence over file when mixed.
    assert.equal(
      defaultAttachmentPrompt([{ mimeType: 'application/pdf' }, { type: 'image' }]),
      'Describe and analyze the attached image(s).'
    );

    const imgOnlyItem = makeOutbox({
      localId: 'u-img-only',
      phase: 'sending',
      text: '',
      wireText: 'Describe and analyze the attached image(s).',
      localImages: [{ uri: 'file:///receipt.png', uploadId: 'up-receipt' }],
      uploadIds: ['up-receipt'],
    });

    // Display queue keeps text clean (`''`) while in outbox.
    const queuedDisplay = buildDisplayQueue([{ ...imgOnlyItem, phase: 'queued_server', position: 1 }], []);
    assert.equal(queuedDisplay[0].text, '');
    assert.equal(queuedDisplay[0].localImages[0].uri, 'file:///receipt.png');

    // Even if server stored a slightly different normalized content string, uploadIds intersection matches 100%.
    const snap = reconcileChatSnapshot<ReconcilableTranscriptRow>({
      prevRows: [],
      localOutbox: [imgOnlyItem],
      serverMessages: [
        {
          key: 'srv-msg-9',
          messageId: 'srv-msg-9',
          role: 'user',
          text: '[Image attached]',
          attachments: [{ filename: 'receipt.png', mimeType: 'image/png', type: 'image', uploadId: 'up-receipt' }],
        },
      ],
      serverPending: [],
      serverRunning: true,
      activeLiveKey: null,
      reqSeq: 2,
      latestAppliedSeq: 1,
    });
    assert.equal(snap.applied, true);
    assert.deepEqual(snap.matchedOutboxIds, ['u-img-only']);
    assert.equal(snap.nextOutbox.length, 0);
    assert.equal(snap.rows[0].key, 'u-img-only', 'adopts stable localId React key');
    assert.equal(snap.rows[0].messageId, 'srv-msg-9');
    assert.deepEqual(
      snap.rows[0].images,
      [{ uri: 'file:///receipt.png' }],
      'preserves local image preview while server attachment lacks fileId'
    );
  });

  it('Bug #3: Turn 1 -> Turn 2 draining keeps Q2 visible and NEVER wipes Q3 or Q3 local image thumbnails', () => {
    const prevRows: ReconcilableTranscriptRow[] = [
      { key: 'msg-1', messageId: 'msg-1', role: 'user', text: 'Turn 1' },
      { key: 'live-1', messageId: 'msg-2', role: 'assistant', text: 'Answer 1', streaming: false },
    ];
    const q2 = makeOutbox({
      localId: 'u-q2',
      phase: 'queued_server',
      serverPendingId: 'pq2',
      position: 1,
      text: 'Turn 2 photo',
      wireText: 'Turn 2 photo',
      localImages: [{ uri: 'file:///q2.jpg', uploadId: 'up-q2' }],
      uploadIds: ['up-q2'],
      confirmedAtSeq: 5,
      createdAt: 1_700_000_010_000,
    });
    const q3 = makeOutbox({
      localId: 'u-q3',
      phase: 'queued_server',
      serverPendingId: 'pq3',
      position: 2,
      text: 'Turn 3 photo',
      wireText: 'Turn 3 photo',
      localImages: [{ uri: 'file:///q3.jpg', uploadId: 'up-q3' }],
      uploadIds: ['up-q3'],
      confirmedAtSeq: 6,
      createdAt: 1_700_000_012_000,
    });

    // Mid-drain snapshot: Turn 2 claimed pq2 (no longer in pendingMessages, not yet in serverMessages); pq3 moved to pos 1.
    const midDrain = reconcileChatSnapshot({
      prevRows,
      localOutbox: [q2, q3],
      serverMessages: [
        { key: 'msg-1', messageId: 'msg-1', role: 'user', text: 'Turn 1' },
        { key: 'msg-2', messageId: 'msg-2', role: 'assistant', text: 'Answer 1' },
      ],
      serverPending: [{ id: 'pending-pq3', content: 'Turn 3 photo', position: 1, uploadIds: ['up-q3'] }],
      serverRunning: true,
      activeLiveKey: null,
      reqSeq: 7,
      latestAppliedSeq: 6,
    });

    assert.equal(midDrain.applied, true);
    assert.equal(midDrain.nextOutbox.length, 2);
    assert.equal(midDrain.nextOutbox[0].localId, 'u-q2');
    assert.equal(midDrain.nextOutbox[0].phase, 'draining', 'claimed Q2 transitions to draining instead of vanishing');
    assert.deepEqual(midDrain.nextOutbox[0].localImages, [{ uri: 'file:///q2.jpg', uploadId: 'up-q2' }]);
    assert.equal(midDrain.nextOutbox[1].localId, 'u-q3');
    assert.equal(midDrain.nextOutbox[1].phase, 'queued_server');
    assert.equal(midDrain.nextOutbox[1].position, 1);
    assert.deepEqual(midDrain.nextOutbox[1].localImages, [{ uri: 'file:///q3.jpg', uploadId: 'up-q3' }]);

    // Partitioning: Q2 renders in transcript flow, Q3 renders in queued footer with its thumbnail intact!
    const inFlow = promoteDrainingToTail(midDrain.rows, midDrain.nextOutbox, null);
    assert.equal(inFlow[2].key, 'u-q2');
    assert.deepEqual(inFlow[2].images, [{ uri: 'file:///q2.jpg' }]);
    const footerQueue = buildDisplayQueue(midDrain.nextOutbox, midDrain.unmatchedServerPending);
    assert.equal(footerQueue.length, 1);
    assert.equal(footerQueue[0].localId, 'u-q3');
    assert.equal(footerQueue[0].position, 1);
    assert.equal(footerQueue[0].localImages[0].uri, 'file:///q3.jpg');
  });

  it('matches consecutive identical messages 1-to-1 and never steals historical or still-queued promoted duplicates', () => {
    const prevRows: ReconcilableTranscriptRow[] = [
      {
        key: 'msg-1',
        messageId: 'msg-1',
        role: 'user',
        text: 'ok',
        timestamp: '2026-08-01T10:00:00.000Z',
      },
      { key: 'msg-2', messageId: 'msg-2', role: 'assistant', text: 'Done 1' },
    ];
    const q1 = makeOutbox({
      localId: 'u-q1',
      phase: 'queued_server',
      serverPendingId: 'pq1',
      text: 'ok',
      wireText: 'ok',
      localImages: [{ uri: 'file:///img-a.jpg' }],
      createdAt: Date.parse('2026-08-01T10:00:05.000Z'),
    });
    const q2Promoted = makeOutbox({
      localId: 'u-q2',
      phase: 'draining',
      serverPendingId: 'pq2',
      text: 'ok',
      wireText: 'ok',
      localImages: [{ uri: 'file:///img-b.jpg' }],
      createdAt: Date.parse('2026-08-01T10:00:06.000Z'),
    });

    // pq2 was promoted & drained as msg-3 while pq1 is STILL in serverPending!
    const snap = reconcileChatSnapshot<ReconcilableTranscriptRow>({
      prevRows,
      localOutbox: [q1, q2Promoted],
      serverMessages: [
        { key: 'msg-1', messageId: 'msg-1', role: 'user', text: 'ok', timestamp: '2026-08-01T10:00:00.000Z' },
        { key: 'msg-2', messageId: 'msg-2', role: 'assistant', text: 'Done 1' },
        { key: 'msg-3', messageId: 'msg-3', role: 'user', text: 'ok', timestamp: '2026-08-01T10:00:07.000Z' },
      ],
      serverPending: [{ id: 'pq1', content: 'ok', position: 1 }],
      serverRunning: true,
      activeLiveKey: null,
      reqSeq: 10,
      latestAppliedSeq: 9,
    });

    // msg-1 stays untouched; msg-3 adopts u-q2 (NOT u-q1!); u-q1 stays queued_server with img-a.
    assert.equal(snap.rows[0].key, 'msg-1');
    assert.equal(snap.rows[2].key, 'u-q2');
    assert.deepEqual(snap.rows[2].images, [{ uri: 'file:///img-b.jpg' }]);
    assert.equal(snap.nextOutbox.length, 1);
    assert.equal(snap.nextOutbox[0].localId, 'u-q1');
    assert.equal(snap.nextOutbox[0].serverPendingId, 'pq1');
    assert.deepEqual(snap.nextOutbox[0].localImages, [{ uri: 'file:///img-a.jpg' }]);
  });

  it('Bug #4: Stop/Promote handoff refuses to re-attach to dying Turn 1 and attaches once Turn 2 starts', () => {
    assert.deepEqual(DRAIN_ATTACH_DELAYS_MS, [250, 600, 1200, 2000, 3000, 4500, 6500]);

    const stoppingState = transitionRunToDraining(initialRunMachineState(), {
      gen: 4,
      stoppingFromTurnCount: 2,
      stoppingFromUserCount: 1,
      stoppingPendingHeadId: 'pending-pq2',
    });
    assert.equal(stoppingState.phase, 'draining');
    assert.equal(isRunBusy(stoppingState.phase), true);
    assert.equal(stoppingState.stoppingPendingHeadId, 'pq2');

    // Poll 1 (250ms): Turn 1 still cancelling (running=true, userCount still 1, pq2 still in pendingMessages) -> WAIT!
    const poll1 = decideDrainPollAction({
      runState: stoppingState,
      serverRunning: true,
      persistedMessageCount: 2,
      persistedUserCount: 1,
      serverPending: [{ id: 'pq2', content: 'Promoted msg', position: 1 }],
      serverPendingAuthoritative: true,
      matchedOutboxIds: [],
      hasRemainingQueuedOrDraining: true,
      isFinalAttempt: false,
    });
    assert.equal(poll1.action, 'wait', 'must NOT re-attach to dying Turn 1');

    // Poll 2 (600ms): Turn 1 exited, pq2 claimed by Turn 2 (absent from pendingMessages, running=true) -> ATTACH!
    const poll2 = decideDrainPollAction({
      runState: stoppingState,
      serverRunning: true,
      persistedMessageCount: 2,
      persistedUserCount: 1,
      serverPending: [{ id: 'pq3', content: 'Third msg', position: 1 }],
      serverPendingAuthoritative: true,
      matchedOutboxIds: [],
      hasRemainingQueuedOrDraining: true,
      isFinalAttempt: false,
    });
    assert.equal(poll2.action, 'attach');

    // Alternative path: Poll sees Turn 1 go idle briefly, then next poll sees running=true -> ATTACH!
    const idlePoll = decideDrainPollAction({
      runState: stoppingState,
      serverRunning: false,
      persistedMessageCount: 2,
      persistedUserCount: 1,
      serverPending: [{ id: 'pq2', content: 'Promoted msg', position: 1 }],
      serverPendingAuthoritative: true,
      matchedOutboxIds: [],
      hasRemainingQueuedOrDraining: true,
      isFinalAttempt: false,
    });
    assert.equal(idlePoll.action, 'wait');
    assert.equal(idlePoll.sawIdleAfterStop, true);

    const afterIdlePoll = decideDrainPollAction({
      runState: { ...stoppingState, sawIdleAfterStop: true },
      serverRunning: true,
      persistedMessageCount: 2,
      persistedUserCount: 1,
      serverPending: [],
      serverPendingAuthoritative: false,
      matchedOutboxIds: [],
      hasRemainingQueuedOrDraining: true,
      isFinalAttempt: false,
    });
    assert.equal(afterIdlePoll.action, 'attach');

    // Settled path: serverRunning=false and nothing left in queue -> SETTLED!
    const settled = decideDrainPollAction({
      runState: stoppingState,
      serverRunning: false,
      persistedMessageCount: 4,
      persistedUserCount: 2,
      serverPending: [],
      serverPendingAuthoritative: true,
      matchedOutboxIds: ['u-q2'],
      hasRemainingQueuedOrDraining: false,
      isFinalAttempt: false,
    });
    assert.equal(settled.action, 'settled');
  });

  it('Bug #5: rejects stale out-of-order reqSeq and protects in-flight & newly-confirmed outbox items', () => {
    const uploading = makeOutbox({ localId: 'u-up', phase: 'uploading', text: 'Uploading photo' });
    const queuedLocal = makeOutbox({ localId: 'u-loc', phase: 'queued_local', text: 'Registering' });
    const failed = makeOutbox({ localId: 'u-fail', phase: 'failed', text: 'Retry me', errorMessage: 'Offline' });
    const freshConfirmed = makeOutbox({
      localId: 'u-srv',
      phase: 'queued_server',
      serverPendingId: 'pq9',
      confirmedAtSeq: 10,
      text: 'Just acked',
    });

    // Stale chat snapshot (reqSeq 8 < latestAppliedSeq 10) is ignored completely.
    const staleSnap = reconcileChatSnapshot({
      prevRows: [{ key: 'msg-1', messageId: 'msg-1', role: 'user', text: 'Hi' }],
      localOutbox: [uploading, queuedLocal, failed, freshConfirmed],
      serverMessages: [],
      serverPending: [],
      serverRunning: false,
      activeLiveKey: null,
      reqSeq: 8,
      latestAppliedSeq: 10,
    });
    assert.equal(staleSnap.applied, false);
    assert.equal(staleSnap.rows.length, 1);
    assert.equal(staleSnap.nextOutbox.length, 4);

    // Stale listQueue poll (reqSeq 9 < latestAppliedSeq 10) is ignored completely.
    const staleQueue = reconcileQueueOnlySnapshot({
      localOutbox: [freshConfirmed],
      serverPending: [],
      serverRunning: true,
      reqSeq: 9,
      latestAppliedSeq: 10,
    });
    assert.equal(staleQueue.applied, false);
    assert.equal(staleQueue.nextOutbox.length, 1);

    // Snapshot at reqSeq === confirmedAtSeq (10) still protects freshConfirmed even if serverRunning=false.
    const eqSeqSnap = reconcileChatSnapshot({
      prevRows: [],
      localOutbox: [uploading, queuedLocal, failed, freshConfirmed],
      serverMessages: [],
      serverPending: [],
      serverRunning: false,
      activeLiveKey: null,
      reqSeq: 10,
      latestAppliedSeq: 10,
    });
    assert.equal(eqSeqSnap.applied, true);
    assert.equal(eqSeqSnap.nextOutbox.length, 4);

    // Newer snapshot (reqSeq 11 > confirmedAtSeq 10) with serverRunning=false prunes ONLY freshConfirmed, keeping uploading/queued_local/failed.
    const newerIdleSnap = reconcileChatSnapshot({
      prevRows: [],
      localOutbox: [uploading, queuedLocal, failed, freshConfirmed],
      serverMessages: [],
      serverPending: [],
      serverRunning: false,
      activeLiveKey: null,
      reqSeq: 11,
      latestAppliedSeq: 10,
    });
    assert.deepEqual(
      newerIdleSnap.nextOutbox.map((i) => i.localId),
      ['u-up', 'u-loc', 'u-fail']
    );
  });

  it('Bug #6: preserves local image previews across multiple polls until server fileId resolves, and hydrates cross-device pendingMessages', () => {
    const outboxItem = makeOutbox({
      localId: 'u-photo',
      phase: 'sending',
      text: 'What is this?',
      wireText: 'What is this?',
      localImages: [{ uri: 'file:///cat.jpg', uploadId: 'up-cat' }],
      uploadIds: ['up-cat'],
    });

    // Poll 1: persisted row arrives WITHOUT fileId -> adopts u-photo and keeps local image URI.
    const p1 = reconcileChatSnapshot<ReconcilableTranscriptRow>({
      prevRows: [],
      localOutbox: [outboxItem],
      serverMessages: [
        {
          key: 'msg-cat',
          messageId: 'msg-cat',
          role: 'user',
          text: 'What is this?',
          attachments: [{ filename: 'cat.jpg', mimeType: 'image/jpeg', type: 'image', uploadId: 'up-cat' }],
        },
      ],
      serverPending: [],
      serverRunning: true,
      activeLiveKey: null,
      reqSeq: 1,
      latestAppliedSeq: 0,
    });
    assert.equal(p1.nextOutbox.length, 0);
    assert.equal(p1.rows[0].key, 'u-photo');
    assert.deepEqual(p1.rows[0].images, [{ uri: 'file:///cat.jpg' }]);

    // Poll 2 (outbox is now empty!): server STILL lacks fileId -> prev.images MUST still survive!
    const p2 = reconcileChatSnapshot<ReconcilableTranscriptRow>({
      prevRows: p1.rows,
      localOutbox: p1.nextOutbox,
      serverMessages: [
        {
          key: 'msg-cat',
          messageId: 'msg-cat',
          role: 'user',
          text: 'What is this?',
          attachments: [{ filename: 'cat.jpg', mimeType: 'image/jpeg', type: 'image', uploadId: 'up-cat' }],
        },
      ],
      serverPending: [],
      serverRunning: true,
      activeLiveKey: null,
      reqSeq: 2,
      latestAppliedSeq: 1,
    });
    assert.deepEqual(p2.rows[0].images, [{ uri: 'file:///cat.jpg' }]);

    // Poll 3: server resolves durable fileId -> local images are preserved as
    // zero-flash `placeholderUri`s for AuthedChatImage (Bug 5.3) while
    // FrontierMessageRow hides the separate local thumbnail strip once fileIds resolve.
    const p3 = reconcileChatSnapshot<ReconcilableTranscriptRow>({
      prevRows: p2.rows,
      localOutbox: p2.nextOutbox,
      serverMessages: [
        {
          key: 'msg-cat',
          messageId: 'msg-cat',
          role: 'user',
          text: 'What is this?',
          attachments: [
            {
              filename: 'cat.jpg',
              mimeType: 'image/jpeg',
              type: 'image',
              uploadId: 'up-cat',
              fileId: 'file-cat-999',
            },
          ],
        },
      ],
      serverPending: [],
      serverRunning: false,
      activeLiveKey: null,
      reqSeq: 3,
      latestAppliedSeq: 2,
    });
    assert.equal(p3.rows[0].key, 'u-photo');
    assert.deepEqual(
      p3.rows[0].images,
      [{ uri: 'file:///cat.jpg' }],
      'preserves local file:// URI as zero-flash placeholderUri even after server fileId resolves'
    );

    // Cross-device pendingMessages hydration with attachments & pending- prefix normalization.
    const extracted = extractServerPendingMessages({
      pendingMessages: [
        {
          id: 'pending-remote-1',
          role: 'user',
          content: 'Queued from Mac',
          timestamp: '2026-08-01T10:01:00.000Z',
          attachments: [
            { filename: 'deck.png', mimeType: 'image/png', type: 'image', fileId: 'file-deck-1' },
          ],
        },
      ],
    });
    assert.equal(extracted.hasField, true);
    assert.equal(extracted.items[0].id, 'remote-1');
    const display = buildDisplayQueue([], extracted.items);
    assert.equal(display.length, 1);
    assert.equal(display[0].serverPendingId, 'remote-1');
    assert.equal(display[0].attachments[0].fileId, 'file-deck-1');
    assert.equal(display[0].attachmentCount, 1);
  });

  it('Bug #7: enforces single streaming live-row invariant across attachToLiveRun and mid-turn hydration', () => {
    const rowsWithLive: ReconcilableTranscriptRow[] = [
      { key: 'msg-1', messageId: 'msg-1', role: 'user', text: 'Hi' },
      { key: 'live-old', role: 'assistant', text: 'Partial answer', streaming: true },
      { key: 'live-empty', role: 'assistant', text: '', streaming: true },
    ];

    // New turn attach freezes non-empty prior live row and drops empty orphan live row.
    const forNewTurn = prepareRowsForLiveAttach(rowsWithLive, { sameRunReconnect: false });
    assert.equal(forNewTurn.length, 2);
    assert.equal(forNewTurn[1].key, 'live-old');
    assert.equal(forNewTurn[1].streaming, false);

    // Same-run reconnect drops prior streaming rows so replay doesn't duplicate tokens or create 2 live rows.
    const forReconnect = prepareRowsForLiveAttach(rowsWithLive, { sameRunReconnect: true });
    assert.equal(forReconnect.length, 1);
    assert.equal(forReconnect[0].key, 'msg-1');

    // Mid-turn hydration preserves activeLiveKey at tail without letting an older settled assistant row steal it.
    const prevMidTurn: ReconcilableTranscriptRow[] = [
      { key: 'msg-1', messageId: 'msg-1', role: 'user', text: 'Q1' },
      { key: 'live-turn2', role: 'assistant', text: '', streaming: true },
    ];
    const snap = reconcileChatSnapshot<ReconcilableTranscriptRow>({
      prevRows: prevMidTurn,
      localOutbox: [],
      serverMessages: [
        { key: 'msg-1', messageId: 'msg-1', role: 'user', text: 'Q1' },
        { key: 'msg-2', messageId: 'msg-2', role: 'assistant', text: 'Settled Answer 1' },
        { key: 'msg-3', messageId: 'msg-3', role: 'user', text: 'Q2' },
      ],
      serverPending: [],
      serverRunning: true,
      activeLiveKey: 'live-turn2',
      reqSeq: 5,
      latestAppliedSeq: 4,
    });
    assert.deepEqual(
      snap.rows.map((r) => r.key),
      ['msg-1', 'msg-2', 'msg-3', 'live-turn2']
    );
    assert.equal(snap.rows.filter((r) => r.streaming).length, 1);
  });

  it('Bug #8: handles idle -> queued, question_answered, and user_message SSE transitions cleanly', () => {
    const sendingItem = makeOutbox({
      localId: 'u-send-1',
      phase: 'sending',
      text: 'Hello from phone',
      wireText: 'Hello from phone',
      localImages: [{ uri: 'file:///pic.jpg', uploadId: 'up-pic' }],
      uploadIds: ['up-pic'],
    });

    // 1. Idle send hits busy chat -> server emits `queued` SSE event.
    const afterQueued = applyQueuedEventToOutbox([sendingItem], {
      pendingId: 'pending-pq77',
      position: 2,
      seq: 12,
    });
    assert.equal(afterQueued[0].phase, 'queued_server');
    assert.equal(afterQueued[0].serverPendingId, 'pq77');
    assert.equal(afterQueued[0].position, 2);
    assert.equal(afterQueued[0].confirmedAtSeq, 12);

    // 2. Idle send answers parked ask_user -> server emits `question_answered`.
    const afterAnswered = applyQuestionAnsweredToOutbox([sendingItem], { seq: 15 });
    assert.equal(afterAnswered[0].phase, 'draining');
    assert.equal(afterAnswered[0].confirmedAtSeq, 15);

    // 3. Drained turn emits `user_message` SSE -> reconciles outbox item into persisted row ABOVE activeLiveKey.
    const prevRows: ReconcilableTranscriptRow[] = [
      { key: 'msg-1', messageId: 'msg-1', role: 'user', text: 'First' },
      { key: 'msg-2', messageId: 'msg-2', role: 'assistant', text: 'First reply' },
      { key: 'live-2', role: 'assistant', text: 'Starting second...', streaming: true },
    ];
    const afterUserMsg = applyUserMessageEvent({
      rows: prevRows,
      localOutbox: afterQueued,
      activeLiveKey: 'live-2',
      payload: {
        messageId: 'msg-3',
        pendingId: 'pending-pq77',
        content: 'Hello from phone',
        uploadIds: ['up-pic'],
        attachments: [{ filename: 'pic.jpg', mimeType: 'image/jpeg', type: 'image', uploadId: 'up-pic' }],
      },
    });
    assert.equal(afterUserMsg.matchedLocalId, 'u-send-1');
    assert.equal(afterUserMsg.nextOutbox.length, 0);
    assert.deepEqual(
      afterUserMsg.rows.map((r) => r.key),
      ['msg-1', 'msg-2', 'u-send-1', 'live-2']
    );
    assert.equal(afterUserMsg.rows[2].messageId, 'msg-3');
    assert.deepEqual(afterUserMsg.rows[2].images, [{ uri: 'file:///pic.jpg' }]);

    // Repeated `user_message` with same messageId is idempotent (no duplicate row).
    const deduped = applyUserMessageEvent({
      rows: afterUserMsg.rows,
      localOutbox: afterUserMsg.nextOutbox,
      activeLiveKey: 'live-2',
      payload: { messageId: 'msg-3', content: 'Hello from phone' },
    });
    assert.equal(deduped.rows.length, afterUserMsg.rows.length);
  });

  it('normalizes pending IDs, queue items, and run FSM helpers cleanly', () => {
    assert.equal(normalizePendingId('pending-abc123'), 'abc123');
    assert.equal(normalizePendingId('abc123'), 'abc123');

    const normQueue: ServerPendingMessage[] = normalizeQueueItems([
      { id: 'pending-q1', position: 1, content: 'One', attachmentCount: 2 },
    ]);
    assert.equal(normQueue[0].id, 'q1');
    assert.equal(normQueue[0].attachmentCount, 2);

    let s = initialRunMachineState();
    assert.equal(isRunBusy(s.phase), false);
    s = transitionRunToStarting(s, { gen: 1, liveKey: 'live-1' });
    assert.equal(isRunBusy(s.phase), true);
    s = transitionRunToStreaming(s, { gen: 1, liveKey: 'live-1' });
    assert.equal(s.phase, 'streaming');
    s = transitionRunToIdle(s, { gen: 1 });
    assert.equal(isRunBusy(s.phase), false);

    assert.equal(hasPendingOrDrainingOutbox([], []), false);
    assert.equal(hasPendingOrDrainingOutbox([makeOutbox({ phase: 'failed' })], []), false);
    assert.equal(hasPendingOrDrainingOutbox([makeOutbox({ phase: 'draining' })], []), true);
    assert.equal(hasPendingOrDrainingOutbox([], [{ id: 'x', content: 'remote' }]), true);
  });

  it('pins FrontierWorkspace, FrontierComposer, and FrontierMessageRow unified outbox wiring', () => {
    const ws = readMobile('components/FrontierWorkspace.tsx');
    assert.ok(ws.includes('reconcileChatSnapshot'), 'FrontierWorkspace reconciles snapshots via chat-turn-machine');
    assert.ok(ws.includes('defaultAttachmentPrompt'), 'FrontierWorkspace uses web-parity attachment-only fallback');
    assert.ok(ws.includes('DRAIN_ATTACH_DELAYS_MS'), 'FrontierWorkspace uses bounded multi-step drain attach delays');
    assert.ok(ws.includes('decideDrainPollAction'), 'FrontierWorkspace guards Stop/Promote against dying Turn 1');
    assert.ok(ws.includes('prepareRowsForLiveAttach'), 'FrontierWorkspace enforces single live-row invariant');
    assert.ok(ws.includes("ev.type === 'queued'"), 'FrontierWorkspace handles idle -> queued SSE event');
    assert.ok(ws.includes("ev.type === 'question_answered'"), 'FrontierWorkspace handles question_answered SSE event');
    assert.ok(ws.includes("ev.type === 'user_message'"), 'FrontierWorkspace handles user_message SSE event');
    assert.ok(ws.includes('c?.queuedCount'), 'FrontierWorkspace honors complete.queuedCount');
    assert.ok(ws.includes('chatCreationPromiseRef'), 'FrontierWorkspace awaits Home chat pre-creation in FIFO outbox');
    assert.ok(ws.includes('/steer'), 'FrontierWorkspace steers busy coding workspace sessions');
    assert.ok(!ws.includes('setOptimisticQueue([])'), 'must never unconditionally wipe optimistic queue');
    assert.ok(!ws.includes('queueSubmitting'), 'must never lock composer behind queueSubmitting');

    const composer = readMobile('components/FrontierComposer.tsx');
    assert.ok(!composer.includes('queueStrip'), 'dead queuedMessages strip removed from FrontierComposer');
    assert.ok(!composer.includes('queuedMessages?:'), 'dead queuedMessages prop removed from FrontierComposer');

    const row = readMobile('components/FrontierMessageRow.tsx');
    assert.ok(
      row.includes('showLocalImages'),
      'FrontierMessageRow hides unresolved image chips while local previews are displayed'
    );
  });

  // ── Wave 9D Regression Suite ────────────────────────────────────────────────

  it('Wave 9D Bug 1.1: primarySendBarrier serializes Q2 behind Q1 upload/admission and demotes interrupted Q1 to queued_local', async () => {
    const store = new Map<string, ChatOutboxState<{ tag: string }>>();
    const state = getOrCreateChatOutboxState(store, 'chat-a');

    const q1 = makeOutbox({ localId: 'u-q1', chatId: 'chat-a', phase: 'sending', text: 'Q1 photo' });
    const q2 = makeOutbox({ localId: 'u-q2', chatId: 'chat-a', phase: 'queued_local', text: 'Q2 text' });
    state.items = [q1, q2];
    state.payloads.set('u-q1', { tag: 'p1' });
    state.payloads.set('u-q2', { tag: 'p2' });

    const deliveryOrder: string[] = [];
    const releaseQ1 = beginPrimarySendBarrier(state);
    assert.notEqual(state.primarySendBarrier, null);

    // Launch Q2 outbox worker immediately while Q1 is still uploading.
    const workerPromise = (async () => {
      if (state.primarySendBarrier) await state.primarySendBarrier;
      const next = state.items.find((it) => it.phase === 'uploading' || it.phase === 'queued_local');
      if (next) deliveryOrder.push(next.localId);
    })();

    // Yield microtasks — Q2 MUST still be blocked behind Q1's barrier.
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(deliveryOrder.length, 0, 'Q2 must NOT overtake Q1 while primarySendBarrier is held');

    // Q1 reaches server, then releases barrier (idempotent).
    deliveryOrder.push('u-q1');
    releaseQ1();
    releaseQ1();
    assert.equal(state.primarySendBarrier, null);

    await workerPromise;
    assert.deepEqual(deliveryOrder, ['u-q1', 'u-q2'], 'strict Q1 -> Q2 FIFO delivery order');

    // Backgrounding/switch mid-upload demotes Q1 from 'sending' -> 'queued_local' instead of ghosting it.
    const demoted = demoteSendingItemToQueuedLocal([q1, q2], 'u-q1');
    assert.equal(demoted[0].phase, 'queued_local');
    assert.equal(demoted[1].phase, 'queued_local');
    assert.equal(
      demoted.find((it) => it.phase === 'uploading' || it.phase === 'queued_local')?.localId,
      'u-q1',
      'demoted Q1 stays ahead of Q2 in FIFO outbox'
    );
    // Non-sending item is a no-op (reference preserved).
    assert.strictEqual(demoteSendingItemToQueuedLocal(demoted, 'u-q1'), demoted);
  });

  it('Wave 9D Bug 2.1 & 2.4: AppState foreground & online recovery use sameRunReconnect and enter draining during Turn 1->2 gap', () => {
    // Bug 2.1: sameRunReconnect drops active live row (even if unpersisted liveKey) so replay never duplicates it.
    const liveRows: ReconcilableTranscriptRow[] = [
      { key: 'msg-1', messageId: 'msg-1', role: 'user', text: 'Explain Rust lifetimes' },
      { key: 'live-123', role: 'assistant', text: 'Lifetimes ensure references...', streaming: true },
    ];
    const onReconnect = prepareRowsForLiveAttach(liveRows, {
      sameRunReconnect: true,
      activeLiveKey: 'live-123',
    });
    assert.deepEqual(onReconnect.map((r) => r.key), ['msg-1']);

    // Frozen unpersisted liveKey is also cleaned on sameRunReconnect so no duplicate bubble remains.
    const frozenLiveRows: ReconcilableTranscriptRow[] = [
      { key: 'msg-1', messageId: 'msg-1', role: 'user', text: 'Explain Rust lifetimes' },
      { key: 'live-123', role: 'assistant', text: 'Lifetimes ensure references...', streaming: false },
    ];
    const onReconnectAfterFreeze = prepareRowsForLiveAttach(frozenLiveRows, {
      sameRunReconnect: true,
      activeLiveKey: 'live-123',
    });
    assert.deepEqual(onReconnectAfterFreeze.map((r) => r.key), ['msg-1']);

    // Bug 2.4: foregrounding during Turn 1 -> Turn 2 drain gap (`running: false` + queued/draining outbox) -> 'drain' (NEVER 'idle'!).
    assert.deepEqual(
      decideForegroundRecoveryAction({
        refreshed: { running: false },
        hasActiveStream: false,
        runPhase: 'streaming',
        hasPendingOrDraining: true,
      }),
      { action: 'drain' }
    );

    // Server still running -> attach with sameRunReconnect: true.
    assert.deepEqual(
      decideForegroundRecoveryAction({
        refreshed: { running: true },
        hasActiveStream: false,
        runPhase: 'streaming',
        hasPendingOrDraining: false,
      }),
      { action: 'attach', sameRunReconnect: true }
    );

    // Server idle AND no queued/draining outbox -> settle to idle.
    assert.deepEqual(
      decideForegroundRecoveryAction({
        refreshed: { running: false },
        hasActiveStream: false,
        runPhase: 'streaming',
        hasPendingOrDraining: false,
      }),
      { action: 'idle' }
    );

    // Transient GET failure on wake -> re-attach if busy, drain if queued, noop if idle.
    assert.deepEqual(
      decideForegroundRecoveryAction({
        refreshed: null,
        hasActiveStream: false,
        runPhase: 'streaming',
        hasPendingOrDraining: false,
      }),
      { action: 'attach', sameRunReconnect: true }
    );
    assert.deepEqual(
      decideForegroundRecoveryAction({
        refreshed: null,
        hasActiveStream: false,
        runPhase: 'idle',
        hasPendingOrDraining: true,
      }),
      { action: 'drain' }
    );
    assert.deepEqual(
      decideForegroundRecoveryAction({
        refreshed: { running: true },
        hasActiveStream: true,
        runPhase: 'streaming',
        hasPendingOrDraining: true,
      }),
      { action: 'noop' }
    );
  });

  it('Wave 9D Bug 2.3: reconciles parked ask_user & permission_request cards (rehydrating missed cards & clearing remotely resolved ones)', () => {
    const now = 1_700_000_000_000;
    // 1. Hydrate missing ask_user + approval cards on open/foreground/reconnect.
    const hydrated = reconcilePendingInteractiveCards({
      targetChatId: 'chat-a',
      pendingEntries: [
        {
          chatId: 'chat-b',
          kind: 'question',
          id: 'q-other',
          question: 'Other chat question',
          options: ['Yes'],
        },
        {
          chatId: 'chat-a',
          kind: 'question',
          id: 'q-42',
          question: 'Which environment?',
          options: ['Staging', 'Production'],
          multiSelect: false,
          expiresAt: now + 60_000,
        },
        {
          chatId: 'chat-a',
          kind: 'approval',
          id: 'ap-7',
          question: 'Allow shell_exec?',
          tool: 'shell_exec',
          args: { cmd: 'npm test' },
        },
      ],
      prevAskUser: null,
      prevApproval: null,
      isCodingSession: true,
      now,
    });
    assert.equal(hydrated.nextAskUser?.questionId, 'q-42');
    assert.equal(hydrated.nextAskUser?.question, 'Which environment?');
    assert.deepEqual(hydrated.nextAskUser?.options, ['Staging', 'Production']);
    assert.equal(hydrated.nextAskUser?.source, 'coding');
    assert.equal(hydrated.nextApproval?.approvalId, 'ap-7');
    assert.equal(hydrated.nextApproval?.tool, 'shell_exec');
    assert.equal(hydrated.awaitingInput, true);

    // 2. Same questionId / approvalId preserves exact object identity (avoids resetting user input).
    const stable = reconcilePendingInteractiveCards({
      targetChatId: 'chat-a',
      pendingEntries: [
        { chatId: 'chat-a', kind: 'question', id: 'q-42', question: 'Which environment?', options: ['Staging', 'Production'] },
        { chatId: 'chat-a', kind: 'approval', id: 'ap-7', tool: 'shell_exec' },
      ],
      prevAskUser: hydrated.nextAskUser,
      prevApproval: hydrated.nextApproval,
      isCodingSession: true,
      now,
    });
    assert.strictEqual(stable.nextAskUser, hydrated.nextAskUser);
    assert.strictEqual(stable.nextApproval, hydrated.nextApproval);

    // 3. Pre-SSE stale poll guard (`allowClearAskUser: false`) refuses to wipe a brand-new SSE card.
    const guarded = reconcilePendingInteractiveCards({
      targetChatId: 'chat-a',
      pendingEntries: [],
      prevAskUser: hydrated.nextAskUser,
      prevApproval: hydrated.nextApproval,
      isCodingSession: true,
      allowClearAskUser: false,
      allowClearApproval: false,
      now,
    });
    assert.strictEqual(guarded.nextAskUser, hydrated.nextAskUser);
    assert.strictEqual(guarded.nextApproval, hydrated.nextApproval);

    // 4. Resolved on another device (absent or expired) clears stale cards cleanly.
    const cleared = reconcilePendingInteractiveCards({
      targetChatId: 'chat-a',
      pendingEntries: [
        { chatId: 'chat-a', kind: 'question', id: 'q-42', question: 'Expired', expired: true },
      ],
      prevAskUser: hydrated.nextAskUser,
      prevApproval: hydrated.nextApproval,
      isCodingSession: true,
      now,
    });
    assert.equal(cleared.nextAskUser, null);
    assert.equal(cleared.nextApproval, null);
    assert.equal(cleared.awaitingInput, false);
  });

  it('Wave 9D Bug 4.2: isolates per-chat outbox state, enforces monotonic workerToken mutex, migrates Home bucket, and isolates composer drafts', () => {
    const outboxMap = new Map<string, ChatOutboxState<{ name: string }>>();
    const stateA = getOrCreateChatOutboxState(outboxMap, 'chat-a');
    const stateB = getOrCreateChatOutboxState(outboxMap, 'chat-b');
    assert.notStrictEqual(stateA, stateB);

    // Monotonic worker token mutex: concurrent worker rejected; stale retiring token cannot clear newer worker.
    const tok1 = acquireOutboxWorkerToken(stateA);
    assert.equal(tok1, 1);
    assert.equal(acquireOutboxWorkerToken(stateA), null, 'concurrent worker blocked while tok1 is active');
    assert.equal(releaseOutboxWorkerToken(stateA, 999), false, 'wrong token cannot release mutex');
    assert.equal(stateA.workerToken, 1);
    assert.equal(releaseOutboxWorkerToken(stateA, tok1!), true);
    assert.equal(stateA.workerToken, 0);

    const tok2 = acquireOutboxWorkerToken(stateA);
    assert.equal(tok2, 2, 'tokens strictly increase and never reuse prior token values');
    assert.equal(releaseOutboxWorkerToken(stateA, tok1!), false, 'retiring tok1 can NEVER clear tok2 mutex');
    assert.equal(stateA.workerToken, 2);
    assert.equal(releaseOutboxWorkerToken(stateA, tok2!), true);

    // Home -> created chat migration preserves exact ChatOutboxState reference and stamps chatId on items.
    const homeState = getOrCreateChatOutboxState(outboxMap, null);
    assert.equal(chatBucketKey(null), HOME_CHAT_KEY);
    homeState.items = [makeOutbox({ localId: 'u-home-1', chatId: null, phase: 'sending' })];
    homeState.payloads.set('u-home-1', { name: 'home-photo.jpg' });
    const releaseHome = beginPrimarySendBarrier(homeState);
    const migrated = migrateChatOutboxState(outboxMap, HOME_CHAT_KEY, 'chat-created-1');
    assert.strictEqual(migrated, homeState, 'preserves object reference for awaiting barriers/workers');
    assert.equal(outboxMap.has(HOME_CHAT_KEY), false);
    assert.strictEqual(outboxMap.get('chat-created-1'), homeState);
    assert.equal(migrated.items[0].chatId, 'chat-created-1');
    assert.equal(migrated.payloads.get('u-home-1')?.name, 'home-photo.jpg');
    releaseHome();

    // Per-chat composer draft & attachment isolation across Chat A -> Chat B -> Chat A.
    const drafts = new Map<string, ComposerDraftState<{ uri: string }>>();
    saveComposerDraft(drafts, 'chat-a', {
      draft: 'Confidential A draft',
      pending: [{ uri: 'file:///secret-a.jpg' }],
    });
    const forB = restoreComposerDraft(drafts, 'chat-b');
    assert.equal(forB.draft, '');
    assert.deepEqual(forB.pending, []);

    saveComposerDraft(drafts, 'chat-b', { draft: 'Public B draft', pending: [] });
    const backToA = restoreComposerDraft(drafts, 'chat-a');
    assert.equal(backToA.draft, 'Confidential A draft');
    assert.deepEqual(backToA.pending, [{ uri: 'file:///secret-a.jpg' }]);

    // Saving empty draft cleans up map entry.
    saveComposerDraft(drafts, 'chat-b', { draft: '', pending: [] });
    assert.equal(drafts.has('chat-b'), false);
  });

  it('Wave 9D Bug 3.1: omitted pendingMessages with running === false is authoritative empty queue (pruning remotely cancelled ghosts)', () => {
    const idleOmitted = extractServerPendingMessages({ id: 'chat-1', running: false });
    assert.equal(idleOmitted.hasField, false);
    assert.equal(idleOmitted.authoritative, true, 'running === false + omitted pendingMessages is authoritative empty');
    assert.deepEqual(idleOmitted.items, []);

    const runningOmitted = extractServerPendingMessages({ id: 'chat-1', running: true });
    assert.equal(runningOmitted.authoritative, false, 'running === true + omitted pendingMessages is NOT authoritative');

    const skewOmitted = extractServerPendingMessages({ id: 'chat-1' });
    assert.equal(skewOmitted.authoritative, false, 'missing running field (older server skew) stays non-authoritative');

    const ghost = makeOutbox({
      localId: 'u-ghost',
      phase: 'queued_server',
      serverPendingId: 'pq-cancelled-on-web',
      confirmedAtSeq: 2,
    });
    const inFlight = makeOutbox({
      localId: 'u-local',
      phase: 'queued_local',
      text: 'Still uploading locally',
    });

    assert.equal(hasServerBackedOutbox([ghost], []), true);
    assert.equal(hasServerBackedOutbox([inFlight], []), false);

    const pruned = reconcileChatSnapshot({
      prevRows: [],
      localOutbox: [ghost, inFlight],
      serverMessages: [],
      serverPending: idleOmitted.items,
      serverPendingAuthoritative: idleOmitted.authoritative,
      serverRunning: false,
      activeLiveKey: null,
      reqSeq: 3,
      latestAppliedSeq: 2,
    });
    assert.deepEqual(
      pruned.nextOutbox.map((it) => it.localId),
      ['u-local'],
      'remotely cancelled queued_server ghost is pruned while queued_local is preserved'
    );
  });

  it('Wave 9D Bug 5.3: applyUserMessageEvent & reconcileChatSnapshot preserve local file:// placeholder URIs even when server fileId is already resolved', () => {
    const item = makeOutbox({
      localId: 'u-img-zero-flash',
      phase: 'queued_server',
      serverPendingId: 'pq-img',
      text: 'Check this',
      wireText: 'Check this',
      localImages: [{ uri: 'file:///instant.jpg', uploadId: 'up-inst' }],
      uploadIds: ['up-inst'],
    });

    const sseRes = applyUserMessageEvent<ReconcilableTranscriptRow>({
      rows: [{ key: 'live-2', role: 'assistant', text: '', streaming: true }],
      localOutbox: [item],
      activeLiveKey: 'live-2',
      payload: {
        messageId: 'msg-img-1',
        pendingId: 'pq-img',
        content: 'Check this',
        uploadIds: ['up-inst'],
        attachments: [
          {
            filename: 'instant.jpg',
            mimeType: 'image/jpeg',
            type: 'image',
            uploadId: 'up-inst',
            fileId: 'file-resolved-1',
          },
        ],
      },
    });
    assert.equal(sseRes.rows[0].key, 'u-img-zero-flash');
    assert.deepEqual(sseRes.rows[0].images, [{ uri: 'file:///instant.jpg' }]);
  });

  it('Wave 9D source pins: FrontierWorkspace, FrontierMessageRow & ChatMediaViews wire every concurrency/resume/media fix', () => {
    const ws = readMobile('components/FrontierWorkspace.tsx');
    // Bug 1.1: primarySendBarrier + demoteSendingItemToQueuedLocal
    assert.ok(ws.includes('beginPrimarySendBarrier'), 'primary send installs primarySendBarrier');
    assert.ok(ws.includes('state.primarySendBarrier'), 'pumpOutboxWorker awaits primarySendBarrier');
    assert.ok(ws.includes('demoteSendingItemToQueuedLocal'), 'interrupted primary send demotes Q1 to queued_local');
    // Bug 2.1 & 2.4: sameRunReconnect + draining on foreground drain gap
    assert.ok(ws.includes('sameRunReconnect'), 'attachToLiveRun accepts explicit sameRunReconnect option');
    assert.ok(ws.includes('decideForegroundRecoveryAction'), 'foreground/reconnect recovery uses pure recovery reducer');
    // Bug 2.2: online false -> true network recovery
    assert.ok(ws.includes('prevOnlineRef'), 'tracks online false -> true transitions');
    assert.ok(ws.includes("reason: 'reconnect'"), 'triggers live recovery when connectivity returns');
    // Bug 2.3: ask_user + permission_request reconciliation
    assert.ok(ws.includes('reconcilePendingInteractiveCards'), 'rehydrates and clears ask_user & approval cards');
    // Bug 4.2: per-chat outbox Map, monotonic workerToken, composer draft isolation, stopping reset
    assert.ok(ws.includes('outboxMapRef'), 'uses per-chat outbox Map');
    assert.ok(ws.includes('acquireOutboxWorkerToken') && ws.includes('releaseOutboxWorkerToken'), 'uses monotonic workerToken mutex');
    assert.ok(!ws.includes('outboxWorkerRunningRef'), 'retired boolean outboxWorkerRunningRef mutex');
    assert.ok(ws.includes('composerDraftsRef'), 'isolates composer draft & pending attachments per chat');
    assert.ok(ws.includes('setStopping(false)'), 'resets stopping state on chat switch');
    // Bug 3.1 & 3.3: authoritative empty queue + queued SSE syncTranscript + pollQueueSnapshot
    assert.ok(ws.includes('hasServerBackedOutbox'), 'checks server-backed outbox on foreground/reconnect');
    // P2 Bug 1.4: pickFile staging-in-flight guard
    assert.ok(ws.includes('stagingFilesCount') && ws.includes('stagingFilesRef'), 'ref-counts pickFile async base64 staging');
    assert.ok(ws.includes('submitPending={stagingFilesCount > 0}'), 'passes submitPending to FrontierComposer');
    assert.ok(ws.includes('if (stagingFilesRef.current > 0) return;'), 'guards send() while files are staging');

    // Bug 5.3: zero-flash local image placeholderUri on AuthedChatImage
    const row = readMobile('components/FrontierMessageRow.tsx');
    assert.ok(row.includes('placeholderUri={item.images?.[i]?.uri}'), 'FrontierMessageRow forwards local file:// placeholderUri');
    assert.ok(row.includes('!showLocalImages && persistedImages.length > 0'), 'FrontierMessageRow avoids partial double-render');

    const media = readMobile('components/chat/ChatMediaViews.tsx');
    assert.ok(media.includes('placeholderUri?: string'), 'AuthedChatImage accepts placeholderUri');
    assert.ok(media.includes('placeholder={placeholderSource}'), 'AuthedChatImage passes placeholder to ExpoImage');
    assert.ok(media.includes('needsAuth && !token && !hasPlaceholder'), 'AuthedChatImage skips spinner flash when placeholderUri exists');
  });
});

/// <reference types="node" />
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  computeFollowOffset,
  reconcileTranscriptRows,
  shouldEnableMaintainVisibleContentPosition,
  shouldFollowContentGrowth,
  upsertTaskInRows,
  withoutInFlightAssistantRow,
  type ReconcilableTranscriptRow,
} from './transcript-stability';
import { decideTranscriptPin, initialTranscriptPinState } from './transcript-pin';

const readMobile = (rel: string) =>
  readFileSync(fileURLToPath(new URL(`../${rel}`, import.meta.url)), 'utf8');

describe('transcript-stability (iOS chat jumping elimination)', () => {
  it('preserves stable keys across optimistic user + streaming assistant -> persisted hydration', () => {
    const prev: ReconcilableTranscriptRow[] = [
      { key: 'msg-1', messageId: 'msg-1', role: 'user', text: 'First question' },
      { key: 'msg-2', messageId: 'msg-2', role: 'assistant', text: 'First answer' },
      { key: 'u-1700000001', role: 'user', text: 'Follow up question' },
      {
        key: 'live-1700000002',
        messageId: 'msg-4',
        role: 'assistant',
        text: 'Streamed reply text',
        streaming: false,
      },
    ];

    const nextFromServer: ReconcilableTranscriptRow[] = [
      { key: 'msg-1', messageId: 'msg-1', role: 'user', text: 'First question' },
      { key: 'msg-2', messageId: 'msg-2', role: 'assistant', text: 'First answer' },
      { key: 'msg-3', messageId: 'msg-3', role: 'user', text: 'Follow up question' },
      { key: 'msg-4', messageId: 'msg-4', role: 'assistant', text: 'Streamed reply text' },
    ];

    const reconciled = reconcileTranscriptRows(prev, nextFromServer);
    assert.equal(reconciled.length, 4);
    // Historical unchanged rows keep exact object reference (React.memo hits!)
    assert.strictEqual(reconciled[0], prev[0]);
    assert.strictEqual(reconciled[1], prev[1]);
    // Optimistic user row keeps its React key while acquiring persisted messageId
    assert.equal(reconciled[2].key, 'u-1700000001');
    assert.equal(reconciled[2].messageId, 'msg-3');
    // Frozen live assistant row keeps its React key AND exact ref when unchanged
    assert.equal(reconciled[3].key, 'live-1700000002');
    assert.strictEqual(reconciled[3], prev[3]);
  });

  it('adopts live assistant key even when stream dropped before messageId arrived', () => {
    const prev: ReconcilableTranscriptRow[] = [
      { key: 'u-1', role: 'user', text: 'Explain quantum tunneling' },
      { key: 'live-2', role: 'assistant', text: 'Quantum tunneling is a phenomenon', streaming: true },
    ];
    const hydrated: ReconcilableTranscriptRow[] = [
      { key: 'srv-1', messageId: 'srv-1', role: 'user', text: 'Explain quantum tunneling' },
      {
        key: 'srv-2',
        messageId: 'srv-2',
        role: 'assistant',
        text: 'Quantum tunneling is a phenomenon where particles pass through a barrier.',
      },
    ];

    const out = reconcileTranscriptRows(prev, hydrated);
    assert.equal(out[0].key, 'u-1');
    assert.equal(out[0].messageId, 'srv-1');
    assert.equal(out[1].key, 'live-2');
    assert.equal(out[1].messageId, 'srv-2');
    assert.equal(out[1].streaming, undefined);
  });

  it('returns the exact prev array reference when a background sync changes nothing', () => {
    const prev: ReconcilableTranscriptRow[] = [
      { key: 'msg-1', messageId: 'msg-1', role: 'user', text: 'Hi' },
      { key: 'live-1', messageId: 'msg-2', role: 'assistant', text: 'Hello!', streaming: false },
    ];
    const next: ReconcilableTranscriptRow[] = [
      { key: 'msg-1', messageId: 'msg-1', role: 'user', text: 'Hi' },
      { key: 'msg-2', messageId: 'msg-2', role: 'assistant', text: 'Hello!', streaming: false },
    ];

    const out = reconcileTranscriptRows(prev, next);
    assert.strictEqual(out, prev);
  });

  it('computeFollowOffset refuses unmeasured layoutHeight=0 and short non-scrollable chats', () => {
    assert.equal(computeFollowOffset(2400, 0), null, 'must never overshoot before onLayout fires');
    assert.equal(computeFollowOffset(400, 700), null, 'short chat fits on screen without scrolling');
    assert.equal(computeFollowOffset(700.5, 700), null, 'sub-pixel epsilon never scrolls');
    assert.equal(computeFollowOffset(2400, 700), 1700);
  });

  it('shouldFollowContentGrowth blocks auto-scroll during user drag, pagination, background, or unpinned read', () => {
    const pinned = initialTranscriptPinState(true);
    const unpinned = decideTranscriptPin(
      decideTranscriptPin(pinned, { scrollTop: 4200, scrollHeight: 5000, clientHeight: 800, now: 0 }).next,
      { scrollTop: 3500, scrollHeight: 5000, clientHeight: 800, now: 100 }
    ).next;

    assert.equal(
      shouldFollowContentGrowth(pinned, { appActive: true, userDragging: false, loadingEarlier: false }),
      true
    );
    assert.equal(
      shouldFollowContentGrowth(pinned, { appActive: true, userDragging: true, loadingEarlier: false }),
      false,
      'must never snatch viewport while user finger is dragging'
    );
    assert.equal(
      shouldFollowContentGrowth(pinned, { appActive: true, userDragging: false, loadingEarlier: true }),
      false,
      'must not snap to bottom while loading earlier history'
    );
    assert.equal(
      shouldFollowContentGrowth(pinned, { appActive: false, userDragging: false, loadingEarlier: false }),
      false
    );
    assert.equal(
      shouldFollowContentGrowth(unpinned, { appActive: true, userDragging: false, loadingEarlier: false }),
      false
    );
  });

  it('only enables maintainVisibleContentPosition while actively loading earlier messages', () => {
    assert.equal(
      shouldEnableMaintainVisibleContentPosition({ hasMoreMessages: true, loadingEarlier: false }),
      false
    );
    assert.equal(
      shouldEnableMaintainVisibleContentPosition({ hasMoreMessages: false, loadingEarlier: true }),
      false
    );
    assert.equal(
      shouldEnableMaintainVisibleContentPosition({ hasMoreMessages: true, loadingEarlier: true }),
      true
    );
  });

  it('pins FrontierWorkspace FlatList scroll stability invariants', () => {
    const ws = readMobile('components/FrontierWorkspace.tsx');
    // Never permanently lock maintainVisibleContentPosition during streaming
    assert.ok(
      !ws.includes('maintainVisibleContentPosition={{ minIndexForVisible: 0 }}'),
      'maintainVisibleContentPosition must be gated to history prepend, not permanently on'
    );
    assert.ok(ws.includes('shouldEnableMaintainVisibleContentPosition'));
    // Must measure real FlatList viewport height via onLayout
    assert.ok(ws.includes('onLayout={onListLayout}'));
    // Must guard streaming growth against active user finger drag
    assert.ok(ws.includes('onScrollBeginDrag={onListScrollBeginDrag}'));
    assert.ok(ws.includes('onScrollEndDrag={onListScrollEndDrag}'));
    assert.ok(ws.includes('onMomentumScrollEnd={onListMomentumScrollEnd}'));
    // Must never launch competing animated: true scrollToEnd springs that fight streaming
    assert.ok(
      !ws.includes('scrollToEnd({ animated: true })'),
      'animated scrollToEnd springs fight streaming chunks and outlast PROGRAMMATIC_SCROLL_WINDOW_MS'
    );
    // Must reconcile row keys & preserve stable refs across syncs
    assert.ok(ws.includes('reconcileTranscriptRows'));
    // Must memoize header & footer elements instead of inline JSX per render
    assert.ok(ws.includes('ListHeaderComponent={listHeaderElement}'));
    assert.ok(ws.includes('ListFooterComponent={listFooterElement}'));
    // Must not keep inline arrow wrappers defeating React.memo(FrontierMessageRowInner)
    assert.ok(!ws.includes('(row) => void handleRegenerate(row)'));
    assert.ok(!ws.includes('(row, nextText) => void handleEditUserMessage(row, nextText)'));
    assert.ok(!ws.includes('(row) => void handleBranch(row)'));
  });

  it('Pass 2b never steals a settled non-empty local assistant key onto an unrelated trailing continuation row', () => {
    const prev: ReconcilableTranscriptRow[] = [
      { key: 'u-1', messageId: 'm1', role: 'user', text: 'Check my inbox' },
      { key: 'live-1', role: 'assistant', text: 'First answer already settled.', streaming: false },
    ];
    const next: ReconcilableTranscriptRow[] = [
      { key: 'm1', messageId: 'm1', role: 'user', text: 'Check my inbox' },
      { key: 'm2', messageId: 'm2', role: 'assistant', text: 'First answer already settled.' },
      { key: 'm3', messageId: 'm3', role: 'assistant', text: 'Unrelated background continuation result.' },
    ];
    const out = reconcileTranscriptRows(prev, next);
    assert.equal(out[1].key, 'live-1');
    assert.equal(out[1].messageId, 'm2');
    assert.equal(out[2].key, 'm3');
    assert.equal(out[2].messageId, 'm3');

    // Even if m2 was not yet present, settled live-1 must not morph into disjoint m3
    const disjointOut = reconcileTranscriptRows(prev, [
      { key: 'm1', messageId: 'm1', role: 'user', text: 'Check my inbox' },
      { key: 'm3', messageId: 'm3', role: 'assistant', text: 'Completely unrelated message from background task.' },
    ]);
    assert.equal(disjointOut[1].key, 'm3');
  });

  it('withoutInFlightAssistantRow drops persisted partial assistant row created during active run and preserves earlier history', () => {
    const runStart = Date.parse('2026-12-31T10:00:00Z');
    const rows: ReconcilableTranscriptRow[] = [
      { key: 'm1', messageId: 'm1', role: 'user', text: 'Older', timestamp: '2026-12-31T09:50:00Z' },
      { key: 'm2', messageId: 'm2', role: 'assistant', text: 'Earlier answer', timestamp: '2026-12-31T09:51:00Z' },
      { key: 'm3', messageId: 'm3', role: 'user', text: 'Current', timestamp: '2026-12-31T09:59:59Z' },
      { key: 'm4', messageId: 'm4', role: 'assistant', text: 'Stale partial', timestamp: '2026-12-31T10:00:05Z' },
      { key: 'live-1', role: 'assistant', text: 'Live replay', streaming: true, timestamp: '2026-12-31T10:00:06Z' },
    ];
    const filtered = withoutInFlightAssistantRow(rows, { liveRunning: true, runStartedAt: runStart });
    assert.deepEqual(filtered.map((r) => r.key), ['m1', 'm2', 'm3', 'live-1']);
    assert.strictEqual(withoutInFlightAssistantRow(rows, { liveRunning: false, runStartedAt: runStart }), rows);
  });

  it('upsertTaskInRows updates an earlier owning row in place without duplicating onto the current live turn', () => {
    const rows: ReconcilableTranscriptRow[] = [
      {
        key: 'm2',
        messageId: 'm2',
        role: 'assistant',
        text: 'Initial reply',
        parts: [
          { type: 'text', text: 'Initial reply' },
          { type: 'task', taskId: 'task-1', task: { taskId: 'task-1', title: 'Finishing your task', status: 'running' } },
        ],
      },
      { key: 'live-2', role: 'assistant', text: 'Next turn reply', streaming: true },
    ];
    const res = upsertTaskInRows(
      rows,
      { taskId: 'task-1', status: 'done', note: 'Finished' },
      { skipKey: 'live-2' }
    );
    assert.equal(res.updated, true);
    assert.equal((res.rows[0].parts?.[1] as any)?.task?.status, 'done');
    assert.equal((res.rows[0].parts?.[1] as any)?.task?.note, 'Finished');
    assert.strictEqual(res.rows[1], rows[1]);

    const unmatched = upsertTaskInRows(rows, { taskId: 'task-new', status: 'running' }, { skipKey: 'live-2' });
    assert.equal(unmatched.updated, false);
  });
});

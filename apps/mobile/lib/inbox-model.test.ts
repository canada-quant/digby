/// <reference types="node" />
import test from 'node:test';
import assert from 'node:assert/strict';
import type { InboxEntry } from '@digby/api';
import { actionsFor, groupInbox, outcomeOf } from './inbox-model';

const e = (over: Partial<InboxEntry>): InboxEntry => ({ chatId: 'c1', title: 'Chat', kind: 'confirmation', id: 'x', question: 'q', options: [], ts: 1, ...over });

test('sections: approvals, needs you, triaged, expired; the badge counts only the first two', () => {
  const s = groupInbox([
    e({ id: 'pc1', kind: 'confirmation', ts: 5 }),
    e({ id: 'pc2', kind: 'confirmation', stale: true, ts: 4 }),
    e({ id: 'pc3', kind: 'confirmation', expired: true }),
    e({ id: 'ap1', kind: 'approval', ts: 6 }),
    e({ id: 'oq1', kind: 'owner_question', ts: 3 }),
    e({ id: 'oq2', kind: 'owner_question', triaged: true }),
    e({ id: 'q1', kind: 'question', ts: 7 }),
    e({ id: 'pc1', kind: 'confirmation', ts: 5 }), // duplicate
  ]);
  assert.deepEqual(s.approvals.map((i) => i.entry.id), ['ap1', 'pc1', 'pc2']);
  assert.deepEqual(s.needsYou.map((i) => i.entry.id), ['q1', 'oq1']);
  assert.deepEqual(s.triaged.map((i) => i.entry.id), ['oq2']);
  assert.deepEqual(s.expired.map((i) => i.entry.id), ['pc3']);
  assert.equal(s.needsYouCount, 5);
});

test('a notification chat comes first', () => {
  const s = groupInbox([e({ id: 'a', chatId: 'c1', ts: 9 }), e({ id: 'b', chatId: 'c2', ts: 1 })], { focusChatId: 'c2' });
  assert.deepEqual(s.approvals.map((i) => i.entry.id), ['b', 'a']);
});

test('actions: only a live staged confirmation can be approved; live waits open the chat', () => {
  assert.equal(actionsFor(e({ kind: 'confirmation' })), 'approve_deny');
  assert.equal(actionsFor(e({ kind: 'confirmation', stale: true })), 'dismiss_only');
  assert.equal(actionsFor(e({ kind: 'confirmation', expired: true })), 'none');
  assert.equal(actionsFor(e({ kind: 'approval' })), 'open_chat');
  assert.equal(actionsFor(e({ kind: 'question' })), 'open_chat');
  assert.equal(actionsFor(e({ kind: 'owner_question' })), 'answer');
  assert.equal(actionsFor(e({ kind: 'owner_question', needsCredential: true })), 'open_chat');
});

test('outcomes', () => {
  assert.equal(outcomeOf({ success: true }), 'ok');
  assert.equal(outcomeOf({ success: false, error: 'already_resolved' }), 'already_resolved');
  assert.equal(outcomeOf({ success: false, error: 'not_open' }), 'already_resolved');
  assert.equal(outcomeOf({ success: false, error: 'expired' }), 'expired');
  assert.equal(outcomeOf({ success: false, error: 'boom' }), 'failed');
  assert.equal(outcomeOf(null), 'failed');
});

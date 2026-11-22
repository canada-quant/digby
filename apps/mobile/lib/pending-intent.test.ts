/// <reference types="node" />
import test from 'node:test';
import assert from 'node:assert/strict';
import { PENDING_INTENT_MAX_AGE_MS, chatTitleFrom, checkPendingIntent } from './pending-intent';

const ID = 'C0FFEE00-1111-4222-8333-444455556666';
const now = Date.parse('2026-11-20T12:00:00Z');
const raw = (v: object) => JSON.stringify({ id: ID, createdAt: now / 1000 - 5, ...v });

test('a fresh request whose id matches the URL is accepted (Swift writes seconds)', () => {
  assert.deepEqual(checkPendingIntent(raw({ kind: 'ask', text: '  Plan my week  ' }), ID, now), {
    ok: true, intent: { id: ID, kind: 'ask', text: 'Plan my week', createdAt: now - 5000 },
  });
  const h = checkPendingIntent(raw({ kind: 'handoff', agentId: 'agent-1', text: 'Summarise' }), ID, now);
  assert.equal(h.ok && h.intent.kind, 'handoff');
  assert.equal(checkPendingIntent(raw({ kind: 'open_agent', agentId: 'agent-1' }), ID, now).ok, true);
  assert.equal(checkPendingIntent(raw({ kind: 'approvals' }), ID, now).ok, true);
});

test('a link without a matching stored request does nothing', () => {
  assert.deepEqual(checkPendingIntent(null, ID, now), { ok: false, reason: 'missing' });
  assert.deepEqual(checkPendingIntent(raw({ kind: 'ask', text: 'x' }), 'DIFFERENT-ID-0000', now), { ok: false, reason: 'mismatch' });
  assert.deepEqual(checkPendingIntent('{bad', ID, now), { ok: false, reason: 'invalid' });
});

test('stale or future requests are refused', () => {
  const old = JSON.stringify({ id: ID, kind: 'ask', text: 'x', createdAt: now - PENDING_INTENT_MAX_AGE_MS - 1 });
  assert.deepEqual(checkPendingIntent(old, ID, now), { ok: false, reason: 'expired' });
  const future = JSON.stringify({ id: ID, kind: 'ask', text: 'x', createdAt: now + 5 * 60_000 });
  assert.deepEqual(checkPendingIntent(future, ID, now), { ok: false, reason: 'expired' });
});

test('there is no approve kind, and malformed requests are refused', () => {
  assert.deepEqual(checkPendingIntent(raw({ kind: 'approve', confirmationId: 'pc1' }), ID, now), { ok: false, reason: 'invalid' });
  assert.deepEqual(checkPendingIntent(raw({ kind: 'ask', text: '   ' }), ID, now), { ok: false, reason: 'invalid' });
  assert.deepEqual(checkPendingIntent(raw({ kind: 'handoff', agentId: '../x', text: 'y' }), ID, now), { ok: false, reason: 'invalid' });
});

test('chat titles', () => {
  assert.equal(chatTitleFrom('  Plan\nmy week '), 'Plan my week');
  assert.equal(chatTitleFrom('x'.repeat(100)).length, 60);
});

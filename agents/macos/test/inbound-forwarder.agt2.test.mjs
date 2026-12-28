/**
 * AGT-2 — iMessage INBOUND forwarder (agent side).
 *
 * Two layers, the house idiom:
 *   1. REAL unit tests of the pure forwarder in dist/inbound.js (npm test
 *      builds first): allowlist + group filtering (nothing else leaves the
 *      Mac), the never-replay-history watermark, retry on a refused POST.
 *   2. SOURCE pins on the wiring that cannot run on Linux: index.ts starts the
 *      forwarder beside the poll loop, the chat.db read only takes incoming
 *      (is_from_me = 0) real messages, read-only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const inbound = require(join(here, '..', 'dist', 'inbound.js'));
const src = (f) => readFileSync(join(here, '..', 'src', f), 'utf8');

const AGENT = { apiBaseUrl: 'https://digby.example.test/api', agentId: 'a1', agentToken: 'test-agent-token' };
const row = (rowId, over = {}) => ({ rowId, guid: `G-${rowId}`, handle: '+15551234567', text: `msg ${rowId}`, date: null, chatGuid: 'iMessage;-;+15551234567', isGroup: false, ...over });

function harness({ rows = [], max = 100, saved = null, config = { enabled: true, allowlist: ['+1 (555) 123-4567'], allowGroups: false, pollSeconds: 10 }, postStatus = 200 } = {}) {
  const calls = [];
  const state = { saved };
  const deps = {
    getConfig: () => AGENT,
    readNewMessages: (after) => rows.filter((r) => r.rowId > after),
    maxRowId: () => max,
    loadWatermark: () => state.saved,
    saveWatermark: (n) => { state.saved = n; },
    log: () => {},
    fetchImpl: async (url, init = {}) => {
      calls.push({ url, init });
      if (url.endsWith('/inbound-config')) {
        if (config === 404) return { ok: false, status: 404, json: async () => ({}) };
        return { ok: true, status: 200, json: async () => config };
      }
      return { ok: postStatus < 300, status: postStatus, json: async () => ({ ok: true }) };
    },
  };
  return { deps, calls, state, fstate: { cfg: null, cfgAt: 0, watermark: null } };
}

test('handles normalise and match like the backend (phones by last 10 digits, emails exact)', () => {
  assert.equal(inbound.normalizeHandle('+1 (555) 123-4567'), '+15551234567');
  assert.equal(inbound.normalizeHandle('Friend@Example.com'), 'friend@example.com');
  assert.equal(inbound.normalizeHandle('junk'), '');
  assert.equal(inbound.handlesMatch('(555) 123-4567', '+15551234567'), true);
  assert.equal(inbound.handlesMatch('friend@example.com', 'FRIEND@example.com'), true);
  assert.equal(inbound.handlesMatch('+15551234567', '+15559999999'), false);
});

test('control and format characters REJECT a handle instead of folding it into an allowlisted one (ticket abd3deba)', () => {
  // Each of these digit-strips to the allowlisted +15551234567 — before the
  // guard, that let a smuggled control char pass the sender allowlist.
  for (const bad of ['+1555\u00001234567', '+1555\u200B1234567', '+1555\u202E1234567', '+1555\n1234567', '\u007F+15551234567', '\u00AD+15551234567']) {
    assert.equal(inbound.normalizeHandle(bad), '', JSON.stringify(bad));
  }
  assert.equal(inbound.normalizeHandle('friend\u200B@example.com'), '');
  assert.equal(inbound.handlesMatch('+1555\u00001234567', '+15551234567'), false);
  // Plain handles are untouched.
  assert.equal(inbound.normalizeHandle('+1 (555) 123-4567'), '+15551234567');
  assert.equal(inbound.normalizeHandle('friend@example.com'), 'friend@example.com');
});

test('only allowlisted, non-empty, non-group (unless opted in) messages may leave the Mac', () => {
  const cfg = { enabled: true, allowlist: ['+15551234567'], allowGroups: false, pollSeconds: 10 };
  const rows = [row(1), row(2, { handle: '+15559999999' }), row(3, { text: '   ' }), row(4, { isGroup: true }), row(5, { guid: '' })];
  assert.deepEqual(inbound.selectForwardable(rows, cfg).map((r) => r.rowId), [1]);
  assert.deepEqual(inbound.selectForwardable(rows, { ...cfg, allowGroups: true }).map((r) => r.rowId), [1, 4]);
  assert.deepEqual(inbound.selectForwardable(rows, { ...cfg, enabled: false }), []);
  assert.deepEqual(inbound.selectForwardable(rows, { ...cfg, allowlist: [] }), []);
});

test('the first run starts at the newest row: history is never replayed', async () => {
  const h = harness({ rows: [row(50), row(90)], max: 90 });
  const r = await inbound.forwardOnce(h.deps, h.fstate);
  assert.equal(r.forwarded, 0);
  assert.equal(h.state.saved, 90);
  assert.equal(h.calls.filter((c) => c.url.endsWith('/agent/inbound')).length, 0);
});

test('new rows: only the allowlisted ones are POSTed with the agent token; the watermark passes every row read', async () => {
  const h = harness({ rows: [row(101), row(102, { handle: '+15550000000' }), row(103, { displayName: 'Mom' })], saved: 100 });
  const r = await inbound.forwardOnce(h.deps, h.fstate);
  assert.equal(r.forwarded, 2);
  const post = h.calls.find((c) => c.url.endsWith('/agent/inbound'));
  assert.equal(post.url, 'https://digby.example.test/api/digby/imessage/agent/inbound');
  assert.equal(post.init.headers['X-Agent-Token'], 'test-agent-token');
  const body = JSON.parse(post.init.body);
  assert.deepEqual(body.messages.map((m) => m.guid), ['G-101', 'G-103']);
  assert.equal(body.messages[1].displayName, 'Mom');
  assert.ok(!JSON.stringify(body).includes('+15550000000'), 'a non-allowlisted sender never leaves the Mac');
  assert.equal(h.state.saved, 103);
});

test('a refused POST keeps the watermark (the next tick retries; the backend dedupes by guid)', async () => {
  const h = harness({ rows: [row(101)], saved: 100, postStatus: 503 });
  await inbound.forwardOnce(h.deps, h.fstate);
  assert.equal(h.state.saved, 100);
});

test('while inbound is off (empty allowlist / older backend) nothing is sent and the backlog is skipped', async () => {
  for (const config of [{ enabled: false, allowlist: [], allowGroups: false, pollSeconds: 30 }, 404]) {
    const h = harness({ rows: [row(101), row(102)], saved: 100, config });
    const r = await inbound.forwardOnce(h.deps, h.fstate);
    assert.equal(r.forwarded, 0);
    assert.equal(h.calls.filter((c) => c.url.endsWith('/agent/inbound')).length, 0);
    assert.equal(h.state.saved, 102);
  }
});

test('the config is cached for a minute and the poll interval is clamped', async () => {
  assert.equal(inbound.parseInboundConfig({ pollSeconds: 1 }).pollSeconds, 5);
  assert.equal(inbound.parseInboundConfig({ pollSeconds: 9999 }).pollSeconds, 300);
  let t = 1_000_000;
  const h = harness({ rows: [], saved: 100 });
  h.deps.now = () => t;
  await inbound.forwardOnce(h.deps, h.fstate);
  t += 30_000;
  await inbound.forwardOnce(h.deps, h.fstate);
  assert.equal(h.calls.filter((c) => c.url.endsWith('/inbound-config')).length, 1);
  t += 31_000;
  await inbound.forwardOnce(h.deps, h.fstate);
  assert.equal(h.calls.filter((c) => c.url.endsWith('/inbound-config')).length, 2);
});

test('wiring: index.ts starts the forwarder with the real chat.db reads (kept out of computer.ts)', () => {
  const index = src('index.ts');
  assert.match(index, /startInboundForwarder\(\{/);
  assert.match(index, /readNewMessages: \(after, limit\) => readNewIncomingMessages\(after, limit\)/);
  assert.ok(index.indexOf('startInboundForwarder({') < index.indexOf('while (true) {', index.indexOf('startInboundForwarder({')));
  const db = src('inbound-chatdb.ts');
  assert.match(db, /m\.is_from_me = 0/);
  assert.match(db, /readonly: true/);
});

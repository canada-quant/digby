import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BOUNDARY_ERROR_SOURCE,
  FATAL_ERROR_MAX_PENDING,
  FATAL_ERROR_MAX_STACK,
  FATAL_ERROR_SOURCE,
  appendPendingRecord,
  buildBuildSha,
  buildUserAgent,
  clientErrorPayload,
  createFatalErrorRecord,
  describeThrown,
  formatFatalMessage,
  pendingFromStorage,
  removePendingRecord,
} from './fatal-error-report';

const CTX = {
  appVersion: '1.0.4',
  buildNumber: '13',
  runtimeVersion: '1.0.4',
  updateId: null,
  embedded: true,
  platform: 'ios 26.7.3',
};

test('describeThrown reads name/message/stack from an Error and survives junk', () => {
  const e = new TypeError("Cannot read properties of undefined (reading 'id')");
  const d = describeThrown(e);
  assert.equal(d.name, 'TypeError');
  assert.match(d.message, /Cannot read properties of undefined/);
  assert.ok(d.stack && d.stack.includes('TypeError'));

  assert.deepEqual(describeThrown('boom'), { message: 'boom' });
  assert.deepEqual(describeThrown(undefined), { message: 'Unknown JS error' });
  assert.deepEqual(describeThrown({ message: 'plain object error' }), {
    name: undefined,
    message: 'plain object error',
    stack: undefined,
  });
  // A hostile/throwing getter never escapes.
  const hostile = {
    get message(): string {
      throw new Error('nope');
    },
  };
  assert.deepEqual(describeThrown(hostile), { message: 'Unknown JS error' });
});

test('formatFatalMessage uses the JS "Name: message" convention without doubling', () => {
  assert.equal(formatFatalMessage('TypeError', 'x is undefined'), 'TypeError: x is undefined');
  assert.equal(formatFatalMessage('TypeError', 'TypeError: x is undefined'), 'TypeError: x is undefined');
  assert.equal(formatFatalMessage(undefined, 'boom'), 'boom');
  assert.equal(formatFatalMessage('', ''), 'Unknown JS error');
});

test('createFatalErrorRecord carries build identity and the mobile-fatal source', () => {
  const err = new RangeError('Maximum call stack size exceeded');
  const rec = createFatalErrorRecord(err, CTX, { occurredAt: '2026-12-25T08:00:00.000Z' });
  assert.equal(rec.message, 'RangeError: Maximum call stack size exceeded');
  assert.equal(rec.source, FATAL_ERROR_SOURCE);
  assert.equal(rec.source, 'mobile-fatal');
  assert.equal(rec.occurredAt, '2026-12-25T08:00:00.000Z');
  assert.equal(rec.userAgent, 'Digby/1.0.4 (13) ios 26.7.3 rv=1.0.4 embedded');
  assert.equal(rec.buildSha, '1.0.4-13');
  assert.ok(rec.stack && rec.stack.startsWith('RangeError'));

  // Boundary-caught render errors keep the existing web source.
  const boundary = createFatalErrorRecord(err, CTX, { source: BOUNDARY_ERROR_SOURCE });
  assert.equal(boundary.source, 'error-boundary');
});

test('createFatalErrorRecord caps message and stack to the server limits', () => {
  const big = new Error('m'.repeat(5_000));
  big.stack = `Error: ${'s'.repeat(9_000)}`;
  const rec = createFatalErrorRecord(big, CTX);
  assert.ok(rec.message.length <= 500);
  assert.ok((rec.stack ?? '').length <= FATAL_ERROR_MAX_STACK);
});

test('buildUserAgent/buildBuildSha fall back cleanly when context is sparse', () => {
  assert.equal(buildUserAgent({}), 'Digby');
  assert.equal(buildUserAgent({ appVersion: '1.0.4' }), 'Digby/1.0.4');
  assert.equal(
    buildUserAgent({ appVersion: '1.0.4', updateId: 'abcdef12-3456-7890-abcd-ef1234567890' }),
    'Digby/1.0.4 upd=abcdef12',
  );
  assert.equal(buildBuildSha({}), undefined);
  assert.equal(buildBuildSha({ appVersion: '1.0.4' }), '1.0.4');
  assert.equal(buildBuildSha({ appVersion: '1.0.4', buildNumber: '13' }), '1.0.4-13');
  assert.equal(buildBuildSha({ appVersion: '1.0.4 beta!', buildNumber: '13' }), '1.0.4beta-13');
});

test('appendPendingRecord keeps the newest pending list, dedupes a relaunch loop, caps at MAX_PENDING', () => {
  const mk = (msg: string, at: string) => ({
    message: msg,
    stack: `Error: ${msg}\n    at a (b:1:1)`,
    source: FATAL_ERROR_SOURCE,
    occurredAt: at,
  });
  let raw = appendPendingRecord(null, mk('Error: one', '2026-12-25T08:00:00Z'));
  raw = appendPendingRecord(raw, mk('Error: two', '2026-12-25T08:01:00Z'));
  assert.equal(pendingFromStorage(raw).length, 2);
  // Same message+stack again (the app crashes on every launch): REPLACED, not stacked.
  raw = appendPendingRecord(raw, mk('Error: two', '2026-12-25T08:02:00Z'));
  assert.equal(pendingFromStorage(raw).length, 2);
  assert.equal(pendingFromStorage(raw)[1].occurredAt, '2026-12-25T08:02:00Z');
  for (let i = 0; i < FATAL_ERROR_MAX_PENDING + 3; i++) {
    raw = appendPendingRecord(raw, mk(`Error: loop ${i}`, `2026-12-25T08:1${i}:00Z`));
  }
  assert.equal(pendingFromStorage(raw).length, FATAL_ERROR_MAX_PENDING);
  // Garbage never throws; it reads as empty.
  assert.deepEqual(pendingFromStorage('not json'), []);
  assert.deepEqual(pendingFromStorage('{"a":1}'), []);
  assert.deepEqual(pendingFromStorage(null), []);
});

test('removePendingRecord drops only the delivered record', () => {
  const a = { message: 'Error: a', source: FATAL_ERROR_SOURCE, occurredAt: '2026-12-25T08:00:00Z' };
  const b = { message: 'Error: b', source: FATAL_ERROR_SOURCE, occurredAt: '2026-12-25T08:01:00Z' };
  let raw = appendPendingRecord(null, a);
  raw = appendPendingRecord(raw, b);
  raw = removePendingRecord(raw, a);
  assert.deepEqual(pendingFromStorage(raw), [b]);
  raw = removePendingRecord(raw, b);
  assert.deepEqual(pendingFromStorage(raw), []);
});

test('clientErrorPayload matches the POST /api/digby/client-error contract', () => {
  const rec = createFatalErrorRecord(new Error("Cannot read properties of undefined (reading 'x')"), CTX, {
    occurredAt: '2026-12-25T08:00:00Z',
  });
  const body = clientErrorPayload(rec);
  assert.deepEqual(Object.keys(body).sort(), ['buildSha', 'message', 'source', 'stack', 'userAgent']);
  assert.equal(body.source, 'mobile-fatal');
  assert.ok(body.message.length >= 1 && body.message.length <= 4_000);
  assert.ok(body.stack === undefined || body.stack.length <= 20_000);
  assert.ok(/^[A-Za-z0-9._-]{1,64}$/.test(body.buildSha));
  assert.ok(body.userAgent.length <= 300);
});

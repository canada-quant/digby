/**
 * Roadmap SEC-6 — the telemetry privacy rules every exported attribute, log
 * body and opt-in content string passes through: credential / e-mail
 * scrubbing, the forbidden-key backstop, salted user-id hashing and the
 * content gate (opt-in only, never ghost, never kid).
 */
import {
  boundedContent, boundedMessages, contentExportAllowed, EMAIL_MASK, exportUserId, isForbiddenAttributeKey, scrubAttributes, scrubText, USER_HASH_LABEL,
} from './privacy';
import { bindTracePrivacy, resolveTracePrivacy, runWithTraceScope, type TraceScope } from '../run-telemetry-context';

// Assembled at runtime: no credential-shaped literal in the source (the repo's commit-time secret scan).
const FAKE_GH = ['gh', 'p_', 'placeholder0000placeholder0000'].join('');
const FAKE_KEY = ['sk', 'test', 'placeholder'.repeat(4), '0000'].join('-');
const FAKE_BASIC = Buffer.from('placeholder:placeholder').toString('base64');
const FAKE_URL_PW = ['hun', 'ter2'].join('');

describe('scrubText', () => {
  it('masks e-mails, bearer / basic credentials, Authorization headers, URL credentials, GitHub tokens and long opaque keys', () => {
    const raw = [
      'contact owner@example.com',
      `Authorization: ${'Bear' + 'er'} abcdef123456`,
      `header ${'x-api' + '-key'}: placeholder-value-123`,
      `remote https://user:${FAKE_URL_PW}@git.example.com/repo.git`,
      `token ${FAKE_GH}`,
      `key=${FAKE_KEY}`,
      `Basic ${FAKE_BASIC}`,
    ].join('\n');
    const out = scrubText(raw);
    expect(out).toContain(EMAIL_MASK);
    expect(out).not.toContain('owner@example.com');
    expect(out).not.toContain('abcdef123456');
    expect(out).not.toContain('placeholder-value-123');
    expect(out).not.toContain(FAKE_URL_PW);
    expect(out).not.toContain(FAKE_GH);
    expect(out).not.toContain(FAKE_KEY);
    expect(out).not.toContain(FAKE_BASIC);
  });

  it('leaves ordinary text, uuids and a 40-char git sha readable', () => {
    const s = 'run 3f2b6c1e-9a7d-4c1b-8e2f-0a1b2c3d4e5f merged at 0123456789abcdef0123456789abcdef01234567';
    expect(scrubText(s)).toBe(s);
  });
});

describe('scrubText e-mail masking stays linear (ENG-17 CI timeout)', () => {
  it('masks ordinary addresses exactly as before', () => {
    expect(scrubText('mail jane.doe+x@example.co.uk, first.last@sub.domain.example.org now'))
      .toBe(`mail ${EMAIL_MASK}, ${EMAIL_MASK} now`);
    expect(scrubText('user@localhost has no TLD')).toBe('user@localhost has no TLD');
  });

  it('still masks an address whose local part is longer than RFC 5321 allows (64)', () => {
    const out = scrubText(`x ${'q'.repeat(100)}@ex.com y`);
    expect(out).toContain(EMAIL_MASK);
    expect(out).not.toContain('@ex.com');
  });

  it('does not go quadratic on long runs with no @ (was ~200 ms per 20 KB, unbounded)', () => {
    for (const big of ['a'.repeat(200_000), 'a.'.repeat(100_000), `${'b'.repeat(150_000)}@`]) {
      // CPU time, not wall time, so a CPU-starved CI runner can't fail a linear scan
      // (see skill-scan.test.ts). The old pattern burned ~22 CPU-seconds on 200 KB.
      const cpu0 = process.cpuUsage();
      scrubText(big);
      const { user, system } = process.cpuUsage(cpu0);
      expect((user + system) / 1000).toBeLessThan(1500);
    }
  });
});

describe('scrubAttributes', () => {
  it('drops credential / person / content keys, keeps the semantic-convention names', () => {
    expect(isForbiddenAttributeKey('http.request.header.authorization')).toBe(true);
    expect(isForbiddenAttributeKey('user.email')).toBe(true);
    expect(isForbiddenAttributeKey('db.password')).toBe(true);
    expect(isForbiddenAttributeKey('llm.prompt')).toBe(true);
    expect(isForbiddenAttributeKey('tool.args')).toBe(true);
    expect(isForbiddenAttributeKey('gen_ai.usage.input_tokens')).toBe(false);
    expect(isForbiddenAttributeKey('gen_ai.request.model')).toBe(false);
    expect(isForbiddenAttributeKey('http.route')).toBe(false);
    expect(isForbiddenAttributeKey('enduser.id')).toBe(false);
  });

  it('scrubs string values, caps them, drops null / NaN, keeps numbers and booleans', () => {
    const out = scrubAttributes({
      'digby.note': 'mail owner@example.com',
      'digby.count': 3,
      'digby.bad': Number.NaN,
      'digby.flag': true,
      'digby.none': null,
      'digby.long': 'x'.repeat(1000),
      'digby.list': ['a@b.co', 'ok'],
      'http.request.header.cookie': 'sid=1',
    });
    expect(out).toEqual({ 'digby.note': `mail ${EMAIL_MASK}`, 'digby.count': 3, 'digby.flag': true, 'digby.long': 'x'.repeat(256), 'digby.list': [EMAIL_MASK, 'ok'] });
  });
});

describe('user id hashing', () => {
  const env = { JWT_SECRET: 'instance-secret-one-0000000000000000' };
  it('is a stable salted hash by default, the raw id only when opted in', () => {
    const a = exportUserId('user-1', false, env);
    expect(a).toMatch(/^u_[0-9a-f]{24}$/);
    expect(exportUserId('user-1', false, env)).toBe(a);
    expect(exportUserId('user-2', false, env)).not.toBe(a);
    expect(exportUserId('user-1', false, { JWT_SECRET: 'instance-secret-two-0000000000000000' })).not.toBe(a); // salted per instance
    expect(exportUserId('user-1', true, env)).toBe('user-1');
    expect(exportUserId(null, false, env)).toBeNull();
    expect(USER_HASH_LABEL).toBe('digby-otel-user-id-v1');
  });
});

describe('content gate (ghost + kid suppression)', () => {
  it('content leaves only when opted in, never for a ghost chat or a kid account', () => {
    const plain = { ghost: false, kid: false, userId: 'u' };
    expect(contentExportAllowed(false, plain)).toBe(false);
    expect(contentExportAllowed(true, plain)).toBe(true);
    expect(contentExportAllowed(true, { ...plain, ghost: true })).toBe(false);
    expect(contentExportAllowed(true, { ...plain, kid: true })).toBe(false);
  });

  it('privacy facts propagate: a ghost bound in a child marks every ancestor; a kid flag resolves lazily from the request', () => {
    const http: TraceScope = { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), sampled: true, resolve: () => ({ userId: 'user-9', kid: false }) };
    const run: TraceScope = { traceId: http.traceId, spanId: 'c'.repeat(16), sampled: true, parent: http, run: true };
    runWithTraceScope(run, () => {
      expect(resolveTracePrivacy()).toEqual({ ghost: false, kid: false, userId: 'user-9' });
      bindTracePrivacy({ ghost: true });
    });
    expect(run.ghost).toBe(true);
    expect(http.ghost).toBe(true); // the request span is suppressed too
    let kid = false;
    const req: TraceScope = { traceId: 'd'.repeat(32), spanId: 'e'.repeat(16), sampled: true, resolve: () => ({ kid }) };
    expect(resolveTracePrivacy(req).kid).toBe(false);
    kid = true; // authenticate ran after the middleware
    expect(resolveTracePrivacy(req).kid).toBe(true);
    expect(() => bindTracePrivacy({ ghost: true })).not.toThrow(); // outside a scope: a no-op
  });
});

describe('bounded content', () => {
  it('keeps the last messages, role + scrubbed text, placeholders for non-text parts, bounded size', () => {
    const msgs = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: [{ type: 'text', text: 'see owner@example.com' }, { type: 'image_url', image_url: { url: 'data:...' } }] },
      { role: 'assistant', content: null, tool_calls: [{ function: { name: 'read_file', arguments: '{"path":"/etc/passwd"}' } }] },
    ];
    expect(boundedMessages(msgs)).toEqual([
      { role: 'system', content: 'sys' },
      { role: 'user', content: `see ${EMAIL_MASK}\n[image_url]` },
      { role: 'assistant', content: '[tool call: read_file]' },
    ]);
    expect(boundedMessages(Array.from({ length: 50 }, (_, i) => ({ role: 'user', content: `m${i}` })))).toHaveLength(20);
    expect(boundedContent('y'.repeat(40_000)).length).toBeLessThan(33_000);
    expect(boundedMessages('nope')).toEqual([]);
  });
});

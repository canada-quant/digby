/**
 * Postgres text & JSONB sanitization tests (ported from the main product line).
 *
 * Verifies:
 *   - `sanitizePgText` strips NUL bytes and replaces unpaired UTF-16 surrogates
 *     with U+FFFD while preserving valid astral pairs.
 *   - `sanitizePgJson` recursively sanitizes nested JSON structures with
 *     JSON.stringify parity, circular-reference protection, Invalid Date safety,
 *     and `toJSON()` support.
 *   - `persistAssistantRowSafe` retries once with minimal metadata on JSON /
 *     Unicode errors (22P05 / invalid input syntax for type json) so completed
 *     replies are never dropped, and logs P2003 deleted-chat FK races at warn.
 *   - Call-site wiring across chat-agent persistence paths.
 */
import { readFileSync } from 'fs';
import { join } from 'path';

import {
  isDeletedChatFkError,
  isPgJsonUnicodeError,
  persistAssistantRowSafe,
  sanitizePgJson,
  sanitizePgText,
} from './pg-sanitize';

const SERVICE = readFileSync(join(__dirname, 'chat-agent.service.ts'), 'utf8');
const MESSAGE_QUEUE = readFileSync(join(__dirname, 'message-queue.service.ts'), 'utf8');
const LATE_CROSSCHECK = readFileSync(join(__dirname, 'late-crosscheck.ts'), 'utf8');
const ORPHAN_RECOVERY = readFileSync(join(__dirname, 'orphan-recovery.ts'), 'utf8');
const SHUTDOWN_INTERRUPT = readFileSync(join(__dirname, 'shutdown-interrupt.ts'), 'utf8');

const ASTRAL = '\uD83D\uDEA8';
const NUL = '\u0000';

const isWellFormedString = (s: string): boolean => {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const n = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (!(n >= 0xdc00 && n <= 0xdfff)) return false;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return false;
    }
  }
  return true;
};
const expectWellFormed = (s: unknown) => expect(isWellFormedString(String(s))).toBe(true);

const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
const prisma = () => ({ crossModelMessage: { create: jest.fn() } });

beforeEach(() => {
  jest.clearAllMocks();
});

describe('sanitizePgText', () => {
  it('replaces lone high surrogate from sliced astral emoji while keeping intact pairs', () => {
    const sliced = `before ${ASTRAL} after`.slice(0, 8);
    expect(sliced.charCodeAt(sliced.length - 1)).toBe(0xd83d);
    expect(isWellFormedString(sliced)).toBe(false);

    const out = sanitizePgText(sliced);
    expectWellFormed(out);
    expect(out.charCodeAt(out.length - 1)).toBe(0xfffd);
    expect(out.startsWith('before ')).toBe(true);

    const intact = `a${ASTRAL}b`;
    expect(sanitizePgText(intact)).toBe(`a${ASTRAL}b`);
  });

  it('replaces lone low surrogate with U+FFFD', () => {
    const loneLow = 'payload \uDEA8 tail';
    const out = sanitizePgText(loneLow);
    expectWellFormed(out);
    expect(out).toBe('payload \uFFFD tail');
  });

  it('strips embedded NUL bytes and preserves clean strings byte-identically', () => {
    const dirty = `head${NUL}mid${NUL}tail`;
    expect(sanitizePgText(dirty)).toBe('headmidtail');
    expect(sanitizePgText('clean string')).toBe('clean string');
    expect(sanitizePgText('')).toBe('');
  });

  it('is idempotent', () => {
    const dirty = `a\u0000b \uD83D c \uDEA8 d`;
    const once = sanitizePgText(dirty);
    expect(sanitizePgText(once)).toBe(once);
  });
});

describe('sanitizePgJson', () => {
  it('sanitizes lone surrogates inside deeply nested metadata without mutating input', () => {
    const snippet = `Fleet alert ${ASTRAL} product alert`.slice(0, 20);
    const metadata = {
      models: { lead: 'model-a' },
      sources: [
        { title: 'doc one', snippet },
        { title: `second ${ASTRAL} doc`, snippet: 'clean' },
      ],
      depth: { plan: { preset: 'thinking' }, escalations: [{ rung: 'research', note: `run ${ASTRAL}`.slice(0, 8) }] },
    };
    const out = sanitizePgJson(metadata);
    const strings: string[] = [];
    const walk = (v: unknown) => {
      if (typeof v === 'string') strings.push(v);
      else if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === 'object') Object.values(v).forEach(walk);
    };
    walk(out);
    for (const s of strings) expectWellFormed(s);
    expect(Object.keys(out as object)).toEqual(Object.keys(metadata));
    expect((out as any).models).toEqual({ lead: 'model-a' });
    expect((out as any).sources[1].title).toBe(`second ${ASTRAL} doc`);
    expect((out as any).depth.plan.preset).toBe('thinking');
    expect((metadata.sources as any)[0].snippet).toBe(snippet);
  });

  it('strips NUL bytes inside nested JSON strings', () => {
    const out = sanitizePgJson({ a: `x${NUL}y`, nested: { b: [`k${NUL}`, { c: `deep${NUL}er` }] } }) as any;
    expect(out.a).toBe('xy');
    expect(out.nested.b[0]).toBe('k');
    expect(out.nested.b[1].c).toBe('deeper');
  });

  it('normalizes non-JSON-safe values with JSON.stringify parity', () => {
    const out = sanitizePgJson({
      keep: 1, flag: true, str: 's', nothing: undefined,
      nan: NaN, inf: Infinity, negInf: -Infinity,
      big: 123456789012345678901234567890n,
      arr: [1, undefined, 'x'],
      when: new Date('2026-12-01T23:30:34.175Z'),
    }) as any;
    expect(out.keep).toBe(1);
    expect(out.flag).toBe(true);
    expect(out.str).toBe('s');
    expect('nothing' in out).toBe(false);
    expect(out.nan).toBe(null);
    expect(out.inf).toBe(null);
    expect(out.negInf).toBe(null);
    expect(out.big).toBe('123456789012345678901234567890');
    expect(out.arr).toEqual([1, null, 'x']);
    expect(out.when).toBe('2026-12-01T23:30:34.175Z');
  });

  it('degrades Invalid Date to null instead of throwing RangeError', () => {
    const out = sanitizePgJson({ when: new Date('not-a-date') }) as any;
    expect(out.when).toBe(null);
  });

  it('honors toJSON and bounds self-returning toJSON', () => {
    class DecimalLike { constructor(private s: string) {} toJSON() { return this.s; } }
    const out = sanitizePgJson({ dec: new DecimalLike('12.5'), bad: { toJSON: () => 'x\u0000y' } }) as any;
    expect(out.dec).toBe('12.5');
    expect(out.bad).toBe('xy');
    const self: Record<string, unknown> & { toJSON?: () => unknown } = {};
    self.toJSON = () => self;
    expect(sanitizePgJson({ self })).toEqual({ self: null });
  });

  it('breaks circular references while preserving DAG reuse', () => {
    const a: Record<string, unknown> = { name: 'a' };
    const b: Record<string, unknown> = { name: 'b', back: a };
    a.self = a;
    const out = sanitizePgJson({ a, b }) as any;
    expect(out.a.name).toBe('a');
    expect(out.a.self).toBe(null);
    expect(out.b.name).toBe('b');
    expect(out.b.back.name).toBe('a');
  });
});

describe('error predicates', () => {
  it('isPgJsonUnicodeError matches 22P05 and invalid json syntax shapes only', () => {
    expect(isPgJsonUnicodeError({ code: '22P05', message: 'Database error. Code: 22P05. Message: unsupported Unicode escape sequence' })).toBe(true);
    expect(isPgJsonUnicodeError({ message: 'Invalid `prisma.crossModelMessage.create()` invocation:\n\n\nInvalid input value: invalid input syntax for type json' })).toBe(true);
    expect(isPgJsonUnicodeError({ message: 'unsupported Unicode escape sequence' })).toBe(true);
    expect(isPgJsonUnicodeError({ code: 'P2003', message: 'Foreign key constraint violated on the constraint: crossmodel_messages_chatId_fkey' })).toBe(false);
    expect(isPgJsonUnicodeError(new Error('connect ECONNREFUSED'))).toBe(false);
    expect(isPgJsonUnicodeError(null)).toBe(false);
  });

  it('isDeletedChatFkError matches P2003 and constraint-name errors', () => {
    expect(isDeletedChatFkError({ code: 'P2003' })).toBe(true);
    expect(isDeletedChatFkError({ message: 'Foreign key constraint violated on the constraint: `crossmodel_messages_chatId_fkey`' })).toBe(true);
    expect(isDeletedChatFkError({ code: '22P05', message: 'unsupported Unicode escape sequence' })).toBe(false);
    expect(isDeletedChatFkError(null)).toBe(false);
  });
});

describe('persistAssistantRowSafe', () => {
  const baseInput = (prismaImpl: ReturnType<typeof prisma>, overrides: Record<string, unknown> = {}) => ({
    prisma: prismaImpl,
    runId: 'run-sess-1',
    logger,
    data: {
      id: 'planned-row', chatId: 'chat1234567890', role: 'assistant',
      content: 'The complete reply the wake must answer with.',
      metadata: { origin: 'hook', models: { lead: 'model-a' }, sources: [{ title: 's' }] },
      parts: [{ type: 'text', text: 'The complete reply the wake must answer with.' }],
      ...overrides,
    },
  });

  it('retries once with minimal metadata on 22P05 while preserving content', async () => {
    const p = prisma();
    p.crossModelMessage.create
      .mockRejectedValueOnce(Object.assign(new Error('Database error. Code: 22P05. Message: unsupported Unicode escape sequence'), { code: '22P05' }))
      .mockResolvedValueOnce({ id: 'row-1' });

    const row = await persistAssistantRowSafe(baseInput(p) as any);

    expect(row).toEqual({ id: 'row-1' });
    expect(p.crossModelMessage.create).toHaveBeenCalledTimes(2);
    const first = p.crossModelMessage.create.mock.calls[0][0].data;
    const retry = p.crossModelMessage.create.mock.calls[1][0].data;
    expect(first.metadata.models).toEqual({ lead: 'model-a' });
    expect(retry.metadata).toEqual({ origin: 'hook', runId: 'run-sess-1', metadataSanitizedFallback: true });
    expect(retry.content).toBe('The complete reply the wake must answer with.');
    expect(retry.id).toBe('planned-row');
    expect(retry.parts).toBe(undefined);
    const warnMsg = String((logger.warn as jest.Mock).mock.calls[0][0]);
    expect(warnMsg).toContain('models');
    expect(warnMsg).toContain('retrying once with minimal metadata');
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('falls back on Prisma invalid json syntax shape', async () => {
    const p = prisma();
    p.crossModelMessage.create
      .mockRejectedValueOnce(new Error('Invalid `prisma.crossModelMessage.create()` invocation:\n\n\nInvalid input value: invalid input syntax for type json'))
      .mockResolvedValueOnce({ id: 'row-2' });
    const row = await persistAssistantRowSafe(baseInput(p) as any);
    expect(row).toEqual({ id: 'row-2' });
    expect(p.crossModelMessage.create.mock.calls[1][0].data.metadata.metadataSanitizedFallback).toBe(true);
  });

  it('stops after one retry when fallback fails too', async () => {
    const p = prisma();
    p.crossModelMessage.create.mockRejectedValue(new Error('Database error. Code: 22P05. Message: unsupported Unicode escape sequence'));
    const row = await persistAssistantRowSafe(baseInput(p) as any);
    expect(row).toBe(null);
    expect(p.crossModelMessage.create).toHaveBeenCalledTimes(2);
    expect((logger.error as jest.Mock).mock.calls[0][0]).toContain('even with minimal metadata');
  });

  it('sanitizes content, metadata, and parts before create on the happy path', async () => {
    const p = prisma();
    p.crossModelMessage.create.mockResolvedValue({ id: 'row-3' });
    const poisoned = `answer ${ASTRAL} done`.slice(0, 10);
    const row = await persistAssistantRowSafe(baseInput(p, {
      content: poisoned,
      metadata: { origin: 'agent', sources: [{ snippet: `x${NUL}y`, sliced: poisoned }] },
      parts: [{ type: 'text', text: poisoned }],
    }) as any);
    expect(row).toEqual({ id: 'row-3' });
    const data = p.crossModelMessage.create.mock.calls[0][0].data;
    expectWellFormed(String(data.content));
    expect(data.content).not.toContain(NUL);
    expect((data.metadata as any).sources[0].snippet).toBe('xy');
    expectWellFormed(String((data.parts as any[])[0].text));
  });

  it('logs P2003 deleted-chat FK race at warn level without retrying', async () => {
    const p = prisma();
    p.crossModelMessage.create.mockRejectedValue(Object.assign(
      new Error('Foreign key constraint violated on the constraint: `crossmodel_messages_chatId_fkey`'),
      { code: 'P2003' },
    ));
    const row = await persistAssistantRowSafe(baseInput(p) as any);
    expect(row).toBe(null);
    expect(p.crossModelMessage.create).toHaveBeenCalledTimes(1);
    expect((logger.warn as jest.Mock).mock.calls[0][0]).toContain('deleted mid-run');
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('keeps legacy error logging for unrelated DB errors', async () => {
    const p = prisma();
    p.crossModelMessage.create.mockRejectedValue(new Error('connect ECONNREFUSED'));
    const row = await persistAssistantRowSafe(baseInput(p) as any);
    expect(row).toBe(null);
    expect(p.crossModelMessage.create).toHaveBeenCalledTimes(1);
    expect((logger.error as jest.Mock).mock.calls[0][0]).toBe('chat-agent: assistant persist failed:');
  });
});

describe('call-site wiring', () => {
  it('routes assistant persist through persistAssistantRowSafe', () => {
    expect(SERVICE).toMatch(/metadata = sanitizePgJson\(metadata\);/);
    expect(SERVICE).toMatch(/await persistAssistantRowSafe\(\{\s*prisma, runId: runSessionId, logger,/);
    expect(SERVICE).not.toMatch(/const assistantRow = await prisma\.crossModelMessage\.create\(/);
  });

  it('routes sibling chat-agent persist sites through sanitizePgText / sanitizePgJson', () => {
    expect(MESSAGE_QUEUE).toMatch(/content: sanitizePgText\(args\.content\)/);
    expect(MESSAGE_QUEUE).toMatch(/uploadIds: sanitizePgJson\(args\.uploadIds\)/);
    expect(MESSAGE_QUEUE).toMatch(/const safeData = \(data:/);
    expect(MESSAGE_QUEUE).toMatch(/tx\.crossModelMessage\.create\(\{ data: safeData\(data\) \}\)/);
    expect(MESSAGE_QUEUE).toMatch(/as one report\]\\n\$\{sanitizePgText\(args\.content\)\}/);
    expect(LATE_CROSSCHECK).toMatch(/content: sanitizePgText\(`\$\{CHECK_ADDENDUM_HEADER\}/);
    expect(LATE_CROSSCHECK).toMatch(/content: sanitizePgText\(revised\.content\)/);
    expect(LATE_CROSSCHECK).toMatch(/metadata: sanitizePgJson\(\{\s*\.\.\.meta,\s*pendingCrossCheck: false/);
    expect(ORPHAN_RECOVERY).toMatch(/metadata: sanitizePgJson\(\{\s*\.\.\.meta,\s*recovery:/);
    expect(ORPHAN_RECOVERY).toMatch(/metadata: sanitizePgJson\(\{ origin: 'orphan-recovery' \}\)/);
    expect(SHUTDOWN_INTERRUPT).toMatch(/metadata: sanitizePgJson\(\{\s*\.\.\.meta,\s*depth:/);
    expect(SHUTDOWN_INTERRUPT).toMatch(/content: sanitizePgText\(INTERRUPT_CONTENT\)/);

    const COUNCIL_ADDENDUM = readFileSync(join(__dirname, 'council-late-addendum.ts'), 'utf8');
    expect(COUNCIL_ADDENDUM).toMatch(/content: sanitizePgText\(content\)/);
    expect(COUNCIL_ADDENDUM).toMatch(/metadata: sanitizePgJson\(\{/);

    const CHAT_RERUN = readFileSync(join(__dirname, 'chat-rerun.ts'), 'utf8');
    expect(CHAT_RERUN).toMatch(/content: sanitizePgText\(rerun\.content\)/);

    const TASK_EVENTS = readFileSync(join(__dirname, 'task-events.ts'), 'utf8');
    expect(TASK_EVENTS).toMatch(/parts: sanitizePgJson\(parts\)/);
  });
});

/**
 * Canvas upgrades regression suite (ported from the main product line):
 *   - `get_canvas` offset/limit paging, full-text sha256, nextOffset, past-end,
 *     apply-or-reject validation before Prisma reads.
 *   - `patch_canvas` surgical find/replace edits + append, ambiguity/missing/no-change
 *     refusals with zero writes, live SSE push, and post-write read-back.
 *   - `auditCanvasUpdateReadback` verified / superseded / mismatch / unverifiable states.
 */

const prismaMock: any = {
  canvasDocument: {
    findFirst: jest.fn(),
    findMany: jest.fn(),
    findUnique: jest.fn(),
    update: jest.fn(),
  },
  crossModelChat: {
    findUnique: jest.fn(),
  },
};

jest.mock('../../../config/database', () => ({ __esModule: true, default: prismaMock }));
jest.mock('./platform.service', () => ({}));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { createHash } from 'crypto';
import { executeAccountTool, countOccurrences } from './account-tools';
import { auditCanvasUpdateReadback } from './canvas-document-readback';
import type { ToolContext } from '../coding/tools';

function makeCtx(overrides: Partial<ToolContext> = {}) {
  const emitted: Array<{ event: string; data: any }> = [];
  const ctx: ToolContext = {
    worktree: '/wt',
    sessionId: 'chat-1',
    userId: 'u1',
    permissionMode: 'auto',
    emit: (event: string, data: any) => { emitted.push({ event, data }); },
    alwaysAllow: new Set<string>(),
    userTurnAt: new Date(),
    requestApproval: async () => 'allow' as const,
    execShell: async () => ({ stdout: '', stderr: '' }),
    ...overrides,
  };
  return { ctx, emitted };
}

const parse = (s: string) => JSON.parse(s);

beforeEach(() => {
  jest.clearAllMocks();
  prismaMock.canvasDocument.findFirst.mockResolvedValue(null);
  prismaMock.canvasDocument.findMany.mockResolvedValue([]);
  prismaMock.canvasDocument.findUnique.mockResolvedValue(null);
});

describe('get_canvas offset/limit paging', () => {
  it('pages through a 79,077-char canvas and hash-verifies reassembled text', async () => {
    const full = Array.from({ length: 7907 }, (_, i) => `row-${String(i).padStart(5, '0')}\n`).join('') + 'END7777';
    expect(full.length).toBe(79_077);
    const expectedSha = createHash('sha256').update(full, 'utf8').digest('hex');
    prismaMock.canvasDocument.findFirst.mockResolvedValue({
      id: 'cv-big', title: 'Big Doc', type: 'document', language: null, version: 4,
      chatId: 'chat-1', content: full, createdAt: new Date(), updatedAt: new Date(),
    });

    const { ctx } = makeCtx();
    const page1 = parse(await executeAccountTool(ctx, 'get_canvas', { canvasId: 'cv-big' }));
    expect(page1.offset).toBe(0);
    expect(page1.totalChars).toBe(79_077);
    expect(page1.sha256).toBe(expectedSha);
    expect(page1.truncated).toBe(true);
    expect(page1.nextOffset).toBe(60_000);
    expect(page1.content.length).toBe(60_000);

    const page2 = parse(await executeAccountTool(ctx, 'get_canvas', { canvasId: 'cv-big', offset: page1.nextOffset }));
    expect(page2.offset).toBe(60_000);
    expect(page2.totalChars).toBe(79_077);
    expect(page2.sha256).toBe(expectedSha);
    expect(page2.truncated).toBeUndefined();
    expect(page2.nextOffset).toBeUndefined();
    expect(page2.content.length).toBe(19_077);

    const reassembled = page1.content + page2.content;
    expect(createHash('sha256').update(reassembled, 'utf8').digest('hex')).toBe(page1.sha256);
    expect(reassembled).toBe(full);
  });

  it('rejects invalid offset/limit BEFORE querying Prisma', async () => {
    const { ctx } = makeCtx();
    expect(parse(await executeAccountTool(ctx, 'get_canvas', { canvasId: 'cv1', offset: -1 }))).toMatchObject({ ok: false, reason: 'invalid_args' });
    expect(parse(await executeAccountTool(ctx, 'get_canvas', { canvasId: 'cv1', offset: 1.5 }))).toMatchObject({ ok: false, reason: 'invalid_args' });
    expect(parse(await executeAccountTool(ctx, 'get_canvas', { canvasId: 'cv1', limit: 0 }))).toMatchObject({ ok: false, reason: 'invalid_args' });
    expect(parse(await executeAccountTool(ctx, 'get_canvas', { canvasId: 'cv1', limit: 60_001 }))).toMatchObject({ ok: false, reason: 'invalid_args' });
    expect(prismaMock.canvasDocument.findFirst).not.toHaveBeenCalled();
  });

  it('returns empty content + past-end note when offset >= totalChars on non-empty canvas', async () => {
    prismaMock.canvasDocument.findFirst.mockResolvedValue({
      id: 'cv-s', title: 'Short', type: 'document', language: null, version: 1,
      chatId: 'chat-1', content: 'hello', createdAt: new Date(), updatedAt: new Date(),
    });
    const { ctx } = makeCtx();
    const out = parse(await executeAccountTool(ctx, 'get_canvas', { canvasId: 'cv-s', offset: 10 }));
    expect(out.content).toBe('');
    expect(out.note).toMatch(/past the end/);
  });
});

describe('patch_canvas + countOccurrences', () => {
  it('counts non-overlapping occurrences accurately', () => {
    expect(countOccurrences('aaaa', 'aa')).toBe(2);
    expect(countOccurrences('hello world', 'xyz')).toBe(0);
    expect(countOccurrences('abc', '')).toBe(0);
  });

  it('applies ordered find/replace edits + append, pushes live SSE, and verifies read-back', async () => {
    const initial = '# Plan\n- Step 1: draft\n- Step 2: ship\n';
    const expected = '# Plan\n- Step 1: DONE\n- Step 2: ship\n- Step 3: verify\n';
    prismaMock.canvasDocument.findFirst.mockResolvedValue({ id: 'cv1', chatId: 'chat-1', content: initial });
    prismaMock.canvasDocument.update.mockResolvedValue({
      id: 'cv1', chatId: 'chat-1', version: 2, title: 'Plan', type: 'document',
      language: null, content: expected, createdAt: new Date(), updatedAt: new Date(),
    });
    prismaMock.canvasDocument.findUnique.mockResolvedValue({ content: expected, title: 'Plan', version: 2 });

    const { ctx, emitted } = makeCtx();
    const out = parse(await executeAccountTool(ctx, 'patch_canvas', {
      canvasId: 'cv1',
      edits: [{ find: '- Step 1: draft', replace: '- Step 1: DONE' }],
      append: '- Step 3: verify\n',
    }));

    expect(out).toMatchObject({
      ok: true, canvasId: 'cv1', version: 2, appliedEdits: 1, appended: true, charCount: expected.length,
      readBack: { status: 'verified', mismatches: [] },
    });
    expect(out.note).toMatch(/patched and pushed live/);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({ event: 'canvas', data: { id: 'cv1', version: 2, content: expected } });
  });

  it('refuses atomically on missing or ambiguous find without writing', async () => {
    prismaMock.canvasDocument.findFirst.mockResolvedValue({
      id: 'cv1', chatId: 'chat-1', content: 'alpha\nbeta\nalpha\n',
    });
    const { ctx, emitted } = makeCtx();
    expect(parse(await executeAccountTool(ctx, 'patch_canvas', {
      canvasId: 'cv1',
      edits: [{ find: 'gamma', replace: 'delta' }],
    }))).toMatchObject({ ok: false, reason: 'edit_not_found', occurrences: 0 });

    expect(parse(await executeAccountTool(ctx, 'patch_canvas', {
      canvasId: 'cv1',
      edits: [{ find: 'alpha', replace: 'ALPHA' }],
    }))).toMatchObject({ ok: false, reason: 'edit_ambiguous', occurrences: 2 });

    expect(parse(await executeAccountTool(ctx, 'patch_canvas', {
      canvasId: 'cv1',
      edits: [{ find: 'beta', replace: 'beta' }],
    }))).toMatchObject({ ok: false, reason: 'no_change' });

    expect(prismaMock.canvasDocument.update).not.toHaveBeenCalled();
    expect(emitted).toEqual([]);
  });
});

describe('auditCanvasUpdateReadback', () => {
  it('reports verified, superseded, mismatch, and unverifiable cleanly', async () => {
    const ok = await auditCanvasUpdateReadback({
      canvasId: 'c1', expected: { content: 'abc', title: 'T' }, expectedVersion: 2,
      deps: { readCanvas: async () => ({ content: 'abc', title: 'T', version: 2 }) },
    });
    expect(ok.status).toBe('verified');

    const superseded = await auditCanvasUpdateReadback({
      canvasId: 'c1', expected: { content: 'abc' }, expectedVersion: 2,
      deps: { readCanvas: async () => ({ content: 'newer', title: 'T', version: 3 }) },
    });
    expect(superseded.status).toBe('verified');
    expect(superseded.observedVersion).toBe(3);

    const mismatch = await auditCanvasUpdateReadback({
      canvasId: 'c1', expected: { content: 'abc' }, expectedVersion: 2,
      deps: { readCanvas: async () => ({ content: 'wrong', title: 'T', version: 2 }) },
    });
    expect(mismatch.status).toBe('mismatch');
    expect(mismatch.mismatches).toEqual(['content']);

    const unv = await auditCanvasUpdateReadback({
      canvasId: 'c1', expected: { content: 'abc' }, expectedVersion: 2,
      deps: { readCanvas: async () => { throw new Error('db down'); } },
    });
    expect(unv.status).toBe('unverifiable');
  });
});

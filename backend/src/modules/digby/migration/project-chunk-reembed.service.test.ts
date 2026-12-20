/**
 * project-chunk-reembed.service.ts — tests for the post-import chunk re-embed
 * (goal 7ee40dc6 / todo 16c321e5).
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * A project bundle carries chunk TEXT and never the vector, so an imported
 * project's `project_chunks.embedding` is NULL. The retrieval legs filter
 * `embedding IS NOT NULL`, which means the semantic leg returns NOTHING until
 * the chunks are re-embedded — silently, because the keyword leg still answers.
 * The memory backfill cron (`memory/embed-backfill.service.ts`) is scoped to
 * `digby_memory` only and was never a `project_chunks` path.
 */

jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    $executeRawUnsafe: jest.fn(async () => 1),
    $queryRawUnsafe: jest.fn(async () => []),
  },
}));
jest.mock('../rag.service', () => ({
  __esModule: true,
  authoritativeEmbedTargetSpec: jest.fn(async () => 'dashscope:text-embedding-v4'),
  embeddingsBackendConfigured: jest.fn(async () => true),
  embedTextsForSpec: jest.fn(async () => [[0.1, 0.2, 0.3]]),
}));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import prisma from '../../../config/database';
import { embeddingsBackendConfigured } from '../rag.service';
import {
  reembedProjectChunks,
  reembedDisabled,
  reembedBatchSize,
  REEMBED_BATCH_SIZE_DEFAULT,
  SOURCE,
} from './project-chunk-reembed.service';

const mockQuery = prisma.$queryRawUnsafe as jest.Mock;
const mockExec = prisma.$executeRawUnsafe as jest.Mock;

/** A NULL-embedding chunk row as the scan returns it. */
const chunk = (id: string, content = 'Period one starts at 08:30.'): { id: string; content: string } => ({
  id,
  content,
});

/** Route the two query shapes: the NULL scan and the post-pass count. */
function mockScanAndCount(chunks: Array<{ id: string; content: string }>, after: { nulls: number; total: number }) {
  mockQuery.mockImplementation(async (sql: string) => {
    if (/count\(\*\)/i.test(sql)) return [{ nulls: after.nulls, total: after.total }];
    return chunks;
  });
}

describe('reembedProjectChunks — the post-import repair', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.PROJECT_CHUNK_REEMBED_DISABLED;
    delete process.env.PROJECT_CHUNK_REEMBED_BATCH_SIZE;
    mockExec.mockResolvedValue(1);
    mockQuery.mockResolvedValue([]);
    (embeddingsBackendConfigured as jest.Mock).mockResolvedValue(true);
  });

  it('fills a NULL chunk embedding through the injected embedder', async () => {
    mockScanAndCount([chunk('c1')], { nulls: 0, total: 3 });
    const embedder = jest.fn(async (_texts: string[]) => [[0.5, 0.25]]);

    const result = await reembedProjectChunks({ projectId: 'p1', embedder });

    expect(embedder).toHaveBeenCalledTimes(1);
    expect(embedder.mock.calls[0][0]).toEqual(['Period one starts at 08:30.']);
    expect(result.embedded).toBe(1);
    expect(result.failed).toBe(0);
    expect(result.remainingNull).toBe(0);
    expect(result.total).toBe(3);

    // The write must be the NULL-guarded UPDATE, against project_chunks.
    const [sql, id, vec] = mockExec.mock.calls[0];
    expect(sql).toContain('UPDATE project_chunks SET embedding = $2::vector');
    // Guard: a repair must never overwrite a fresher vector.
    expect(sql).toContain('AND embedding IS NULL');
    expect(id).toBe('c1');
    expect(vec).toBe('[0.5,0.25]');
  });

  it('only scans NULL-embedding rows, scoped to the project when given one', async () => {
    mockScanAndCount([], { nulls: 0, total: 0 });
    await reembedProjectChunks({ projectId: 'proj-9', embedder: jest.fn(async () => [[1]]) });

    const scanSql = mockQuery.mock.calls[0][0] as string;
    expect(scanSql).toContain('FROM project_chunks');
    expect(scanSql).toContain('embedding IS NULL');
    expect(scanSql).toContain('"projectId" = $2');
    expect(mockQuery.mock.calls[0]).toContain('proj-9');
  });

  it('scans EVERY project when no projectId is given (the post-migration sweep)', async () => {
    mockScanAndCount([], { nulls: 0, total: 0 });
    await reembedProjectChunks({ embedder: jest.fn(async () => [[1]]) });
    const scanSql = mockQuery.mock.calls[0][0] as string;
    expect(scanSql).not.toContain('"projectId" = $2');
  });

  it('counts the remaining backlog FROM THE DATABASE, not from the loop', async () => {
    // 1 row scanned and embedded, but 2 rows remained NULL in the table — the
    // database is the authority (a converging repair must be visible).
    mockScanAndCount([chunk('c1')], { nulls: 2, total: 10 });
    const result = await reembedProjectChunks({ projectId: 'p1', embedder: jest.fn(async () => [[1]]) });
    expect(result.embedded).toBe(1);
    expect(result.remainingNull).toBe(2);
    expect(result.total).toBe(10);
    expect(result.summary).toContain('remaining 2');
  });

  it('a provider failure on one chunk does not abort the pass', async () => {
    mockScanAndCount([chunk('bad'), chunk('good')], { nulls: 1, total: 2 });
    const embedder = jest.fn(async (texts: string[]) => {
      if (texts[0].includes('bad')) throw new Error('provider exploded');
      return [[0.1]];
    });
    // Make the FIRST row the failing one.
    mockQuery.mockImplementation(async (sql: string) => {
      if (/count\(\*\)/i.test(sql)) return [{ nulls: 1, total: 2 }];
      return [chunk('bad', 'bad content'), chunk('good', 'good content')];
    });

    const result = await reembedProjectChunks({ projectId: 'p1', embedder });
    expect(result.failed).toBe(1);
    expect(result.embedded).toBe(1);
    // Never throws — an operator mid-migration gets a summary, not a stack trace.
    expect(result.summary).toContain('failed 1');
  });

  it('an empty vector is treated as a failure, not a silent success', async () => {
    mockScanAndCount([chunk('c1')], { nulls: 1, total: 1 });
    const result = await reembedProjectChunks({ projectId: 'p1', embedder: jest.fn(async () => [[]]) });
    expect(result.embedded).toBe(0);
    expect(result.failed).toBe(1);
    expect(mockExec).not.toHaveBeenCalled();
  });

  it('a zero-row UPDATE still counts as success (another writer won the race)', async () => {
    mockScanAndCount([chunk('c1')], { nulls: 0, total: 1 });
    mockExec.mockResolvedValue(0); // guarded UPDATE matched nothing
    const result = await reembedProjectChunks({ projectId: 'p1', embedder: jest.fn(async () => [[1]]) });
    expect(result.embedded).toBe(1);
    expect(result.failed).toBe(0);
  });

  it('stops at the tick deadline and leaves the rest for the next pass', async () => {
    mockScanAndCount([chunk('a'), chunk('b'), chunk('c')], { nulls: 2, total: 3 });
    let calls = 0;
    // A clock that jumps past the deadline after the first row.
    const realNow = Date.now;
    const spy = jest.spyOn(Date, 'now').mockImplementation(() => realNow() + (calls++ === 0 ? 0 : 10 * 60 * 1000));
    try {
      const result = await reembedProjectChunks({
        projectId: 'p1',
        tickDeadlineMs: 1000,
        embedder: jest.fn(async () => [[1]]),
      });
      expect(result.stopped).toBeGreaterThan(0);
      expect(result.scanned).toBe(3);
    } finally {
      spy.mockRestore();
    }
  });

  it('respects the kill switch', async () => {
    process.env.PROJECT_CHUNK_REEMBED_DISABLED = '1';
    const embedder = jest.fn(async () => [[1]]);
    const result = await reembedProjectChunks({ embedder });
    expect(embedder).not.toHaveBeenCalled();
    expect(result.summary).toContain('disabled');
    expect(reembedDisabled()).toBe(true);
  });

  it('idles quietly when no embeddings backend is configured (and no injected embedder)', async () => {
    (embeddingsBackendConfigured as jest.Mock).mockResolvedValue(false);
    const result = await reembedProjectChunks({ projectId: 'p1' });
    expect(result.summary).toContain('idle');
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('an injected embedder bypasses the backend-configured gate (tests/drill are not providers)', async () => {
    (embeddingsBackendConfigured as jest.Mock).mockResolvedValue(false);
    mockScanAndCount([chunk('c1')], { nulls: 0, total: 1 });
    const result = await reembedProjectChunks({ projectId: 'p1', embedder: jest.fn(async () => [[1]]) });
    expect(result.embedded).toBe(1);
  });

  it('a scan failure is non-fatal (table absent on a fresh DB)', async () => {
    mockQuery.mockRejectedValue(new Error('relation "project_chunks" does not exist'));
    const result = await reembedProjectChunks({ projectId: 'p1', embedder: jest.fn(async () => [[1]]) });
    expect(result.summary).toContain('scan skipped');
    expect(result.embedded).toBe(0);
  });

  it('summarises within the 200-char cron-status contract', async () => {
    mockScanAndCount([], { nulls: 0, total: 0 });
    const result = await reembedProjectChunks({ projectId: 'p1', embedder: jest.fn(async () => [[1]]) });
    expect(result.summary.length).toBeLessThanOrEqual(200);
    expect(result.summary.startsWith(SOURCE)).toBe(true);
  });
});

describe('reembedBatchSize', () => {
  it('defaults and clamps like the memory backfill', () => {
    expect(reembedBatchSize({} as NodeJS.ProcessEnv)).toBe(REEMBED_BATCH_SIZE_DEFAULT);
    expect(reembedBatchSize({ PROJECT_CHUNK_REEMBED_BATCH_SIZE: '10' } as NodeJS.ProcessEnv)).toBe(10);
    // A runaway env must not let one pass embed an unbounded number of chunks.
    expect(reembedBatchSize({ PROJECT_CHUNK_REEMBED_BATCH_SIZE: '9999' } as NodeJS.ProcessEnv)).toBe(200);
    expect(reembedBatchSize({ PROJECT_CHUNK_REEMBED_BATCH_SIZE: 'nonsense' } as NodeJS.ProcessEnv)).toBe(
      REEMBED_BATCH_SIZE_DEFAULT,
    );
  });
});
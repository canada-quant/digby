export {};

jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    $queryRawUnsafe: jest.fn(async () => []),
    $executeRawUnsafe: jest.fn(async () => 0),
  },
}));

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    log: jest.fn(),
  },
}));

jest.mock('../memory/context-store', () => ({
  __esModule: true,
  storeGet: jest.fn(async () => null),
  storePut: jest.fn(async () => undefined),
}));

jest.mock('../rag.service', () => ({
  __esModule: true,
  authoritativeEmbedTargetSpec: jest.fn(async () => 'sovereign:bge-m3'),
  embedTextsForSpec: jest.fn(async () => []),
  embeddingsBackendConfigured: jest.fn(async () => true),
}));

import {
  VECTOR_REEMBED_DIMS,
  VECTOR_REEMBED_PRIORITY_TABLES,
  VECTOR_STORE_NAMES,
  checkpointKeyFor,
  rowEmbedText,
  runVectorStoreReembedContinuationOnce,
  runVectorStoreReembedPass,
  seedVectorReembedCheckpoint,
  validateVector,
  type VectorBatchEmbedder,
  type VectorReembedCheckpointStore,
  type VectorReembedDb,
  type VectorStoreName,
} from './vector-store-reembed.service';
import { parseReembedCliArgs } from '../../../scripts/reembed-vector-stores';

function makeVec(seed: number, dims = 4): number[] {
  return Array.from({ length: dims }, (_, i) => Number(((seed + i) * 0.1).toFixed(3)));
}

interface FakeRow {
  id: string;
  title?: string | null;
  content: string;
  embedding: string | null;
}

function makeFakeEnv(initial: Record<VectorStoreName, FakeRow[]>) {
  const tables: Record<VectorStoreName, FakeRow[]> = {
    digby_memory: [...initial.digby_memory],
    project_chunks: [...initial.project_chunks],
    user_memory_facts: [...initial.user_memory_facts],
    work_sync_chunks: [...initial.work_sync_chunks],
  };
  const cpMap = new Map<string, any>();
  const queryLog: Array<{ sql: string; params: any[] }> = [];
  const execLog: Array<{ sql: string; params: any[] }> = [];

  const db: VectorReembedDb = {
    $queryRawUnsafe: async <T = any>(sql: string, ...params: any[]): Promise<T> => {
      queryLog.push({ sql, params });
      const tableMatch = /FROM\s+(digby_memory|project_chunks|user_memory_facts|work_sync_chunks)\b/.exec(sql);
      if (!tableMatch) throw new Error(`unexpected SQL table in: ${sql}`);
      const tName = tableMatch[1] as VectorStoreName;
      const rows = tables[tName];

      if (/SELECT\s+count\(\*\)/i.test(sql)) {
        const nulls = rows.filter((r) => r.embedding === null).length;
        return [{ total: rows.length, nulls }] as unknown as T;
      }

      const nullOnly = /WHERE\s+embedding IS NULL/i.test(sql);
      const hasCursor = /AND id > \$1/i.test(sql);
      const lastId = hasCursor ? String(params[0]) : null;
      const limit = Number(hasCursor ? params[1] : params[0]);
      const filtered = rows
        .filter((r) => (!nullOnly || r.embedding === null) && (lastId === null || r.id > lastId))
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .slice(0, limit);
      return filtered.map((r) => ({ id: r.id, content: r.content, ...(tName === 'digby_memory' ? { title: r.title ?? null } : {}) })) as unknown as T;
    },
    $executeRawUnsafe: async (sql: string, ...params: any[]): Promise<number> => {
      execLog.push({ sql, params });
      const tableMatch = /UPDATE\s+(digby_memory|project_chunks|user_memory_facts|work_sync_chunks)\s+AS\s+t/i.exec(sql);
      if (!tableMatch) throw new Error(`unexpected UPDATE SQL: ${sql}`);
      const tName = tableMatch[1] as VectorStoreName;
      const nullGuard = /AND t\.embedding IS NULL/i.test(sql);
      let updated = 0;
      for (let i = 0; i < params.length; i += 2) {
        const id = String(params[i]);
        const vecStr = String(params[i + 1]);
        const row = tables[tName].find((r) => r.id === id);
        if (row && (!nullGuard || row.embedding === null)) {
          row.embedding = vecStr;
          updated += 1;
        }
      }
      return updated;
    },
  };

  const checkpointStore: VectorReembedCheckpointStore = {
    get: async (ns, key) => cpMap.get(`${ns.join('/')}::${key}`) ?? null,
    put: async (ns, key, val) => { cpMap.set(`${ns.join('/')}::${key}`, JSON.parse(JSON.stringify(val))); },
  };

  return { tables, cpMap, queryLog, execLog, db, checkpointStore };
}

describe('Wave B95 — Throttled checkpointed batch re-embedder across all 4 vector(1536) stores', () => {
  it('validates vector dimensions/finiteness and formats row text matching live ingestion', () => {
    expect(validateVector([0.1, 0.2, 0.3], 3)).toBe(true);
    expect(validateVector([0.1, Number.NaN, 0.3], 3)).toBe(false);
    expect(validateVector([0.1, Number.POSITIVE_INFINITY, 0.3], 3)).toBe(false);
    expect(validateVector([0.1, 0.2], 3)).toBe(false);
    expect(VECTOR_REEMBED_DIMS).toBe(1536);

    expect(rowEmbedText('digby_memory', { id: '1', title: 'Sprint Note', content: 'Deploy passed' })).toBe('Sprint Note\nDeploy passed');
    expect(rowEmbedText('digby_memory', { id: '2', title: null, content: 'Body only' })).toBe('Body only');
    expect(rowEmbedText('project_chunks', { id: '3', title: 'Ignored', content: 'Chunk text' })).toBe('Chunk text');
    expect(rowEmbedText('user_memory_facts', { id: '4', content: 'timezone: America/Edmonton' })).toBe('timezone: America/Edmonton');
    expect(rowEmbedText('work_sync_chunks', { id: '5', content: 'Drive doc chunk' })).toBe('Drive doc chunk');
  });

  it('rotates ALL 4 vector stores in batched keyset order, overwriting existing non-NULL vectors cleanly', async () => {
    const env = makeFakeEnv({
      digby_memory: [
        { id: 'dm-1', title: 'T1', content: 'mem one', embedding: '[9,9,9,9]' },
        { id: 'dm-2', title: null, content: 'mem two', embedding: null },
        { id: 'dm-3', title: null, content: '   ', embedding: null }, // empty text -> skipped
      ],
      project_chunks: [
        { id: 'pc-1', content: 'proj chunk A', embedding: '[8,8,8,8]' },
        { id: 'pc-2', content: 'proj chunk B', embedding: '[8,8,8,8]' },
      ],
      user_memory_facts: [
        { id: 'um-1', content: 'role: founder', embedding: '[7,7,7,7]' },
      ],
      work_sync_chunks: [
        { id: 'ws-1', content: 'sync chunk 1', embedding: null },
      ],
    });

    const embeddedTexts: string[][] = [];
    const sleeps: number[] = [];
    let counter = 1;
    const embedder: VectorBatchEmbedder = async (_spec, texts) => {
      embeddedTexts.push(texts);
      return texts.map(() => makeVec(counter++, 4));
    };

    const res = await runVectorStoreReembedPass({
      targetSpec: 'sovereign:bge-m3',
      mode: 'rotate',
      batchSize: 2,
      throttleMs: 120,
      expectedDims: 4,
      db: env.db,
      checkpointStore: env.checkpointStore,
      embedder,
      sleep: async (ms) => { sleeps.push(ms); },
    });

    expect(res.completed).toBe(true);
    expect(res.pausedReason).toBe('none');
    expect(res.preflightOk).toBe(true);
    expect(res.passScanned).toBe(7);
    expect(res.passUpdated).toBe(6);
    expect(res.passSkipped).toBe(1);
    expect(res.passFailed).toBe(0);

    // Preflight + batched embeds across all 4 tables (dm-1/dm-2 together, dm-3 empty skipped, pc-1/pc-2 together, um-1, ws-1)
    expect(embeddedTexts[0]).toEqual(['digby vector store re-embed preflight']);
    expect(embeddedTexts[1]).toEqual(['T1\nmem one', 'mem two']);
    expect(embeddedTexts[2]).toEqual(['proj chunk A', 'proj chunk B']);
    expect(embeddedTexts[3]).toEqual(['role: founder']);
    expect(embeddedTexts[4]).toEqual(['sync chunk 1']);

    // Existing non-NULL vectors were rotated in place!
    expect(env.tables.digby_memory[0].embedding).not.toBe('[9,9,9,9]');
    expect(env.tables.digby_memory[1].embedding).not.toBeNull();
    expect(env.tables.project_chunks[0].embedding).not.toBe('[8,8,8,8]');
    expect(env.tables.user_memory_facts[0].embedding).not.toBe('[7,7,7,7]');
    expect(env.tables.work_sync_chunks[0].embedding).not.toBeNull();

    // Keyset pagination used (no OFFSET anywhere!)
    for (const q of env.queryLog) {
      expect(q.sql).not.toMatch(/\bOFFSET\b/i);
    }
    // Throttle pauses occurred between batches
    expect(sleeps.every((ms) => ms === 120)).toBe(true);
    expect(sleeps.length).toBeGreaterThanOrEqual(3);

    // Every table checkpoint marked done
    for (const t of VECTOR_STORE_NAMES) {
      expect(res.checkpoint.tables[t].done).toBe(true);
    }
  });

  it('null-only mode only touches NULL rows and guards UPDATE with AND t.embedding IS NULL', async () => {
    const env = makeFakeEnv({
      digby_memory: [
        { id: 'dm-1', title: 'Keep', content: 'already embedded', embedding: '[1,1,1,1]' },
        { id: 'dm-2', title: 'Fill', content: 'missing vec', embedding: null },
      ],
      project_chunks: [],
      user_memory_facts: [],
      work_sync_chunks: [],
    });

    const res = await runVectorStoreReembedPass({
      targetSpec: 'sovereign:bge-m3',
      tables: ['digby_memory'],
      mode: 'null-only',
      batchSize: 10,
      throttleMs: 0,
      expectedDims: 4,
      db: env.db,
      checkpointStore: env.checkpointStore,
      embedder: async (_spec, texts) => texts.map(() => makeVec(5, 4)),
    });

    expect(res.completed).toBe(true);
    expect(res.passScanned).toBe(1);
    expect(res.passUpdated).toBe(1);
    expect(env.tables.digby_memory[0].embedding).toBe('[1,1,1,1]');
    expect(env.tables.digby_memory[1].embedding).toBe('[0.5,0.6,0.7,0.8]');
    expect(env.execLog[0].sql).toContain('AND t.embedding IS NULL');
  });

  it('persists checkpoints and resumes cleanly across bounded passes without re-embedding earlier rows', async () => {
    const env = makeFakeEnv({
      digby_memory: [
        { id: 'dm-1', content: 'one', embedding: null },
        { id: 'dm-2', content: 'two', embedding: null },
        { id: 'dm-3', content: 'three', embedding: null },
        { id: 'dm-4', content: 'four', embedding: null },
      ],
      project_chunks: [],
      user_memory_facts: [],
      work_sync_chunks: [],
    });

    const seen: string[] = [];
    const embedder: VectorBatchEmbedder = async (_spec, texts) => {
      if (texts[0] !== 'digby vector store re-embed preflight') seen.push(...texts);
      return texts.map(() => makeVec(2, 4));
    };

    const pass1 = await runVectorStoreReembedPass({
      targetSpec: 'sovereign:bge-m3',
      tables: ['digby_memory'],
      mode: 'rotate',
      batchSize: 2,
      maxRowsPerPass: 2,
      throttleMs: 0,
      expectedDims: 4,
      db: env.db,
      checkpointStore: env.checkpointStore,
      embedder,
    });
    expect(pass1.completed).toBe(false);
    expect(pass1.pausedReason).toBe('max_rows');
    expect(pass1.checkpoint.tables.digby_memory.lastId).toBe('dm-2');
    expect(seen).toEqual(['one', 'two']);

    const pass2 = await runVectorStoreReembedPass({
      targetSpec: 'sovereign:bge-m3',
      tables: ['digby_memory'],
      mode: 'rotate',
      batchSize: 2,
      maxRowsPerPass: 10,
      throttleMs: 0,
      expectedDims: 4,
      db: env.db,
      checkpointStore: env.checkpointStore,
      embedder,
    });
    expect(pass2.completed).toBe(true);
    expect(pass2.pausedReason).toBe('none');
    expect(pass2.checkpoint.tables.digby_memory.updated).toBe(4);
    expect(seen).toEqual(['one', 'two', 'three', 'four']);
    expect(env.cpMap.has(`instance/vector-reembed::${checkpointKeyFor('sovereign:bge-m3', 'rotate')}`)).toBe(true);
  });

  it('isolates poison rows on HTTP 400 batch rejection so healthy neighbors still write', async () => {
    const env = makeFakeEnv({
      digby_memory: [],
      project_chunks: [
        { id: 'pc-1', content: 'healthy-1', embedding: null },
        { id: 'pc-2', content: 'POISON_INPUT', embedding: null },
        { id: 'pc-3', content: 'healthy-3', embedding: null },
      ],
      user_memory_facts: [],
      work_sync_chunks: [],
    });

    const embedder: VectorBatchEmbedder = async (_spec, texts) => {
      if (texts.some((t) => t === 'POISON_INPUT')) {
        const err: any = new Error('HTTP 400: input exceeds token limit');
        err.response = { status: 400 };
        throw err;
      }
      return texts.map(() => makeVec(3, 4));
    };

    const res = await runVectorStoreReembedPass({
      targetSpec: 'sovereign:bge-m3',
      tables: ['project_chunks'],
      batchSize: 3,
      throttleMs: 0,
      expectedDims: 4,
      db: env.db,
      checkpointStore: env.checkpointStore,
      embedder,
    });

    expect(res.completed).toBe(true);
    expect(res.passUpdated).toBe(2);
    expect(res.passFailed).toBe(1);
    expect(env.tables.project_chunks[0].embedding).not.toBeNull();
    expect(env.tables.project_chunks[1].embedding).toBeNull();
    expect(env.tables.project_chunks[2].embedding).not.toBeNull();
  });

  it('backs off on HTTP 429 and pauses without advancing lastId past an unembedded batch', async () => {
    const env = makeFakeEnv({
      digby_memory: [
        { id: 'dm-1', content: 'row 1', embedding: null },
        { id: 'dm-2', content: 'row 2', embedding: null },
      ],
      project_chunks: [],
      user_memory_facts: [],
      work_sync_chunks: [],
    });

    const sleeps: number[] = [];
    const embedder: VectorBatchEmbedder = async (_spec, texts) => {
      if (texts[0] === 'digby vector store re-embed preflight') return [makeVec(1, 4)];
      const err: any = new Error('HTTP 429: Too Many Requests');
      err.response = { status: 429 };
      throw err;
    };

    const res = await runVectorStoreReembedPass({
      targetSpec: 'sovereign:bge-m3',
      tables: ['digby_memory'],
      batchSize: 2,
      throttleMs: 0,
      maxRateLimitRetries: 2,
      rateLimitBackoffMs: 500,
      expectedDims: 4,
      db: env.db,
      checkpointStore: env.checkpointStore,
      embedder,
      sleep: async (ms) => { sleeps.push(ms); },
    });

    expect(res.completed).toBe(false);
    expect(res.pausedReason).toBe('rate_limited');
    expect(res.checkpoint.tables.digby_memory.lastId).toBeNull();
    expect(sleeps).toEqual([500, 1000]);
    expect(env.execLog).toHaveLength(0);
  });

  it('pauses on transient 5xx/timeout embed errors without advancing lastId and resumes cleanly on recovery', async () => {
    const env = makeFakeEnv({
      digby_memory: [
        { id: 'dm-1', content: 'row 1', embedding: '[9,9,9,9]' },
        { id: 'dm-2', content: 'row 2', embedding: '[9,9,9,9]' },
      ],
      project_chunks: [],
      user_memory_facts: [],
      work_sync_chunks: [],
    });

    let failUpstream = true;
    const sleeps: number[] = [];
    const embedder: VectorBatchEmbedder = async (_spec, texts) => {
      if (texts[0] === 'digby vector store re-embed preflight') return [makeVec(1, 4)];
      if (failUpstream) {
        const err: any = new Error('HTTP 503: Service Unavailable');
        err.response = { status: 503 };
        throw err;
      }
      return texts.map(() => makeVec(7, 4));
    };

    const paused = await runVectorStoreReembedPass({
      targetSpec: 'sovereign:bge-m3',
      tables: ['digby_memory'],
      mode: 'rotate',
      batchSize: 2,
      throttleMs: 0,
      maxRateLimitRetries: 2,
      rateLimitBackoffMs: 400,
      expectedDims: 4,
      db: env.db,
      checkpointStore: env.checkpointStore,
      embedder,
      sleep: async (ms) => { sleeps.push(ms); },
    });

    expect(paused.completed).toBe(false);
    expect(paused.pausedReason).toBe('transient_error');
    expect(paused.checkpoint.tables.digby_memory.done).toBe(false);
    expect(paused.checkpoint.tables.digby_memory.lastId).toBeNull();
    expect(paused.passFailed).toBe(0);
    expect(sleeps).toEqual([400, 800]);
    expect(env.tables.digby_memory[0].embedding).toBe('[9,9,9,9]');

    failUpstream = false;
    const resumed = await runVectorStoreReembedPass({
      targetSpec: 'sovereign:bge-m3',
      tables: ['digby_memory'],
      mode: 'rotate',
      batchSize: 2,
      throttleMs: 0,
      expectedDims: 4,
      db: env.db,
      checkpointStore: env.checkpointStore,
      embedder,
    });

    expect(resumed.completed).toBe(true);
    expect(resumed.pausedReason).toBe('none');
    expect(resumed.passUpdated).toBe(2);
    expect(env.tables.digby_memory[0].embedding).toBe('[0.7,0.8,0.9,1]');
    expect(env.tables.digby_memory[1].embedding).toBe('[0.7,0.8,0.9,1]');
  });

  it('backs off on embed attempt timeouts and network resets without advancing lastId', async () => {
    const env = makeFakeEnv({
      digby_memory: [
        { id: 'dm-1', content: 'row 1', embedding: null },
        { id: 'dm-2', content: 'row 2', embedding: null },
      ],
      project_chunks: [],
      user_memory_facts: [],
      work_sync_chunks: [],
    });

    const sleeps: number[] = [];
    let attempt = 0;
    const embedder: VectorBatchEmbedder = async (_spec, texts) => {
      if (texts[0] === 'digby vector store re-embed preflight') return [makeVec(1, 4)];
      attempt += 1;
      if (attempt === 1) throw new Error('embed attempt timeout after 8000ms');
      const netErr: any = new Error('socket hang up');
      netErr.code = 'ECONNRESET';
      throw netErr;
    };

    const res = await runVectorStoreReembedPass({
      targetSpec: 'sovereign:bge-m3',
      tables: ['digby_memory'],
      batchSize: 2,
      throttleMs: 0,
      maxRateLimitRetries: 2,
      rateLimitBackoffMs: 300,
      expectedDims: 4,
      db: env.db,
      checkpointStore: env.checkpointStore,
      embedder,
      sleep: async (ms) => { sleeps.push(ms); },
    });

    expect(res.completed).toBe(false);
    expect(res.pausedReason).toBe('transient_error');
    expect(res.checkpoint.tables.digby_memory.lastId).toBeNull();
    expect(res.passFailed).toBe(0);
    expect(sleeps).toEqual([300, 600]);
    expect(env.execLog).toHaveLength(0);
  });

  it('marks pass scan_failed (never completed) when a table keyset query throws', async () => {
    const env = makeFakeEnv({
      digby_memory: [{ id: 'dm-1', content: 'row 1', embedding: null }],
      project_chunks: [],
      user_memory_facts: [],
      work_sync_chunks: [],
    });

    const failingDb: VectorReembedDb = {
      $queryRawUnsafe: async <T = any>(sql: string, ...params: any[]): Promise<T> => {
        if (/SELECT\s+count\(\*\)/i.test(sql)) {
          return env.db.$queryRawUnsafe<T>(sql, ...params);
        }
        throw new Error('canceling statement due to statement timeout');
      },
      $executeRawUnsafe: env.db.$executeRawUnsafe,
    };

    const res = await runVectorStoreReembedPass({
      targetSpec: 'sovereign:bge-m3',
      tables: ['digby_memory'],
      batchSize: 2,
      throttleMs: 0,
      expectedDims: 4,
      db: failingDb,
      checkpointStore: env.checkpointStore,
      embedder: async (_spec, texts) => texts.map(() => makeVec(1, 4)),
    });

    expect(res.completed).toBe(false);
    expect(res.pausedReason).toBe('scan_failed');
    expect(res.checkpoint.tables.digby_memory.done).toBe(false);
    expect(res.checkpoint.tables.digby_memory.lastId).toBeNull();
  });

  it('dryRun makes zero embed calls and zero SQL writes, and preflight aborts on wrong vector dimensions', async () => {
    const env = makeFakeEnv({
      digby_memory: [{ id: 'dm-1', content: 'hello', embedding: null }],
      project_chunks: [{ id: 'pc-1', content: 'world', embedding: '[1,2,3,4]' }],
      user_memory_facts: [],
      work_sync_chunks: [],
    });

    const embedSpy = jest.fn(async () => [[0.1, 0.2]]);
    const dry = await runVectorStoreReembedPass({
      targetSpec: 'sovereign:bge-m3',
      dryRun: true,
      db: env.db,
      checkpointStore: env.checkpointStore,
      embedder: embedSpy,
    });
    expect(dry.dryRun).toBe(true);
    expect(dry.counts.find((c) => c.table === 'digby_memory')?.nullEmbeddings).toBe(1);
    expect(dry.counts.find((c) => c.table === 'project_chunks')?.nonNullEmbeddings).toBe(1);
    expect(embedSpy).not.toHaveBeenCalled();
    expect(env.execLog).toHaveLength(0);

    // Wrong dimensions on preflight aborts before touching Postgres
    const badPre = await runVectorStoreReembedPass({
      targetSpec: 'sovereign:bge-m3',
      expectedDims: 1536,
      db: env.db,
      checkpointStore: env.checkpointStore,
      embedder: embedSpy,
    });
    expect(badPre.preflightOk).toBe(false);
    expect(badPre.pausedReason).toBe('preflight_failed');
    expect(badPre.preflightError).toContain('expected 1536 finite dims, got 2');
    expect(env.execLog).toHaveLength(0);
  });

  it('parses CLI flags cleanly and rejects invalid table names or bounds', () => {
    const ok = parseReembedCliArgs([
      '--target=sovereign:bge-m3',
      '--mode=null-only',
      '--tables=digby_memory,project_chunks',
      '--batch=48',
      '--throttle-ms=100',
      '--max-rows=2000',
      '--deadline-min=5',
      '--dry-run',
      '--reset',
    ]);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.config.targetSpec).toBe('sovereign:bge-m3');
      expect(ok.config.mode).toBe('null-only');
      expect(ok.config.tables).toEqual(['digby_memory', 'project_chunks']);
      expect(ok.config.batchSize).toBe(48);
      expect(ok.config.throttleMs).toBe(100);
      expect(ok.config.maxRowsPerPass).toBe(2000);
      expect(ok.config.deadlineMs).toBe(300_000);
      expect(ok.config.dryRun).toBe(true);
      expect(ok.config.reset).toBe(true);
    }

    const badTable = parseReembedCliArgs(['--tables=digby_memory,nonexistent_table']);
    expect(badTable.ok).toBe(false);
    const badBatch = parseReembedCliArgs(['--batch=500']);
    expect(badBatch.ok).toBe(false);
    const badMode = parseReembedCliArgs(['--mode=wipe']);
    expect(badMode.ok).toBe(false);
  });

  it('seedVectorReembedCheckpoint is idempotent by default, respects force, and runVectorStoreReembedContinuationOnce drains in priority order', async () => {
    const env = makeFakeEnv({
      digby_memory: [{ id: 'dm-1', title: 't', content: 'hello memory', embedding: '[0,0,0,0]' }],
      project_chunks: [{ id: 'pc-1', content: 'kb chunk', embedding: '[0,0,0,0]' }],
      user_memory_facts: [{ id: 'uf-1', content: 'role: architect', embedding: '[0,0,0,0]' }],
      work_sync_chunks: [{ id: 'ws-1', content: 'work doc', embedding: '[0,0,0,0]' }],
    });
    const tableOrder: string[] = [];
    const embedder: VectorBatchEmbedder = async (_spec, texts) => {
      for (const t of texts) tableOrder.push(t);
      return texts.map((_, i) => makeVec(i + 1, 4));
    };

    // No checkpoint yet -> continuation is a 0-call no-op
    const noop = await runVectorStoreReembedContinuationOnce({
      targetSpec: 'sovereign:bge-m3',
      db: env.db,
      checkpointStore: env.checkpointStore,
      embedder,
    });
    expect(noop.active).toBe(false);
    expect(noop.updated).toBe(0);
    expect(tableOrder).toHaveLength(0);

    // Seed once -> idempotent second seed does not overwrite
    const s1 = await seedVectorReembedCheckpoint('sovereign:bge-m3', { checkpointStore: env.checkpointStore });
    expect(s1.seeded).toBe(true);
    expect(s1.checkpoint.status).toBe('in_progress');
    const s2 = await seedVectorReembedCheckpoint('sovereign:bge-m3', { checkpointStore: env.checkpointStore });
    expect(s2.seeded).toBe(false);

    // Continuation drains in VECTOR_REEMBED_PRIORITY_TABLES order and marks completed
    expect(VECTOR_REEMBED_PRIORITY_TABLES).toEqual(['user_memory_facts', 'work_sync_chunks', 'project_chunks', 'digby_memory']);
    const cont = await runVectorStoreReembedContinuationOnce({
      targetSpec: 'sovereign:bge-m3',
      batchSize: 10,
      throttleMs: 0,
      maxRowsPerPass: 50,
      expectedDims: 4,
      db: env.db,
      checkpointStore: env.checkpointStore,
      embedder,
      sleep: async () => undefined,
    });
    expect(cont.active).toBe(true);
    expect(cont.completed).toBe(true);
    expect(cont.updated).toBe(4);
    expect(tableOrder).toEqual(['role: architect', 'work doc', 'kb chunk', 't\nhello memory']);

    // Completed checkpoint -> next continuation tick is a no-op
    tableOrder.length = 0;
    const afterDone = await runVectorStoreReembedContinuationOnce({
      targetSpec: 'sovereign:bge-m3',
      db: env.db,
      checkpointStore: env.checkpointStore,
      embedder,
    });
    expect(afterDone.active).toBe(false);
    expect(afterDone.completed).toBe(true);
    expect(tableOrder).toHaveLength(0);

    // force=true re-arms a completed checkpoint (e.g. switching A -> B -> A)
    const s3 = await seedVectorReembedCheckpoint('sovereign:bge-m3', { force: true, checkpointStore: env.checkpointStore });
    expect(s3.seeded).toBe(true);
    expect(s3.checkpoint.status).toBe('in_progress');
  });
});

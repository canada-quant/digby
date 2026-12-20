/** web-pipe-batch — batched web_pipe execution (ticket b2cdf1a6). Pure-leaf
 *  unit tests: mode/cap resolution across the switch family, and the shared
 *  cross-sub-pipe host gate's FIFO/min-gap semantics. The full-pipeline batch
 *  behaviour (per-query sections, failure surfacing, apply-mode fan-out) lives
 *  in web-pipe.test.ts where the search/scrape seams are mocked. */
import { webPipeBatchDisabled, webPipeBatchMode, webPipeBatchParallelDisabled, webPipeBatchCap, BatchHostGate, WEB_PIPE_BATCH_CAP_DEFAULT, WEB_PIPE_BATCH_CAP_MAX } from './web-pipe-batch';

const env = (o: Record<string, string | undefined>) => o as NodeJS.ProcessEnv;

describe('web_pipe batch mode resolution (ticket b2cdf1a6)', () => {
  afterEach(() => { delete process.env.WEB_PIPE_BATCH; delete process.env.WEB_PIPE_BATCH_DISABLED; });

  test('unset / empty / junk / 0 → apply (parallel — the default since 2026-11-24; it was observe)', () => {
    expect(webPipeBatchMode(env({}))).toBe('apply');
    expect(webPipeBatchMode(env({ WEB_PIPE_BATCH: '' }))).toBe('apply');
    expect(webPipeBatchMode(env({ WEB_PIPE_BATCH: '0' }))).toBe('apply');
    expect(webPipeBatchMode(env({ WEB_PIPE_BATCH: 'banana' }))).toBe('apply');
  });

  test('observe / serial (case-insensitive, whitespace-tolerant) → observe: the mode var still reaches the serial run', () => {
    expect(webPipeBatchMode(env({ WEB_PIPE_BATCH: 'observe' }))).toBe('observe');
    expect(webPipeBatchMode(env({ WEB_PIPE_BATCH: ' SERIAL ' }))).toBe('observe');
  });

  test('WEB_PIPE_BATCH_PARALLEL_DISABLED=1 → observe (serial), and it wins over WEB_PIPE_BATCH=apply', () => {
    expect(webPipeBatchMode(env({ WEB_PIPE_BATCH_PARALLEL_DISABLED: '1' }))).toBe('observe');
    expect(webPipeBatchMode(env({ WEB_PIPE_BATCH_PARALLEL_DISABLED: '1', WEB_PIPE_BATCH: 'apply' }))).toBe('observe');
    expect(webPipeBatchMode(env({ WEB_PIPE_BATCH_PARALLEL_DISABLED: ' 1 ' }))).toBe('observe');
    // Only '1' is the switch — anything else leaves the default alone.
    expect(webPipeBatchMode(env({ WEB_PIPE_BATCH_PARALLEL_DISABLED: '0' }))).toBe('apply');
    expect(webPipeBatchMode(env({ WEB_PIPE_BATCH_PARALLEL_DISABLED: 'true' }))).toBe('apply');
    expect(webPipeBatchParallelDisabled(env({}))).toBe(false);
    // The batch kill switch still wins over everything: no batch at all.
    expect(webPipeBatchMode(env({ WEB_PIPE_BATCH_DISABLED: '1', WEB_PIPE_BATCH_PARALLEL_DISABLED: '1' }))).toBe('off');
  });

  test('apply / parallel (case-insensitive, whitespace-tolerant) → apply', () => {
    expect(webPipeBatchMode(env({ WEB_PIPE_BATCH: 'apply' }))).toBe('apply');
    expect(webPipeBatchMode(env({ WEB_PIPE_BATCH: 'PARALLEL' }))).toBe('apply');
    expect(webPipeBatchMode(env({ WEB_PIPE_BATCH: ' apply ' }))).toBe('apply');
  });

  test('kill switch wins over the mode var — the lever must never be unreachable', () => {
    expect(webPipeBatchMode(env({ WEB_PIPE_BATCH_DISABLED: '1', WEB_PIPE_BATCH: 'apply' }))).toBe('off');
    expect(webPipeBatchDisabled(env({ WEB_PIPE_BATCH_DISABLED: '1' }))).toBe(true);
    expect(webPipeBatchDisabled(env({ WEB_PIPE_BATCH_DISABLED: '0' }))).toBe(false);
    expect(webPipeBatchDisabled(env({}))).toBe(false);
  });

  test('cap: default 4, junk falls back, clamped to 1..8', () => {
    expect(webPipeBatchCap(env({}))).toBe(WEB_PIPE_BATCH_CAP_DEFAULT);
    expect(webPipeBatchCap(env({ WEB_PIPE_BATCH_CAP: '0' }))).toBe(WEB_PIPE_BATCH_CAP_DEFAULT);
    expect(webPipeBatchCap(env({ WEB_PIPE_BATCH_CAP: 'x' }))).toBe(WEB_PIPE_BATCH_CAP_DEFAULT);
    expect(webPipeBatchCap(env({ WEB_PIPE_BATCH_CAP: '2' }))).toBe(2);
    expect(webPipeBatchCap(env({ WEB_PIPE_BATCH_CAP: '99' }))).toBe(WEB_PIPE_BATCH_CAP_MAX);
  });
});

describe('BatchHostGate — one scrape per hostname across the whole batch (ticket b2cdf1a6)', () => {
  test('same-host acquisitions serialize; different hosts do not', async () => {
    const gate = new BatchHostGate();
    const order: string[] = [];
    const hold = (name: string, host: string, ms: number) => gate.acquire(host).then(async (release) => {
      try { order.push(`start:${name}`); await new Promise(r => setTimeout(r, ms)); order.push(`end:${name}`); } finally { release(); }
    });
    await Promise.all([
      hold('a1', 'x.example', 30),
      hold('a2', 'x.example', 5), // same host — must queue behind a1
      hold('b1', 'y.example', 10), // different host — must NOT queue behind a1
    ]);
    // b1 starts while a1 still holds (parallel-across-hosts is the whole point).
    expect(order.indexOf('start:b1')).toBeLessThan(order.indexOf('end:a1'));
    // a2 starts only after a1 released (same-host serialization).
    expect(order.indexOf('start:a2')).toBeGreaterThan(order.indexOf('end:a1'));
  });

  test('min gap: a later same-host acquire waits out the separation after the previous end', async () => {
    const gate = new BatchHostGate();
    const r1 = await gate.acquire('h.example', 50);
    const firstEnd = Date.now();
    r1();
    const t0 = Date.now();
    const r2 = await gate.acquire('h.example', 50);
    // The second acquire must not resolve before the 50 ms separation elapsed
    // after the first release (a cross-sub-pipe scrape is never less polite
    // than an in-pipe one).
    expect(Date.now() - t0).toBeGreaterThanOrEqual(Math.max(0, 50 - (Date.now() - firstEnd)) - 5);
    r2();
  });

  test('min gap 0 → no wait (tests inject 0, exactly like sameHostGapMs)', async () => {
    const gate = new BatchHostGate();
    const r1 = await gate.acquire('h.example', 0);
    r1();
    const t0 = Date.now();
    const r2 = await gate.acquire('h.example', 0);
    expect(Date.now() - t0).toBeLessThan(40);
    r2();
  });

  test('a thrown scrape between acquire and release never wedges the queue (release in finally)', async () => {
    const gate = new BatchHostGate();
    let err: unknown = null;
    try {
      const r1 = await gate.acquire('h.example', 0);
      try { throw new Error('scrape blew up'); } finally { r1(); }
    } catch (e) { err = e; }
    expect((err as Error).message).toContain('scrape blew up');
    // The next acquirer still gets through — the gate survived the throw.
    const r2 = await gate.acquire('h.example', 0);
    r2();
  });
});

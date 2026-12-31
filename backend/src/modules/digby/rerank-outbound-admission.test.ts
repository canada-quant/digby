/**
 * Outbound rerank admission (G4 capacity lever 2026-12-31): a process-wide FIFO
 * cap so a burst of concurrent rerank calls from ONE process (4–6 within 1–2 s,
 * measured in the 02:06–02:22Z rag_rerank_call sample) cannot pile tickets into
 * the sovereign gate's 4.0 s slot-wait window against its 2 rerank slots
 * (one rerank-only node 1 + a shared node rerank cap 1) and 429 at p50 4,037 ms.
 */
import {
  acquireRerankOutboundSlot,
  releaseRerankOutboundSlot,
  rerankOutboundMaxConcurrency,
  __resetRerankOutboundAdmissionForTests,
  __rerankOutboundInFlightForTests,
  RERANK_OUTBOUND_CONCURRENCY_DEFAULT,
} from './rerank-outbound-admission';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeEach(() => {
  __resetRerankOutboundAdmissionForTests();
  delete process.env.RAG_RERANK_OUTBOUND_CONCURRENCY;
});
afterEach(() => {
  delete process.env.RAG_RERANK_OUTBOUND_CONCURRENCY;
  __resetRerankOutboundAdmissionForTests();
});

describe('rerankOutboundMaxConcurrency', () => {
  it('defaults to the gate rerank slot count (2) and honours the RAG_RERANK_OUTBOUND_CONCURRENCY kill switch', () => {
    expect(RERANK_OUTBOUND_CONCURRENCY_DEFAULT).toBe(2);
    expect(rerankOutboundMaxConcurrency({} as any)).toBe(2);
    expect(rerankOutboundMaxConcurrency({ RAG_RERANK_OUTBOUND_CONCURRENCY: '1' } as any)).toBe(1);
    expect(rerankOutboundMaxConcurrency({ RAG_RERANK_OUTBOUND_CONCURRENCY: '3' } as any)).toBe(3);
    // 0 / invalid fall back to the default (never "unlimited by accident")
    expect(rerankOutboundMaxConcurrency({ RAG_RERANK_OUTBOUND_CONCURRENCY: '0' } as any)).toBe(2);
    expect(rerankOutboundMaxConcurrency({ RAG_RERANK_OUTBOUND_CONCURRENCY: 'nope' } as any)).toBe(2);
    // 8 is the clamp = the documented kill switch (effectively off)
    expect(rerankOutboundMaxConcurrency({ RAG_RERANK_OUTBOUND_CONCURRENCY: '8' } as any)).toBe(8);
    expect(rerankOutboundMaxConcurrency({ RAG_RERANK_OUTBOUND_CONCURRENCY: '99' } as any)).toBe(8);
  });
});

describe('acquireRerankOutboundSlot', () => {
  it('admits at most `cap` concurrent requests; the rest wait FIFO and are handed the slot on release', async () => {
    const far = Date.now() + 10_000;
    expect(await acquireRerankOutboundSlot(far)).toBe(true);
    expect(await acquireRerankOutboundSlot(far)).toBe(true);
    expect(__rerankOutboundInFlightForTests()).toBe(2);

    const order: number[] = [];
    const w1 = acquireRerankOutboundSlot(far).then((ok) => { if (ok) order.push(1); return ok; });
    const w2 = acquireRerankOutboundSlot(far).then((ok) => { if (ok) order.push(2); return ok; });
    await sleep(5);
    // Still capped while waiters are pending
    expect(__rerankOutboundInFlightForTests()).toBe(2);

    releaseRerankOutboundSlot();
    expect(await w1).toBe(true);
    expect(order).toEqual([1]);
    expect(__rerankOutboundInFlightForTests()).toBe(2);

    releaseRerankOutboundSlot();
    expect(await w2).toBe(true);
    expect(order).toEqual([1, 2]);
    expect(__rerankOutboundInFlightForTests()).toBe(2);
  });

  it('resolves false when the deadline expires while waiting (caller skips locally instead of queueing at the gate)', async () => {
    const far = Date.now() + 10_000;
    await acquireRerankOutboundSlot(far);
    await acquireRerankOutboundSlot(far);
    const ok = await acquireRerankOutboundSlot(Date.now() + 25);
    expect(ok).toBe(false);
    expect(__rerankOutboundInFlightForTests()).toBe(2);
    releaseRerankOutboundSlot();
    releaseRerankOutboundSlot();
    expect(__rerankOutboundInFlightForTests()).toBe(0);
  });

  it('the env kill switch widens the cap (8 = effectively unlimited)', async () => {
    process.env.RAG_RERANK_OUTBOUND_CONCURRENCY = '4';
    const far = Date.now() + 10_000;
    for (let i = 0; i < 4; i++) expect(await acquireRerankOutboundSlot(far)).toBe(true);
    expect(__rerankOutboundInFlightForTests()).toBe(4);
    const blocked = acquireRerankOutboundSlot(Date.now() + 20);
    expect(await blocked).toBe(false);
    for (let i = 0; i < 4; i++) releaseRerankOutboundSlot();
    expect(__rerankOutboundInFlightForTests()).toBe(0);
  });

  it('releases back to zero when no waiter is pending', async () => {
    await acquireRerankOutboundSlot(Date.now() + 10_000);
    await sleep(1);
    releaseRerankOutboundSlot();
    expect(__rerankOutboundInFlightForTests()).toBe(0);
  });
});

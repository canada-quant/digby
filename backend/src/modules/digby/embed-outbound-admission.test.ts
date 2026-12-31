/**
 * Outbound embed admission (G4 2026-12-30 19:00Z burst): a process-wide FIFO
 * cap so a burst of concurrent store calls cannot flood the sovereign gate's
 * 2 slots past its 4.0 s slot wait (all 49 failed 19:00Z attempts were gate
 * 429s at p50 4,024 ms).
 */
import {
  acquireEmbedOutboundSlot,
  releaseEmbedOutboundSlot,
  embedOutboundMaxConcurrency,
  __resetEmbedOutboundAdmissionForTests,
  __embedOutboundInFlightForTests,
} from './embed-outbound-admission';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeEach(() => {
  __resetEmbedOutboundAdmissionForTests();
  delete process.env.RAG_EMBED_OUTBOUND_CONCURRENCY;
});
afterEach(() => {
  delete process.env.RAG_EMBED_OUTBOUND_CONCURRENCY;
  __resetEmbedOutboundAdmissionForTests();
});

describe('embedOutboundMaxConcurrency', () => {
  it('defaults to the gate embed slot count (2) and honours the env knob', () => {
    expect(embedOutboundMaxConcurrency({} as any)).toBe(2);
    expect(embedOutboundMaxConcurrency({ RAG_EMBED_OUTBOUND_CONCURRENCY: '3' } as any)).toBe(3);
    expect(embedOutboundMaxConcurrency({ RAG_EMBED_OUTBOUND_CONCURRENCY: '0' } as any)).toBe(2);
    expect(embedOutboundMaxConcurrency({ RAG_EMBED_OUTBOUND_CONCURRENCY: '99' } as any)).toBe(8);
  });
});

describe('acquireEmbedOutboundSlot', () => {
  it('admits at most `cap` concurrent requests; the rest wait FIFO and are handed the slot on release', async () => {
    const far = Date.now() + 10_000;
    expect(await acquireEmbedOutboundSlot(far)).toBe(true);
    expect(await acquireEmbedOutboundSlot(far)).toBe(true);
    expect(__embedOutboundInFlightForTests()).toBe(2);

    const order: number[] = [];
    const w1 = acquireEmbedOutboundSlot(far).then((ok) => { if (ok) order.push(1); return ok; });
    const w2 = acquireEmbedOutboundSlot(far).then((ok) => { if (ok) order.push(2); return ok; });
    // Still capped while waiters are pending
    expect(__embedOutboundInFlightForTests()).toBe(2);

    releaseEmbedOutboundSlot();
    expect(await w1).toBe(true);
    expect(order).toEqual([1]);
    expect(__embedOutboundInFlightForTests()).toBe(2);

    releaseEmbedOutboundSlot();
    expect(await w2).toBe(true);
    expect(order).toEqual([1, 2]);
    expect(__embedOutboundInFlightForTests()).toBe(2);
  });

  it('resolves false when the deadline expires while waiting (caller aborts instead of queueing at the gate)', async () => {
    const far = Date.now() + 10_000;
    await acquireEmbedOutboundSlot(far);
    await acquireEmbedOutboundSlot(far);
    const ok = await acquireEmbedOutboundSlot(Date.now() + 25);
    expect(ok).toBe(false);
    expect(__embedOutboundInFlightForTests()).toBe(2);
    releaseEmbedOutboundSlot();
    releaseEmbedOutboundSlot();
    expect(__embedOutboundInFlightForTests()).toBe(0);
  });

  it('releases back to zero when no waiter is pending', async () => {
    await acquireEmbedOutboundSlot(Date.now() + 10_000);
    await sleep(1);
    releaseEmbedOutboundSlot();
    expect(__embedOutboundInFlightForTests()).toBe(0);
  });
});

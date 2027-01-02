/**
 * FLEET-WIDE outbound embed slot layer (todo acf6d3a8, 2027-01-01).
 *
 * The gate's embed pool is SHARED (2 slots, embed_reserved 1) but
 * the admission cap in embed-outbound-admission.ts is PER PROCESS (`inFlight`
 * is module state). With web + worker processes on each of two boxes each
 * admitting 2, up to ~4–8 requests can be in flight against 2 slots, and a
 * third waiter at the gate expires WAIT_SLOT_S 4.0 s with HTTP 429 ("Embed/
 * rerank nodes busy or draining — retry shortly") — the exact failure shape of
 * the two 17:00Z unified_memory_embed_failed rows (17:00:57Z rows=5,
 * 17:01:35Z rows=6, rateLimitRetries=2, rateLimitRecovered=0).
 *
 * These cases pin the cross-process layer:
 *   - a fleet slot is claimed per acquired slot and released with it;
 *   - every fleet slot held elsewhere → the acquire gives up at the deadline
 *     (false) AND frees its local slot (no leak);
 *   - a Redis error fails OPEN (send anyway) and suspends fleet gating for
 *     EMBED_FLEET_FAIL_OPEN_MS;
 *   - the fleet index range follows the configured cap;
 *   - with no store registered the module behaves exactly as before.
 */
import {
  acquireEmbedOutboundSlot,
  releaseEmbedOutboundSlot,
  registerEmbedOutboundFleetSlotStore,
  __resetEmbedOutboundAdmissionForTests,
  __embedOutboundInFlightForTests,
  __embedOutboundFleetHeldForTests,
  type EmbedOutboundFleetSlotStore,
} from './embed-outbound-admission';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface FakeFleet {
  store: EmbedOutboundFleetSlotStore;
  held: Map<number, string>;
  claims: Array<{ index: number; token: string }>;
  releases: Array<{ index: number; token: string }>;
  attempts: number;
  failWith?: Error;
}

function makeFakeFleet(cap = 2): FakeFleet {
  const fake: FakeFleet = {
    store: null as unknown as EmbedOutboundFleetSlotStore,
    held: new Map(),
    claims: [],
    releases: [],
    attempts: 0,
  };
  let seq = 0;
  fake.store = {
    async tryClaim(index) {
      fake.attempts += 1;
      if (fake.failWith) throw fake.failWith;
      if (index >= cap || fake.held.has(index)) return null;
      const token = `tok-${++seq}`;
      fake.held.set(index, token);
      fake.claims.push({ index, token });
      return token;
    },
    async release(index, token) {
      if (fake.held.get(index) === token) fake.held.delete(index);
      fake.releases.push({ index, token });
    },
  };
  return fake;
}

beforeEach(() => {
  __resetEmbedOutboundAdmissionForTests();
  registerEmbedOutboundFleetSlotStore(null);
  delete process.env.RAG_EMBED_OUTBOUND_CONCURRENCY;
});
afterEach(() => {
  __resetEmbedOutboundAdmissionForTests();
  registerEmbedOutboundFleetSlotStore(null);
  delete process.env.RAG_EMBED_OUTBOUND_CONCURRENCY;
});

describe('fleet-wide embed outbound slots', () => {
  it('claims one fleet slot per acquired slot and releases it with the local slot', async () => {
    const fake = makeFakeFleet();
    registerEmbedOutboundFleetSlotStore(fake.store);

    expect(await acquireEmbedOutboundSlot(Date.now() + 10_000)).toBe(true);
    expect(fake.claims).toHaveLength(1);
    expect(fake.claims[0].index).toBe(0);
    expect(__embedOutboundFleetHeldForTests()).toBe(1);
    expect(__embedOutboundInFlightForTests()).toBe(1);

    releaseEmbedOutboundSlot();
    expect(fake.releases).toHaveLength(1);
    expect(fake.releases[0]).toEqual(fake.claims[0]);
    expect(fake.held.size).toBe(0);
    expect(__embedOutboundFleetHeldForTests()).toBe(0);
    expect(__embedOutboundInFlightForTests()).toBe(0);
  });

  it('takes the second fleet slot, and the third acquire waits for a release instead of over-admitting', async () => {
    const fake = makeFakeFleet();
    registerEmbedOutboundFleetSlotStore(fake.store);
    const far = Date.now() + 10_000;

    expect(await acquireEmbedOutboundSlot(far)).toBe(true);
    expect(await acquireEmbedOutboundSlot(far)).toBe(true);
    expect(fake.claims.map((c) => c.index)).toEqual([0, 1]);
    expect(fake.held.size).toBe(2);

    const third = acquireEmbedOutboundSlot(far);
    await sleep(40);
    // Still waiting: both fleet slots are held.
    expect(fake.claims).toHaveLength(2);
    expect(__embedOutboundFleetHeldForTests()).toBe(2);

    releaseEmbedOutboundSlot();
    expect(await third).toBe(true);
    expect(fake.claims).toHaveLength(3);
    expect(fake.held.size).toBe(2);
  });

  it('gives up (false) at the deadline when every fleet slot is held elsewhere, and frees the local slot', async () => {
    const fake = makeFakeFleet();
    fake.held.set(0, 'other-process-0');
    fake.held.set(1, 'other-process-1');
    registerEmbedOutboundFleetSlotStore(fake.store);

    const ok = await acquireEmbedOutboundSlot(Date.now() + 40);
    expect(ok).toBe(false);
    expect(fake.claims).toHaveLength(0);
    expect(__embedOutboundFleetHeldForTests()).toBe(0);
    // No local-slot leak after the fleet deadline expired.
    expect(__embedOutboundInFlightForTests()).toBe(0);
  });

  it('fails OPEN when the fleet store throws, and skips the store during the cooldown', async () => {
    const fake = makeFakeFleet();
    fake.failWith = new Error('redis down');
    registerEmbedOutboundFleetSlotStore(fake.store);

    expect(await acquireEmbedOutboundSlot(Date.now() + 1_000)).toBe(true);
    expect(fake.attempts).toBe(1);
    expect(__embedOutboundFleetHeldForTests()).toBe(0);
    releaseEmbedOutboundSlot();
    expect(fake.releases).toHaveLength(0);

    // Inside the fail-open window the store is not consulted at all.
    const before = fake.attempts;
    expect(await acquireEmbedOutboundSlot(Date.now() + 1_000)).toBe(true);
    expect(fake.attempts).toBe(before);
    releaseEmbedOutboundSlot();
  });

  it('claims only inside the configured cap (RAG_EMBED_OUTBOUND_CONCURRENCY)', async () => {
    process.env.RAG_EMBED_OUTBOUND_CONCURRENCY = '1';
    const fake = makeFakeFleet();
    registerEmbedOutboundFleetSlotStore(fake.store);

    expect(await acquireEmbedOutboundSlot(Date.now() + 10_000)).toBe(true);
    expect(fake.claims.map((c) => c.index)).toEqual([0]);
    // Second acquire is blocked by the local cap 1 (watcher), never by index 1.
    const second = acquireEmbedOutboundSlot(Date.now() + 30);
    expect(await second).toBe(false);
    expect(fake.claims).toHaveLength(1);
    expect(__embedOutboundInFlightForTests()).toBe(1);
    releaseEmbedOutboundSlot();
    expect(__embedOutboundInFlightForTests()).toBe(0);
  });

  it('is a no-op layer when no fleet store is registered (hermetic / redis-less processes)', async () => {
    const far = Date.now() + 10_000;
    expect(await acquireEmbedOutboundSlot(far)).toBe(true);
    expect(__embedOutboundFleetHeldForTests()).toBe(0);
    expect(__embedOutboundInFlightForTests()).toBe(1);
    releaseEmbedOutboundSlot();
    expect(__embedOutboundInFlightForTests()).toBe(0);
  });
});

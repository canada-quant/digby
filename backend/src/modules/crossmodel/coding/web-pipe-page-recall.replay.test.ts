/**
 * web-pipe-page-recall.replay.test.ts — the BEFORE/AFTER measurement for the
 * session page-recall fix (owner latency audit 2026-11-13). A REPLAY, not a
 * microbenchmark: it replays the audited chat's REAL web_pipe call pattern
 * (probe-breanne-8/9 evidence) through the REAL recall seam, with the scrape
 * cost INJECTED at the measured per-call latency — so the "after" numbers are
 * the arithmetic the user would have experienced, deterministically (no wall
 * clock, no network).
 *
 * Audited shape (chat 23c8de7c, Nov 13 2026, quoted from the probes):
 *   - 91 / 97 / 115 SERIAL web_pipe calls on the three deploy-interrupted
 *     research legs; p50 totalMs ≈ 25 s per call (16-36 s range);
 *   - across the chat, `memory_store_deduped` recorded 543 deduped rows vs 554
 *     written — i.e. at least 543 store attempts re-stored content already in
 *     session memory (every one of those is a scrape that was re-paid; the
 *     true total of re-fetches is HIGHER, because a dedup-free batch emits no
 *     row at all — this is a floor, not a share, and the replay deliberately
 *     does not extrapolate a percentage from it);
 *   - 283 of those re-stores inside ONE uninterrupted 62-min leg.
 *
 * MODEL (review defect 2026-11-14, fixed): the BEFORE leg is TODAY'S behavior,
 * exactly — EVERY target of EVERY call is scraped (that is what
 * "write-side-only dedupe" means: the scrape is always re-paid; only the
 * INSERT is skipped). The AFTER leg runs the same trace with the recall seam
 * armed: a url remembered from an earlier call in the leg is served from the
 * store instead. What this measures is therefore precise and narrow: the
 * saving the recall seam itself produces on a trace with the audited page
 * revisit rate. It does NOT measure the deploy-interrupt restarts (a separate
 * defect with its own fix — the deploy-resume research pointer), and the
 * revisit rate is a modeled parameter (~2 fetches per page over the leg),
 * not a measured prod share.
 */
import { registerPageRecallStore, createMemoryPageRecallStore, pageRecallKey, recallPageKeys, rememberPageKeys, pageRecallTtlSec } from './web-pipe-page-recall';

// ── Measured constants (probe-breanne-7/8/9 output, chat 23c8de7c) ──────────
const CALLS_PER_LEG = 100;        // 91-115 observed; 100 = mid-range
const URLS_PER_CALL = 4;          // web_pipe MAX_SOURCES, targets=4 in the rows
const MEASURED_CALL_MS = 25_000;  // p50 web_pipe_timing totalMs
// Modeled revisit rate: ~2 fetches per distinct page over the leg (the audit's
// floor of 543 re-stored rows across ~400 url slots in ~300 calls is
// consistent with roughly every page being asked about twice). A PARAMETER of
// the replay, stated as such — not a measured prod share.
const PAGE_POOL = 150;            // distinct pages in the leg's universe

// Deterministic PRNG (mulberry32) — the revisit pattern must be reproducible
// run-to-run (the BEFORE-arithmetic test asserts exact ranges; a flaky
// benchmark is a broken benchmark).
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The leg's target sequence — SHARED by both legs (same seed ⇒ same trace). */
function legTargets(rand: () => number): string[][] {
  const seen = new Set<string>();
  const calls: string[][] = [];
  for (let i = 0; i < CALLS_PER_LEG; i++) {
    const urls: string[] = [];
    for (let j = 0; j < URLS_PER_CALL; j++) {
      // Mostly fresh pages early; revisit an already-seen page at the modeled rate.
      const fresh = `https://host-${(i * 3 + j) % PAGE_POOL}.example/page-${(i * 3 + j) % PAGE_POOL}`;
      const pool = [...seen];
      if (pool.length && rand() < 0.35) urls.push(pool[Math.floor(rand() * pool.length)]);
      else { urls.push(fresh); seen.add(fresh); }
    }
    calls.push(urls);
  }
  return calls;
}

/**
 * Replay ONE leg. BEFORE (recallArmed=false): today's behavior — every target
 * scrapes (a call with ≥1 target pays the measured latency). AFTER
 * (recallArmed=true): the seam answers for remembered urls; a call whose every
 * target is remembered pays nothing (the all-recalled instant return).
 */
async function replayLeg(recallArmed: boolean, rand: () => number): Promise<{ ms: number; scrapes: number; recalls: number; zeroScrapeCalls: number }> {
  const session = 'replay-leg';
  const store = createMemoryPageRecallStore();
  const calls = legTargets(rand);
  let ms = 0, scrapes = 0, recalls = 0, zeroScrapeCalls = 0;
  for (const urls of calls) {
    const keys = urls.map((u) => pageRecallKey(session, u));
    const recalled = recallArmed ? await recallPageKeys(keys) : keys.map(() => null);
    let callScrapes = 0;
    let callRecalls = 0;
    const fresh: string[] = [];
    urls.forEach((url, i) => {
      if (recallArmed && recalled[i]) { callRecalls++; return; }
      callScrapes++;
      fresh.push(url);
    });
    scrapes += callScrapes;
    recalls += callRecalls;
    if (callScrapes > 0) {
      ms += MEASURED_CALL_MS; // network-bound call: the measured p50
      if (recallArmed) await rememberPageKeys(fresh.map((u) => pageRecallKey(session, u)), pageRecallTtlSec({}));
    } else if (callRecalls > 0) {
      zeroScrapeCalls++; // the all-recalled instant return
    }
  }
  void store;
  return { ms, scrapes, recalls, zeroScrapeCalls };
}

describe('BEFORE/AFTER replay — the audited research leg, today\'s behavior vs the armed seam', () => {
  afterEach(() => registerPageRecallStore(null));

  it('BEFORE reproduces the audited arithmetic: ~every call scrapes → a 35-50 min serial leg', async () => {
    registerPageRecallStore(null);
    const before = await replayLeg(false, mulberry32(42));
    expect(before.recalls).toBe(0);
    expect(before.scrapes).toBe(CALLS_PER_LEG * URLS_PER_CALL); // write-side-only dedupe: EVERY target re-paid
    expect(Math.round(before.ms / 60000)).toBeGreaterThanOrEqual(35);
    expect(Math.round(before.ms / 60000)).toBeLessThanOrEqual(50);
  });

  it('AFTER: the armed seam serves revisited pages from the store — the saving is the revisit rate, stated as a modeled parameter', async () => {
    const store = createMemoryPageRecallStore();
    registerPageRecallStore(store);
    const before = await replayLeg(false, mulberry32(42));
    const after = await replayLeg(true, mulberry32(42));
    expect(after.recalls).toBeGreaterThan(0);
    expect(after.scrapes).toBeLessThan(before.scrapes);
    expect(after.zeroScrapeCalls).toBeGreaterThan(0);
    const savedMin = (before.ms - after.ms) / 60000;
    const savedPct = Math.round(100 * (before.ms - after.ms) / before.ms);
    // The modeled revisit rate (35%) sets the ceiling; assert a material,
    // non-saturated band so a regression in either direction is visible.
    expect(savedPct).toBeGreaterThanOrEqual(20);
    expect(savedPct).toBeLessThanOrEqual(45);
    // eslint-disable-next-line no-console
    console.log(`REPLAY RESULT (modeled revisit rate 35%, ${PAGE_POOL}-page pool) — calls=${CALLS_PER_LEG} serial @ measured p50 ${MEASURED_CALL_MS / 1000}s: ` +
      `BEFORE ${before.scrapes} scrapes = ${(before.ms / 60000).toFixed(1)} min → AFTER ${after.scrapes} scrapes = ${(after.ms / 60000).toFixed(1)} min; ` +
      `the seam served ${after.recalls} url-recall(s), ${after.zeroScrapeCalls} call(s) returned with ZERO scrapes; saved ${savedMin.toFixed(1)} min (${savedPct}% of the leg). ` +
      `Caveats: the revisit rate is a REPLAY PARAMETER, not a measured prod share (the audit's 543 re-stored rows are a floor — memory_store_deduped only emits on dup-carrying batches); ` +
      `this replay does not measure the deploy-interrupt restarts (addressed separately by the deploy-resume research pointer).`);
  });
});

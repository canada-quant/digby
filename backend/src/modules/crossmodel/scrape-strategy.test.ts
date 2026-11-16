/**
 * scrape-strategy — the curated site playbook + the persistent observed-refusal
 * memory (2026-11-15).
 *
 * WHY THIS FILE: web_pipe and scrape_as_markdown were burning calls on
 * deterministically-failing targets (the observed reuters.com BrightData policy
 * refusal; login-walled socials; reddit's datacenter blocks). These pins hold
 * the contract: the playbook GUIDANCE (never a bare refuse), the bot-friendlier
 * REWRITE (host-only, path/query verbatim), the SEED's TTL math, and the
 * persistence round-trip (fail-open on a store error).
 */
import {
  playbookFor, guidanceFor, rewriteForScraping, refusedUntilSync,
  notePolicyRefusal, bindInstanceStore, __bindStore, __clearScrapeStrategyCache,
  REFUSAL_TTL_MS,
} from './scrape-strategy';

// The logger drags env validation (DATABASE_URL) into jest — mock it like the
// other leaf suites (brightdata-direct.test.ts pattern).
jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), log: jest.fn() },
}));

describe('scrape-strategy — the curated playbook', () => {
  it('the login-walled socials carry browser_task guidance (NOT a paid-dataset recommendation)', () => {
    for (const host of ['https://x.com/elonmusk', 'https://twitter.com/elonmusk', 'https://instagram.com/nasa/', 'https://facebook.com/nasa', 'https://tiktok.com/@nasa']) {
      const g = guidanceFor(host);
      expect(g).toBeTruthy();
      expect(g).toContain('browser_task');
      // The chat tools must NOT steer the model onto the per-record-billed
      // BrightData scrapers/datasets — that is an operator spending decision.
      expect(g).not.toMatch(/dataset|scraper\/dataset/);
    }
  });

  it('reddit: read by Digby\'s OWN reader — NEVER hard-refused (PR #44 review: the refuse made the reader unreachable)', () => {
    // HISTORY: the old.reddit rewrite shipped first and was killed by
    // measurement (200/123-char shells for www AND old.reddit; plain datacenter
    // HTTP 403), so the host was briefly HARD-REFUSED at pre-flight. That
    // refuse then made the reddit reader (reddit-direct.ts, same PR) UNREACHABLE:
    // classifyUnfetchableTarget fires in tryDirectBrightData BEFORE
    // directScrapeMarkdown, so a refuse entry here is a kill switch for the
    // reader. The reader works AROUND the measurement (raw fetch + local
    // shreddit parse), so the correct contract is: guidance, never refuse.
    for (const u of ['https://www.reddit.com/r/MachineLearning/', 'https://reddit.com/r/news/']) {
      const play = playbookFor(u);
      expect(play?.refuse).toBeUndefined();
      expect(play?.guidance).toContain('own reddit reader');
    }
    // the browser path is still measured dead — the guidance keeps saying so
    const play = playbookFor('https://www.reddit.com/r/MachineLearning/');
    expect(play?.guidance).toContain('reCAPTCHA');
    // no silent old.reddit rewrite either (identity, pinned above and here)
    expect(rewriteForScraping('https://www.reddit.com/r/MachineLearning/'))
      .toBe('https://www.reddit.com/r/MachineLearning/');
  });

  it('the rewrite is the identity for hosts without a playbook entry', () => {
    expect(rewriteForScraping('https://example.com/a?b=c')).toBe('https://example.com/a?b=c');
    expect(rewriteForScraping('not a url')).toBe('not a url');
  });

  it('Google News guidance names the redirect-wrapper trap', () => {
    expect(guidanceFor('https://news.google.com/read/CBMiabc')).toContain('redirect wrapper');
  });

  it('playbookFor is null for unlisted hosts (never a blanket deny)', () => {
    expect(playbookFor('https://example.com')).toBeNull();
    expect(guidanceFor('https://arxiv.org/abs/1234.5678')).toBeNull();
  });
});

describe('scrape-strategy — the observed-refusal memory', () => {
  beforeEach(() => {
    __clearScrapeStrategyCache();
    __bindStore(null);
  });

  it('the reuters.com seed (observed 2026-11-15) is refused and ages out with the 7-day TTL', () => {
    const until = refusedUntilSync('https://www.reuters.com/technology/');
    expect(until).toBeTruthy();
    // seeded from a FIXED date — the until is that date + REFUSAL_TTL_MS
    expect(Date.parse(String(until))).toBe(Date.parse('2026-11-15T16:30:29Z') + REFUSAL_TTL_MS);
    // a host with no seed and no store row is NOT refused
    expect(refusedUntilSync('https://example.com')).toBeNull();
  });

  it('notePolicyRefusal records a host synchronously and persists it through the store', async () => {
    const puts: unknown[] = [];
    __bindStore({
      get: async () => ({}),
      put: async (_ns, _key, value) => { puts.push(value); return value; },
    });
    notePolicyRefusal('blocked.example');
    // sync mirror answers immediately (the pre-flight path cannot await)
    expect(refusedUntilSync('https://blocked.example/page')).toBeTruthy();
    // the persistence is fire-and-forget — give the microtask queue a tick
    await new Promise(r => setImmediate(r));
    expect(puts.length).toBeGreaterThanOrEqual(1);
    const saved = puts[0] as Record<string, number>;
    expect(saved['blocked.example']).toBeGreaterThan(Date.now());
  });

  it('a store read failure degrades to the static playbook (fail-open, never a throw)', async () => {
    __bindStore({
      get: async () => { throw new Error('store down'); },
      put: async () => { throw new Error('store down'); },
    });
    __clearScrapeStrategyCache();
    await expect(bindInstanceStore()).resolves.toBeUndefined();
    // seeds still answer; nothing threw
    expect(refusedUntilSync('https://www.reuters.com/x')).toBeTruthy();
  });
});

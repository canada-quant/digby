/**
 * web-pipe-page-recall.test.ts — the SESSION PAGE-RECALL seam (owner latency
 * audit 2026-11-13). Pure-leaf coverage: key identity, TTL/env knobs, the
 * fail-open contract, and the wiring (a registered store answers; no store =
 * null = pre-fix behavior).
 */
import {
  createMemoryPageRecallStore,
  registerPageRecallStore,
  pageRecallStoreIsShared,
  recallPageKeys,
  rememberPageKeys,
  pageRecallUrlIdentity,
  pageRecallKey,
  pageRecallTtlSec,
  pageRecallDisabled,
  PAGE_RECALL_TTL_MIN_DEFAULT,
} from './web-pipe-page-recall';

describe('pageRecallUrlIdentity — a #anchor never changes the served content', () => {
  it('drops the fragment, keeps host (lowercased) + path + query', () => {
    expect(pageRecallUrlIdentity('https://Example.COM/a/b?x=1#frag')).toBe('example.com/a/b?x=1');
    expect(pageRecallUrlIdentity('https://example.com/a/b#other')).toBe('example.com/a/b');
  });
  it('unparseable urls key on the raw string (never throws)', () => {
    expect(pageRecallUrlIdentity('not a url')).toBe('not a url');
  });
});

describe('pageRecallKey — bounded, session-scoped', () => {
  it('differs per session and per url identity, is stable for the same pair', () => {
    const a1 = pageRecallKey('sess-1', 'https://example.com/a');
    const a1b = pageRecallKey('sess-1', 'https://example.com/a');
    const b1 = pageRecallKey('sess-1', 'https://example.com/b');
    const a2 = pageRecallKey('sess-2', 'https://example.com/a');
    expect(a1).toBe(a1b);
    expect(a1).not.toBe(b1);
    expect(a1).not.toBe(a2);
    expect(a1).toMatch(/^webpipe:page:sess-1:[0-9a-f]{40}$/);
  });
  it('same page with a different fragment recalls as the SAME page', () => {
    expect(pageRecallKey('s', 'https://x.test/p#one')).toBe(pageRecallKey('s', 'https://x.test/p#two'));
  });
});

describe('env knobs (pure)', () => {
  it('default TTL is 45 min in seconds', () => {
    expect(PAGE_RECALL_TTL_MIN_DEFAULT).toBe(45);
    expect(pageRecallTtlSec({})).toBe(45 * 60);
  });
  it('WEB_PIPE_PAGE_RECALL_TTL_MIN overrides; junk and empty fall back to the default', () => {
    expect(pageRecallTtlSec({ WEB_PIPE_PAGE_RECALL_TTL_MIN: '10' })).toBe(600);
    expect(pageRecallTtlSec({ WEB_PIPE_PAGE_RECALL_TTL_MIN: '' })).toBe(45 * 60);
    expect(pageRecallTtlSec({ WEB_PIPE_PAGE_RECALL_TTL_MIN: 'banana' })).toBe(45 * 60);
  });
  it('negative or zero TTL turns the seam OFF (never a sub-minute TTL)', () => {
    expect(pageRecallTtlSec({ WEB_PIPE_PAGE_RECALL_TTL_MIN: '0' })).toBe(0);
    expect(pageRecallTtlSec({ WEB_PIPE_PAGE_RECALL_TTL_MIN: '-5' })).toBe(0);
    expect(pageRecallDisabled({ WEB_PIPE_PAGE_RECALL_TTL_MIN: '0' })).toBe(true);
    expect(pageRecallDisabled({ WEB_PIPE_PAGE_RECALL_TTL_MIN: '-5' })).toBe(true);
  });
  it('WEB_PIPE_PAGE_RECALL_DISABLED=1 is the kill switch, independent of TTL', () => {
    expect(pageRecallDisabled({ WEB_PIPE_PAGE_RECALL_DISABLED: '1' })).toBe(true);
    expect(pageRecallDisabled({ WEB_PIPE_PAGE_RECALL_DISABLED: '0' })).toBe(false);
    expect(pageRecallDisabled({})).toBe(false);
  });
});

describe('the seam: fail-open, wiring, TTL expiry', () => {
  afterEach(() => registerPageRecallStore(null));

  it('no registered store → nulls (web_pipe scrapes exactly as before the fix)', async () => {
    registerPageRecallStore(null);
    expect(pageRecallStoreIsShared()).toBe(false);
    await expect(recallPageKeys(['k1', 'k2'])).resolves.toEqual([null, null]);
    await expect(rememberPageKeys(['k1'], 60)).resolves.toBeUndefined();
  });

  it('a registered store answers in order; remember makes the key recallable', async () => {
    const store = createMemoryPageRecallStore();
    registerPageRecallStore(store);
    expect(pageRecallStoreIsShared()).toBe(true);
    await expect(recallPageKeys(['a', 'b'])).resolves.toEqual([null, null]);
    await rememberPageKeys(['a'], 60);
    await expect(recallPageKeys(['a', 'b'])).resolves.toEqual(['1', null]);
  });

  it('a THROWING store fails OPEN to "not recalled" — recall can never block a scrape', async () => {
    registerPageRecallStore({
      recallMany: async () => { throw new Error('redis down'); },
      remember: async () => { throw new Error('redis down'); },
    });
    await expect(recallPageKeys(['k'])).resolves.toEqual([null]);
    await expect(rememberPageKeys(['k'], 60)).resolves.toBeUndefined();
  });

  it('TTL expiry: a remembered key stops recalling once the window passes', async () => {
    let now = 1_000_000;
    const store = createMemoryPageRecallStore(() => now);
    registerPageRecallStore(store);
    await rememberPageKeys(['k'], 30); // 30 s
    now += 29_000;
    await expect(recallPageKeys(['k'])).resolves.toEqual(['1']);
    now += 2_000; // past the window
    await expect(recallPageKeys(['k'])).resolves.toEqual([null]);
  });

  it('empty key list is a no-op round-trip (no Redis call, no error)', async () => {
    registerPageRecallStore({
      recallMany: async (keys) => { throw new Error(`unexpected call for ${keys.length}`); },
      remember: async () => { throw new Error('unexpected call'); },
    });
    await expect(recallPageKeys([])).resolves.toEqual([]);
    await expect(rememberPageKeys([], 60)).resolves.toBeUndefined();
  });
});

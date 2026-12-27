/** Quick-lane web budget & research-loop soft cap — pure leaf. */
import {
  newWebToolCapState, quickWebToolCaps, webToolCapCheck, webToolCapRefusal, webToolCapRefundFailedStaticFetch,
  webToolClassOf, webToolsOfClass, isStaticScrapeBrowserFallbackCandidate, QUICK_BROWSER_FALLBACK_HINT,
  QUICK_WEB_CAP_FETCH, QUICK_WEB_CAP_SEARCH,
  RESEARCH_WEB_CAP_CHAT_TOTAL, RESEARCH_WEB_CAP_CODING_TOTAL,
  RESEARCH_WEB_UNPRODUCTIVE_STREAK_CHAT, RESEARCH_WEB_UNPRODUCTIVE_STREAK_CODING,
  defaultWebResearchCaps, newWebResearchCapState, isUnproductiveWebResult,
  webResearchCapCheck, webResearchCapRecordOutcome, webResearchWouldExceed, webResearchCapRefusal,
} from './web-tool-cap';

describe('web-tool-cap', () => {
  it('classes: searches (incl. the pipes) vs page reads (incl. browser_task); everything else is not budgeted', () => {
    expect(['search_engine', 'web_pipe', 'youtube_pipe'].map(webToolClassOf)).toEqual(['search', 'search', 'search']);
    expect(['scrape_as_markdown', 'scrape_as_html', 'scrape_batch', 'browser_task'].map(webToolClassOf)).toEqual(['fetch', 'fetch', 'fetch', 'fetch']);
    expect(webToolClassOf('search_memory')).toBeNull();
    expect(webToolClassOf('fetch_image')).toBeNull();
    expect(webToolsOfClass('search').sort()).toEqual(['search_engine', 'web_pipe', 'youtube_pipe']);
  });

  it('the Quick budget is one search + one page read', () => {
    expect([QUICK_WEB_CAP_SEARCH, QUICK_WEB_CAP_FETCH]).toEqual([1, 1]);
    expect(quickWebToolCaps('act')).toEqual({ search: 1, fetch: 1, mode: 'act' });
  });

  it('act: the first of each class runs, the next is refused (not counted as executed)', () => {
    const caps = quickWebToolCaps('act');
    const st = newWebToolCapState();
    expect(webToolCapCheck(caps, st, 'search_engine')).toEqual({ cls: 'search', over: false, refuse: false });
    expect(webToolCapCheck(caps, st, 'web_pipe')).toEqual({ cls: 'search', over: true, refuse: true });
    expect(webToolCapCheck(caps, st, 'scrape_as_markdown').refuse).toBe(false);
    expect(webToolCapCheck(caps, st, 'browser_task').refuse).toBe(true);
    expect(webToolCapCheck(caps, st, 'search_memory')).toEqual({ cls: null, over: false, refuse: false });
    expect(st).toEqual({ search: 1, fetch: 1, refused: 2, wouldRefuse: 0, refusedTools: ['web_pipe', 'browser_task'] });
  });

  it('shadow: nothing is refused, the would-be refusals are counted', () => {
    const caps = quickWebToolCaps('shadow');
    const st = newWebToolCapState();
    for (const t of ['search_engine', 'search_engine', 'search_engine', 'scrape_as_markdown']) expect(webToolCapCheck(caps, st, t).refuse).toBe(false);
    expect(st).toMatchObject({ search: 3, fetch: 1, refused: 0, wouldRefuse: 2 });
  });

  it('class-aware refusal offers remaining class and avoids dead-end button punts', () => {
    const caps = quickWebToolCaps('act');
    const st = newWebToolCapState();
    webToolCapCheck(caps, st, 'search_engine');
    webToolCapCheck(caps, st, 'search_engine');
    const withFetchLeft = webToolCapRefusal('search_engine', 'search', caps, st);
    expect(withFetchLeft).toContain('scrape_as_markdown');
    expect(withFetchLeft).not.toMatch(/one tap away/i);
    expect(withFetchLeft).toMatch(/escalate automatically/i);

    const exhausted = webToolCapRefusal('search_engine', 'search', caps);
    expect(exhausted.startsWith('Tool search_engine failed:')).toBe(true);
    expect(exhausted).toMatch(/answer NOW/);
    expect(exhausted).not.toMatch(/one tap away/i);
  });

  it('grants at most one browser_task refund on soft-404 / JS-shell static scrape', () => {
    const caps = quickWebToolCaps('act');
    const st = newWebToolCapState();
    webToolCapCheck(caps, st, 'scrape_as_markdown');
    const soft404 = 'Site | Page not found\n\n' + 'nav '.repeat(400);
    expect(isStaticScrapeBrowserFallbackCandidate(soft404)).toBe(true);
    expect(webToolCapRefundFailedStaticFetch(caps, st, 'scrape_as_markdown', soft404)).toBe(true);
    expect(webToolCapRefundFailedStaticFetch(caps, st, 'scrape_as_markdown', soft404)).toBe(false);
    expect(webToolCapCheck(caps, st, 'browser_task').refuse).toBe(false);
    expect(webToolCapCheck(caps, st, 'browser_task').refuse).toBe(true);
    expect(QUICK_BROWSER_FALLBACK_HINT).toMatch(/browser_task/);
  });

  it('research soft cap enforces total and consecutive unproductive streaks', () => {
    expect(defaultWebResearchCaps('chat')).toEqual({
      maxTotal: RESEARCH_WEB_CAP_CHAT_TOTAL,
      maxUnproductiveStreak: RESEARCH_WEB_UNPRODUCTIVE_STREAK_CHAT,
    });
    expect(defaultWebResearchCaps('coding')).toEqual({
      maxTotal: RESEARCH_WEB_CAP_CODING_TOTAL,
      maxUnproductiveStreak: RESEARCH_WEB_UNPRODUCTIVE_STREAK_CODING,
    });
    const caps = { maxTotal: 5, maxUnproductiveStreak: 2 };
    const st = newWebResearchCapState();
    expect(isUnproductiveWebResult('No search results found')).toBe(true);
    expect(isUnproductiveWebResult('Detailed verified article content')).toBe(false);
    webResearchCapCheck(caps, st, 'web_search');
    webResearchCapRecordOutcome(st, 'web_search', '');
    webResearchCapCheck(caps, st, 'web_fetch');
    webResearchCapRecordOutcome(st, 'web_fetch', '[TOOL ERROR] HTTP 403 Forbidden');
    expect(webResearchWouldExceed(caps, st, ['web_search'])).toBe(true);
    const blocked = webResearchCapCheck(caps, st, 'web_search');
    expect(blocked).toEqual({ cls: 'search', refuse: true, reason: 'unproductive_streak' });
    expect(webResearchCapRefusal('web_search', st, caps, 'unproductive_streak')).toMatch(/Stop searching/);
  });
});

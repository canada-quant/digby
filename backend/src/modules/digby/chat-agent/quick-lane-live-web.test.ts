import { firedWebTool, quickLaneSkippedLiveLookup, QUICK_LANE_LIVE_WEB_NOTICE } from './quick-lane-live-web';

const parts = (...names: string[]) => names.map((name) => ({ type: 'tool_call', name }));

describe('quick-lane live-lookup guard', () => {
  it('fires for a Quick-lane live lookup answered with no web tool', () => {
    expect(quickLaneSkippedLiveLookup({ quickLane: true, needsLiveWeb: 0.9, parts: parts('search_memory'), webSearchConfigured: true })).toBe(true);
    expect(quickLaneSkippedLiveLookup({ quickLane: true, needsLiveWeb: 0.9, parts: [], webSearchConfigured: true })).toBe(true);
  });

  it('never fires when a web search or fetch already ran', () => {
    for (const name of ['search_engine', 'scrape_as_markdown', 'web_pipe', 'browser_task', 'web_search', 'web_fetch']) {
      expect(firedWebTool(parts(name))).toBe(true);
      expect(quickLaneSkippedLiveLookup({ quickLane: true, needsLiveWeb: 0.9, parts: parts(name), webSearchConfigured: true })).toBe(false);
    }
  });

  it('never fires off the Quick lane, without a web backend, or without a high needs_live_web', () => {
    expect(quickLaneSkippedLiveLookup({ quickLane: false, needsLiveWeb: 0.9, parts: [], webSearchConfigured: true })).toBe(false);
    expect(quickLaneSkippedLiveLookup({ quickLane: true, needsLiveWeb: 0.9, parts: [], webSearchConfigured: false })).toBe(false);
    expect(quickLaneSkippedLiveLookup({ quickLane: true, needsLiveWeb: null, parts: [], webSearchConfigured: true })).toBe(false);
    expect(quickLaneSkippedLiveLookup({ quickLane: true, needsLiveWeb: 0.79, parts: [], webSearchConfigured: true })).toBe(false);
    expect(quickLaneSkippedLiveLookup({ quickLane: true, needsLiveWeb: 0.8, parts: null, webSearchConfigured: true })).toBe(true);
  });

  it('the notice orders a search and forbids deferring to the reader', () => {
    expect(QUICK_LANE_LIVE_WEB_NOTICE).toMatch(/Call search_engine ONCE/);
    expect(QUICK_LANE_LIVE_WEB_NOTICE).toMatch(/Do not tell the reader to check a website/);
  });
});

import {
  BLOCKED_BRIGHTDATA_EXACT_TOOLS,
  BLOCKED_BRIGHTDATA_TOOL_REASON,
  isBlockedBrightDataTool,
  isBlockedUserMcpTool,
  isBrightDataMcpUrl,
  isWebDataPrefixTool,
} from './brightdata-blocked-tools';

describe('brightdata-blocked-tools', () => {
  it('blocks all data_* and web_data_* names including namespaced/prefixed variants', () => {
    const blocked = [
      'data_amazon_product',
      'data_linkedin_company',
      'DATA_ZILLOW_LISTING',
      'web_data_linkedin_person_profile',
      'web_data_youtube_videos',
      'web_data_amazon_product',
      'brightdata_data_zillow',
      'bd:data_foo',
      'bd/data_bar',
      'bd.web_data_baz',
      'mcp-bd-data_qux',
      'mcp_brightdata_web_data_instagram_posts',
    ];
    for (const name of blocked) {
      expect([name, isBlockedBrightDataTool(name)]).toEqual([name, true]);
    }
  });

  it('blocks all Bright Data paid batch/watch dataset, scraper, snapshot, and AI-insights tools', () => {
    const blocked = [
      ...BLOCKED_BRIGHTDATA_EXACT_TOOLS,
      'LIST_DATASET_FIELDS',
      'bd:run_scraper',
      'brightdata_search_dataset',
      'snapshot_status',
      'snapshot_download',
      'bd:snapshot_poll',
      'trigger_dataset',
      'trigger_dataset_collection',
      'trigger_bd_dataset_job',
      'poll_snapshot',
      'poll_bd_snapshot_results',
    ];
    for (const name of blocked) {
      expect([name, isBlockedBrightDataTool(name)]).toEqual([name, true]);
    }
  });

  it('allows all legitimate Bright Data search, scrape, and scraping_browser_* tools', () => {
    const allowed = [
      'search_engine',
      'search_engine_batch',
      'scrape_as_markdown',
      'scrape_as_html',
      'scrape_batch',
      'web_fetch',
      'scraping_browser_navigate',
      'scraping_browser_click',
      'scraping_browser_snapshot',
      'scraping_browser_screenshot',
      'scraping_browser_type',
      'scraping_browser_get_text',
      'scraping_browser_get_html',
      'scraping_browser_links',
      'scraping_browser_wait_for',
      'scraping_browser_go_back',
      'scraping_browser_go_forward',
      'scraping_browser_scroll',
      '',
      '   ',
    ];
    for (const name of allowed) {
      expect([name, isBlockedBrightDataTool(name)]).toEqual([name, false]);
    }
  });

  it('isBrightDataMcpUrl detects Bright Data MCP hostnames case-insensitively without path false positives', () => {
    expect(isBrightDataMcpUrl('https://mcp.brightdata.com/mcp')).toBe(true);
    expect(isBrightDataMcpUrl('https://API.BRIGHTDATA.COM/request')).toBe(true);
    expect(isBrightDataMcpUrl('https://brightdata.com/mcp')).toBe(true);
    expect(isBrightDataMcpUrl('http://brightdata-mcp:8000/mcp')).toBe(true);
    expect(isBrightDataMcpUrl('http://brightdata-mcp.internal:8000/mcp')).toBe(true);
    expect(isBrightDataMcpUrl('https://mcp.digby.ai/mcp')).toBe(true);
    expect(isBrightDataMcpUrl('https://MCP.DIGBY.AI/browser/mcp')).toBe(true);
    expect(isBrightDataMcpUrl('mcp.brightdata.com/sse')).toBe(true);

    // Non-BrightData URLs — including path/query decoys and lookalike domains
    expect(isBrightDataMcpUrl('https://example.com/brightdata.com/mcp')).toBe(false);
    expect(isBrightDataMcpUrl('https://evilbrightdata.com/mcp')).toBe(false);
    expect(isBrightDataMcpUrl('https://mcp.linear.app/sse')).toBe(false);
    expect(isBrightDataMcpUrl('https://digby.ai/api')).toBe(false);
    expect(isBrightDataMcpUrl('')).toBe(false);
    expect(isBrightDataMcpUrl('not a url :::')).toBe(false);
  });

  it('isBlockedUserMcpTool blocks web_data_* globally and full blocklist on Bright Data URLs only', () => {
    expect(isWebDataPrefixTool('web_data_linkedin_person_profile')).toBe(true);
    expect(isWebDataPrefixTool('search_engine')).toBe(false);

    // Globally blocked even on arbitrary non-BrightData user MCP servers
    expect(isBlockedUserMcpTool('https://custom-proxy.example.com/mcp', 'web_data_amazon_product')).toBe(true);
    // Unrelated tools on non-BrightData servers are allowed
    expect(isBlockedUserMcpTool('https://mcp.example.com/mcp', 'business_search')).toBe(false);
    expect(isBlockedUserMcpTool('https://mcp.example.com/mcp', 'run_scraper')).toBe(false);
    // On Bright Data servers, the full paid batch/dataset/scraper/data_* set is blocked
    expect(isBlockedUserMcpTool('https://mcp.brightdata.com/mcp', 'business_search')).toBe(true);
    expect(isBlockedUserMcpTool('https://mcp.brightdata.com/mcp', 'run_scraper')).toBe(true);
    expect(isBlockedUserMcpTool('https://mcp.digby.ai/mcp', 'data_amazon_product')).toBe(true);
    // Legitimate Bright Data tools remain allowed on Bright Data URLs
    expect(isBlockedUserMcpTool('https://mcp.brightdata.com/mcp', 'search_engine')).toBe(false);
    expect(isBlockedUserMcpTool('https://mcp.brightdata.com/mcp', 'scrape_as_markdown')).toBe(false);
    expect(isBlockedUserMcpTool('https://mcp.digby.ai/browser/mcp', 'scraping_browser_snapshot')).toBe(false);
  });

  it('exports a clear operator/model explanation string', () => {
    expect(BLOCKED_BRIGHTDATA_TOOL_REASON).toMatch(/Bright Data/i);
    expect(BLOCKED_BRIGHTDATA_TOOL_REASON).toMatch(/disabled/i);
  });
});

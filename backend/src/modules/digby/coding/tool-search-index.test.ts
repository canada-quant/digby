jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../../../config/env', () => ({
  __esModule: true,
  env: { NODE_ENV: 'test', JWT_SECRET: 'x'.repeat(32), JWT_REFRESH_SECRET: 'y'.repeat(32) },
}));
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: { get: jest.fn(), set: jest.fn(), del: jest.fn() },
  redisSubscriber: { subscribe: jest.fn(), on: jest.fn() },
}));

import { ToolSearchIndex, extractMcpServerSlug } from './tool-search-index';
import { ToolGroupSession, CORE_TOOL_NAMES } from './tool-groups';

const SAMPLE_SCHEMAS = [
  {
    type: 'function' as const,
    function: {
      name: 'mcp_linear_triage',
      description: 'Create, assign, or prioritize engineering bug tickets in Linear sprint boards.',
      parameters: {
        type: 'object',
        properties: {
          teamKey: { type: 'string', description: 'Linear team identifier like ENG or OPS' },
          priorityLabel: { type: 'string', description: 'Urgent, High, Medium, or Low' },
        },
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'mcp_linear_cycles',
      description: 'List active sprint cycles and velocity metrics for a Linear team.',
      parameters: { type: 'object', properties: { teamKey: { type: 'string' } } },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'mcp_stripe_charge',
      description: 'Inspect customer billing receipts, subscription refunds, and payment intents.',
      parameters: {
        type: 'object',
        properties: {
          invoiceNumber: { type: 'string', description: 'Billing invoice identifier' },
          refundReason: { type: 'string', description: 'Reason for issuing a customer refund' },
        },
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'mcp_notion_pages',
      description: 'Search and read internal wiki handbook pages and onboarding runbooks.',
      parameters: { type: 'object', properties: { workspaceQuery: { type: 'string' } } },
    },
  },
];

describe('ToolSearchIndex — BM25F schema-aware tool search', () => {
  it('extracts MCP server slugs accurately', () => {
    expect(extractMcpServerSlug('mcp_linear_list_issues')).toBe('linear');
    expect(extractMcpServerSlug('mcp_stripe2_charge')).toBe('stripe2');
    expect(extractMcpServerSlug('gmail_search')).toBeUndefined();
  });

  it('finds tools by natural-language description & parameter names not in the function name', () => {
    const idx = new ToolSearchIndex(SAMPLE_SCHEMAS);
    const refundHits = idx.search('issue customer refund invoice');
    expect(refundHits[0]?.name).toBe('mcp_stripe_charge');
    expect(refundHits[0]?.matchedFields).toEqual(expect.arrayContaining(['description', 'params']));

    const wikiHits = idx.search('onboarding runbook wiki');
    expect(wikiHits[0]?.name).toBe('mcp_notion_pages');

    const filteredHits = idx.search('teamKey sprint', { serverSlug: 'linear' });
    expect(filteredHits.map((h) => h.name)).toEqual(expect.arrayContaining(['mcp_linear_triage', 'mcp_linear_cycles']));
    expect(filteredHits.every((h) => h.serverSlug === 'linear')).toBe(true);
  });
});

describe('ToolGroupSession — BM25 query search & per-server lazy MCP disclosure', () => {
  const NAMES = [
    ...CORE_TOOL_NAMES,
    ...SAMPLE_SCHEMAS.map((s) => s.function.name),
  ];

  it('loadQuery uses BM25 over descriptions & parameters to load only relevant deferred MCP tools', () => {
    const session = new ToolGroupSession(NAMES, undefined);
    session.setToolSchemas(SAMPLE_SCHEMAS);

    const res = session.loadQuery('customer subscription refund');
    expect(res.ok).toBe(true);
    expect(res.loaded).toEqual(['mcp_stripe_charge']);
    expect(session.isVisible('mcp_stripe_charge')).toBe(true);
    // Other MCP servers stay deferred!
    expect(session.isVisible('mcp_linear_triage')).toBe(false);
    expect(session.isVisible('mcp_notion_pages')).toBe(false);
  });

  it('supports per-server MCP loading via load("mcp:<slug>") and load("connector_mcp", { server })', () => {
    const session = new ToolGroupSession(NAMES, undefined);
    session.setToolSchemas(SAMPLE_SCHEMAS);
    expect(session.mcpServerSlugs()).toEqual(['linear', 'notion', 'stripe']);

    const r1 = session.load('mcp:linear');
    expect(r1.ok).toBe(true);
    expect(r1.loaded).toEqual(['mcp_linear_triage', 'mcp_linear_cycles']);
    expect(session.isVisible('mcp_linear_triage')).toBe(true);
    expect(session.isVisible('mcp_notion_pages')).toBe(false);
    expect(session.isVisible('mcp_stripe_charge')).toBe(false);

    const r2 = session.load('connector_mcp', { server: 'notion' });
    expect(r2.ok).toBe(true);
    expect(r2.loaded).toEqual(['mcp_notion_pages']);
    expect(session.isVisible('mcp_stripe_charge')).toBe(false);

    const missing = session.load('mcp:nonexistent');
    expect(missing.ok).toBe(false);
    expect(missing.reason).toBe('no_match');
  });

  it('ensureLoadedFor on an MCP tool auto-loads ONLY that server\'s siblings, not unrelated servers', () => {
    const session = new ToolGroupSession(NAMES, undefined);
    const auto = session.ensureLoadedFor('mcp_linear_triage');
    expect(auto).not.toBeNull();
    expect(auto!.ok).toBe(true);
    expect(auto!.loaded).toEqual(['mcp_linear_triage', 'mcp_linear_cycles']);
    expect(session.isVisible('mcp_notion_pages')).toBe(false);
    expect(session.isVisible('mcp_stripe_charge')).toBe(false);
  });
});

/**
 * MISHAP REPLAY PIN (backend layer) — ticket 5185f61f (2026-12-02,
 * gmail-search-fanout-throttle).
 *
 * Filed incident (Morning Ops multi-account briefing, chat 2bf8393c,
 * 2026-12-02 15:02Z): gmail_search had NO `label` parameter, so every search
 * fanned out across ALL connected Google accounts in one combined response —
 * a 3-account sweep (newer_than:2d, limit=300) fetched 492 messages in one
 * tool call (205,196 chars → clipped to 400, hiding two mailboxes entirely),
 * and paginating offset=300 for one account sent offset=300 to the two
 * SMALLER accounts, causing WALK FAILURES there.
 *
 * Fix under test (backend layer; the container pacing/compaction halves have
 * their own pin in google-mcp/src/tools/gmail.5185f61f.test.ts):
 *  - getGmailMessages takes an optional `label` (bare label / email /
 *    'Label (email)' composite, case-insensitive — the same fuzzy match as
 *    every other Google tool) and queries ONLY that account, reusing the
 *    fanOut machinery so the section-header shape is unchanged;
 *  - omitted label keeps the all-account fan-out (the d1aab160 sequential
 *    pacer) — a regression pin, not just a feature test;
 *  - an unknown label answers with the connected-account list and runs NO
 *    search (actionable error, never a silent empty result);
 *  - the gmail_search tool schema the model sees exposes the param.
 *
 * Boundaries mocked per the google-mcp.quota.d1aab160.pin.test.ts
 * convention: ./token-manager, axios, utils/logger, pdf-extract,
 * image-describe, mammoth. GOOGLE_MCP_API_KEY is set BEFORE the module
 * loads. The SSE transport mock mirrors the JSON-RPC id of each request so
 * call order and X-Google-Token headers are assertable.
 */

export {}; // keep this file a TS module (no top-level imports — env is set before require)

const mockGetAllValidTokens: jest.Mock = jest.fn(async () => []);
const mockHasGoogleConnected: jest.Mock = jest.fn(async () => false);
const mockPost: jest.Mock = jest.fn();
const mockExtractPdfText: jest.Mock = jest.fn(async () => '');
const mockMammothExtract: jest.Mock = jest.fn(async () => ({ value: '' }));
const mockDescribeImageWithVision: jest.Mock = jest.fn(async () => '');

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), log: jest.fn() },
}));

jest.mock('./token-manager', () => ({
  __esModule: true,
  getAllValidTokens: (...a: any[]) => mockGetAllValidTokens(...a),
  hasGoogleConnected: (...a: any[]) => mockHasGoogleConnected(...a),
}));

jest.mock('axios', () => ({ __esModule: true, default: { post: (...a: any[]) => mockPost(...a) } }));

jest.mock('../pdf-extract', () => ({
  __esModule: true,
  extractPdfText: (...a: any[]) => mockExtractPdfText(...a),
}));

jest.mock('../image-describe', () => ({
  __esModule: true,
  describeImageWithVision: (...a: any[]) => mockDescribeImageWithVision(...a),
}));

jest.mock('mammoth', () => ({
  __esModule: true,
  extractRawText: (...a: any[]) => mockMammothExtract(...a),
}));

process.env.GOOGLE_MCP_API_KEY = 'test-key';

const gm = require('./google-mcp') as typeof import('./google-mcp');
// integration-tool-schema is dependency-free by design (roles.ts and tests import
// it without the env-dependent wrapper chain) — import the real module.
const { INTEGRATION_TOOL_SCHEMA } = require('../../digby/coding/integration-tool-schema') as typeof import('../../digby/coding/integration-tool-schema');

/** The three-account shape of the filed incident (Zozo / CQL / Sunday Market). */
const ACCOUNTS = [
  { token: 'token-zozo', label: 'Zozo', email: 'paul@zozo.example' },
  { token: 'token-cql',  label: 'CQL',  email: 'paul@cql.example' },
  { token: 'token-sm',   label: 'Sunday Market', email: 'paul@sundaymarket.example' },
];

/** Build an SSE response whose JSON-RPC id mirrors the request body's id. */
function sseImplementation(buildResult: (callIndex: number) => any) {
  let call = 0;
  return async (_url: string, body: any) => {
    const payload = { jsonrpc: '2.0', id: body.id, result: buildResult(call++) };
    const handlers: Record<string, (...a: any[]) => void> = {};
    const stream = {
      on(event: string, cb: (...a: any[]) => void) {
        handlers[event] = cb;
        if (event === 'data') {
          setImmediate(() => {
            handlers['data']?.(Buffer.from(`data: ${JSON.stringify(payload)}\n`));
            handlers['end']?.();
          });
        }
        return stream;
      },
      destroy() {},
    };
    return { data: stream };
  };
}

const okResult = (text: string) => ({ content: [{ type: 'text', text }] });

beforeEach(() => {
  jest.clearAllMocks();
  mockGetAllValidTokens.mockResolvedValue(ACCOUNTS);
  mockHasGoogleConnected.mockResolvedValue(true);
  delete process.env.INTEGRATION_ERROR_SURFACE_DISABLED;
  delete process.env.GMAIL_QUOTA_RETRY_DISABLED;
});

describe('MISHAP REPLAY 5185f61f — gmail_search label scoping (the all-account fan-out clipped two mailboxes)', () => {
  it('a labeled search (email form) queries ONLY that account: one transport call, one section, other accounts absent', async () => {
    mockPost.mockImplementation(sseImplementation(() => okResult('1. **Zozo invoice**')));

    const out = await gm.getGmailMessages('user-1', 'newer_than:2d', 25, 0, 'paul@cql.example');

    expect(mockPost).toHaveBeenCalledTimes(1); // NOT three — CQL only, no fan-out
    expect(mockPost.mock.calls[0][2].headers['X-Google-Token']).toBe('token-cql');
    expect(mockPost.mock.calls[0][1].params.name).toBe('gmail_list_messages');
    expect(out).toContain('--- CQL (paul@cql.example) ---'); // the section-header shape is unchanged
    expect(out).toContain('Zozo invoice'); // the account's own rows
    expect(out).not.toContain('--- Zozo (paul@zozo.example) ---');
    expect(out).not.toContain('--- Sunday Market (paul@sundaymarket.example) ---');
  });

  it('the bare label and the "Label (email)" composite resolve the same single account (the drive_search fuzzy forms)', async () => {
    mockPost.mockImplementation(sseImplementation(() => okResult('rows')));

    await gm.getGmailMessages('user-1', 'q', undefined, undefined, 'sunday market'); // bare, wrong case
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(mockPost.mock.calls[0][2].headers['X-Google-Token']).toBe('token-sm');

    await gm.getGmailMessages('user-1', 'q', undefined, undefined, 'CQL (paul@cql.example)'); // composite
    expect(mockPost).toHaveBeenCalledTimes(2);
    expect(mockPost.mock.calls[1][2].headers['X-Google-Token']).toBe('token-cql');
  });

  it('an unknown label answers with the connected-account list and runs NO search (never a silent empty result)', async () => {
    mockPost.mockImplementation(sseImplementation(() => okResult('never fetched')));

    const out = await gm.getGmailMessages('user-1', 'q', undefined, undefined, 'nope');

    expect(mockPost).not.toHaveBeenCalled(); // no quota burned on a search nobody asked for
    expect(out).toContain('No connected Google account matches "nope"');
    expect(out).toContain('Zozo (paul@zozo.example)');
    expect(out).toContain('CQL (paul@cql.example)');
    expect(out).toContain('Sunday Market (paul@sundaymarket.example)');
  });

  it('an unlabeled search still fans out across EVERY connected account (regression — the default multi-account sweep)', async () => {
    mockPost.mockImplementation(sseImplementation((i) => okResult(`rows for account ${i}`)));

    const out = await gm.getGmailMessages('user-1', 'newer_than:2d', 25, 0);

    expect(mockPost).toHaveBeenCalledTimes(3);
    // Account order is asserted here (zozo→cql→sm); the sequential pacer
    // itself is pinned by the d1aab160 suite, not by this test.
    expect(mockPost.mock.calls[0][2].headers['X-Google-Token']).toBe('token-zozo');
    expect(mockPost.mock.calls[1][2].headers['X-Google-Token']).toBe('token-cql');
    expect(mockPost.mock.calls[2][2].headers['X-Google-Token']).toBe('token-sm');
    expect(out).toContain('--- Zozo (paul@zozo.example) ---');
    expect(out).toContain('--- CQL (paul@cql.example) ---');
    expect(out).toContain('--- Sunday Market (paul@sundaymarket.example) ---');
  });

  it('query/limit/offset reach the container tool unchanged on a labeled call', async () => {
    mockPost.mockImplementation(sseImplementation(() => okResult('r')));

    await gm.getGmailMessages('user-1', 'newer_than:2d', 40, 120, 'CQL');

    const args = mockPost.mock.calls[0][1].params.arguments;
    expect(args).toEqual({ query: 'newer_than:2d', maxResults: 40, offset: 120 });
  });
});

describe('gmail_search tool schema (the surface the model sees — shared by chat and coding)', () => {
  it('exposes the optional label param with the same fuzzy-match contract as drive_search / gmail_get_message', () => {
    const entry = (INTEGRATION_TOOL_SCHEMA as any[]).find(t => t?.function?.name === 'gmail_search');
    expect(entry).toBeTruthy();
    const props = entry.function.parameters.properties;
    expect(props.query).toEqual({ type: 'string' });
    expect(props.label).toEqual({ type: 'string', description: expect.stringContaining('case-insensitive') });
    // The label is OPTIONAL — omitted searches keep the all-account fan-out.
    expect(entry.function.parameters.required).toEqual(['query']);
    // And the tool description tells the model the scoping exists.
    expect(entry.function.description).toContain('pass `label` to scope');
  });
});

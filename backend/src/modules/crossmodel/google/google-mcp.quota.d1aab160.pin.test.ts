/**
 * MISHAP REPLAY PIN — ticket d1aab160 (2026-11-23, connector-quota-exhaustion).
 *
 * The filed incident (verbatim from the ticket's digbyEvidence): "The
 * gmail_search tool returned \"Quota exceeded for quota metric 'Total Query
 * Cost' / 'Units per minute per user' (gmail.googleapis.com)\" on every call
 * across three connected accounts, so a bulk invoice-reconciliation task
 * produced no data at all; the identical query succeeded minutes later with no
 * change on the user's side."
 *
 * Two defects, replayed here against the real seams:
 *  1. NO RETRY/BACKOFF — the quota rejection surfaced as terminal, so a
 *     multi-step mail task aborted instead of pacing itself.
 *  2. The failure read to the caller like "no results" — the chat could only
 *     report a data gap.
 *
 * The fix under test (backend layer; the google-mcp container has its own pin
 * in google-mcp/src/tools/gmail.quota.d1aab160.test.ts):
 *  - callMcpWithToken retries quota-classified rejections of gmail_* tools
 *    with exponential backoff + full jitter (provider retry-after hint
 *    honored), budget-bounded;
 *  - the multi-account fan-out runs SEQUENTIALLY (the per-account pacer);
 *  - exhausted retries surface a THROTTLED line naming the retries and the
 *    original quota text — never '' (the executor renders '' as "No Gmail
 *    messages matched", the failure-dressed-as-empty-result of defect 2);
 *  - a retry that SUCCEEDS appends a note so the model knows throttling
 *    happened and was survived;
 *  - GMAIL_QUOTA_RETRY_DISABLED=1 restores single-shot calls.
 *
 * Extended after the independent adversarial review (chat 8b152bb3, msg
 * 3263d020, "BLOCKING: 3 findings at 89906cf56d"), each pin named for its
 * finding: B1 envelope purity, B2 post-jitter clamp, B3 shared fan-out
 * budget, note-1 write-tool rule. The bounds invariants (single wait ≤8s,
 * total ≤20s) are asserted at the jitter CEILING (random → 0.9999), the edge
 * no pre-review test exercised.
 *
 * Boundaries mocked per the google-mcp.test.ts convention: ./token-manager
 * (its graph reaches config/database → config/env), axios, utils/logger.
 * GOOGLE_MCP_API_KEY is set BEFORE the module loads. The quota sleep seam
 * (__setGmailQuotaSleepForTest) captures the backoff waits without real
 * timers; Math.random is pinned so the full-jitter multiplier is exact.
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
  // dd360c7d: the quota-limited retry beat now routes through logExternal →
  // logger.log (object form) — the mock must carry log or the loop crashes.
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

// eslint-disable-next-line @typescript-eslint/no-var-requires
const gm = require('./google-mcp') as typeof import('./google-mcp');
// parseRetryAfterMs is a pure leaf — import the real module, not a mock.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { parseRetryAfterMs } = require('../integrations/integration-error') as typeof import('../integrations/integration-error');

// The filed incident: THREE connected accounts (the ticket's "across three
// connected accounts") all hitting the shared OAuth client's per-minute quota.
const ACCOUNTS = [
  { token: 'tok-personal', label: 'Personal', email: 'paul@gmail.com' },
  { token: 'tok-work',     label: 'Work',     email: 'paul@work.com' },
  { token: 'tok-alt',      label: 'Alt',      email: 'paul@alt.com' },
];

/** The EXACT quota text from the filed incident (digbyEvidence, verbatim). */
const FILED_QUOTA_TEXT =
  "Quota exceeded for quota metric 'Total Query Cost' / 'Units per minute per user' (gmail.googleapis.com)";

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
const errResult = (text: string) => ({ isError: true, content: [{ type: 'text', text }] });

/** The X-Google-Token header of the nth transport call. */
const tokenOfCall = (n: number) => mockPost.mock.calls[n][2].headers['X-Google-Token'];

/** Captured backoff waits (the sleep seam records every wait). */
let sleeps: number[] = [];

beforeEach(() => {
  jest.clearAllMocks();
  mockGetAllValidTokens.mockResolvedValue(ACCOUNTS);
  mockHasGoogleConnected.mockResolvedValue(true);
  delete process.env.INTEGRATION_ERROR_SURFACE_DISABLED;
  delete process.env.GMAIL_QUOTA_RETRY_DISABLED;
  sleeps = [];
  gm.__setGmailQuotaSleepForTest(async (ms: number) => { sleeps.push(ms); });
});

afterAll(() => {
  gm.__setGmailQuotaSleepForTest(null);
  delete process.env.INTEGRATION_ERROR_SURFACE_DISABLED;
  delete process.env.GMAIL_QUOTA_RETRY_DISABLED;
});

describe('parseRetryAfterMs — the provider hint parsed from surfaced text (pure)', () => {
  it('parses the prose shapes Google sends', () => {
    expect(parseRetryAfterMs('User-rate limit exceeded. Retry after 42 seconds')).toBe(42_000);
    expect(parseRetryAfterMs('retry-after: 30')).toBe(30_000);
    expect(parseRetryAfterMs('Retry in 1.5s')).toBe(1_500);
    expect(parseRetryAfterMs('please Retry-After 250ms')).toBe(250);
    expect(parseRetryAfterMs('Rate limited. Retry after 2 minutes')).toBe(120_000);
  });
  it('no hint in the text → null (never a guessed number)', () => {
    expect(parseRetryAfterMs(FILED_QUOTA_TEXT)).toBeNull();
    expect(parseRetryAfterMs('')).toBeNull();
    expect(parseRetryAfterMs('not found')).toBeNull();
  });
});

describe('computeGmailQuotaBackoffMs — exponential, capped, budget-clamped (pure)', () => {
  it('grows exponentially with the attempt: 1000 → 2500 → 6250 → cap 8000', () => {
    expect(gm.computeGmailQuotaBackoffMs(0, null, 20_000)).toBe(1_000);
    expect(gm.computeGmailQuotaBackoffMs(1, null, 20_000)).toBe(2_500);
    expect(gm.computeGmailQuotaBackoffMs(2, null, 20_000)).toBe(6_250);
    expect(gm.computeGmailQuotaBackoffMs(3, null, 20_000)).toBe(8_000); // the single-wait cap
  });
  it('a provider hint seeds the wait as a FLOOR the exponential backoff grows past, capped', () => {
    expect(gm.computeGmailQuotaBackoffMs(0, 3_000, 20_000)).toBe(3_000);
    expect(gm.computeGmailQuotaBackoffMs(1, 3_000, 20_000)).toBe(3_000);   // hint still above the exp base (2500)
    expect(gm.computeGmailQuotaBackoffMs(2, 3_000, 20_000)).toBe(6_250);  // exponential takes over (6250 > 3000)
    expect(gm.computeGmailQuotaBackoffMs(0, 60_000, 20_000)).toBe(8_000); // a minute-long hint is capped, not slept
    expect(gm.computeGmailQuotaBackoffMs(0, 500, 20_000)).toBe(1_000);    // a tiny hint does not shorten the base
  });
  it('0 when the remaining budget cannot fit the next wait — the stop signal', () => {
    expect(gm.computeGmailQuotaBackoffMs(0, null, 500)).toBe(500);
    expect(gm.computeGmailQuotaBackoffMs(0, null, 0)).toBe(0);
  });
});

describe('MISHAP REPLAY d1aab160 — every gmail_search in the burst quota-rejected across three accounts', () => {
  it('retries each account leg with exponential backoff + jitter, sequentially, and answers with the THROTTLED line — never "" or "no results"', async () => {
    // The filed envelope: EVERY gmail_list_messages call rejects with the
    // exact quota text. Nothing recovers within the in-call budget.
    mockPost.mockImplementation(sseImplementation(() => errResult(FILED_QUOTA_TEXT)));
    const randomSpy = jest.spyOn(Math, 'random').mockReturnValue(0.75); // jitter multiplier exactly 1.25

    const out = await gm.getGmailMessages('user-1', 'invoice');

    randomSpy.mockRestore();

    // Defect 1 (no retry): each account leg now makes 1 + 3 retries = 4 transport
    // attempts (12 total across three accounts) instead of a terminal first failure.
    expect(mockPost).toHaveBeenCalledTimes(12);

    // The per-account PACER: the fan-out is SEQUENTIAL — all 4 attempts of
    // account 1 (including its backoff waits) happen before account 2's first
    // transport call, and account 2's before account 3's. The pre-fix
    // Promise.allSettled fan-out fired all three accounts' first calls together.
    const tokens = mockPost.mock.calls.map((_c: any, i: number) => tokenOfCall(i));
    expect(tokens.slice(0, 4)).toEqual(['tok-personal', 'tok-personal', 'tok-personal', 'tok-personal']);
    expect(tokens.slice(4, 8)).toEqual(['tok-work', 'tok-work', 'tok-work', 'tok-work']);
    expect(tokens.slice(8, 12)).toEqual(['tok-alt', 'tok-alt', 'tok-alt', 'tok-alt']);

    // Exponential backoff WITH jitter: bases 1000 / 2500 / 6250 × the pinned
    // jitter multiplier 1.25 (full jitter band is [0.5×, 1.5×)).
    expect(sleeps.slice(0, 3)).toEqual([1_250, 3_125, 7_813]);

    // Defect 2 (indistinguishable from "no results"): the answer is the
    // distinguishable THROTTLED status — per account, naming the retries
    // spent, the original quota text, and the retry-in-a-minute action.
    expect(out).toContain('--- Personal (paul@gmail.com) ---');
    expect(out).toContain('--- Work (paul@work.com) ---');
    expect(out).toContain('--- Alt (paul@alt.com) ---');
    expect(out).toContain('THROTTLED');
    expect(out).toContain('3 automated retries');
    expect(out).toContain(FILED_QUOTA_TEXT);
    expect(out).toContain('rate-limited by Google');
    expect(out).toContain('try again in a minute');
    // NEVER the empty/gap shape the incident produced:
    expect(out).not.toBe('');
    expect(out).not.toContain('No Gmail messages matched');
  });

  it('a quota blip that heals: the retried call SUCCEEDS and the content carries the throttled-retry note', async () => {
    // Account order is sequential: call 0 (Personal) quota-rejects, call 1
    // (Personal retry) succeeds; Work and Alt succeed first try.
    mockPost.mockImplementation(sseImplementation((i) =>
      i === 0 ? errResult(FILED_QUOTA_TEXT) : okResult('1. **Invoice from Nebius** (March 2026)')));
    const randomSpy = jest.spyOn(Math, 'random').mockReturnValue(0.75);

    const out = await gm.getGmailMessages('user-1', 'invoice');

    randomSpy.mockRestore();
    expect(mockPost).toHaveBeenCalledTimes(4); // 1 retried leg + 2 clean legs
    expect(out).toContain('Invoice from Nebius');
    expect(out).toContain('[Note: Google quota-throttled this call; 1 automated retry over 1.3s succeeded (exponential backoff with jitter)');
    expect(out).toContain('no data was lost to throttling');
    // The note rides only on the account leg that was throttled.
    expect(out.match(/quota-throttled this call/g)?.length).toBe(1);
    // One wait, on the jitter band: base 1000 × [0.5, 1.5) → 1250 with the pinned 0.75.
    expect(sleeps).toEqual([1_250]);
  });

  it('a provider retry-after hint in the quota text seeds the first wait (clamped to the cap)', async () => {
    const hinted = `${FILED_QUOTA_TEXT} — Retry after 3 seconds`;
    // First leg (Personal) exhausts; only its FIRST wait matters here.
    mockPost.mockImplementation(sseImplementation(() => errResult(hinted)));
    const randomSpy = jest.spyOn(Math, 'random').mockReturnValue(0.75);

    const out = await gm.getGmailMessages('user-1', 'invoice');

    randomSpy.mockRestore();
    // Hint 3000ms floors both early waits (×1.25 jitter = 3750 each: attempt 0
    // exp base 1000 → floored to 3000; attempt 1 exp base 2500 → still floored);
    // attempt 2's exponential base (6250) grows past the hint.
    expect(sleeps[0]).toBe(3_750);
    expect(sleeps[1]).toBe(3_750);
    expect(sleeps[2]).toBe(7_813);
    // The exhausted line carries the provider hint too.
    expect(out).toContain('provider hint: retry after ~3s');
  });

  it('non-quota failures (Google 5xx) are NOT retried — a down provider is not a throttle', async () => {
    mockPost.mockImplementation(sseImplementation(() => errResult('Error: backend error (HTTP 503)')));
    const out = await gm.getGmailMessages('user-1', 'invoice');
    expect(mockPost).toHaveBeenCalledTimes(3); // one attempt per account, zero retries
    expect(sleeps).toEqual([]);
    expect(out).toContain('failed on Google\'s side'); // the surfaced 'down' line, unchanged semantics
  });

  it('the pacer is scoped to gmail reads: a calendar fan-out stays parallel and un-retried', async () => {
    mockPost.mockImplementation(sseImplementation(() => errResult(FILED_QUOTA_TEXT)));
    const out = await gm.getCalendarEvents('user-1');
    // Parallel fan-out, single attempt per account — calendar_list_messages is
    // not a gmail_* tool, so no quota retry (different quota principal).
    expect(mockPost).toHaveBeenCalledTimes(3);
    expect(sleeps).toEqual([]);
    expect(out).toContain('rate-limited by Google'); // still surfaced honestly
  });

  it('kill switch GMAIL_QUOTA_RETRY_DISABLED=1 restores the pre-fix single-shot behaviour', async () => {
    process.env.GMAIL_QUOTA_RETRY_DISABLED = '1';
    mockPost.mockImplementation(sseImplementation(() => errResult(FILED_QUOTA_TEXT)));
    const out = await gm.getGmailMessages('user-1', 'invoice');
    expect(mockPost).toHaveBeenCalledTimes(3); // single attempt per account
    expect(sleeps).toEqual([]);
    // The plain surfaced rate-limited line (no THROTTLED enrichment).
    expect(out).toContain('rate-limited by Google');
    expect(out).not.toContain('THROTTLED');
  });

  it('quota retry also covers a gmail tool whose quota error arrives as a NON-classified rejection (the surface kill switch is on)', async () => {
    // INTEGRATION_ERROR_SURFACE_DISABLED=1 → the isError leg rejects with a
    // plain Error carrying the provider text; the retry layer must still
    // recognize and pace it (the kill switch kills the SURFACE, not the retry).
    process.env.INTEGRATION_ERROR_SURFACE_DISABLED = '1';
    mockPost.mockImplementation(sseImplementation((i) =>
      i < 4 ? errResult(FILED_QUOTA_TEXT) : okResult('1. **Invoice from Nebius** (March 2026)')));
    const randomSpy = jest.spyOn(Math, 'random').mockReturnValue(0.75);

    const out = await gm.getGmailMessages('user-1', 'invoice');

    randomSpy.mockRestore();
    expect(mockPost).toHaveBeenCalledTimes(6); // 4 attempts on the throttled leg + 2 clean
    expect(sleeps.length).toBe(3);
    expect(out).toContain('Invoice from Nebius');
  });
});

describe('d1aab160 adversarial-review findings (msg 3263d020) — B1/B2/B3 + the write-tool rule', () => {
  // B1: the retry-success note must NEVER ride a base64 attachment envelope.
  it('B1: a quota-healed gmail_get_attachment keeps its JSON envelope PURE — no throttled-retry note appended', async () => {
    const ENVELOPE = JSON.stringify({
      filename: 'invoice.pdf', mimeType: 'application/pdf', size: 16,
      encoding: 'base64', base64: 'JVBERi0xLjQK', messageId: 'm1', attachmentId: 'att-1',
    });
    // Call 0 (Personal) quota-rejects — the filed invoice-PDF shape — and the
    // retry (call 1) returns the base64 envelope gmail_get_attachment serves.
    mockPost.mockImplementation(sseImplementation((i) =>
      i === 0 ? errResult(FILED_QUOTA_TEXT) : okResult(ENVELOPE)));
    const randomSpy = jest.spyOn(Math, 'random').mockReturnValue(0.75);

    const raw = await gm.fetchGmailAttachmentRaw('user-1', 'm1', 'att-1', 'invoice.pdf');

    randomSpy.mockRestore();
    expect(mockPost).toHaveBeenCalledTimes(2); // 1 quota retry healed the fetch
    expect(sleeps).toEqual([1_250]);
    // The KB-ingest / auto-ingest contract: the envelope still parses and is
    // recognized — text appended after the JSON (the pre-fix note) broke every
    // downstream JSON.parse and the agent got the raw base64 blob instead.
    expect(raw.ok).toBe(true);
    expect(raw.envelope).toBe(true);
    expect(() => JSON.parse(raw.result)).not.toThrow();
    expect(raw.result).not.toContain('[Note:');
    expect(raw.result).toBe(ENVELOPE);          // byte-identical, no note
  });

  // B2: the documented caps were enforced only PRE-jitter — a 1.5x jitter
  // broke both. These pins hold the jitter multiplier at its ceiling.
  it('B2: at the jitter ceiling (no hint) every wait clamps to ≤8s and the total stays ≤20s', async () => {
    mockGetAllValidTokens.mockResolvedValue([ACCOUNTS[0]]); // ONE leg: its waits are the whole array
    mockPost.mockImplementation(sseImplementation(() => errResult(FILED_QUOTA_TEXT)));
    const randomSpy = jest.spyOn(Math, 'random').mockReturnValue(0.9999); // multiplier ≈1.4999

    const out = await gm.getGmailMessages('user-1', 'invoice');

    randomSpy.mockRestore();
    // Bases 1000/2500/6250 jitter to ~1500/~3750/9374 — the 9374 MUST clamp to 8000
    // (the pre-fix code slept 9374: past the documented single-wait cap).
    expect(sleeps).toEqual([1_500, 3_750, 8_000]);
    expect(Math.max(...sleeps)).toBeLessThanOrEqual(8_000);
    expect(sleeps.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(20_000);
    expect(mockPost).toHaveBeenCalledTimes(4); // 1 + 3 retries, then THROTTLED
    expect(out).toContain('THROTTLED');
  });

  it('B2: a 42s Retry-After hint at the jitter ceiling clamps to 8s waits — never the pre-fix 12s/24s overshoot', async () => {
    mockGetAllValidTokens.mockResolvedValue([ACCOUNTS[0]]);
    const hinted = `${FILED_QUOTA_TEXT} — Retry after 42 seconds`;
    mockPost.mockImplementation(sseImplementation(() => errResult(hinted)));
    const randomSpy = jest.spyOn(Math, 'random').mockReturnValue(0.9999);

    const out = await gm.getGmailMessages('user-1', 'invoice');

    randomSpy.mockRestore();
    // The reviewer's exact probe: hint-floored base 8000, jitter 1.5x → 12000
    // UNclamped. Clamped: 8000. Two 8000ms waits, then a PARTIAL 4000ms wait —
    // exactly the 20s budget, never the pre-fix 12000+12000 = 24000ms overshoot.
    expect(sleeps).toEqual([8_000, 8_000, 4_000]);
    expect(Math.max(...sleeps)).toBeLessThanOrEqual(8_000);
    expect(sleeps.reduce((a, b) => a + b, 0)).toBe(20_000); // exactly the budget
    expect(mockPost).toHaveBeenCalledTimes(4); // 1 + 3 retries — the budget, not the retry cap, is what stops it
    expect(out).toContain('THROTTLED');
    expect(out).toContain('provider hint: retry after ~42s');
  });

  // B3: the 20s budget was PER LEG — a 3-account sweep could sleep 60s. The
  // fan-out now threads ONE deadline through every leg.
  it('B3: ONE shared 20s budget threads through the sequential fan-out — later legs inherit the remainder, never a fresh budget', async () => {
    // Virtual clock: the sleep seam advances Date.now() by the slept amount so
    // the deadline math sees the waits without real timers (the plain recorder
    // seam never consumes wall time, so the shared budget cannot bite there).
    let virtualNow = Date.now();
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => virtualNow);
    gm.__setGmailQuotaSleepForTest(async (ms: number) => { sleeps.push(ms); virtualNow += ms; });
    try {
      mockPost.mockImplementation(sseImplementation(() => errResult(FILED_QUOTA_TEXT)));
      const randomSpy = jest.spyOn(Math, 'random').mockReturnValue(0.75);

      const out = await gm.getGmailMessages('user-1', 'invoice');

      randomSpy.mockRestore();
      // Personal burns 12.2s of the SHARED budget; Work inherits ~7.8s (a
      // partial third wait fits); Alt inherits nothing (0 retries, 1 call) —
      // 4+4+1 transport calls, and the TOTAL backoff lands exactly at the
      // 20s budget (the pre-fix per-leg budget was 20s × N = 60s here).
      expect(mockPost).toHaveBeenCalledTimes(9);
      const total = sleeps.reduce((a, b) => a + b, 0);
      expect(total).toBeLessThanOrEqual(20_000);
      expect(total).toBeGreaterThan(12_000); // later legs really did inherit and retry
      expect(out).toContain('--- Personal (paul@gmail.com) ---');
      expect(out).toContain('--- Work (paul@work.com) ---');
      expect(out).toContain('--- Alt (paul@alt.com) ---');
      expect(out).toContain('THROTTLED');
    } finally {
      nowSpy.mockRestore();
      gm.__setGmailQuotaSleepForTest(async (ms: number) => { sleeps.push(ms); });
    }
  });

  // Review note 1: the container layer deliberately retries GETs only — the
  // backend layer now matches that rule.
  it('note 1: a WRITE tool (gmail_send_email) is never quota-retried — single-shot, matching the container\'s GET-only rule', async () => {
    mockPost.mockImplementation(sseImplementation(() => errResult(FILED_QUOTA_TEXT)));

    const out = await gm.sendGmailEmail('user-1', 'to@example.com', 's', 'b');

    expect(mockPost).toHaveBeenCalledTimes(1); // single-shot: a write is not idempotent
    expect(sleeps).toEqual([]);
    expect(out.success).toBe(false);           // the quota error surfaces honestly
    expect(out.error).toContain(FILED_QUOTA_TEXT);
  });
});

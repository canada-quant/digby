/**
 * MISHAP REPLAY PIN — ticket 4d4e4185-dc38-49ea-ac72-f507c241eeed
 * (tool-failure-streak family LEAD, filed 2026-12-04T17:22:32.786Z, session
 * ecaed941-c2e0-46ad-838d-daf4e6a74e38; dispatched to this family lane
 * 2026-12-06, dispatch 1 of 3).
 *
 * The filed incident: 3× gmail_manage_draft action=delete — three DIFFERENT
 * draftIds (r6454534240817210123, r952089265079337810,
 * r-8419878347992806939; a "Housekeeping cleanup before Wave-2 verif" run
 * walking a cleanup list, not a retry of one call) — each rejected with the
 * shared OAuth client's per-minute Gmail quota and each surfaced to the
 * model as the BARE provider line:
 *   "Google gmail_manage_draft failed: Quota exceeded for quota metric
 *    'Total Query Cost' and limit 'Units per minute per user' of service
 *    'gmail.googleapis.com' for consumer 'project_number:301655070976'."
 * No pacing signal at all, so the model's only move (fire the next delete
 * immediately) kept failing into the same drained per-minute window and
 * tripped the derail breaker.
 *
 * ADJUDICATION (251e9329 rule — diff the failure text against the code it
 * names): the d1aab160 quota layer (2026-11-23) already closes exactly this
 * "burst failure read to the caller like a dead end" shape for READS
 * (in-call retry with backoff, THROTTLED marker on exhaustion) and
 * DELIBERATELY never auto-retries writes (review note 1: a write is not
 * idempotent). The write path's catch surfaced the raw detail for every
 * write failure — quota included — so the write half of the d1aab160 pacing
 * contract was missing: PARTIALLY deterministic framework gap (surfacing)
 * + model behavior (no pacing). The fix under test is observe-only: NO
 * retry is added; a quota-classified write rejection now carries the
 * pacing contract as a suffix. The reporter session's receipts are not
 * readable from this lane (cross-account, get_run_receipts not_found), so
 * run recovery is not claimed for this member.
 *
 * What this pin locks, through the REAL seams (axios SSE stream →
 * callMcpWithTokenOnce non-strict reject → runGoogleWriteTool catch →
 * isQuotaRejection on the REAL classifier):
 *   · the EXACT filed failure line stays the PREFIX (the full provider
 *     quota text, verbatim from the ticket) — existing operator greps and
 *     the d1aab160 log fingerprints keep matching;
 *   · a quota-classified write rejection gains reason 'quota_throttled' +
 *     the pacing suffix (verbatim), and still fails in ONE call — the
 *     observe-only contract, no in-call retry storm against a refused
 *     quota (the mcp-search.throttle-injection idiom);
 *   · a NON-quota write failure stays byte-identical, no reason — the
 *     change is scoped to the quota class alone;
 *   · gmail_send_email quota rejections take the PACING branch, NOT
 *     timeout_unknown_outcome (a quota refusal means the request never
 *     executed — there is no duplicate risk to wait out); a timed-out send
 *     still takes the unknown-outcome branch (order preserved);
 *   · the REAL classifier reads the filed quota text as 'rate_limited' —
 *     the routing decision is executed, never transcribed.
 * Boundaries mocked per the google-attachments.test.ts convention:
 * ./token-manager, axios, utils/logger, ../pdf-extract, mammoth,
 * ../coding/view-image, config/database (scope row).
 * GOOGLE_MCP_API_KEY is set BEFORE the module loads.
 */

export {}; // keep this file a TS module (env is set before require)

const mockGetAllValidTokens: jest.Mock = jest.fn();
const mockHasGoogleConnected: jest.Mock = jest.fn();
const mockPost: jest.Mock = jest.fn();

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
jest.mock('../pdf-extract', () => ({ __esModule: true, extractPdfText: jest.fn() }));
jest.mock('mammoth', () => ({ __esModule: true, extractRawText: jest.fn() }));
jest.mock('../../digby/coding/view-image', () => ({ __esModule: true, detectImageMime: jest.fn() }));
const mockScopeRow: jest.Mock = jest.fn();
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: { googleOAuthToken: { findFirst: (...a: any[]) => mockScopeRow(...a) } },
}));

process.env.GOOGLE_MCP_API_KEY = 'test-key';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const gm = require('./google-mcp') as typeof import('./google-mcp');
// The classifier is a pure leaf of the REAL module — imported unmocked, like
// parseRetryAfterMs in the d1aab160 pin: the routing decision under test is
// the real one, not a transcribed constant.
const { classifyUpstreamErrorText } = require('../integrations/integration-error') as typeof import('../integrations/integration-error');

const G = 'https://www.googleapis.com/auth/';
const ALL = [
  `${G}gmail.readonly`, `${G}gmail.send`, `${G}calendar.events`, `${G}drive.readonly`,
  `${G}documents.readonly`, `${G}spreadsheets.readonly`, `${G}documents`, `${G}spreadsheets`,
  `${G}presentations`, `${G}drive.file`, `${G}gmail.compose`, `${G}gmail.modify`,
  `${G}gmail.insert`, `${G}gmail.messages.delete`, `${G}gmail.settings.basic`, `${G}gmail.settings.sharing`,
];

/** The EXACT quota text from the filed failure lines (ticket, verbatim). */
const FILED_QUOTA_TEXT =
  "Quota exceeded for quota metric 'Total Query Cost' and limit 'Units per minute per user' of service 'gmail.googleapis.com' for consumer 'project_number:301655070976'.";

/** The pacing suffix as google-mcp.ts authors it (verbatim, single source of drift). */
const PACING_SUFFIX =
  ' — per-minute Google quota, not a dead end: the request was refused before it executed and the window resets within about a minute. Writes are never auto-retried here (a blind re-send can duplicate the write), so wait ~1 minute before the next Google call, then re-issue this one — for multi-step writes, verify what already landed before re-issuing; re-calling immediately will keep failing.';

/** Build an SSE response whose JSON-RPC id mirrors the request body's id. */
function sseResult(result: any) {
  return async (_url: string, body: any) => {
    const payload = { jsonrpc: '2.0', id: body.id, result };
    const handlers: Record<string, (...a: any[]) => void> = {};
    const stream = {
      on(event: string, cb: (...a: any[]) => void) { handlers[event] = cb; if (event === 'data') setImmediate(() => { handlers['data']?.(Buffer.from(`data: ${JSON.stringify(payload)}\n`)); handlers['end']?.(); }); return stream; },
      destroy() {},
    };
    return { data: stream };
  };
}
const errText = (text: string) => ({ isError: true, content: [{ type: 'text', text }] });

beforeEach(() => {
  jest.clearAllMocks();
  mockHasGoogleConnected.mockResolvedValue(true);
  mockGetAllValidTokens.mockResolvedValue([{ token: 't1', label: 'Personal', email: 'p@x.com' }]);
  mockScopeRow.mockResolvedValue({ scopes: ALL });
});

describe('MISHAP REPLAY 4d4e4185 — 3× gmail_manage_draft delete quota-rejected, surfaced BARE', () => {
  it('replays the filed call: the exact filed failure line becomes the PREFIX of the pacing contract, reason quota_throttled, ONE call only', async () => {
    mockPost.mockImplementation(sseResult(errText(FILED_QUOTA_TEXT)));
    const r = await gm.runGoogleWriteTool('u', 'gmail_manage_draft', { action: 'delete', draftId: 'r6454534240817210123' });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('quota_throttled');
    // The filed line, byte-for-byte, as the prefix — then the pacing contract.
    expect(r.text).toBe(`Google gmail_manage_draft failed: ${FILED_QUOTA_TEXT}${PACING_SUFFIX}`);
    expect(r.text.startsWith(`Google gmail_manage_draft failed: ${FILED_QUOTA_TEXT}`)).toBe(true);
    // Observe-only: NO in-call retry was added — a refused quota is not
    // retried inside the write call (writes are never auto-retried).
    expect(mockPost).toHaveBeenCalledTimes(1);
  });

  it('the routing decision is REAL: the classifier reads the filed quota text as rate_limited (the d1aab160 gate, on this member\u2019s own bytes)', () => {
    expect(classifyUpstreamErrorText(FILED_QUOTA_TEXT)).toBe('rate_limited');
  });

  it('a NON-quota write failure stays byte-identical — bare line, no reason (the change is scoped to the quota class)', async () => {
    mockPost.mockImplementation(sseResult(errText('Error: Draft not found')));
    const r = await gm.runGoogleWriteTool('u', 'gmail_manage_draft', { action: 'delete', draftId: 'r-404' });
    expect(r.ok).toBe(false);
    expect(r.reason).toBeUndefined();
    expect(r.text).toBe('Google gmail_manage_draft failed: Error: Draft not found');
  });

  it('a quota rejection of gmail_send_email takes the PACING branch, not timeout_unknown_outcome — the quota refusal means the request never executed', async () => {
    mockPost.mockImplementation(sseResult(errText(FILED_QUOTA_TEXT)));
    const r = await gm.runGoogleWriteTool('u', 'gmail_send_email', { to: 'x@y.com', subject: 's', body: 'b' });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('quota_throttled');
    expect(r.text).toBe(`Google gmail_send_email failed: ${FILED_QUOTA_TEXT}${PACING_SUFFIX}`);
  });

  it('a TIMED-OUT send still takes the unknown-outcome branch (branch order preserved)', async () => {
    mockPost.mockImplementation(sseResult(errText('Google MCP gmail_send_email timed out')));
    const r = await gm.runGoogleWriteTool('u', 'gmail_send_email', { to: 'x@y.com', subject: 's', body: 'b' });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('timeout_unknown_outcome');
    expect(r.text).toContain('the outcome is UNKNOWN');
  });
});

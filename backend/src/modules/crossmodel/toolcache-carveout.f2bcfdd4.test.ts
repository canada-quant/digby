/**
 * Ticket f2bcfdd4 — BEHAVIOURAL pin for the ToolCache carve-out (the ticket's
 * core stale-text fix), added after an adversarial review of the first cut.
 *
 * WHY THIS FILE EXISTS. The first cut pinned the carve-out by grepping
 * tool-executor.ts for `const NEVER_CACHE_TOOL_NAMES = new Set([...'computer_task'`
 * and checking that the bypass line sits above the cache lookup. The review
 * proved that worthless: it mutated the carve-out to
 * `if (false && NEVER_CACHE_TOOL_NAMES.has(toolName))` — the ticket's
 * stale-text defect fully restored — and ALL 41 tests across the three
 * f2bcfdd4 suites still passed. A source-pin test asserts the shape of a fix,
 * never its behaviour, and the fix it was guarding was the one that mattered.
 *
 * WHAT THESE TESTS DO INSTEAD. They drive the REAL `getOrExecute` → the REAL
 * executor `computer_task` case, with only the sub-session runner mocked, and
 * count how many times the device session actually started:
 *
 *   - an OBSERVATION must re-run (2 dispatches → 2 sessions). Serving the
 *     first report again is the stale-text defect verbatim.
 *   - a REFUSAL may be served from cache (2 dispatches → 1 session): `steps: 0`
 *     means nothing was seen or touched, so re-probing changes no answer and
 *     the one-warning-per-run contract depends on it.
 *
 * So disabling the carve-out makes the first test FAIL (1 session, not 2) —
 * which is exactly the mutation the review used to prove the old test blind.
 */
jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockPrisma: any = {
  generatedFile: {
    create: jest.fn(),
    findFirst: jest.fn(),
    findMany: jest.fn(),
    update: jest.fn(),
    aggregate: jest.fn(),
  },
  projectDocument: { findFirst: jest.fn(), findMany: jest.fn() },
  projectChunk: { findMany: jest.fn() },
  chatFile: { findMany: jest.fn() },
};
jest.mock('../../config/database', () => ({ __esModule: true, default: mockPrisma }));

jest.mock('./upload.controller', () => ({
  __esModule: true,
  loadAttachment: jest.fn(async () => null),
}));

jest.mock('./mcp-search', () => ({
  callMcpTool: jest.fn(async () => null),
  webToolsDegraded: jest.fn(() => false),
}));
jest.mock('../digby/coding/web-pipe', () => ({ __esModule: true, runWebPipe: jest.fn() }));
jest.mock('../digby/coding/youtube-pipe', () => ({ __esModule: true, runYoutubePipe: jest.fn() }));
jest.mock('./browser-agent', () => ({
  __esModule: true,
  runBrowserAgentSession: jest.fn(),
}));

// The ONE mocked seam: the device session itself. Everything else under test
// (cache lookup, the carve-out, the refusal write-back) is the real code.
const mockRunComputer = jest.fn();
jest.mock('./computer-agent', () => ({
  __esModule: true,
  runComputerAgentSession: (...a: any[]) => mockRunComputer(...a),
}));

import { ToolCache } from './tool-executor';

const TASK = 'open the build log and read the last line';

/** A real OBSERVATION shape — what a session that saw the screen returns. */
function observation(nonce: string, text: string) {
  return {
    finalResponse: text,
    elapsed: 1,
    steps: 3,
    runNonce: nonce,
    harness: { refusedRepeats: 0, noChangeStrikes: 0, degenerateFrames: 0 },
    frameProvenance: { frames: 3, replays: 0 },
  };
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('f2bcfdd4 C1 — the cache carve-out, behaviourally', () => {
  it('an OBSERVATION is NEVER served twice from cache: two identical dispatches start TWO device sessions', async () => {
    mockRunComputer
      .mockResolvedValueOnce(observation('ct_aaaa1111', 'first screen'))
      .mockResolvedValueOnce(observation('ct_bbbb2222', 'second screen'));

    const cache = new ToolCache('u1');
    const first = await cache.getOrExecute('computer_task', { task: TASK });
    const second = await cache.getOrExecute('computer_task', { task: TASK });

    // THE ASSERTION THAT MATTERS: the device was driven twice. If the
    // carve-out is disabled this is 1 — the second call is served the first
    // run's report, which is the ticket's failure #2.
    expect(mockRunComputer).toHaveBeenCalledTimes(2);
    // And the caller sees the CURRENT run's text, not the earlier one.
    expect(second).toContain('second screen');
    expect(second).not.toContain('first screen');
    expect(first).toContain('first screen');
    // Each carries its own run nonce, so a caller can prove which run spoke.
    expect(first).toContain('ct_aaaa1111');
    expect(second).toContain('ct_bbbb2222');
  });

  it('identical args do not matter — the carve-out is keyed on the TOOL, not the text', async () => {
    mockRunComputer
      .mockResolvedValueOnce(observation('ct_cccc3333', 'screen one'))
      .mockResolvedValueOnce(observation('ct_dddd4444', 'screen two'));

    const cache = new ToolCache('u1');
    await cache.getOrExecute('computer_task', { task: TASK });
    await cache.getOrExecute('computer_task', { task: `${TASK} ` }); // trivially different

    expect(mockRunComputer).toHaveBeenCalledTimes(2);
  });

  it('a REFUSAL still dedupes inside one run: two identical dispatches start ONE session', async () => {
    // steps:0 + a banner, and no harness/frames segments — a real refusal.
    mockRunComputer.mockResolvedValue({
      finalResponse: 'No usable computer is paired.',
      elapsed: 0,
      steps: 0,
      capabilityNotice: 'No usable computer is paired.',
    });

    const cache = new ToolCache('u1');
    const first = await cache.getOrExecute('computer_task', { task: TASK });
    const second = await cache.getOrExecute('computer_task', { task: TASK });

    // The cost of caching a refusal is one saved probe; the log-signal
    // contracts (bf557d2c / c97f78b3) require an identical repeat inside one
    // run to re-warn NOTHING. Losing this would be a real regression.
    expect(mockRunComputer).toHaveBeenCalledTimes(1);
    expect(second).toBe(first);
    expect(first).toContain('UNAVAILABLE');
  });

  it('the refusal dedupe is per-args: a DIFFERENT task re-probes even when the first was a refusal', async () => {
    mockRunComputer.mockResolvedValue({
      finalResponse: 'No usable computer is paired.',
      elapsed: 0,
      steps: 0,
      capabilityNotice: 'No usable computer is paired.',
    });

    const cache = new ToolCache('u1');
    await cache.getOrExecute('computer_task', { task: TASK });
    await cache.getOrExecute('computer_task', { task: 'a different job entirely' });

    expect(mockRunComputer).toHaveBeenCalledTimes(2);
  });
});
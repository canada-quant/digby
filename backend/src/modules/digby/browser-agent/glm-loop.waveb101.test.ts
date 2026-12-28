export {};

/**
 * Wave B101: Browser-agent 150s model-turn timeout recovery & partial
 * observation preservation.
 *
 * Root cause observed in production AppErrorLog:
 *   `ToolExecutor: browser_task failed: timeout of 150000ms exceeded`
 * A single mid-task glmChat timeout threw uncaught out of runBrowserAgentSession,
 * discarding all accumulated browser observations and crashing ToolExecutor.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), log: jest.fn() },
}));
jest.mock('./glm-client', () => ({
  __esModule: true,
  glmChat: jest.fn(),
  stripThink: (s: string | null | undefined) => {
    const text = s || '';
    const m = text.match(/^\s*<think>([\s\S]*?)<\/think>\s*([\s\S]*)$/);
    if (m) return m[2].trim();
    if (/^\s*<think>/.test(text)) return '';
    return text;
  },
}));
jest.mock('./router', () => ({
  __esModule: true,
  selectBrowserDriver: jest.fn(),
  selectLocalFallbackDriver: jest.fn(),
}));

import logger from '../../../utils/logger';
import { glmChat } from './glm-client';
import { selectBrowserDriver } from './router';
import {
  buildBrowserTimeoutFallbackReport,
  isBrowserModelTimeoutError,
  runBrowserAgentSession,
} from './glm-loop';

const PAGE_CONTENT = 'Pricing page — Pro Plan $29/mo, Team Plan $99/mo.';

const mkLocalDriver = () => ({
  kind: 'local' as const,
  isAvailable: jest.fn(async () => true),
  execute: jest.fn(async (action: any) => ({
    ok: true,
    driver: 'local',
    action: action.name,
    url: action.url || 'https://example.com/pricing',
    content: PAGE_CONTENT,
  })),
  close: jest.fn(async () => {}),
});

const turn = (id: string, name: string, args: any) => ({
  content: '',
  tool_calls: [{ id, function: { name, arguments: JSON.stringify(args) } }],
});

const navigateTurn = turn('t1', 'navigate', { url: 'https://example.com/pricing' });
const readTurn = turn('t2', 'get_content', { format: 'text' });
const doneTurn = (message: string) => turn('t3', 'done', { message });

const timeoutErr = (msg = 'timeout of 150000ms exceeded', code = 'ECONNABORTED') =>
  Object.assign(new Error(msg), { code });

const localSelected = (driver: any) =>
  (selectBrowserDriver as jest.Mock).mockResolvedValue({
    driver,
    kind: 'local',
    reason: 'driving your paired Mac browser',
  });

const runSession = (overrides: Record<string, any> = {}) =>
  runBrowserAgentSession({
    userId: 'u1',
    message: 'Open example.com/pricing and report plan prices',
    maxSteps: 6,
    deadlineMs: 240_000,
    sendEvent: () => {},
    ...overrides,
  } as any);

beforeEach(() => {
  jest.clearAllMocks();
});

describe('isBrowserModelTimeoutError', () => {
  it('detects axios/fetch/HTTP timeout shapes and rejects non-timeout errors', () => {
    expect(isBrowserModelTimeoutError(timeoutErr())).toBe(true);
    expect(isBrowserModelTimeoutError(Object.assign(new Error('socket hangup'), { code: 'ETIMEDOUT' }))).toBe(true);
    expect(isBrowserModelTimeoutError(Object.assign(new Error('upstream'), { response: { status: 504 } }))).toBe(true);
    expect(isBrowserModelTimeoutError(new Error('Request timed out waiting for headers'))).toBe(true);
    expect(isBrowserModelTimeoutError('timeout of 60000ms exceeded')).toBe(true);

    expect(isBrowserModelTimeoutError(new Error('Request failed with status code 401'))).toBe(false);
    expect(isBrowserModelTimeoutError(Object.assign(new Error('rate limited'), { response: { status: 429 } }))).toBe(false);
    expect(isBrowserModelTimeoutError(new Error('Internal Server Error'))).toBe(false);
    expect(isBrowserModelTimeoutError(null)).toBe(false);
  });
});

describe('Wave B101 — browser-agent step timeout recovery & partial observation preservation', () => {
  it('retries a mid-run step timeout once with reasoningEffort="low" and finishes cleanly when recovery succeeds', async () => {
    const driver = mkLocalDriver();
    localSelected(driver);
    (glmChat as jest.Mock)
      .mockResolvedValueOnce(navigateTurn)
      .mockRejectedValueOnce(timeoutErr())
      .mockResolvedValueOnce(doneTurn('Pro Plan is $29/mo and Team Plan is $99/mo.'));

    const res = await runSession();

    expect(res.finished).toBe(true);
    expect(res.finalResponse).toContain('$29/mo');
    expect(res.stageTiming?.stopReason).toBe('done');
    expect((glmChat as jest.Mock)).toHaveBeenCalledTimes(3);
    expect((glmChat as jest.Mock).mock.calls[0][0].reasoningEffort).toBe('high');
    expect((glmChat as jest.Mock).mock.calls[1][0].reasoningEffort).toBe('high');
    expect((glmChat as jest.Mock).mock.calls[2][0].reasoningEffort).toBe('low');
    expect((glmChat as jest.Mock).mock.calls[2][0].timeout).toBeLessThanOrEqual(90_000);
    // Uses info (never adds an unregistered warn log-signal fingerprint)
    expect((logger.warn as jest.Mock)).not.toHaveBeenCalled();
  });

  it('when mid-run step AND its low-effort retry both time out after observations exist, breaks to low-effort wrap-up and preserves gathered facts', async () => {
    const driver = mkLocalDriver();
    localSelected(driver);
    (glmChat as jest.Mock)
      .mockResolvedValueOnce(navigateTurn)
      .mockResolvedValueOnce(readTurn)
      .mockRejectedValueOnce(timeoutErr())
      .mockRejectedValueOnce(timeoutErr('timeout of 90000ms exceeded'))
      .mockResolvedValueOnce({ content: 'Observed pricing: Pro Plan $29/mo, Team Plan $99/mo.' });

    const res = await runSession();

    expect(res.finalResponse).toContain('Pro Plan $29/mo');
    expect(res.stageTiming?.stopReason).toBe('deadline');
    expect(res.steps).toBe(2);
    expect(res.pageLoads).toHaveLength(1);
    expect(res.pageLoads?.[0].url).toBe('https://example.com/pricing');
    // Wrap-up call runs at low effort with bounded 45s timeout after a model timeout break
    const wrapCall = (glmChat as jest.Mock).mock.calls[4][0];
    expect(wrapCall.reasoningEffort).toBe('low');
    expect(wrapCall.timeout).toBe(45_000);
    expect((logger.warn as jest.Mock)).not.toHaveBeenCalled();
  });

  it('when mid-run step, retry, AND wrap-up all time out after observations exist, returns deterministic partial fallback report with recorded pageLoads instead of crashing', async () => {
    const driver = mkLocalDriver();
    localSelected(driver);
    (glmChat as jest.Mock)
      .mockResolvedValueOnce(navigateTurn)
      .mockRejectedValueOnce(timeoutErr())
      .mockRejectedValueOnce(timeoutErr('timeout of 90000ms exceeded'))
      .mockRejectedValueOnce(timeoutErr('timeout of 45000ms exceeded'));

    const res = await runSession();

    expect(res.finished).toBe(false);
    expect(res.stageTiming?.stopReason).toBe('deadline');
    expect(res.finalResponse).toContain('PARTIAL BROWSER RUN');
    expect(res.finalResponse).toContain('https://example.com/pricing');
    expect(res.finalResponse).toContain('model latency timeout, not evidence that the page is broken');
    expect(res.pageLoads).toHaveLength(1);
    expect((logger.warn as jest.Mock)).not.toHaveBeenCalled();
  });

  it('step 0 timeout with 0 accumulated observations fails fast with 1 model call (preserves ticket 0e7eae65 no-retry-storm & 3211a380 tripwire)', async () => {
    const driver = mkLocalDriver();
    localSelected(driver);
    (glmChat as jest.Mock)
      .mockRejectedValueOnce(timeoutErr('timeout of 150000ms exceeded'));

    await expect(runSession()).rejects.toThrow(/timeout of 150000ms exceeded/);
    expect((glmChat as jest.Mock)).toHaveBeenCalledTimes(1);
  });

  it('never swallows non-timeout provider errors (e.g. 401/500) on step or wrap-up', async () => {
    const driver = mkLocalDriver();
    localSelected(driver);
    (glmChat as jest.Mock)
      .mockResolvedValueOnce(navigateTurn)
      .mockRejectedValueOnce(new Error('Request failed with status code 500'));

    await expect(runSession()).rejects.toThrow(/status code 500/);
    expect((glmChat as jest.Mock)).toHaveBeenCalledTimes(2);
  });

  it('never spends more than one low-effort retry per session across multiple timed-out steps', async () => {
    const driver = mkLocalDriver();
    localSelected(driver);
    (glmChat as jest.Mock)
      .mockResolvedValueOnce(navigateTurn)
      // Step 1 times out → consumes the single low-effort retry and succeeds
      .mockRejectedValueOnce(timeoutErr())
      .mockResolvedValueOnce(readTurn)
      // Step 2 times out → retry already spent, goes directly to low-effort wrap-up
      .mockRejectedValueOnce(timeoutErr())
      .mockResolvedValueOnce({ content: 'Gathered from pricing page: Pro $29/mo.' });

    const res = await runSession();

    expect(res.finalResponse).toContain('Pro $29/mo');
    expect(res.stageTiming?.stopReason).toBe('deadline');
    expect((glmChat as jest.Mock)).toHaveBeenCalledTimes(5);
    expect((glmChat as jest.Mock).mock.calls[2][0].reasoningEffort).toBe('low');
    expect((glmChat as jest.Mock).mock.calls[4][0].reasoningEffort).toBe('low');
  });

  it('buildBrowserTimeoutFallbackReport formats empty and populated pageLoads cleanly', () => {
    const empty = buildBrowserTimeoutFallbackReport({ steps: 1, maxSteps: 6, pageLoads: [] });
    expect(empty).toContain('No page load was recorded by the harness.');
    const populated = buildBrowserTimeoutFallbackReport({
      steps: 2,
      maxSteps: 6,
      pageLoads: [{ at: '2026-12-14T10:00:00.000Z', url: 'https://example.com', ok: true }],
    });
    expect(populated).toContain('1. 2026-12-14T10:00:00.000Z — https://example.com — loaded');
  });

  it('Wave B111: steps down to reasoningEffort="low" after a degenerate strike and restores "high" once a clean turn recovers', async () => {
    const driver = mkLocalDriver();
    localSelected(driver);
    const degenerateText = 'Let me try clicking again. '.repeat(60);
    (glmChat as jest.Mock)
      .mockResolvedValueOnce(navigateTurn)
      // Step 1: degenerate turn content with a valid tool call → strike 1
      .mockResolvedValueOnce({ ...readTurn, content: degenerateText })
      // Step 2: recovery turn must run at reasoningEffort='low'; returns clean tool call → resets strike
      .mockResolvedValueOnce(turn('t2b', 'scroll', { direction: 'down' }))
      // Step 3: restored to reasoningEffort='high'
      .mockResolvedValueOnce(doneTurn('Pricing verified: Pro $29/mo.'));

    const res = await runSession();

    expect(res.finalResponse).toContain('Pro $29/mo');
    expect((glmChat as jest.Mock)).toHaveBeenCalledTimes(4);
    expect((glmChat as jest.Mock).mock.calls[0][0].reasoningEffort).toBe('high');
    expect((glmChat as jest.Mock).mock.calls[1][0].reasoningEffort).toBe('high');
    expect((glmChat as jest.Mock).mock.calls[2][0].reasoningEffort).toBe('low');
    expect((glmChat as jest.Mock).mock.calls[3][0].reasoningEffort).toBe('high');
  });

  it('Wave B111: runs post-loop wrap-up at reasoningEffort="low" when stopReason is degenerate', async () => {
    const driver = mkLocalDriver();
    localSelected(driver);
    const degenerateText = 'Let me try clicking again. '.repeat(60);
    (glmChat as jest.Mock)
      .mockResolvedValueOnce(navigateTurn)
      // Degenerate no-tool-call turn breaks into post-loop wrap-up with stopReason='degenerate'
      .mockResolvedValueOnce({ content: degenerateText, tool_calls: [] })
      .mockResolvedValueOnce({ content: 'Visited https://example.com/pricing; Pro tier is $29/mo.' });

    const res = await runSession();

    expect(res.finalResponse).toContain('Pro tier is $29/mo');
    expect((glmChat as jest.Mock)).toHaveBeenCalledTimes(3);
    expect((glmChat as jest.Mock).mock.calls[2][0].reasoningEffort).toBe('low');
  });
});

/**
 * Regression pin: when `browser_task` with `target: 'in_app'` falls back to
 * the server-side `hosted` Cloud Browser because the native Digby app sidebar
 * is not connected, the tool result discloses plainly that it did NOT load
 * inside the macOS app's blank native rightmost Safari sidebar pane.
 */
jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('./upload.controller', () => ({ __esModule: true, loadAttachment: jest.fn(async () => null) }));
jest.mock('./mcp-search', () => ({
  __esModule: true,
  callMcpTool: jest.fn(async () => null),
  webToolsDegraded: jest.fn(() => false),
}));
jest.mock('./coding/web-pipe', () => ({ __esModule: true, runWebPipe: jest.fn() }));
jest.mock('./coding/youtube-pipe', () => ({ __esModule: true, runYoutubePipe: jest.fn() }));

describe('formatBrowserTaskToolResult — hosted fallback disclosure', () => {
  const { formatBrowserTaskToolResult } = require('./tool-executor');

  it('adds a clear fallback disclosure when target=in_app falls back from native sidebar to hosted Cloud Browser', () => {
    const out = formatBrowserTaskToolResult({
      finalResponse: 'Loaded the login page.',
      elapsed: 1200,
      driverUsed: 'hosted',
      driverReason:
        'Using Digby\u2019s server-side Cloud Browser (native Digby app right-hand sidebar browser is not connected; opens in the chat Browser tab, not the native macOS right-hand sidebar pane).',
      steps: 2,
      finished: true,
    } as any);

    expect(out).toContain('[CLOUD BROWSER FALLBACK');
    expect(out).toContain('NOT in the macOS app\'s native rightmost Safari sidebar pane');
    expect(out).toContain('never tell the user this loaded inside their blank native right-hand sidebar pane');
  });

  it('leaves ordinary hosted results without native-sidebar fallback unchanged', () => {
    const out = formatBrowserTaskToolResult({
      finalResponse: 'findings here',
      elapsed: 500,
      driverUsed: 'hosted',
      steps: 2,
      finished: true,
    } as any);

    expect(out).toBe('[Browser agent result — driver: hosted, steps: 2]\nfindings here');
    expect(out).not.toContain('[CLOUD BROWSER FALLBACK');
  });
});

export {};

/**
 * Ticket a8eb224d — relayed takeover input must not look ignored.
 *
 * On prod every takeover is cross-box: the web box posts the input to a Redis
 * list and waits for the run's pump (inside runPendingTakeover) to answer. The
 * pump services one command at a time, so (a) a key / text must not cost a
 * second serial screenshot, and (b) the web box's wait must outlast the pump's
 * own worst case (input up to 20 s) instead of answering "Timed out" at 10 s.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockAction = jest.fn();
jest.mock('./session-browser-client', () => ({
  __esModule: true,
  BROWSER_SERVICE_ENABLED: () => true,
  sessionBrowserAvailable: jest.fn(async () => true),
  sessionBrowserClose: jest.fn(async () => {}),
  sessionBrowserAction: (...a: any[]) => mockAction(...a),
  sessionBrowserStreamConfig: jest.fn(() => null),
}));

jest.mock('./desktop-sidebar-relay', () => ({
  clearBrowserLiveActivityToken: jest.fn(),
  clientBrowserDisplayName: () => 'Mac',
  getBrowserLiveActivityToken: jest.fn(async () => null),
  isClientBrowserPlatformMobile: () => false,
}));

import {
  __setControlStoreForTests,
  memoryControlStore,
  getTakeoverResult,
  postTakeoverCommand,
  putBrowserRun,
  putTakeover,
  putTakeoverResult,
  takeTakeoverCommand,
  type BrowserRunRecord,
} from './run-control';
import { RELAY_INPUT_WAIT_MS, dispatchTakeoverInput, runPendingTakeover } from './takeover';

const RUN = 'br_a8eb224d';
const run = (over: Partial<BrowserRunRecord> = {}): BrowserRunRecord => ({
  runId: RUN,
  userId: 'u-a8eb224d',
  chatId: null,
  sessionKey: 'user:u-a8eb224d',
  tabId: 't1',
  driver: 'hosted',
  takeoverCapable: true,
  startedAt: Date.now(),
  ...over,
});

beforeEach(() => {
  mockAction.mockReset();
  __setControlStoreForTests(memoryControlStore());
});
afterAll(() => { __setControlStoreForTests(null); });

describe('relayed takeover input (a8eb224d)', () => {
  it('a key press is applied to the run\u2019s tab WITHOUT a second serial screenshot', async () => {
    await putBrowserRun(run());
    await putTakeover({ runId: RUN, userId: 'u-a8eb224d', state: 'requested', requestedAt: Date.now(), lastActivityAt: Date.now() });
    mockAction.mockResolvedValue({ ok: true, action: 'input', url: 'https://ca.pinterest.com/', tabs: [] });

    const pending = runPendingTakeover({
      runId: RUN,
      userId: 'u-a8eb224d',
      driver: { execute: jest.fn(async () => ({ ok: true, content: '', url: 'https://ca.pinterest.com/' })) } as any,
      driverKind: 'hosted',
      sessionKey: 'user:u-a8eb224d',
      sendEvent: jest.fn(),
      scrub: (s: string) => s,
      emitLiveFrame: jest.fn(async () => {}),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      pollMs: 5,
      now: () => Date.now(),
    });
    await postTakeoverCommand(RUN, { id: 'cmd-key', kind: 'input', input: { type: 'key', key: 'Enter' } });
    await new Promise((r) => setTimeout(r, 60));
    await putTakeover({ runId: RUN, userId: 'u-a8eb224d', state: 'handed_back', requestedAt: Date.now(), lastActivityAt: Date.now() });
    await pending;
    expect(mockAction).toHaveBeenCalledWith(
      'user:u-a8eb224d',
      { name: 'input', input: { type: 'key', key: 'Enter' }, tabId: 't1' },
      20_000,
    );
    expect(mockAction).not.toHaveBeenCalledWith('user:u-a8eb224d', expect.objectContaining({ name: 'screenshot' }), expect.anything());
  });

  it('a click\u2019s outcome is published BEFORE its (slow) frame', async () => {
    await putBrowserRun(run());
    await putTakeover({ runId: RUN, userId: 'u-a8eb224d', state: 'requested', requestedAt: Date.now(), lastActivityAt: Date.now() });
    let inputDoneAt = 0;
    let releaseFrame: () => void = () => {};
    mockAction.mockImplementation(async (_k: string, a: { name: string }) => {
      if (a.name === 'screenshot') {
        await new Promise<void>((r) => { releaseFrame = r; });
        return { ok: true, screenshotBase64: 'CCC', mime: 'image/jpeg' };
      }
      inputDoneAt = Date.now();
      return { ok: true, action: 'input', url: 'https://ca.pinterest.com/', tabs: [] };
    });
    const pending = runPendingTakeover({
      runId: RUN,
      userId: 'u-a8eb224d',
      driver: { execute: jest.fn(async () => ({ ok: true, content: '' })) } as any,
      driverKind: 'hosted',
      sessionKey: 'user:u-a8eb224d',
      sendEvent: jest.fn(),
      scrub: (s: string) => s,
      emitLiveFrame: jest.fn(async () => {}),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      pollMs: 5,
    });
    await postTakeoverCommand(RUN, { id: 'cmd-click', kind: 'input', input: { type: 'click', x: 40, y: 50 } });
    await new Promise((r) => setTimeout(r, 80));
    // The screenshot is still blocked, yet the caller already has its answer.
    const res = await getTakeoverResult(RUN, 'cmd-click');
    expect(res).toMatchObject({ ok: true, url: 'https://ca.pinterest.com/' });
    expect(mockAction.mock.calls.some((c) => c[1]?.name === 'screenshot')).toBe(true);
    releaseFrame();
    await putTakeover({ runId: RUN, userId: 'u-a8eb224d', state: 'handed_back', requestedAt: Date.now(), lastActivityAt: Date.now() });
    await pending;
  });

  it('the web box keeps waiting for an input result past the old 10 s', async () => {
    expect(RELAY_INPUT_WAIT_MS).toBeGreaterThan(10_000);
    jest.useFakeTimers();
    try {
      await putBrowserRun(run({ ownerInstanceId: 'proc-other-box' }));
      mockAction.mockResolvedValue({ ok: true, action: 'input', tabs: [] });
      let settled: string | null = null;
      const p = dispatchTakeoverInput(run({ ownerInstanceId: 'proc-other-box' }), { type: 'click', x: 5, y: 6 })
        .then((r) => { settled = r.ok ? 'ok' : `fail:${r.error}`; return r; });
      await jest.advanceTimersByTimeAsync(100);
      const cmd = await takeTakeoverCommand(RUN);
      expect(cmd).toMatchObject({ kind: 'input', input: { type: 'click', x: 5, y: 6 } });
      expect(mockAction).not.toHaveBeenCalled(); // remote: never applied locally
      await jest.advanceTimersByTimeAsync(11_000);
      // Under the old budget this had already answered "Timed out".
      expect(settled).toBeNull();
      await putTakeoverResult(RUN, cmd!.id, { ok: true, url: 'https://ca.pinterest.com/' });
      await jest.advanceTimersByTimeAsync(200);
      await p;
      expect(settled).toBe('ok');
    } finally {
      jest.useRealTimers();
    }
  });
});

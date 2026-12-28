/**
 * Ticket c8c54edb — takeover follows the RUN's tab in the shared hosted context.
 *
 * The hosted context key is the user's, so the sidebar, other chats and
 * parallel workers share one Chromium context. Once a run records the stable id
 * of its own tab, every takeover path must target THAT tab — user input,
 * navigation, fresh frames and the relayed (cross-box) commands — instead of
 * whichever page happens to be active (another run's or the user's).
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

import { __setControlStoreForTests, getBrowserRun, memoryControlStore, putBrowserRun, type BrowserRunRecord } from './run-control';
import { freshTakeoverFrame, dispatchTakeoverInput, dispatchTakeoverNav, takeoverFrame } from './takeover';

const run = (over: Partial<BrowserRunRecord> = {}): BrowserRunRecord => ({
  runId: 'br_c8c54edb',
  userId: 'u-c8c54edb',
  chatId: null,
  sessionKey: 'user:u-c8c54edb',
  tabId: 't5',
  driver: 'hosted',
  takeoverCapable: true,
  startedAt: Date.now(),
  ...over,
});

beforeEach(() => {
  mockAction.mockReset();
  __setControlStoreForTests(memoryControlStore());
});

afterAll(() => {
  __setControlStoreForTests(null);
});

describe('takeover targets the run\u2019s own hosted tab (c8c54edb)', () => {
  it('user input during a takeover is applied to the run\u2019s tab', async () => {
    mockAction.mockResolvedValue({ ok: true, action: 'input', url: 'https://e-tar.lt/', tabs: [] });
    const res = await dispatchTakeoverInput(run(), { type: 'click', x: 10, y: 20 });
    expect(res.ok).toBe(true);
    expect(mockAction).toHaveBeenCalledWith(
      'user:u-c8c54edb',
      { name: 'input', input: { type: 'click', x: 10, y: 20 }, tabId: 't5' },
      15_000,
    );
  });

  it('goto / back / reload / viewport during a takeover land in the run\u2019s tab', async () => {
    mockAction.mockResolvedValue({ ok: true, action: 'navigate', url: 'https://e-tar.lt/', tabs: [] });
    await dispatchTakeoverNav(run(), { action: 'goto', url: 'https://e-tar.lt/' });
    expect(mockAction).toHaveBeenLastCalledWith('user:u-c8c54edb', { name: 'navigate', url: 'https://e-tar.lt/', tabId: 't5' }, 30_000);
    await dispatchTakeoverNav(run(), { action: 'back' });
    expect(mockAction).toHaveBeenLastCalledWith('user:u-c8c54edb', { name: 'back', tabId: 't5' }, 30_000);
    await dispatchTakeoverNav(run(), { action: 'viewport', width: 390, height: 780 });
    expect(mockAction).toHaveBeenLastCalledWith('user:u-c8c54edb', { name: 'viewport', width: 390, height: 780, tabId: 't5' }, 30_000);
  });

  it('a tab the USER picked by index keeps that explicit index (their own switch/close in the tab bar)', async () => {
    mockAction.mockResolvedValue({ ok: true, action: 'switch_tab', tabs: [] });
    await dispatchTakeoverNav(run(), { action: 'switch_tab', tabIndex: 0 });
    expect(mockAction).toHaveBeenLastCalledWith('user:u-c8c54edb', { name: 'switch_tab', tabIndex: 0 }, 30_000);
    await dispatchTakeoverNav(run(), { action: 'close_tab', tabIndex: 2 });
    expect(mockAction).toHaveBeenLastCalledWith('user:u-c8c54edb', { name: 'close_tab', tabIndex: 2 }, 30_000);
  });

  it('a fresh takeover frame is a screenshot of the run\u2019s tab', async () => {
    mockAction.mockResolvedValue({ ok: true, action: 'screenshot', url: 'https://e-tar.lt/', screenshotBase64: 'AAA', mime: 'image/jpeg' });
    const frame = await takeoverFrame(run());
    expect(frame?.url).toBe('https://e-tar.lt/');
    expect(mockAction).toHaveBeenCalledWith(
      'user:u-c8c54edb',
      { name: 'screenshot', imageFormat: 'jpeg', quality: 72, tabId: 't5' },
      15_000,
    );
  });

  it('a run with no tab id yet (legacy service / claim pending) keeps the exact legacy payloads', async () => {
    mockAction.mockResolvedValue({ ok: true, action: 'input', tabs: [] });
    await dispatchTakeoverInput(run({ tabId: null }), { type: 'key', key: 'Enter' });
    expect(mockAction).toHaveBeenLastCalledWith(
      'user:u-c8c54edb',
      { name: 'input', input: { type: 'key', key: 'Enter' } },
      15_000,
    );
    expect(mockAction.mock.calls[0][1]).not.toHaveProperty('tabId');
  });

  it('review F-3: a tab the USER switches to during a takeover becomes the run’s tab — the next frame follows it', async () => {
    await putBrowserRun(run());
    mockAction.mockResolvedValue({
      ok: true,
      action: 'switch_tab',
      tabId: 't9',
      tabs: [{ id: 't9', index: 0, active: true }, { id: 't5', index: 1 }],
    });
    await dispatchTakeoverNav(run(), { action: 'switch_tab', tabIndex: 0 });
    expect((await getBrowserRun('br_c8c54edb'))?.tabId).toBe('t9');

    mockAction.mockResolvedValue({ ok: true, action: 'screenshot', url: 'https://e-tar.lt/', screenshotBase64: 'AAA', mime: 'image/jpeg' });
    // The frame is taken through the path the controller uses, from a run
    // snapshot that still names the OLD tab.
    await freshTakeoverFrame(run({ tabId: 't5' }));
    expect(mockAction).toHaveBeenLastCalledWith('user:u-c8c54edb', expect.objectContaining({ name: 'screenshot', tabId: 't9' }), 15_000);
  });

  it('review F-3: when the user CLOSES the run’s tab, the run record stops naming it', async () => {
    await putBrowserRun(run());
    mockAction.mockResolvedValue({ ok: true, action: 'close_tab', tabs: [{ id: 't9', index: 0 }] });
    await dispatchTakeoverNav(run(), { action: 'close_tab', tabIndex: 1 });
    expect((await getBrowserRun('br_c8c54edb'))?.tabId ?? null).toBeNull();
  });

  it('review F-3: closing a DIFFERENT tab leaves the run’s tab untouched', async () => {
    await putBrowserRun(run());
    mockAction.mockResolvedValue({ ok: true, action: 'close_tab', tabs: [{ id: 't5', index: 0 }] });
    await dispatchTakeoverNav(run(), { action: 'close_tab', tabIndex: 0 });
    expect((await getBrowserRun('br_c8c54edb'))?.tabId).toBe('t5');
  });
});

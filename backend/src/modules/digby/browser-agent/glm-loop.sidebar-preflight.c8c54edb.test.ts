/**
 * Ticket c8c54edb — sidebar PRE-FLIGHT. A connected-but-hung sidebar web view
 * (presence alive, WebContent process hung) used to be discovered only after
 * two wasted 25-35s dispatch timeouts (bb89fe35), i.e. two model steps burned
 * before the run said anything. Before the FIRST action of a desktop run the
 * loop now asks the web view to prove it is alive (the Swift `ping`):
 *
 *  - a ping that answers, or answers 'Unsupported' (an app too old for the
 *    health actions), or fails FAST (a client that just went offline) is not a
 *    hang — the run proceeds exactly as before;
 *  - a ping that sits out its deadline is a hung web view: ONE restart
 *    (14e25b25) — a fresh view that answers carries on; otherwise the run
 *    continues in the hosted cloud browser when that is up, or stops EARLY
 *    with the fault-naming message — in both cases with ZERO wasted steps
 *    (driver.execute is never called on the hung sidebar).
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('./glm-client', () => ({
  __esModule: true,
  glmChat: jest.fn(),
  stripThink: (s: string | null | undefined) => s || '',
}));
jest.mock('./router', () => ({
  __esModule: true,
  selectBrowserDriver: jest.fn(),
  selectLocalFallbackDriver: jest.fn(),
  freshLocalBrowserStatus: jest.fn(async (_id: string, fb: string) => fb),
}));
jest.mock('./session-browser-client', () => ({
  __esModule: true,
  BROWSER_SERVICE_ENABLED: () => mockHosted.enabled,
  sessionBrowserAvailable: () => Promise.resolve(mockHosted.available),
  sessionBrowserAction: (k: string, a: any) => mockHosted.action(k, a),
  sessionBrowserClose: jest.fn(async () => {}),
  sessionBrowserStreamConfig: jest.fn(() => null),
}));

jest.mock('./session-relay', () => ({
  __esModule: true,
  hydrateSharedProfileState: jest.fn(async () => false),
  saveSharedProfileState: jest.fn(async () => {}),
}));

import { glmChat } from './glm-client';
import { selectBrowserDriver } from './router';
import { __setSidebarPreflightHangMsForTests, runBrowserAgentSession } from './glm-loop';
import { toolTurn, capture } from './agt4.testkit';
import { __setDesktopSidebarStoreForTests } from './desktop-sidebar-relay';
import { __setControlStoreForTests, memoryControlStore } from './run-control';

const mockHosted: { enabled: boolean; available: boolean; action: (k: string, a: any) => Promise<any> } = {
  enabled: false,
  available: false,
  action: async (_k: string, a: any) => ({ ok: true, action: a.name, url: 'https://example.com/', content: 'A page.' }),
};

const PING_HUNG_ERROR =
  'Sidebar web view unresponsive (JS round-trip timed out after 5s). Restart it with the restart action, ' +
  'or fully quit and reopen Digby.app.';

function mkSidebarDriver(opts: { pingOk?: boolean; pingError?: string; restartOk?: boolean; noHealthActions?: boolean }) {
  const execCalls: any[] = [];
  const driver: any = {
    kind: 'desktop',
    isAvailable: jest.fn(async () => true),
    execute: jest.fn(async (a: any) => {
      execCalls.push(a.name);
      return { ok: true, driver: 'desktop', action: a.name, url: 'https://example.com/', content: 'A page.' };
    }),
    close: jest.fn(async () => {}),
  };
  if (!opts.noHealthActions) {
    driver.ping = jest.fn(async () =>
      opts.pingOk === false
        ? { ok: false, driver: 'desktop', action: 'ping', error: opts.pingError || PING_HUNG_ERROR }
        : { ok: true, driver: 'desktop', action: 'ping', health: { jsAlive: true, isLoading: false, estimatedProgress: 1 } },
    );
    driver.restart = jest.fn(async () =>
      opts.restartOk === false
        ? { ok: false, driver: 'desktop', action: 'restart', error: 'restart failed' }
        : { ok: true, driver: 'desktop', action: 'restart', restarted: true, url: 'https://example.com/' },
    );
  }
  return { driver, execCalls };
}

function script(turns: any[]) {
  (glmChat as jest.Mock).mockImplementation(async () => turns.shift() ?? { content: 'wrapped up' });
}

async function runWith(driver: any, turns: any[]) {
  (selectBrowserDriver as jest.Mock).mockResolvedValue({
    driver,
    kind: 'desktop',
    reason: 'Using your native Digby macOS sidebar browser for this task.',
    localStatus: 'connected (Digby macOS native sidebar browser)',
  });
  script(turns);
  const cap = capture();
  const r = await runBrowserAgentSession({
    userId: 'u-c8c54edb',
    chatId: null,
    message: 'read the page',
    maxSteps: 6,
    sessionKey: 'user:u-c8c54edb',
    sendEvent: cap.sendEvent,
  });
  return { r, cap };
}

const DONE_TURNS = () => [
  toolTurn('c1', 'navigate', { url: 'https://example.com/' }),
  toolTurn('c2', 'get_content', { format: 'text' }),
  toolTurn('c3', 'done', { message: 'I read the page.' }),
];

beforeEach(() => {
  jest.clearAllMocks();
  (glmChat as jest.Mock).mockReset();
  __setDesktopSidebarStoreForTests(memoryControlStore());
  __setControlStoreForTests(memoryControlStore()); // the run record (takeover) store
  mockHosted.enabled = false;
  mockHosted.available = false;
  __setSidebarPreflightHangMsForTests(0); // every failed non-Unsupported ping is a hang
});

afterAll(() => {
  __setSidebarPreflightHangMsForTests(null);
  __setDesktopSidebarStoreForTests(null);
  __setControlStoreForTests(null);
});

describe('sidebar pre-flight health check before the first action (c8c54edb)', () => {
  it('a ping that answers: the run proceeds on the sidebar, no restart, no re-route', async () => {
    const { driver, execCalls } = mkSidebarDriver({ pingOk: true });
    const { r, cap } = await runWith(driver, DONE_TURNS());

    expect(driver.ping).toHaveBeenCalledTimes(1);
    expect(driver.restart).not.toHaveBeenCalled();
    expect(execCalls).toEqual(['navigate', 'get_content']);
    expect(r.stageTiming?.stopReason).not.toBe('sidebar_unresponsive');
    expect(r.finalResponse || '').not.toMatch(/TASK STOPPED EARLY/);
    expect(cap.events.some((e: any) => e.t === 'progress' && /not responding/.test(e.d.message))).toBe(false);
  });

  it('an old app answering "Unsupported sidebar browser action" is NOT a hang — the run proceeds untouched', async () => {
    const { driver, execCalls } = mkSidebarDriver({ pingOk: false, pingError: 'Unsupported sidebar browser action: ping' });
    await runWith(driver, DONE_TURNS());

    expect(driver.restart).not.toHaveBeenCalled();
    expect(execCalls).toEqual(['navigate', 'get_content']);
  });

  it('a ping that fails FAST (the client just dropped) is not a hang — the in-loop handling owns it', async () => {
    __setSidebarPreflightHangMsForTests(null); // real 3s threshold
    const { driver, execCalls } = mkSidebarDriver({ pingOk: false, pingError: 'Sidebar client disconnected.' });
    await runWith(driver, DONE_TURNS());

    expect(driver.restart).not.toHaveBeenCalled();
    expect(execCalls).toEqual(['navigate', 'get_content']);
  });

  it('a hung web view is restarted ONCE before the first action and the run continues on the fresh view', async () => {
    const { driver, execCalls } = mkSidebarDriver({ pingOk: false, restartOk: true });
    const { r, cap } = await runWith(driver, DONE_TURNS());

    expect(driver.restart).toHaveBeenCalledTimes(1);
    expect(execCalls).toEqual(['navigate', 'get_content']);
    expect(r.stageTiming?.stopReason).not.toBe('sidebar_unresponsive');
    expect(r.finalResponse || '').not.toMatch(/TASK STOPPED EARLY/);
    expect(cap.events.some((e: any) => e.t === 'progress' && /restarting its web view before the task starts/.test(e.d.message))).toBe(true);
    expect(cap.events.some((e: any) => e.t === 'progress' && /starting the task on a fresh view/.test(e.d.message))).toBe(true);
  });

  it('hung + restart fails + hosted cloud browser up: the task continues there instead of dying — zero steps on the hung sidebar', async () => {
    mockHosted.enabled = true;
    mockHosted.available = true;
    const hostedCalls: any[] = [];
    mockHosted.action = async (_k: string, a: any) => {
      hostedCalls.push(a.name);
      if (a.name === 'new_tab') return { ok: true, action: 'new_tab', tabId: 't7', tabs: [{ id: 't7', index: 1, url: 'about:blank', title: '', active: false }] };
      if (a.name === 'close_tab') return { ok: true, action: 'close_tab', tabs: [] };
      return { ok: true, action: a.name, url: 'https://example.com/', content: 'A page.' };
    };
    const { driver, execCalls } = mkSidebarDriver({ pingOk: false, restartOk: false });
    // The re-route re-plans the task on the hosted browser, which consumes one
    // model turn: navigate (planned on the sidebar, never executed), then the
    // hosted plan's own navigate → get_content → done.
    const { r, cap } = await runWith(driver, [
      toolTurn('c1', 'navigate', { url: 'https://example.com/' }),
      toolTurn('h1', 'navigate', { url: 'https://example.com/' }),
      toolTurn('h2', 'get_content', { format: 'text' }),
      toolTurn('h3', 'done', { message: 'I read the page.' }),
    ]);

    // The hung sidebar never received a single action.
    expect(execCalls).toEqual([]);
    expect(driver.restart).toHaveBeenCalledTimes(1);
    expect(driver.close).toHaveBeenCalled();
    // The run re-planned on the hosted driver and finished the task there.
    expect(hostedCalls).toContain('navigate');
    expect(hostedCalls).toContain('get_content');
    expect(r.stageTiming?.stopReason).not.toBe('sidebar_unresponsive');
    expect(r.finalResponse || '').not.toMatch(/TASK STOPPED EARLY/);
    expect(cap.events.some((e: any) => e.t === 'progress' && /continuing this task in Digby’s hosted cloud browser/.test(e.d.message))).toBe(true);
  });

  it('hung + restart fails + no hosted browser: the run stops EARLY with the fault-naming message and ZERO wasted steps', async () => {
    mockHosted.enabled = true;
    mockHosted.available = false;
    const { driver, execCalls } = mkSidebarDriver({ pingOk: false, restartOk: false });
    const { r, cap } = await runWith(driver, DONE_TURNS());

    expect(execCalls).toEqual([]); // the two wasted 25-35s steps never happen
    expect(driver.restart).toHaveBeenCalledTimes(1);
    expect(r.stageTiming?.stopReason).toBe('sidebar_unresponsive');
    expect(r.finalResponse || '').toMatch(/TASK STOPPED EARLY — the Digby macOS sidebar browser is connected but not responding to commands/);
    expect(r.finalResponse || '').toContain(PING_HUNG_ERROR);
    expect(cap.events.some((e: any) => e.t === 'progress' && /stopping before the task starts/.test(e.d.message))).toBe(true);
  });

  it('a driver without ping() (old app / other driver) skips the pre-flight entirely', async () => {
    const { driver, execCalls } = mkSidebarDriver({ noHealthActions: true });
    await runWith(driver, DONE_TURNS());

    expect(execCalls).toEqual(['navigate', 'get_content']);
  });
});

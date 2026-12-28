/**
 * Ticket 14e25b25 — the backend half of the sidebar browser health actions.
 * The Swift half (bb89fe35) already answers `ping` (a JS round-trip with its
 * own 5s native deadline — a JS error still counts alive) and `restart`
 * (re-creates the WKWebView). This file pins the BACKEND wiring:
 *
 *  - after ONE dispatch timeout, the loop calls the driver's ping(): if the
 *    web view answers, the timeout was a LOST RESULT ENVELOPE (the web
 *    shell's result POST dropped — exactly what its bridge retry exists
 *    for): no strike is counted, the model already holds the timeout error
 *    as its tool result and re-issues the step, and the run completes
 *    normally;
 *  - if the ping fails, ONE restart is attempted per session: it re-creates
 *    the web view, resets the unresponsive-strike counter, and the run
 *    continues on the fresh view — no abort;
 *  - a second hang after the one restart is NOT restarted again (restart
 *    is one-shot per session): strikes accumulate and the 2-strike abort
 *    (bb89fe35) ends the run as before;
 *  - a driver WITHOUT ping()/restart() (an old app, or any other desktop
 *    driver) keeps the exact bb89fe35 behavior — the recovery path is
 *    opt-in and never breaks the existing abort.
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

import { glmChat } from './glm-client';
import { selectBrowserDriver } from './router';
import { runBrowserAgentSession } from './glm-loop';
import { toolTurn, capture } from './agt4.testkit';
import { __setDesktopSidebarStoreForTests } from './desktop-sidebar-relay';
import { memoryControlStore } from './run-control';

const SIDEBAR_TIMEOUT_ERROR =
  'Digby macOS sidebar browser did not respond within 25s (make sure the Digby app window is open). ' +
  '[diagnostic: app v0.9.39 on mac is connected (web-shell heartbeat 3s old) but the native sidebar browser is not ' +
  'executing commands — its web view is likely hung; last successful sidebar action: navigate to https://example.com/ (4m ago); ' +
  'recovery: fully quit and reopen the Digby app (⌘Q) to re-create the sidebar web view — no reinstall is needed]';

const PING_HUNG_ERROR =
  'Sidebar web view unresponsive (JS round-trip timed out after 5s). Restart it with the restart action, ' +
  'or fully quit and reopen Digby.app.';

/**
 * A desktop driver mock with the 14e25b25 health actions. The first
 * `failActions` execute() calls time out with the relay's enriched timeout
 * error; the rest succeed. ping()/restart() outcomes are controlled per
 * test; `noHealthActions` omits the methods entirely (old app / other
 * driver).
 */
function mkSidebarDriver(opts: {
  failActions: number;
  pingOk?: boolean;
  restartOk?: boolean;
  noHealthActions?: boolean;
}) {
  let execCalls = 0;
  const driver: any = {
    kind: 'desktop',
    isAvailable: jest.fn(async () => true),
    execute: jest.fn(async (a: any) => {
      execCalls++;
      if (execCalls <= opts.failActions) {
        return { ok: false, driver: 'desktop', action: a.name, error: SIDEBAR_TIMEOUT_ERROR };
      }
      return { ok: true, driver: 'desktop', action: a.name, url: 'https://example.com/', content: 'A page.' };
    }),
    close: jest.fn(async () => {}),
  };
  if (!opts.noHealthActions) {
    driver.ping = jest.fn(async () =>
      opts.pingOk === false
        ? { ok: false, driver: 'desktop', action: 'ping', error: PING_HUNG_ERROR }
        : { ok: true, driver: 'desktop', action: 'ping', health: { jsAlive: true, isLoading: false, estimatedProgress: 1 } },
    );
    driver.restart = jest.fn(async () =>
      opts.restartOk === false
        ? { ok: false, driver: 'desktop', action: 'restart', error: 'restart failed' }
        : { ok: true, driver: 'desktop', action: 'restart', restarted: true, url: 'https://example.com/' },
    );
  }
  return { driver, execCalls: () => execCalls };
}

function script(turns: any[]) {
  const inputs: any[] = [];
  (glmChat as jest.Mock).mockImplementation(async (opts: any) => {
    inputs.push(opts?.messages);
    return turns.shift() ?? { content: 'wrapped up' };
  });
  return inputs;
}

beforeEach(() => {
  jest.clearAllMocks();
  (glmChat as jest.Mock).mockReset();
  __setDesktopSidebarStoreForTests(memoryControlStore());
});

afterAll(() => {
  __setDesktopSidebarStoreForTests(null);
});

async function runWith(driver: any, turns: any[]) {
  (selectBrowserDriver as jest.Mock).mockResolvedValue({
    driver,
    kind: 'desktop',
    reason: 'Using your native Digby macOS sidebar browser for this task.',
    localStatus: 'connected (Digby macOS native sidebar browser)',
  });
  const inputs = script(turns);
  const cap = capture();
  const r = await runBrowserAgentSession({
    userId: 'u-14e25b25',
    chatId: null,
    message: 'read the page',
    maxSteps: 6,
    sendEvent: cap.sendEvent,
  });
  return { r, cap, inputs };
}

describe('sidebar dispatch-timeout recovery via ping/restart (14e25b25)', () => {
  it('a ping that answers = a lost result envelope: no strike, no restart, the run completes normally', async () => {
    const { driver, execCalls } = mkSidebarDriver({ failActions: 1, pingOk: true });
    const { r, cap } = await runWith(driver, [
      toolTurn('c1', 'navigate', { url: 'https://example.com/' }),
      toolTurn('c2', 'get_content', { format: 'text' }),
      toolTurn('c3', 'done', { message: 'I read the page.' }),
    ]);

    // The loop ran to the model's own done — no early abort.
    expect(execCalls()).toBe(2); // navigate (timed out) + get_content (ok)
    expect(glmChat).toHaveBeenCalledTimes(3);
    expect(r.stageTiming?.stopReason).not.toBe('sidebar_unresponsive');
    expect(r.finalResponse || '').not.toMatch(/TASK STOPPED EARLY/);
    // The health actions were used exactly as designed (c8c54edb adds ONE
    // pre-flight ping before the first action; this is the recovery ping).
    expect(driver.ping).toHaveBeenCalledTimes(2);
    expect(driver.restart).not.toHaveBeenCalled();
    // The user saw the lost-envelope explanation.
    expect(
      cap.events.some((e) => e.t === 'progress' && /answered a health ping/.test(e.d.message)),
    ).toBe(true);
  });

  it('a failed ping triggers ONE restart, resets the strike counter, and the run continues (no abort)', async () => {
    const { driver, execCalls } = mkSidebarDriver({ failActions: 1, pingOk: false, restartOk: true });
    const { r, cap } = await runWith(driver, [
      toolTurn('c1', 'navigate', { url: 'https://example.com/' }),
      toolTurn('c2', 'get_content', { format: 'text' }),
      toolTurn('c3', 'done', { message: 'I read the page.' }),
    ]);

    expect(execCalls()).toBe(2);
    expect(glmChat).toHaveBeenCalledTimes(3);
    expect(driver.ping).toHaveBeenCalledTimes(2); // c8c54edb pre-flight ping + the recovery ping
    expect(driver.restart).toHaveBeenCalledTimes(1);
    expect(r.stageTiming?.stopReason).not.toBe('sidebar_unresponsive');
    expect(r.finalResponse || '').not.toMatch(/TASK STOPPED EARLY/);
    expect(
      cap.events.some((e) => e.t === 'progress' && /restarting it/.test(e.d.message)),
    ).toBe(true);
    expect(
      cap.events.some((e) => e.t === 'progress' && /restarted — continuing/.test(e.d.message)),
    ).toBe(true);
  });

  it('a hang that RETURNS after the one restart is not restarted again — the 2-strike abort ends the run', async () => {
    const { driver, execCalls } = mkSidebarDriver({ failActions: 99, pingOk: false, restartOk: true });
    const { r } = await runWith(driver, [
      toolTurn('c1', 'navigate', { url: 'https://example.com/' }),
      toolTurn('c2', 'get_content', { format: 'text' }),
      toolTurn('c3', 'get_content', { format: 'text' }),
      toolTurn('c4', 'done', { message: 'never reached' }),
    ]);

    // 1st timeout: ping fail → restart ok → strike reset. 2nd: ping fail →
    // restart REFUSED (one per session) → strike 1. 3rd: strike 2 → abort.
    expect(execCalls()).toBe(3);
    expect(driver.ping).toHaveBeenCalledTimes(4); // c8c54edb pre-flight ping + 3 recovery pings
    expect(driver.restart).toHaveBeenCalledTimes(1); // never twice
    expect(r.stageTiming?.stopReason).toBe('sidebar_unresponsive');
    expect(r.finalResponse || '').toMatch(/TASK STOPPED EARLY/);
  });

  it('a driver without ping()/restart() keeps the exact bb89fe35 2-strike abort (old app compatibility)', async () => {
    const { driver, execCalls } = mkSidebarDriver({ failActions: 99, noHealthActions: true });
    const { r } = await runWith(driver, [
      toolTurn('c1', 'navigate', { url: 'https://example.com/' }),
      toolTurn('c2', 'get_content', { format: 'text' }),
      toolTurn('c3', 'done', { message: 'never reached' }),
    ]);

    // No health actions to consult: two strikes, early abort, unchanged.
    expect(execCalls()).toBe(2);
    expect(r.stageTiming?.stopReason).toBe('sidebar_unresponsive');
    expect(r.finalResponse || '').toMatch(/TASK STOPPED EARLY/);
    expect(r.finalResponse || '').toContain(SIDEBAR_TIMEOUT_ERROR);
  });

  it('a restart that itself fails falls through to the strike path (no infinite retry)', async () => {
    const { driver } = mkSidebarDriver({ failActions: 99, pingOk: false, restartOk: false });
    const { r } = await runWith(driver, [
      toolTurn('c1', 'navigate', { url: 'https://example.com/' }),
      toolTurn('c2', 'get_content', { format: 'text' }),
    ]);

    expect(driver.restart).toHaveBeenCalledTimes(1);
    expect(r.stageTiming?.stopReason).toBe('sidebar_unresponsive');
    expect(r.finalResponse || '').toMatch(/TASK STOPPED EARLY/);
  });

  it('a hallucinated ping/restart tool call from the model is rejected as a tool error — never dispatched to the sidebar', async () => {
    // Adversarial review F-1 (14e25b25): `ping`/`restart` live in the action
    // UNION but are internal health actions, not model tools. A hallucinated
    // call must die in the loop — the desktop driver would otherwise execute
    // it, bypassing the one-per-session restart budget.
    const { driver } = mkSidebarDriver({ failActions: 0 });
    const { r, inputs } = await runWith(driver, [
      toolTurn('c1', 'restart', {}),
      toolTurn('c2', 'done', { message: 'I could not restart anything.' }),
    ]);

    expect(driver.execute).not.toHaveBeenCalled();
    expect(driver.ping).not.toHaveBeenCalled();
    expect(driver.restart).not.toHaveBeenCalled();
    // The model was told it is unsupported, so it can correct course.
    const tool = (inputs[1] || []).find((m: any) => m.tool_call_id === 'c1');
    expect(tool).toBeTruthy();
    expect(tool.content).toContain('Unsupported browser action: restart');
    expect(r.stageTiming?.stopReason).not.toBe('sidebar_unresponsive');
  });
});

/**
 * Ticket bb89fe35 — the desktop sidebar browser can be CONNECTED-but-
 * UNRESPONSIVE: the app's SSE presence heartbeat stays alive while the native
 * sidebar WKWebView's WebContent process is hung, so every dispatch times out
 * with {ok:false} and nothing on the Swift side ever fires. The loop used to
 * grind through the whole step budget (prod runs of 12 and 16 steps, each
 * stalling 25-35s) and end in a near-empty wrap-up the user read as a silent
 * failure.
 *
 * Pins:
 *  - TWO consecutive dispatch timeouts (matched on the relay's error
 *    signature) end the run EARLY with a clear, fault-naming final answer and
 *    an in-chat progress line, stopReason 'sidebar_unresponsive';
 *  - the first timeout still reaches the model as a tool error, and ONE
 *    timeout followed by a successful action does NOT abort (a single lost
 *    result envelope is not a hung web view);
 *  - the run header reads the sidebar's END-of-run state (fresh presence),
 *    not the selection-time 'connected (…)' — e6b16c4e parity.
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
import {
  __setDesktopSidebarStoreForTests,
  clearDesktopSidebarPresence,
  registerDesktopSidebarPresence,
} from './desktop-sidebar-relay';
import { memoryControlStore } from './run-control';

const SIDEBAR_TIMEOUT_ERROR =
  'Digby macOS sidebar browser did not respond within 25s (make sure the Digby app window is open). ' +
  '[diagnostic: app v0.9.39 on mac is connected (web-shell heartbeat 3s old) but the native sidebar browser is not ' +
  'executing commands — its web view is likely hung; last successful sidebar action: navigate to https://example.com/ (4m ago); ' +
  'recovery: fully quit and reopen the Digby app (⌘Q) to re-create the sidebar web view — no reinstall is needed]';

/** A desktop driver whose web view hangs: the first `failFirst` actions time
 *  out with the relay's enriched timeout error; the rest succeed. */
function mkSidebarDriver(failFirst: number) {
  let calls = 0;
  const driver: any = {
    kind: 'desktop',
    isAvailable: jest.fn(async () => true),
    execute: jest.fn(async (a: any) => {
      calls++;
      if (calls <= failFirst) {
        return { ok: false, driver: 'desktop', action: a.name, error: SIDEBAR_TIMEOUT_ERROR };
      }
      return { ok: true, driver: 'desktop', action: a.name, url: 'https://example.com/', content: 'A page.' };
    }),
    close: jest.fn(async () => {}),
  };
  return { driver, calls: () => calls };
}

function script(turns: any[]) {
  const inputs: any[] = [];
  (glmChat as jest.Mock).mockImplementation(async (opts: any) => {
    inputs.push(JSON.parse(JSON.stringify(opts.messages)));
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

describe('desktop sidebar connected-but-unresponsive (bb89fe35)', () => {
  it('ends the run early with a clear fault-naming error after two consecutive dispatch timeouts', async () => {
    const { driver, calls } = mkSidebarDriver(99); // every action times out
    (selectBrowserDriver as jest.Mock).mockResolvedValue({
      driver,
      kind: 'desktop',
      reason: 'Using your native Digby macOS sidebar browser for this task.',
      localStatus: 'connected (Digby macOS native sidebar browser)',
    });
    const inputs = script([
      toolTurn('c1', 'navigate', { url: 'https://example.com/' }),
      toolTurn('c2', 'get_content', { format: 'text' }),
      toolTurn('c3', 'done', { message: 'should never be reached' }),
    ]);
    const cap = capture();
    const r = await runBrowserAgentSession({
      userId: 'u-abort',
      chatId: null,
      message: 'read the page',
      maxSteps: 6,
      sendEvent: cap.sendEvent,
    });

    // Early abort: exactly the two timed-out actions ran — no 3rd turn, no wrap-up.
    expect(calls()).toBe(2);
    expect(driver.execute).toHaveBeenCalledTimes(2);
    expect(glmChat).toHaveBeenCalledTimes(2);
    // The first timeout reached the model as a tool error (it gets one chance
    // to recover before the second strike ends the run).
    const tool = inputs[1].find((m: any) => m.tool_call_id === 'c1');
    expect(tool).toBeTruthy();
    expect(tool.content).toContain('Digby macOS sidebar browser did not respond within 25s');

    expect(r.stageTiming?.stopReason).toBe('sidebar_unresponsive');
    expect(r.finalResponse).toMatch(/TASK STOPPED EARLY/);
    expect(r.finalResponse).toMatch(/connected but not responding to commands/);
    expect(r.finalResponse).toContain(SIDEBAR_TIMEOUT_ERROR);
    expect(r.finalResponse).toMatch(/fully quitting and reopening the Digby app/);
    // The in-chat line the user sees while the run is live.
    expect(
      cap.events.some((e) => e.t === 'progress' && /connected but not responding — ending this task early/.test(e.d.message)),
    ).toBe(true);
  });

  it('does not abort on a single timeout followed by a successful action (one lost envelope is not a hang)', async () => {
    const { driver, calls } = mkSidebarDriver(1); // first action times out, the rest work
    (selectBrowserDriver as jest.Mock).mockResolvedValue({
      driver,
      kind: 'desktop',
      reason: 'sidebar',
      localStatus: 'connected (Digby macOS native sidebar browser)',
    });
    const inputs = script([
      toolTurn('c1', 'navigate', { url: 'https://example.com/' }),
      toolTurn('c2', 'get_content', { format: 'text' }),
      toolTurn('c3', 'done', { message: 'Read the page fine after one blip.' }),
    ]);
    const cap = capture();
    const r = await runBrowserAgentSession({
      userId: 'u-blip',
      chatId: null,
      message: 'read the page',
      maxSteps: 6,
      sendEvent: cap.sendEvent,
    });

    expect(r.stageTiming?.stopReason).toBe('done');
    expect(r.finalResponse).toBe('Read the page fine after one blip.');
    expect(calls()).toBe(2);
    expect(cap.events.some((e) => e.t === 'progress' && /connected but not responding/.test(e.d.message))).toBe(false);
    // The timeout still reached the model as a tool error.
    const tool = inputs[1].find((m: any) => m.tool_call_id === 'c1');
    expect(tool.content).toContain('Digby macOS sidebar browser did not respond within 25s');
  });

  it('reports the fresh end-of-run sidebar state in the run header, not the selection-time status', async () => {
    // Connected app: header names the version and a live heartbeat.
    await registerDesktopSidebarPresence('u-hdr-live', { clientId: 'ds_hdr_live_1', version: '0.9.39', platform: 'mac' });
    const live = mkSidebarDriver(0);
    (selectBrowserDriver as jest.Mock).mockResolvedValue({
      driver: live.driver,
      kind: 'desktop',
      reason: 'sidebar',
      localStatus: 'connected (Digby macOS native sidebar browser)',
    });
    script([toolTurn('c1', 'done', { message: 'done.' })]);
    const rLive = await runBrowserAgentSession({
      userId: 'u-hdr-live',
      chatId: null,
      message: 'read the page',
      maxSteps: 6,
      sendEvent: capture().sendEvent,
    });
    expect(rLive.localBrowserStatus).toMatch(
      /^connected \(Digby macOS native sidebar browser · app v0\.9\.39 · heartbeat \d+s old\)$/,
    );

    // Disconnected mid-run: header reads offline with the stale selection status named.
    const gone = mkSidebarDriver(0);
    (selectBrowserDriver as jest.Mock).mockResolvedValue({
      driver: gone.driver,
      kind: 'desktop',
      reason: 'sidebar',
      localStatus: 'connected (Digby macOS native sidebar browser)',
    });
    script([toolTurn('c1', 'done', { message: 'done.' })]);
    const rGone = await runBrowserAgentSession({
      userId: 'u-hdr-gone',
      chatId: null,
      message: 'read the page',
      maxSteps: 6,
      sendEvent: capture().sendEvent,
    });
    expect(rGone.localBrowserStatus).toMatch(
      /^offline \(Digby macOS native sidebar browser — app connection lost mid-task; was: connected \(Digby macOS native sidebar browser\)\)$/,
    );
    expect(await clearDesktopSidebarPresence('u-hdr-live', 'ds_hdr_live_1')).toBeUndefined();
  });
});

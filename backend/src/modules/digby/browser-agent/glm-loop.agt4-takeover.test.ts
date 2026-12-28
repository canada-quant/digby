/**
 * AGT-4 — in-app takeover and hand-back through the browser loop, plus the
 * takeover state machine's idle timeout (takeover.ts).
 *
 * Pins:
 *  - a takeover requested through the REAL HTTP handler pauses the loop at the
 *    next turn boundary: no model call and no browser action while the user is
 *    in control; input during the takeover reaches the browser through the
 *    REAL input handler; hand-back resumes the loop with a fresh observation
 *    and a note that the user acted — never what they typed;
 *  - every frame of a takeover-capable session carries the run id;
 *  - no input for the idle window hands control back automatically, and the
 *    takeover record is cleaned up;
 *  - the run record is removed when the run ends.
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
  selectLocalFallbackDriver: jest.fn(async () => null),
  freshLocalBrowserStatus: jest.fn(),
}));
const mockSessionAction = jest.fn();
jest.mock('./session-browser-client', () => ({
  __esModule: true,
  sessionBrowserAction: (...a: any[]) => mockSessionAction(...a),
  sessionBrowserAvailable: jest.fn(async () => true),
  sessionBrowserClose: jest.fn(async () => {}),
  BROWSER_SERVICE_ENABLED: () => true,
}));

import logger from '../../../utils/logger';
import { glmChat } from './glm-client';
import { selectBrowserDriver } from './router';
import { runBrowserAgentSession } from './glm-loop';
import { __setControlStoreForTests, getBrowserRun, getTakeover, memoryControlStore, putTakeover } from './run-control';
import { requestTakeoverHandler, takeoverInputHandler, handBackHandler } from './browser-agent.controller';
import { runPendingTakeover } from './takeover';
import { TEST_PASSWORD, capture, leakSurface, mkDriver, mkRes, toolTurn } from './agt4.testkit';

const USER = 'user-takeover';

beforeEach(() => {
  jest.clearAllMocks();
  (glmChat as jest.Mock).mockReset();
  __setControlStoreForTests(memoryControlStore());
  mockSessionAction.mockImplementation(async (_key: string, action: any) =>
    action.name === 'screenshot'
      ? { ok: true, action: 'screenshot', url: 'https://app.example.test/', screenshotBase64: 'FRAME' }
      : { ok: true, action: action.name, url: 'https://app.example.test/' });
});
afterAll(() => __setControlStoreForTests(null));

const call = async (handler: any, runId: string, body: any = {}, userId = USER) => {
  const res = mkRes();
  await handler({ user: { id: userId }, params: { runId }, body } as any, res, (e: any) => { throw e; });
  return res;
};

describe('takeover through the loop', () => {
  it('pauses between turns, forwards input, and resumes on hand-back with a fresh observation', async () => {
    const cap = capture();
    const { driver } = mkDriver({ kind: 'hosted', pages: ['Before.', 'Dashboard after the user signed in.'], url: 'https://app.example.test/', takeover: true, credentials: true, seq: cap.seq });
    let runId = '';
    const modelInputs: string[] = [];
    const turns = [toolTurn('c1', 'navigate', { url: 'https://app.example.test/' }), toolTurn('c2', 'done', { message: 'Done after your takeover.' })];
    (glmChat as jest.Mock).mockImplementation(async (opts: any) => {
      cap.seq.push('model');
      modelInputs.push(JSON.stringify(opts.messages));
      return turns.shift();
    });
    let inputResponse: any = null;
    let pendingRequest: Promise<unknown> | null = null;
    // The live-view capture that follows the navigate frame waits for the
    // in-flight request, so the run's next turn boundary sees it (no race).
    const lv = driver.liveView;
    driver.liveView = jest.fn(async () => { await pendingRequest; return lv(); });
    const sendEvent = (t: string, d: any) => {
      cap.sendEvent(t, d);
      if (t === 'browser-observation' && d?.action === 'navigate') {
        runId = d.runId;
        // The owner presses "Take over" while the agent is working.
        pendingRequest = call(requestTakeoverHandler, runId);
      }
      if (t === 'browser-observation' && d?.action === 'takeover' && d.takeover?.state === 'active') {
        // In control: type a password into the page, then hand back.
        void (async () => {
          inputResponse = await call(takeoverInputHandler, runId, { type: 'text', text: TEST_PASSWORD });
          await call(handBackHandler, runId);
        })();
      }
    };
    (selectBrowserDriver as jest.Mock).mockResolvedValue({ driver, kind: 'hosted', reason: 'hosted' });
    const r = await runBrowserAgentSession({ userId: USER, chatId: null, sessionKey: 'chat:c-takeover', message: 'open the app', maxSteps: 5, sendEvent });

    expect(r.finalResponse).toBe('Done after your takeover.');
    // The input reached the session's browser while active, and returned a frame.
    expect(mockSessionAction).toHaveBeenCalledWith('chat:c-takeover', { name: 'input', input: { type: 'text', text: TEST_PASSWORD } }, 15_000);
    expect(inputResponse.statusCode).toBe(200);
    expect(inputResponse.body.data.frame).toMatchObject({ screenshotBase64: 'FRAME' });

    // Paused: between "takeover active" and "takeover ended" there is no model call and no browser action.
    const activeAt = cap.seq.indexOf('event:browser-observation:takeover');
    const endedAt = cap.seq.lastIndexOf('event:browser-observation:takeover');
    expect(activeAt).toBeGreaterThan(-1);
    expect(endedAt).toBeGreaterThan(activeAt);
    expect(cap.seq.slice(activeAt + 1, endedAt).filter((x) => x === 'model' || x.startsWith('exec:'))).toEqual([]);
    expect(cap.events.filter((e) => e.d?.action === 'takeover').map((e) => e.d.takeover.state)).toEqual(['active', 'ended']);

    // Resumed with a fresh observation and the "user acted" note — not what they typed.
    expect(cap.seq.slice(endedAt).indexOf('exec:get_content')).toBeGreaterThan(-1);
    const resumed = modelInputs[1];
    expect(resumed).toContain('[Browser takeover] The user took manual control of the browser');
    expect(resumed).toContain('Dashboard after the user signed in.');
    expect(leakSurface([modelInputs, cap.events, r.finalResponse, (logger.info as jest.Mock).mock.calls, (logger.warn as jest.Mock).mock.calls])).not.toContain(TEST_PASSWORD);

    // Frames carry the run id; the run record is gone once the run ends.
    expect(cap.events.filter((e) => e.t === 'browser-observation').every((e) => e.d.runId === runId)).toBe(true);
    expect(await getBrowserRun(runId)).toBeNull();
    expect(await getTakeover(runId)).toBeNull();
  });
});

describe('takeover state machine (takeover.ts)', () => {
  it('hands control back on its own after the idle window and cleans up', async () => {
    let clock = 1_000_000;
    await putTakeover({ runId: 'br_idle', userId: USER, state: 'requested', requestedAt: clock, lastActivityAt: clock });
    const { driver } = mkDriver({ kind: 'hosted', pages: ['Still here.'], takeover: true });
    const cap = capture();
    const out = await runPendingTakeover({
      runId: 'br_idle', userId: USER, driver, driverKind: 'hosted', sendEvent: cap.sendEvent,
      scrub: (s) => s, emitLiveFrame: async () => {},
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
      pollMs: 5, idleMs: 40,
    });
    expect(out?.reason).toBe('idle');
    expect(out?.note).toContain('stopped giving input, so control returned automatically');
    expect(await getTakeover('br_idle')).toBeNull();
  });

  it('ignores a takeover requested by someone other than the run owner', async () => {
    await putTakeover({ runId: 'br_other', userId: 'someone-else', state: 'requested', requestedAt: Date.now(), lastActivityAt: Date.now() });
    const { driver } = mkDriver({ kind: 'hosted', takeover: true });
    const out = await runPendingTakeover({
      runId: 'br_other', userId: USER, driver, driverKind: 'hosted', sendEvent: () => {}, scrub: (s) => s, emitLiveFrame: async () => {}, pollMs: 5,
    });
    expect(out).toBeNull();
  });

  it('input keeps the takeover alive (each event stamps lastActivityAt)', async () => {
    // Drive deterministically with a virtual clock + sleep callback so CI event-loop
    // jitter can never starve the keepalive stamp and trip the 40ms idle cutoff early.
    let clock = 2_000_000;
    await putTakeover({ runId: 'br_busy', userId: USER, state: 'requested', requestedAt: clock, lastActivityAt: clock });
    const { driver } = mkDriver({ kind: 'hosted', takeover: true });
    let stamps = 0;
    const out = await runPendingTakeover({
      runId: 'br_busy', userId: USER, driver, driverKind: 'hosted', sendEvent: () => {}, scrub: (s) => s, emitLiveFrame: async () => {},
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
        const t = await getTakeover('br_busy');
        if (!t || t.state !== 'active') return;
        if (stamps++ < 6) await putTakeover({ ...t, lastActivityAt: clock });
        else await putTakeover({ ...t, state: 'handed_back' });
      },
      pollMs: 10, idleMs: 40,
    });
    expect(out?.reason).toBe('handed_back');
    expect(out!.pausedMs).toBeGreaterThanOrEqual(40);
  });

  it('proactive request_takeover hands control to the user for Google OAuth and resumes logged in', async () => {
    const { driver } = mkDriver({
      kind: 'hosted',
      takeover: true,
      url: 'https://oplaytcg.com/play',
      pages: ['Welcome back, Paul!'],
    });
    (selectBrowserDriver as jest.Mock).mockResolvedValue({ driver, kind: 'hosted', reason: 'hosted' });
    (glmChat as jest.Mock)
      .mockResolvedValueOnce({
        content: '',
        tool_calls: [{ id: 'tc1', function: { name: 'request_takeover', arguments: JSON.stringify({ reason: 'Sign into Google to continue on oplaytcg.com' }) } }],
      })
      .mockResolvedValueOnce({
        content: '',
        tool_calls: [{ id: 'tc2', function: { name: 'done', arguments: JSON.stringify({ message: 'Signed into OPlayTCG!' }) } }],
      });

    const events: Array<{ type: string; data: any }> = [];
    const sendEvent = (type: string, data: any) => {
      events.push({ type, data });
      if (type === 'browser-observation' && data?.action === 'takeover' && data?.takeover?.state === 'offered') {
        const rid = data.runId;
        void putTakeover({ runId: rid, userId: USER, state: 'requested', requestedAt: Date.now(), lastActivityAt: Date.now() });
      }
      if (type === 'browser-observation' && data?.action === 'takeover' && data?.takeover?.state === 'active') {
        const rid = data.runId;
        void getTakeover(rid).then((t) => t && putTakeover({ ...t, state: 'handed_back' }));
      }
    };

    const r = await runBrowserAgentSession({
      userId: USER, chatId: 'c-oauth', sessionKey: `user:${USER}`, message: 'Log into oplaytcg.com with Google', maxSteps: 5, sendEvent,
    });
    expect(r.finalResponse).toContain('Signed into OPlayTCG!');
    expect(events.some((e) => e.type === 'browser-observation' && e.data?.takeover?.state === 'offered' && e.data?.takeover?.reason?.includes('Google'))).toBe(true);
    expect(events.some((e) => e.type === 'browser-observation' && e.data?.takeover?.state === 'active')).toBe(true);
  });
});

/**
 * AGT-4 — a site that blocks cloud browsers (the existing CAPTCHA / bot-wall
 * detection) falls back to the user's connected computer.
 *
 * Pins:
 *  - CLOUD + a connected computer online → the run continues on the computer's
 *    browser through the router's own fallback gate (selectLocalFallbackDriver,
 *    device honoured), re-planning there; the result says driverUsed 'local';
 *  - CLOUD + no computer → a clear message (progress line + a tool-result note
 *    telling the model to say so); no takeover is offered (the cloud browser's
 *    ceiling has no live, takeover-capable page);
 *  - HOSTED + no computer → the same message, and the takeover is offered; if
 *    the user takes over and hands back, the run continues with a fresh page;
 *  - a LOCAL session that meets a CAPTCHA is never moved (the 58cad87c stop).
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
import { selectBrowserDriver, selectLocalFallbackDriver } from './router';
import { runBrowserAgentSession, __setTakeoverOfferMsForTests } from './glm-loop';
import { __setControlStoreForTests, memoryControlStore, putTakeover, getTakeover, getBrowserRun } from './run-control';
import { capture, mkDriver, toolTurn } from './agt4.testkit';

const CAPTCHA = 'Verify you are human by completing the action below. Checking if the site connection is secure.';

beforeEach(() => {
  jest.clearAllMocks();
  (glmChat as jest.Mock).mockReset();
  __setControlStoreForTests(memoryControlStore());
  __setTakeoverOfferMsForTests(60);
});
afterAll(() => {
  __setControlStoreForTests(null);
  __setTakeoverOfferMsForTests(2 * 60_000);
});

function script(turns: any[]) {
  const inputs: any[] = [];
  (glmChat as jest.Mock).mockImplementation(async (opts: any) => {
    inputs.push(JSON.parse(JSON.stringify(opts.messages)));
    return turns.shift() ?? { content: 'wrapped up' };
  });
  return inputs;
}

describe('blocked by a bot wall on a cloud browser', () => {
  it('continues on the connected computer when one is online', async () => {
    const cloud = mkDriver({ kind: 'cloud', pages: [CAPTCHA] });
    const local = mkDriver({ kind: 'local', pages: ['The real page, rendered on your Mac.'] });
    (selectBrowserDriver as jest.Mock).mockResolvedValue({ driver: cloud.driver, kind: 'cloud', reason: 'cloud', localStatus: 'connected' });
    (selectLocalFallbackDriver as jest.Mock).mockResolvedValue({ driver: local.driver, kind: 'local', reason: 'local', localStatus: 'connected (Mac app v0.6.3)', localAgentId: 'agent-1' });
    const inputs = script([
      toolTurn('c1', 'navigate', { url: 'https://shop.example.test/' }),
      toolTurn('c2', 'navigate', { url: 'https://shop.example.test/' }),
      toolTurn('c3', 'done', { message: 'Read it on your Mac.' }),
    ]);
    const cap = capture();
    const r = await runBrowserAgentSession({ userId: 'u1', chatId: null, message: 'read the shop page', device: 'Mac mini', maxSteps: 6, sendEvent: cap.sendEvent });

    expect(selectLocalFallbackDriver).toHaveBeenCalledWith('u1', { attach: false, device: 'Mac mini' });
    expect(cloud.driver.close).toHaveBeenCalled();
    expect(local.driver.execute).toHaveBeenCalledWith(expect.objectContaining({ name: 'navigate' }));
    expect(r.driverUsed).toBe('local');
    expect(r.finalResponse).toBe('Read it on your Mac.');
    expect(cap.events.some((e) => e.t === 'progress' && /blocks cloud browsers .* continuing on the browser of your connected computer/.test(e.d.message))).toBe(true);
    // Re-planned from scratch on the computer (fresh system prompt for the local driver).
    expect(inputs[1][0].content).toMatch(/Digby's own browser on the user's Mac/);
  });

  it('says so clearly when no computer is connected (cloud: no takeover offered)', async () => {
    const cloud = mkDriver({ kind: 'cloud', pages: [CAPTCHA] });
    (selectBrowserDriver as jest.Mock).mockResolvedValue({ driver: cloud.driver, kind: 'cloud', reason: 'cloud' });
    (selectLocalFallbackDriver as jest.Mock).mockResolvedValue(null);
    const inputs = script([
      toolTurn('c1', 'navigate', { url: 'https://shop.example.test/' }),
      toolTurn('c2', 'done', { message: 'Blocked; no computer connected.' }),
    ]);
    const cap = capture();
    const r = await runBrowserAgentSession({ userId: 'u1', chatId: null, message: 'read the shop page', maxSteps: 6, sendEvent: cap.sendEvent });

    expect(r.driverUsed).toBe('cloud');
    expect(cap.events.some((e) => e.t === 'progress' && /no computer of yours is connected .* Open the Digby app on your Mac or PC/.test(e.d.message))).toBe(true);
    const tool = inputs[1].find((m: any) => m.tool_call_id === 'c1');
    expect(tool.content).toContain('CAPTCHA / human-verification challenge is blocking this page');
    expect(tool.content).toContain("No computer of the user's is connected");
    expect(cap.events.some((e) => e.d?.action === 'takeover')).toBe(false);
  });

  it('hosted + no computer: offers the takeover, and continues after the user hands back', async () => {
    const cap = capture();
    const hosted = mkDriver({ kind: 'hosted', pages: [CAPTCHA, 'Check passed — product list.'], takeover: true, credentials: true, seq: cap.seq });
    (selectBrowserDriver as jest.Mock).mockResolvedValue({ driver: hosted.driver, kind: 'hosted', reason: 'hosted' });
    (selectLocalFallbackDriver as jest.Mock).mockResolvedValue(null);
    const inputs = script([
      toolTurn('c1', 'navigate', { url: 'https://shop.example.test/' }),
      toolTurn('c2', 'done', { message: 'Got the product list after your check.' }),
    ]);
    const sendEvent = (t: string, d: any) => {
      cap.sendEvent(t, d);
      if (t === 'browser-observation' && d?.action === 'takeover') {
        if (d.takeover.state === 'offered') void putTakeover({ runId: d.runId, userId: 'u1', state: 'requested', requestedAt: Date.now(), lastActivityAt: Date.now() });
        if (d.takeover.state === 'active') void getTakeover(d.runId).then((t) => t && putTakeover({ ...t, state: 'handed_back' }));
      }
    };
    const r = await runBrowserAgentSession({ userId: 'u1', chatId: null, sessionKey: 'chat:c1', message: 'read the shop page', maxSteps: 6, sendEvent });

    expect(cap.events.filter((e) => e.d?.action === 'takeover').map((e) => e.d.takeover.state)).toEqual(['offered', 'active', 'ended']);
    expect(cap.events.find((e) => e.d?.action === 'takeover')!.d.takeover.reason).toBe('captcha');
    // The live view shows the blocked page BEFORE the takeover is offered.
    expect(cap.seq.indexOf('event:browser-observation:navigate')).toBeLessThan(cap.seq.indexOf('event:browser-observation:takeover'));
    const tool = inputs[1].find((m: any) => m.tool_call_id === 'c1');
    expect(tool.content).toContain('[Browser takeover]');
    expect(tool.content).toContain('Check passed — product list.');
    expect(tool.content).not.toContain('Call done now');
    expect(r.finalResponse).toBe('Got the product list after your check.');
  });

  it('hosted + no computer + nobody takes over: wraps up with the clear message', async () => {
    const hosted = mkDriver({ kind: 'hosted', pages: [CAPTCHA], takeover: true, credentials: true });
    (selectBrowserDriver as jest.Mock).mockResolvedValue({ driver: hosted.driver, kind: 'hosted', reason: 'hosted' });
    (selectLocalFallbackDriver as jest.Mock).mockResolvedValue(null);
    const inputs = script([toolTurn('c1', 'navigate', { url: 'https://shop.example.test/' }), toolTurn('c2', 'done', { message: 'Blocked.' })]);
    const cap = capture();
    await runBrowserAgentSession({ userId: 'u1', chatId: null, sessionKey: 'chat:c1', message: 'read it', maxSteps: 6, sendEvent: cap.sendEvent });
    expect(cap.events.filter((e) => e.d?.action === 'takeover').map((e) => e.d.takeover.state)).toEqual(['offered', 'ended']);
    const tool = inputs[1].find((m: any) => m.tool_call_id === 'c1');
    expect(tool.content).toContain('or take over the browser in the live view');
  });

  it('hosted + a connected computer: switches, and stops offering the in-app takeover', async () => {
    const hosted = mkDriver({ kind: 'hosted', pages: [CAPTCHA], takeover: true, credentials: true });
    const local = mkDriver({ kind: 'local', pages: ['Rendered on your Mac.'] });
    (selectBrowserDriver as jest.Mock).mockResolvedValue({ driver: hosted.driver, kind: 'hosted', reason: 'hosted' });
    (selectLocalFallbackDriver as jest.Mock).mockResolvedValue({ driver: local.driver, kind: 'local', reason: 'local', localStatus: 'connected', localAgentId: 'agent-1' });
    script([toolTurn('c1', 'navigate', { url: 'https://shop.example.test/' }), toolTurn('c2', 'done', { message: 'Read it on your Mac.' })]);
    const cap = capture();
    let runRecordAfterSwitch: any = null;
    const sendEvent = (t: string, d: any) => {
      cap.sendEvent(t, d);
      if (t === 'browser-observation' && d?.action === 'takeover') void getBrowserRun(d.runId).then((r) => { runRecordAfterSwitch = r; });
    };
    const r = await runBrowserAgentSession({ userId: 'u1', chatId: null, sessionKey: 'chat:c1', message: 'read it', maxSteps: 6, sendEvent });
    expect(r.driverUsed).toBe('local');
    const t = cap.events.find((e) => e.d?.action === 'takeover')!.d;
    expect(t.takeover).toEqual({ capable: false, state: 'ended', reason: 'switched' });
    expect(runRecordAfterSwitch).toMatchObject({ driver: 'local', takeoverCapable: false, sessionKey: null });
    expect(cap.events.some((e) => e.d?.takeover?.state === 'offered')).toBe(false);
  });

  it('never moves a LOCAL session (the CAPTCHA stop is unchanged there)', async () => {
    const local = mkDriver({ kind: 'local', pages: [CAPTCHA] });
    (selectBrowserDriver as jest.Mock).mockResolvedValue({ driver: local.driver, kind: 'local', reason: 'mac' });
    script([toolTurn('c1', 'navigate', { url: 'https://shop.example.test/' }), toolTurn('c2', 'done', { message: 'Blocked by a CAPTCHA.' })]);
    await runBrowserAgentSession({ userId: 'u1', chatId: null, message: 'read it', maxSteps: 6, sendEvent: () => {} });
    expect(selectLocalFallbackDriver).not.toHaveBeenCalled();
  });
});

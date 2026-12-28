/**
 * Native macOS Desktop Sidebar Browser — relay, driver, router, takeover &
 * controller tests (Digby.app ≥ 0.2.1).
 */

import { memoryControlStore, __setControlStoreForTests, putBrowserRun, putTakeover, getTakeover } from './run-control';
import {
  __setDesktopSidebarStoreForTests,
  clearDesktopSidebarPresence,
  dispatchDesktopSidebarCommand,
  getActiveClientContext,
  getBrowserLiveActivityToken,
  getBrowserRoutingPreference,
  getDesktopSidebarLastSuccess,
  getDesktopSidebarPresence,
  freshDesktopSidebarStatus,
  isDesktopSidebarOnline,
  listDesktopSidebarClients,
  noteActiveBrowserClient,
  noteActiveClientContext,
  popDesktopSidebarCommand,
  refreshDesktopSidebarPresence,
  registerDesktopSidebarPresence,
  selectDesktopSidebarClient,
  setBrowserRoutingPreference,
  submitDesktopSidebarResult,
} from './desktop-sidebar-relay';
import { DesktopSidebarDriver } from './desktop-sidebar-driver';
import { offerTakeoverAndWait } from './takeover';
import { selectBrowserDriver, selectLocalFallbackDriver } from './router';
import {
  desktopSidebarResultHandler,
  desktopSidebarStatusHandler,
  registerLiveActivityHandler,
  setRoutingPreferenceHandler,
} from './browser-agent.controller';

jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../../../config/redis', () => ({ __esModule: true, default: { isOpen: false } }));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../imessage/imessage.service', () => ({
  __esModule: true,
  isOnline: () => false,
  selectAgent: jest.fn(async () => ({ agent: null, note: 'no paired Mac' })),
  listAgents: jest.fn(async () => []),
  agentDisplayName: () => 'Mac',
}));
jest.mock('../computer-agent/vision-client', () => ({
  __esModule: true,
  visionConfigured: jest.fn(async () => false),
}));
jest.mock('./session-browser-client', () => ({
  __esModule: true,
  BROWSER_SERVICE_ENABLED: () => true,
  sessionBrowserAvailable: jest.fn(async () => true),
  sessionBrowserAction: jest.fn(async () => ({ ok: true })),
  sessionBrowserClose: jest.fn(async () => {}),
}));
jest.mock('./glm-client', () => ({
  __esModule: true,
  glmConfigured: jest.fn(async () => true),
  glmChat: jest.fn(),
  stripThink: (s: string) => s,
}));

describe('desktop-sidebar-relay', () => {
  beforeEach(() => {
    __setDesktopSidebarStoreForTests(memoryControlStore());
  });
  afterEach(() => {
    __setDesktopSidebarStoreForTests(null);
  });

  it('tracks presence and protects a newer clientId from an older disconnect', async () => {
    expect(await isDesktopSidebarOnline('u1')).toBe(false);
    const p1 = await registerDesktopSidebarPresence('u1', { clientId: 'ds_client_one', version: '0.2.1', platform: 'mac' });
    expect(p1.clientId).toBe('ds_client_one');
    expect(await isDesktopSidebarOnline('u1')).toBe(true);

    await refreshDesktopSidebarPresence('u1', p1);
    expect((await getDesktopSidebarPresence('u1'))?.clientId).toBe('ds_client_one');

    // Newer window connects and takes ownership of presence.
    await registerDesktopSidebarPresence('u1', { clientId: 'ds_client_two', version: '0.2.1', platform: 'mac' });
    // Old window closes — must NOT clear the newer client's presence.
    await clearDesktopSidebarPresence('u1', 'ds_client_one');
    expect((await getDesktopSidebarPresence('u1'))?.clientId).toBe('ds_client_two');

    // Active window closes — clears presence.
    await clearDesktopSidebarPresence('u1', 'ds_client_two');
    expect(await isDesktopSidebarOnline('u1')).toBe(false);
  });

  it('dispatches commands, isolates results per userId, and resolves cleanly', async () => {
    const pending = dispatchDesktopSidebarCommand(
      'user-a',
      { name: 'navigate', url: 'https://example.com' },
      5_000,
      { pollMs: 15 },
    );

    const cmd = await popDesktopSidebarCommand('user-a');
    expect(cmd).not.toBeNull();
    expect(cmd!.action).toEqual({ name: 'navigate', url: 'https://example.com' });

    // Cross-user spoof attempt must be ignored by user-a's awaiting dispatch.
    await submitDesktopSidebarResult('user-b', cmd!.cmdId, { ok: true, result: { content: 'SPOOFED' } });
    // Real user-a submits the real result.
    await submitDesktopSidebarResult('user-a', cmd!.cmdId, {
      ok: true,
      result: { url: 'https://example.com/', content: 'Example Domain' },
    });

    const out = await pending;
    expect(out.ok).toBe(true);
    expect(out.result?.content).toBe('Example Domain');
  });

  it('writes the pending-command marker strictly before rPush and drops unsolicited results without writing', async () => {
    const base = memoryControlStore();
    const ops: string[] = [];
    const spyStore = {
      get: (k: string) => base.get(k),
      set: async (k: string, v: string, ttl: number) => {
        ops.push(`set:${k}`);
        return base.set(k, v, ttl);
      },
      getDel: (k: string) => base.getDel(k),
      del: (k: string) => base.del(k),
      rPush: async (k: string, v: string, ttl: number) => {
        ops.push(`rPush:${k}`);
        return base.rPush(k, v, ttl);
      },
      lPop: (k: string) => base.lPop(k),
    };
    __setDesktopSidebarStoreForTests(spyStore);

    // Unsolicited result must write zero bytes to RES_KEY.
    await submitDesktopSidebarResult('user-order', 'dsb_00000000-0000-0000-0000-000000000000', {
      ok: true,
      result: { content: 'unsolicited' },
    });
    expect(ops).toEqual([]);

    const pending = dispatchDesktopSidebarCommand(
      'user-order',
      { name: 'navigate', url: 'https://example.com' },
      5_000,
      { pollMs: 10 },
    );
    const cmd = await popDesktopSidebarCommand('user-order');
    expect(cmd).not.toBeNull();

    const setIdx = ops.findIndex((o) => o.startsWith('set:bagent:desktop-sidebar:pending:user-order:'));
    const pushIdx = ops.findIndex((o) => o === 'rPush:bagent:desktop-sidebar:cmd:user-order');
    expect(setIdx).toBeGreaterThanOrEqual(0);
    expect(pushIdx).toBeGreaterThan(setIdx);

    await submitDesktopSidebarResult('user-order', cmd!.cmdId, { ok: true, result: { url: 'https://example.com/' } });
    const out = await pending;
    expect(out.ok).toBe(true);
  });

  it('returns an error object without throwing when the desktop sidebar times out', async () => {
    const out = await dispatchDesktopSidebarCommand('u-timeout', { name: 'get_content' }, 60, { pollMs: 15 });
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(/did not respond/i);
  });

  // ── Ticket bb89fe35: the timeout error carries a diagnostic read-back ────

  it('records the last successful action for the diagnostic read-back', async () => {
    const pending = dispatchDesktopSidebarCommand(
      'u-lastok',
      { name: 'navigate', url: 'https://example.com' },
      5_000,
      { pollMs: 15 },
    );
    const cmd = await popDesktopSidebarCommand('u-lastok');
    await submitDesktopSidebarResult('u-lastok', cmd!.cmdId, {
      ok: true,
      result: { url: 'https://example.com/', content: 'Example Domain' },
    });
    const out = await pending;
    expect(out.ok).toBe(true);

    const last = await getDesktopSidebarLastSuccess('u-lastok');
    expect(last).not.toBeNull();
    expect(last!.action).toBe('navigate');
    expect(last!.url).toBe('https://example.com/');
    expect(typeof last!.at).toBe('number');
  });

  it('enriches the timeout error when the app is connected but the web view is hung (presence + last success)', async () => {
    await registerDesktopSidebarPresence('u-diag', { clientId: 'ds_diag_client', version: '0.9.39', platform: 'mac' });
    // An earlier action DID complete, so the read-back can name it.
    const earlier = dispatchDesktopSidebarCommand('u-diag', { name: 'navigate', url: 'https://example.com' }, 5_000, { pollMs: 15 });
    const cmd = await popDesktopSidebarCommand('u-diag');
    await submitDesktopSidebarResult('u-diag', cmd!.cmdId, { ok: true, result: { url: 'https://example.com/' } });
    await earlier;

    const out = await dispatchDesktopSidebarCommand('u-diag', { name: 'get_content' }, 120, { pollMs: 15 });
    expect(out.ok).toBe(false);
    // Signature sentence stays FIRST — glm-loop matches it for the early abort.
    expect(out.error).toMatch(/^Digby macOS sidebar browser did not respond within /);
    expect(out.error).toMatch(/\[diagnostic: app v0\.9\.39 on mac is connected \(web-shell heartbeat \d+s old\) but the native sidebar browser is not executing commands/);
    expect(out.error).toMatch(/last successful sidebar action: navigate to https:\/\/example\.com\//);
    expect(out.error).toMatch(/recovery: fully quit and reopen the Digby app/);
  });

  it('names a dropped connection and a cold history in the timeout diagnostic', async () => {
    // No presence, no prior success: the read-back must still name the fault.
    const out = await dispatchDesktopSidebarCommand('u-cold', { name: 'get_content' }, 60, { pollMs: 15 });
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(/no live sidebar heartbeat — the Digby app window or its sidebar connection closed mid-task/);
    expect(out.error).toMatch(/no successful sidebar action recorded in the last 24h/);
  });
});

describe('freshDesktopSidebarStatus (bb89fe35 run-header read-back)', () => {
  beforeEach(() => {
    __setDesktopSidebarStoreForTests(memoryControlStore());
  });
  afterEach(() => {
    __setDesktopSidebarStoreForTests(null);
  });

  it('reports the live app version and heartbeat age while connected', async () => {
    await registerDesktopSidebarPresence('u-hdr', { clientId: 'ds_hdr_client_1', version: '0.9.39', platform: 'mac' });
    const status = await freshDesktopSidebarStatus('u-hdr', 'connected (Digby macOS native sidebar browser)');
    expect(status).toMatch(/^connected \(Digby macOS native sidebar browser · app v0\.9\.39 · heartbeat \d+s old\)$/);
  });

  it('reads offline at the END of a run when the connection dropped, not the selection-time status', async () => {
    await registerDesktopSidebarPresence('u-hdr2', { clientId: 'ds_hdr_client_2', version: '0.9.39', platform: 'mac' });
    await clearDesktopSidebarPresence('u-hdr2', 'ds_hdr_client_2');
    const status = await freshDesktopSidebarStatus('u-hdr2', 'connected (Digby macOS native sidebar browser)');
    expect(status).toMatch(/^offline \(Digby macOS native sidebar browser — app connection lost mid-task; was: connected \(Digby macOS native sidebar browser\)\)$/);
  });
});

describe('DesktopSidebarDriver', () => {
  beforeEach(() => {
    __setDesktopSidebarStoreForTests(memoryControlStore());
  });
  afterEach(() => {
    __setDesktopSidebarStoreForTests(null);
  });

  it('executes actions, clips long content, captures liveView, and advertises native capabilities', async () => {
    await registerDesktopSidebarPresence('u-drv', { clientId: 'ds_drv_1', version: '0.2.1' });
    const driver = new DesktopSidebarDriver('u-drv', { pollMs: 15 });
    expect(driver.kind).toBe('desktop');
    expect(await driver.isAvailable()).toBe(true);
    expect(driver.interactionCapability()).toBe('cdp');
    expect(driver.takeoverCapable()).toBe(true);
    expect(driver.credentialFillCapable()).toBe(true);

    const execP = driver.execute({ name: 'navigate', url: 'https://news.ycombinator.com' });
    const cmd = await popDesktopSidebarCommand('u-drv');
    await submitDesktopSidebarResult('u-drv', cmd!.cmdId, {
      ok: true,
      result: { url: 'https://news.ycombinator.com/', content: 'x'.repeat(13000) },
    });
    const obs = await execP;
    expect(obs.ok).toBe(true);
    expect(obs.driver).toBe('desktop');
    expect(obs.truncated).toBe(true);
    expect(obs.content!.length).toBeLessThanOrEqual(12020);

    const lvP = driver.liveView();
    const lvCmd = await popDesktopSidebarCommand('u-drv');
    expect(lvCmd!.action.name).toBe('screenshot');
    await submitDesktopSidebarResult('u-drv', lvCmd!.cmdId, {
      ok: true,
      result: { url: 'https://news.ycombinator.com/', screenshotBase64: 'ZmFrZQ==', screenshotMime: 'image/jpeg' },
    });
    const frame = await lvP;
    expect(frame).toEqual({
      screenshotBase64: 'ZmFrZQ==',
      mime: 'image/jpeg',
      url: 'https://news.ycombinator.com/',
    });

    await driver.close();
    const idleCmd = await popDesktopSidebarCommand('u-drv');
    expect(idleCmd!.action).toMatchObject({ name: 'set_agent_status', mode: 'idle' });
  });
});

describe('router integration with native desktop sidebar browser', () => {
  beforeEach(() => {
    __setDesktopSidebarStoreForTests(memoryControlStore());
  });
  afterEach(() => {
    __setDesktopSidebarStoreForTests(null);
  });

  it('prefers desktop sidebar over hosted cloud browser when Digby.app is open', async () => {
    await registerDesktopSidebarPresence('u-route', { clientId: 'ds_route_1', version: '0.2.1' });
    const sel = await selectBrowserDriver('u-route', 'Check prices on oplaytcg.com', { sessionKey: 'chat:123' });
    expect(sel.kind).toBe('desktop');
  });

  it('explicit target="in_app" routes to connected desktop sidebar even when a device label is also passed', async () => {
    await registerDesktopSidebarPresence('u-inapp-dev', { clientId: 'ds_inapp_1', version: '0.2.6' });
    const selInApp = await selectBrowserDriver('u-inapp-dev', 'Fill the onboarding form', {
      sessionKey: 'chat:123',
      target: 'in_app',
      device: 'Pauls-Mac-mini',
    });
    expect(selInApp.kind).toBe('desktop');

    // Without target="in_app", an explicit device label still bypasses desktop sidebar.
    const selDeviceOnly = await selectBrowserDriver('u-inapp-dev', 'Fill the onboarding form', {
      sessionKey: 'chat:123',
      device: 'Pauls-Mac-mini',
    });
    expect(selDeviceOnly.kind).not.toBe('desktop');
  });

  it('never hijacks the visible desktop sidebar for machineTriggered background runs', async () => {
    await registerDesktopSidebarPresence('u-cron', { clientId: 'ds_cron_1', version: '0.2.1' });
    const sel = await selectBrowserDriver('u-cron', 'Check prices on oplaytcg.com', {
      sessionKey: 'chat:123',
      machineTriggered: true,
    });
    expect(sel.kind).toBe('hosted');
  });

  it('selectLocalFallbackDriver switches to live desktop sidebar when cloud hits a bot wall', async () => {
    await registerDesktopSidebarPresence('u-fb', { clientId: 'ds_fb_1', version: '0.2.1' });
    const fb = await selectLocalFallbackDriver('u-fb');
    expect(fb?.kind).toBe('desktop');
  });
});

describe('takeover on native desktop sidebar browser', () => {
  beforeEach(() => {
    __setControlStoreForTests(memoryControlStore());
    __setDesktopSidebarStoreForTests(memoryControlStore());
  });
  afterEach(() => {
    __setControlStoreForTests(null);
    __setDesktopSidebarStoreForTests(null);
  });

  it('offerTakeoverAndWait activates immediately on desktop, shows native banner, and resumes on hand-back', async () => {
    const banners: Array<{ mode: string; reason?: string }> = [];
    const driver = new DesktopSidebarDriver('u-tk', { pollMs: 10 });
    jest.spyOn(driver, 'setBanner').mockImplementation(async (mode, info) => {
      banners.push({ mode, reason: info?.reason });
    });
    jest.spyOn(driver, 'execute').mockResolvedValue({
      ok: true,
      driver: 'desktop',
      action: 'get_content',
      url: 'https://oplaytcg.com/account',
      content: 'Welcome back, Paul!',
    });

    const events: Array<{ type: string; data: any }> = [];
    const offerP = offerTakeoverAndWait(
      {
        runId: 'br_11111111-1111-1111-1111-111111111111',
        userId: 'u-tk',
        driver,
        driverKind: 'desktop',
        sendEvent: (type, data) => events.push({ type, data }),
        scrub: (s) => s,
        emitLiveFrame: async () => {},
        pollMs: 15,
      },
      'Sign in with Google on oplaytcg.com',
      5_000,
    );

    // Wait briefly for takeover to become active, then simulate user clicking "Hand back".
    await new Promise((r) => setTimeout(r, 40));
    const cur = await getTakeover('br_11111111-1111-1111-1111-111111111111');
    expect(cur?.state).toBe('active');
    await putTakeover({ ...cur!, state: 'handed_back' });

    const outcome = await offerP;
    expect(outcome).not.toBeNull();
    expect(outcome!.reason).toBe('handed_back');
    expect(outcome!.note).toContain('Welcome back, Paul!');
    expect(banners).toEqual([
      { mode: 'takeover', reason: 'Sign in with Google on oplaytcg.com' },
      { mode: 'driving', reason: undefined },
    ]);
  });
});

describe('desktop-sidebar controller handlers', () => {
  beforeEach(() => {
    __setDesktopSidebarStoreForTests(memoryControlStore());
  });
  afterEach(() => {
    __setDesktopSidebarStoreForTests(null);
  });

  function mockRes() {
    const out: { statusCode: number; body: any } = { statusCode: 200, body: null };
    const res: any = {
      status(code: number) { out.statusCode = code; return res; },
      json(body: any) { out.body = body; return res; },
    };
    return { res, out };
  }

  it('reports live desktop sidebar status and rejects malformed cmdId on result submit', async () => {
    const { res: r1, out: o1 } = mockRes();
    await desktopSidebarStatusHandler({ user: { id: 'u-ctl' } } as any, r1, jest.fn());
    expect(o1.body.data.connected).toBe(false);

    await registerDesktopSidebarPresence('u-ctl', { clientId: 'ds_ctl_1', version: '0.2.1' });
    const { res: r2, out: o2 } = mockRes();
    await desktopSidebarStatusHandler({ user: { id: 'u-ctl' } } as any, r2, jest.fn());
    expect(o2.body.data.connected).toBe(true);
    expect(o2.body.data.presence.version).toBe('0.2.1');

    const { res: r3, out: o3 } = mockRes();
    await desktopSidebarResultHandler(
      { user: { id: 'u-ctl' }, body: { cmdId: 'bad-id', ok: true } } as any,
      r3,
      jest.fn(),
    );
    expect(o3.statusCode).toBe(400);

    const { res: r4, out: o4 } = mockRes();
    await desktopSidebarResultHandler(
      { user: { id: 'u-ctl' }, body: { cmdId: 'dsb_11111111-1111-1111-1111-111111111111', ok: true, result: { url: 'https://digby.ai' } } } as any,
      r4,
      jest.fn(),
    );
    expect(o4.statusCode).toBe(200);
    expect(o4.body.data.accepted).toBe(true);
  });
});

// ── Ticket 14e25b25: the backend half of the sidebar health actions ──────

describe('desktop-sidebar relay duplicate-result idempotency (14e25b25)', () => {
  beforeEach(() => {
    __setDesktopSidebarStoreForTests(memoryControlStore());
  });
  afterEach(() => {
    __setDesktopSidebarStoreForTests(null);
  });

  it('a duplicate result POST after the dispatch consumed the first copy is an inert no-op', async () => {
    // The web shell's bridge retries a failed result POST once (bb89fe35),
    // re-POSTing the SAME payload. If the first copy already reached the
    // dispatcher, the retry must neither throw nor resurrect anything for a
    // later dispatch: the relay consumes results with getDel-once semantics,
    // and the retried slot references a cmdId no future dispatch will ever
    // poll (cmdIds are unique per dispatch).
    const pending = dispatchDesktopSidebarCommand('u-dup', { name: 'get_content' }, 5_000, { pollMs: 15 });
    const cmd = await popDesktopSidebarCommand('u-dup');
    expect(cmd).not.toBeNull();

    await submitDesktopSidebarResult('u-dup', cmd!.cmdId, { ok: true, result: { content: 'THE RESULT' } });
    const out = await pending;
    expect(out.ok).toBe(true);
    expect(out.result?.content).toBe('THE RESULT');

    // The retry copy arrives AFTER consumption — must not throw.
    await expect(
      submitDesktopSidebarResult('u-dup', cmd!.cmdId, { ok: true, result: { content: 'THE RESULT' } }),
    ).resolves.toBeUndefined();

    // And a NEW dispatch on the same user is unaffected by the orphaned slot.
    const nextP = dispatchDesktopSidebarCommand('u-dup', { name: 'navigate', url: 'https://example.com' }, 60, { pollMs: 10 });
    const nextCmd = await popDesktopSidebarCommand('u-dup');
    expect(nextCmd!.action.name).toBe('navigate');
    await submitDesktopSidebarResult('u-dup', nextCmd!.cmdId, { ok: true, result: { url: 'https://example.com/' } });
    const nextOut = await nextP;
    expect(nextOut.ok).toBe(true);
    expect(nextOut.result?.content).toBeUndefined();
  });

  it('a duplicate result POST landing BEFORE consumption still delivers one result, not two (set semantics)', async () => {
    // Both copies land while the dispatcher is still polling. submitDesktopSidebarResult
    // is a SET on the cmdId slot: an identical retried payload overwrites the
    // first copy in place, so the awaiting dispatch resolves exactly once
    // with the same result — no duplication, no error.
    const pending = dispatchDesktopSidebarCommand('u-dup2', { name: 'get_content' }, 5_000, { pollMs: 15 });
    const cmd = await popDesktopSidebarCommand('u-dup2');

    await submitDesktopSidebarResult('u-dup2', cmd!.cmdId, { ok: true, result: { content: 'THE RESULT' } });
    await submitDesktopSidebarResult('u-dup2', cmd!.cmdId, { ok: true, result: { content: 'THE RESULT' } });

    const out = await pending;
    expect(out.ok).toBe(true);
    expect(out.result?.content).toBe('THE RESULT');
  });
});

describe('DesktopSidebarDriver health actions (14e25b25)', () => {
  beforeEach(() => {
    __setDesktopSidebarStoreForTests(memoryControlStore());
  });
  afterEach(() => {
    __setDesktopSidebarStoreForTests(null);
  });

  it('ping dispatches the Swift ping action and surfaces the health read-back', async () => {
    const driver = new DesktopSidebarDriver('u-ping', { pollMs: 15 });
    const pingP = driver.ping();
    const cmd = await popDesktopSidebarCommand('u-ping');
    expect(cmd).not.toBeNull();
    expect(cmd!.action).toEqual({ name: 'ping' });
    await submitDesktopSidebarResult('u-ping', cmd!.cmdId, {
      ok: true,
      result: { url: 'https://example.com/', health: { jsAlive: true, isLoading: false, estimatedProgress: 1 } },
    });
    const obs = await pingP;
    expect(obs).toMatchObject({
      ok: true,
      driver: 'desktop',
      action: 'ping',
      url: 'https://example.com/',
      health: { jsAlive: true, isLoading: false, estimatedProgress: 1 },
    });
  });

  it('ping normalizes a malformed health read-back instead of trusting it', async () => {
    const driver = new DesktopSidebarDriver('u-ping2', { pollMs: 15 });
    const pingP = driver.ping();
    const cmd = await popDesktopSidebarCommand('u-ping2');
    await submitDesktopSidebarResult('u-ping2', cmd!.cmdId, {
      ok: true,
      result: { url: 'https://example.com/', health: { jsAlive: 'yes', estimatedProgress: 'half' } as any },
    });
    const obs = await pingP;
    expect(obs.ok).toBe(true);
    expect(obs.health).toEqual({ jsAlive: true, isLoading: false, estimatedProgress: 0 });
  });

  it('a failed ping reports ok:false with the Swift error (never throws)', async () => {
    const driver = new DesktopSidebarDriver('u-ping-fail', { pollMs: 15 });
    const pingP = driver.ping();
    const cmd = await popDesktopSidebarCommand('u-ping-fail');
    await submitDesktopSidebarResult('u-ping-fail', cmd!.cmdId, {
      ok: false,
      error: 'Sidebar web view unresponsive (JS round-trip timed out after 5s). Restart it with the restart action, or fully quit and reopen Digby.app.',
    });
    const obs = await pingP;
    expect(obs.ok).toBe(false);
    expect(obs.action).toBe('ping');
    expect(obs.error).toContain('JS round-trip timed out');
  });

  it('restart dispatches the Swift restart action and surfaces the restarted flag', async () => {
    const driver = new DesktopSidebarDriver('u-restart', { pollMs: 15 });
    const restartP = driver.restart();
    const cmd = await popDesktopSidebarCommand('u-restart');
    expect(cmd).not.toBeNull();
    expect(cmd!.action).toEqual({ name: 'restart' });
    await submitDesktopSidebarResult('u-restart', cmd!.cmdId, {
      ok: true,
      result: { url: 'https://example.com/', restarted: true },
    });
    const obs = await restartP;
    expect(obs).toMatchObject({
      ok: true,
      driver: 'desktop',
      action: 'restart',
      url: 'https://example.com/',
      restarted: true,
    });
  });

  it('a non-boolean restarted value never surfaces on the observation', async () => {
    const driver = new DesktopSidebarDriver('u-restart2', { pollMs: 15 });
    const restartP = driver.restart();
    const cmd = await popDesktopSidebarCommand('u-restart2');
    await submitDesktopSidebarResult('u-restart2', cmd!.cmdId, {
      ok: true,
      result: { url: 'https://example.com/', restarted: 'yes' } as any,
    });
    const obs = await restartP;
    expect(obs.ok).toBe(true);
    expect(obs.restarted).toBeUndefined();
  });
});

describe('desktop-sidebar controller health read-back whitelist (14e25b25)', () => {
  beforeEach(() => {
    __setDesktopSidebarStoreForTests(memoryControlStore());
  });
  afterEach(() => {
    __setDesktopSidebarStoreForTests(null);
  });

  function mockRes() {
    const out: { statusCode: number; body: any } = { statusCode: 200, body: null };
    const res: any = {
      status(code: number) { out.statusCode = code; return res; },
      json(body: any) { out.body = body; return res; },
    };
    return { res, out };
  }

  it('a ping result POSTed through the controller handler carries health to the awaiting driver dispatch', async () => {
    const userId = 'u-e2e-ping';
    const driver = new DesktopSidebarDriver(userId, { pollMs: 15 });
    const pingP = driver.ping();
    const cmd = await popDesktopSidebarCommand(userId);
    expect(cmd!.action).toEqual({ name: 'ping' });

    // The app's web shell POSTs the Swift result through the controller route.
    const { res, out } = mockRes();
    await desktopSidebarResultHandler(
      {
        user: { id: userId },
        body: {
          cmdId: cmd!.cmdId,
          ok: true,
          result: { url: 'https://example.com/', health: { jsAlive: true, isLoading: true, estimatedProgress: 0.42 } },
        },
      } as any,
      res,
      jest.fn(),
    );
    expect(out.statusCode).toBe(200);
    expect(out.body.data.accepted).toBe(true);

    const obs = await pingP;
    expect(obs.ok).toBe(true);
    expect(obs.health).toEqual({ jsAlive: true, isLoading: true, estimatedProgress: 0.42 });
  });

  it('a restart result POSTed through the controller handler carries the restarted flag to the awaiting driver dispatch', async () => {
    const userId = 'u-e2e-restart';
    const driver = new DesktopSidebarDriver(userId, { pollMs: 15 });
    const restartP = driver.restart();
    const cmd = await popDesktopSidebarCommand(userId);

    const { res, out } = mockRes();
    await desktopSidebarResultHandler(
      {
        user: { id: userId },
        body: { cmdId: cmd!.cmdId, ok: true, result: { url: 'https://example.com/', restarted: true } },
      } as any,
      res,
      jest.fn(),
    );
    expect(out.statusCode).toBe(200);

    const obs = await restartP;
    expect(obs.ok).toBe(true);
    expect(obs.restarted).toBe(true);
  });

  it('a malformed health read-back is normalized, not trusted, through the whitelist', async () => {
    const userId = 'u-e2e-malformed';
    const driver = new DesktopSidebarDriver(userId, { pollMs: 15 });
    const pingP = driver.ping();
    const cmd = await popDesktopSidebarCommand(userId);

    const { res, out } = mockRes();
    await desktopSidebarResultHandler(
      {
        user: { id: userId },
        body: {
          cmdId: cmd!.cmdId,
          ok: true,
          result: { url: 'https://example.com/', health: { jsAlive: 'definitely', estimatedProgress: 'half' } as any },
        },
      } as any,
      res,
      jest.fn(),
    );
    expect(out.statusCode).toBe(200);

    const obs = await pingP;
    expect(obs.ok).toBe(true);
    expect(obs.health).toEqual({ jsAlive: true, isLoading: false, estimatedProgress: 0 });
  });

  it('multi-tab actions forward tabIndex/newTab and controller whitelists tabs + activeTabIndex', async () => {
    const userId = 'u-e2e-tabs';
    const driver = new DesktopSidebarDriver(userId, { pollMs: 15 });
    expect(driver.multiTabCapable()).toBe(true);

    const execP = driver.execute({ name: 'switch_tab', tabIndex: 1, reasoning: 'Check docs tab' });
    const cmd = await popDesktopSidebarCommand(userId);
    expect(cmd).not.toBeNull();
    expect(cmd!.action).toMatchObject({ name: 'switch_tab', tabIndex: 1 });

    const { res, out } = mockRes();
    await desktopSidebarResultHandler(
      {
        user: { id: userId },
        body: {
          cmdId: cmd!.cmdId,
          ok: true,
          result: {
            url: 'https://docs.example.com/',
            title: 'Docs',
            content: 'Title: Docs',
            activeTabIndex: 1,
            tabs: [
              { index: 0, id: 'tab_1', url: 'https://github.com/', title: 'GitHub', active: false, isLoading: false },
              { index: 1, id: 'tab_2', url: 'https://docs.example.com/', title: 'Docs', active: true, isLoading: false, agentDriving: true },
            ],
          },
        },
      } as any,
      res,
      jest.fn(),
    );
    expect(out.statusCode).toBe(200);

    const obs = await execP;
    expect(obs.ok).toBe(true);
    expect(obs.activeTabIndex).toBe(1);
    expect(obs.tabs).toHaveLength(2);
    expect(obs.tabs?.[1]).toMatchObject({
      index: 1,
      id: 'tab_2',
      url: 'https://docs.example.com/',
      title: 'Docs',
      active: true,
      agentDriving: true,
    });

    // liveView also preserves tabs snapshot
    const lvP = driver.liveView();
    const lvCmd = await popDesktopSidebarCommand(userId);
    await submitDesktopSidebarResult(userId, lvCmd!.cmdId, {
      ok: true,
      result: {
        url: 'https://docs.example.com/',
        screenshotBase64: 'AAA',
        screenshotMime: 'image/jpeg',
        tabs: [
          { index: 0, url: 'https://github.com/', title: 'GitHub', active: false },
          { index: 1, url: 'https://docs.example.com/', title: 'Docs', active: true },
        ],
      },
    });
    const lv = await lvP;
    expect(lv?.tabs).toHaveLength(2);
    expect(lv?.tabs?.[1].active).toBe(true);
  });
});

describe('multi-device mobile + desktop client browser relay & Live Activity tokens', () => {
  beforeEach(() => {
    __setControlStoreForTests(memoryControlStore());
    __setDesktopSidebarStoreForTests(memoryControlStore());
  });
  afterEach(() => {
    __setControlStoreForTests(null);
    __setDesktopSidebarStoreForTests(null);
  });

  it('tracks concurrent macOS + iOS clients, isolates per-client queues, and routes chat hints to iPhone', async () => {
    await registerDesktopSidebarPresence('u-multi', { clientId: 'ds_mac_main', version: '0.2.9', platform: 'mac' });
    await registerDesktopSidebarPresence('u-multi', { clientId: 'mb_ios_phone', version: '1.0.3', platform: 'ios' });

    const clients = await listDesktopSidebarClients('u-multi');
    expect(clients.map((c) => c.clientId).sort()).toEqual(['ds_mac_main', 'mb_ios_phone']);

    // Default without hint prefers mac when both are online.
    const defPick = await selectDesktopSidebarClient('u-multi');
    expect(defPick?.clientId).toBe('ds_mac_main');

    // Chat sent from iPhone binds that chat to mb_ios_phone.
    await noteActiveBrowserClient('u-multi', 'mb_ios_phone', 'chat-phone-1');
    const chatPick = await selectDesktopSidebarClient('u-multi', { chatId: 'chat-phone-1' });
    expect(chatPick?.clientId).toBe('mb_ios_phone');
    expect(chatPick?.platform).toBe('ios');

    // Router creates a driver targeting mb_ios_phone with mobile-aware reason.
    const sel = await selectBrowserDriver('u-multi', 'Open example.com', { chatId: 'chat-phone-1', sessionKey: 'user:u-multi' });
    expect(sel.kind).toBe('desktop');
    expect(sel.reason).toMatch(/iOS in-app browser/i);

    // Targeted commands only dequeue on the intended device.
    const pending = dispatchDesktopSidebarCommand(
      'u-multi',
      { name: 'navigate', url: 'https://example.com' },
      5_000,
      { pollMs: 10, targetClientId: 'mb_ios_phone', platform: 'ios' },
    );
    expect(await popDesktopSidebarCommand('u-multi', 'ds_mac_main')).toBeNull();
    const iosCmd = await popDesktopSidebarCommand('u-multi', 'mb_ios_phone');
    expect(iosCmd?.action).toEqual({ name: 'navigate', url: 'https://example.com' });
    await submitDesktopSidebarResult('u-multi', iosCmd!.cmdId, { ok: true, result: { url: 'https://example.com/' } });
    expect((await pending).ok).toBe(true);

    // When iPhone backgrounds and clears presence, Mac remains online immediately.
    await clearDesktopSidebarPresence('u-multi', 'mb_ios_phone');
    expect(await isDesktopSidebarOnline('u-multi', 'mb_ios_phone')).toBe(false);
    expect(await isDesktopSidebarOnline('u-multi', 'ds_mac_main')).toBe(true);
    expect((await getDesktopSidebarPresence('u-multi'))?.clientId).toBe('ds_mac_main');
  });

  it('registers Live Activity tokens owner-scoped and rejects invalid hex tokens', async () => {
    const runId = 'br_22222222-2222-2222-2222-222222222222';
    await putBrowserRun({
      runId,
      userId: 'u-la',
      chatId: 'c-la',
      sessionKey: 'user:u-la',
      driver: 'hosted',
      takeoverCapable: true,
      startedAt: Date.now(),
      ownerInstanceId: 'inst-1',
    });

    const mkRes = () => {
      const out: { statusCode: number; body: any } = { statusCode: 200, body: null };
      const res: any = {
        status(code: number) { out.statusCode = code; return res; },
        json(body: any) { out.body = body; return res; },
      };
      return { res, out };
    };

    const bad = mkRes();
    await registerLiveActivityHandler({ user: { id: 'u-la' }, params: { runId }, body: { token: 'not-hex!' } } as any, bad.res, jest.fn());
    expect(bad.out.statusCode).toBe(400);

    const otherUser = mkRes();
    await registerLiveActivityHandler({ user: { id: 'u-other' }, params: { runId }, body: { token: 'a'.repeat(64) } } as any, otherUser.res, jest.fn());
    expect(otherUser.out.statusCode).toBe(404);

    const good = mkRes();
    await registerLiveActivityHandler({ user: { id: 'u-la' }, params: { runId }, body: { token: 'a'.repeat(64) } } as any, good.res, jest.fn());
    expect(good.out.statusCode).toBe(200);
    expect(await getBrowserLiveActivityToken('u-la', runId)).toBe('a'.repeat(64));
  });

  it('follows originating surface (iPhone -> Mac -> plain Web) and honors explicit user routing preferences', async () => {
    const sessMod = require('./session-browser-client');
    const origEnabled = sessMod.BROWSER_SERVICE_ENABLED;
    const origAvail = sessMod.sessionBrowserAvailable;
    sessMod.BROWSER_SERVICE_ENABLED = jest.fn(() => true);
    sessMod.sessionBrowserAvailable = jest.fn(async () => true);
    try {
      await registerDesktopSidebarPresence('u-smart', {
        clientId: 'ds_macbook_pro',
        version: '0.2.11',
        platform: 'mac',
        deviceName: 'MacBook Pro',
      });
      await registerDesktopSidebarPresence('u-smart', {
        clientId: 'mb_iphone_16',
        version: '1.0.3',
        platform: 'ios',
      });

      // 1. User messages from iPhone → routes to iPhone with iOS reason (never says "macOS").
      await noteActiveClientContext('u-smart', { surface: 'ios', browserClientId: 'mb_iphone_16' }, 'chat-1');
      const iosSel = await selectBrowserDriver('u-smart', 'Open docs', { chatId: 'chat-1', sessionKey: 'user:u-smart' });
      expect(iosSel.kind).toBe('desktop');
      expect(iosSel.reason).toMatch(/iOS in-app browser/i);
      expect(iosSel.reason).not.toMatch(/macOS/i);

      // 2. User switches to MacBook Pro Digby.app → immediately overrides iPhone hint.
      await noteActiveClientContext(
        'u-smart',
        { surface: 'mac_app', browserClientId: 'ds_macbook_pro', deviceName: 'MacBook Pro' },
        'chat-1',
      );
      const macSel = await selectBrowserDriver('u-smart', 'Open docs', { chatId: 'chat-1', sessionKey: 'user:u-smart' });
      expect(macSel.kind).toBe('desktop');
      expect(macSel.reason).toContain('MacBook Pro');

      // 3. User switches to plain Web Chrome tab → Auto uses Cloud Browser right in their active tab.
      await noteActiveClientContext('u-smart', { surface: 'web' }, 'chat-1');
      const ctxAfterWeb = await getActiveClientContext('u-smart', 'chat-1');
      expect(ctxAfterWeb?.surface).toBe('web');
      const webSel = await selectBrowserDriver('u-smart', 'Open docs', { chatId: 'chat-1', sessionKey: 'user:u-smart' });
      expect(webSel.kind).toBe('hosted');
      expect(webSel.reason).toMatch(/active web tab/i);

      // 4. Explicit user preference pinned to 'client' (iPhone) overrides plain-web Auto.
      await setBrowserRoutingPreference('u-smart', { mode: 'client', clientId: 'mb_iphone_16' });
      const pinnedIos = await selectBrowserDriver('u-smart', 'Open docs', { chatId: 'chat-1', sessionKey: 'user:u-smart' });
      expect(pinnedIos.kind).toBe('desktop');
      expect(pinnedIos.reason).toMatch(/iOS in-app browser/i);

      // 5. Explicit user preference pinned to 'cloud' forces Hosted Cloud Browser even while on MacBook Pro.
      await noteActiveClientContext('u-smart', { surface: 'mac_app', browserClientId: 'ds_macbook_pro' }, 'chat-1');
      await setBrowserRoutingPreference('u-smart', { mode: 'cloud' });
      const pinnedCloud = await selectBrowserDriver('u-smart', 'Open docs', { chatId: 'chat-1', sessionKey: 'user:u-smart' });
      expect(pinnedCloud.kind).toBe('hosted');
      expect(pinnedCloud.reason).toMatch(/preferred browser setting/i);

      // 6. PUT /browser-agent/routing-preference validates input and GET /desktop-sidebar/status surfaces preference + clients.
      const mkRes = () => {
        const out: { statusCode: number; body: any } = { statusCode: 200, body: null };
        const res: any = {
          status(code: number) { out.statusCode = code; return res; },
          json(body: any) { out.body = body; return res; },
        };
        return { res, out };
      };
      const badPref = mkRes();
      await setRoutingPreferenceHandler({ user: { id: 'u-smart' }, body: { mode: 'client', clientId: 'bad!' } } as any, badPref.res, jest.fn());
      expect(badPref.out.statusCode).toBe(400);

      const goodPref = mkRes();
      await setRoutingPreferenceHandler({ user: { id: 'u-smart' }, body: { mode: 'auto' } } as any, goodPref.res, jest.fn());
      expect(goodPref.out.statusCode).toBe(200);
      expect(await getBrowserRoutingPreference('u-smart')).toEqual({ mode: 'auto' });

      const st = mkRes();
      await desktopSidebarStatusHandler({ user: { id: 'u-smart' } } as any, st.res, jest.fn());
      expect(st.out.body.data.preference).toEqual({ mode: 'auto' });
      expect(st.out.body.data.clients.find((c: any) => c.clientId === 'ds_macbook_pro')?.deviceName).toBe('MacBook Pro');
      expect(st.out.body.data.activeClient?.surface).toBe('mac_app');
    } finally {
      sessMod.BROWSER_SERVICE_ENABLED = origEnabled;
      sessMod.sessionBrowserAvailable = origAvail;
    }
  });
});

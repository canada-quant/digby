/**
 * SOTA Browser Automation Hardening tests — covers all three browser stacks
 * (Cloud/Hosted, Mac In-App Sidebar, Local Playwright) plus deterministic
 * routing (`target` parameter + HOSTED router guidance) and form-action wiring
 * (`select_option`, `press_key`, `wait`, multi-tab, 12k content clipping).
 */

import * as fs from 'fs';
import * as path from 'path';

jest.mock('../platform/decision-gate', () => ({
  __esModule: true,
  decide: jest.fn(async () => null),
  decisionMode: () => 'off',
  decisionThreshold: (_p: string, fallback: number) => fallback,
  recordDecisionOutcome: jest.fn(),
  confidenceOf: () => 0,
}));

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.mock('../imessage/imessage.service', () => ({
  __esModule: true,
  listAgents: jest.fn(),
  selectAgent: jest.fn(),
  agentDisplayName: (a: any) => (a?.label || a?.deviceName || 'Mac'),
  isOnline: (d: Date | null | undefined) => !!d && Date.now() - new Date(d).getTime() < 45_000,
}));

const mockDispatch = jest.fn();
jest.mock('../imessage/agent-link', () => ({
  __esModule: true,
  agentBroker: { dispatch: (...a: any[]) => mockDispatch(...a) },
  agentVersionAtLeast: (version: string | null | undefined, min: string) => {
    if (!version) return false;
    const a = String(version).split('.').map((n) => parseInt(n, 10) || 0);
    const b = String(min).split('.').map((n) => parseInt(n, 10) || 0);
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      const x = a[i] || 0;
      const y = b[i] || 0;
      if (x > y) return true;
      if (x < y) return false;
    }
    return true;
  },
}));

const mockSessionBrowserAction = jest.fn();
const mockSessionBrowserAvailable = jest.fn();
const mockSessionBrowserClose = jest.fn();
jest.mock('./session-browser-client', () => ({
  __esModule: true,
  BROWSER_SERVICE_ENABLED: () => process.env.BROWSER_SERVICE_ENABLED === '1',
  sessionBrowserAction: (...a: any[]) => mockSessionBrowserAction(...a),
  sessionBrowserAvailable: (...a: any[]) => mockSessionBrowserAvailable(...a),
  sessionBrowserClose: (...a: any[]) => mockSessionBrowserClose(...a),
}));

jest.mock('./session-relay', () => ({
  __esModule: true,
  hydrateSharedProfileState: jest.fn(async () => {}),
  saveSharedProfileState: jest.fn(async () => {}),
}));

jest.mock('../model-endpoints/model-roles.service', () => ({
  __esModule: true,
  resolveRoleModel: async () => '',
  resolveRoleFallback: async () => '',
}));

jest.mock('../computer-agent/vision-client', () => ({
  __esModule: true,
  visionConfigured: jest.fn(async () => true),
}));

const mockGlmChat = jest.fn();
const mockGlmConfigured = jest.fn();
jest.mock('./glm-client', () => ({
  __esModule: true,
  glmChat: (...a: any[]) => mockGlmChat(...a),
  glmConfigured: (...a: any[]) => mockGlmConfigured(...a),
  stripThink: (s: string) => s,
}));

jest.mock('./run-control', () => {
  const actual = jest.requireActual('./run-control');
  return {
    __esModule: true,
    ...actual,
    createBrowserRun: jest.fn(async () => {}),
    updateBrowserRun: jest.fn(async () => {}),
    getBrowserRun: jest.fn(async () => null),
    clearBrowserRun: jest.fn(async () => {}),
    waitForTakeoverRelease: jest.fn(async () => 'resumed'),
  };
});

jest.mock('../mcp-search', () => ({
  __esModule: true,
  callMcpTool: jest.fn(async () => ({ content: '' })),
  mcpBrowserGatewayTarget: () => null,
}));

jest.mock('../brightdata-direct', () => ({
  __esModule: true,
  directScreenshotPng: jest.fn(async () => null),
}));

jest.mock('../mcp-session', () => ({
  __esModule: true,
  mcpSessions: { close: jest.fn(async () => {}) },
  browserMcpSessionKey: () => 'bs:test',
}));

jest.mock('../platform/instance-setup', () => ({
  __esModule: true,
  webSearchStatus: () => ({ ok: true }),
  webSearchProblemSuffix: () => '',
  webSearchMissingOnInstance: () => false,
}));

import { listAgents, selectAgent } from '../imessage/imessage.service';
import { selectBrowserDriver, selectLocalFallbackDriver } from './router';
import { HostedBrowserDriver } from './hosted-driver';
import { DesktopSidebarDriver } from './desktop-sidebar-driver';
import { LocalBrowserDriver } from './local-driver';
import { CloudBrowserDriver } from './cloud-driver';
import { BROWSER_TOOL_SCHEMA, runBrowserAgentSession } from './glm-loop';
import {
  __setDesktopSidebarStoreForTests,
  popDesktopSidebarCommand,
  registerDesktopSidebarPresence,
  submitDesktopSidebarResult,
} from './desktop-sidebar-relay';
import { __setControlStoreForTests, memoryControlStore } from './run-control';

const macOnline = {
  id: 'mac-1',
  userId: 'u1',
  agentVersion: '0.9.39',
  platform: 'darwin',
  capabilities: ['imessage', 'browser', 'computer'],
  lastSeenAt: new Date(),
  pairedAt: new Date(),
  deviceName: 'MacBook Pro',
};

const asMock = (fn: unknown) => fn as jest.Mock;

describe('SOTA browser hardening — deterministic routing & anti-hijack rules', () => {
  const prevBsEnabled = process.env.BROWSER_SERVICE_ENABLED;

  beforeEach(() => {
    jest.clearAllMocks();
    __setDesktopSidebarStoreForTests(memoryControlStore());
    process.env.BROWSER_SERVICE_ENABLED = '1';
    mockSessionBrowserAvailable.mockResolvedValue(true);
    mockGlmConfigured.mockReturnValue(true);
    asMock(listAgents).mockResolvedValue([macOnline]);
    asMock(selectAgent).mockResolvedValue({ agent: macOnline, note: 'the paired Mac' });
  });

  afterEach(() => {
    __setDesktopSidebarStoreForTests(null);
    if (prevBsEnabled === undefined) delete process.env.BROWSER_SERVICE_ENABLED;
    else process.env.BROWSER_SERVICE_ENABLED = prevBsEnabled;
  });

  it('target="in_app" prefers Mac native sidebar when open and falls back to hosted — NEVER hijacks Mac computer use', async () => {
    await registerDesktopSidebarPresence('u1', { clientId: 'ds_1', version: '0.2.7' });
    const selDesktop = await selectBrowserDriver('u1', 'Fill out my NVIDIA onboarding form', {
      target: 'in_app',
      sessionKey: 'user:u1',
    });
    expect(selDesktop.kind).toBe('desktop');
    expect(mockGlmChat).not.toHaveBeenCalled();

    // Clear sidebar presence -> must fall back to hosted Cloud Browser, NOT computer!
    __setDesktopSidebarStoreForTests(memoryControlStore());
    const selHosted = await selectBrowserDriver('u1', 'Fill out my NVIDIA onboarding form', {
      target: 'in_app',
      sessionKey: 'user:u1',
    });
    expect(selHosted.kind).toBe('hosted');
    expect(mockGlmChat).not.toHaveBeenCalled();
  });

  it('target="cloud" picks hosted persistent browser directly without touching desktop or computer', async () => {
    await registerDesktopSidebarPresence('u1', { clientId: 'ds_1', version: '0.2.7' });
    const sel = await selectBrowserDriver('u1', 'Open vendor portal', {
      target: 'cloud',
      sessionKey: 'user:u1',
    });
    expect(sel.kind).toBe('hosted');
    expect(mockGlmChat).not.toHaveBeenCalled();
  });

  it('target="local" picks paired Mac/Windows Playwright browser directly', async () => {
    await registerDesktopSidebarPresence('u1', { clientId: 'ds_1', version: '0.2.7' });
    const sel = await selectBrowserDriver('u1', 'Open portal', {
      target: 'local',
      sessionKey: 'user:u1',
    });
    expect(sel.kind).toBe('local');
  });

  it('target="computer" routes directly to computer use when paired', async () => {
    await registerDesktopSidebarPresence('u1', { clientId: 'ds_1', version: '0.2.7' });
    const sel = await selectBrowserDriver('u1', 'Use my live Chrome tab', {
      target: 'computer',
      sessionKey: 'user:u1',
    });
    expect(sel.kind).toBe('computer');
  });

  it('auto GLM routing prompt explicitly teaches HOSTED preference and forbids hijacking COMPUTER for ordinary web forms', async () => {
    // Also exercises case-insensitive driver parsing ("HOSTED" -> "hosted").
    mockGlmChat.mockResolvedValue({ content: '{"driver":"HOSTED","reason":"Web portal form"}' });
    const sel = await selectBrowserDriver('u1', 'Fill out the NVIDIA vendor onboarding portal form', {
      sessionKey: 'user:u1',
    });
    expect(sel.kind).toBe('hosted');
    expect(mockGlmChat).toHaveBeenCalledTimes(1);
    const arg = mockGlmChat.mock.calls[0][0] as { messages: Array<{ role: string; content: string }> };
    const prompt = arg.messages.map((m) => m.content).join('\n');
    expect(prompt).toContain('HOSTED (Digby\u2019s persistent In-App Cloud Browser');
    expect(prompt).toContain('NEVER choose COMPUTER for ordinary websites, forms, or web portals');
  });

  it('selectLocalFallbackDriver falls back to hosted Cloud Browser when desktop/local are offline and sessionKey is set', async () => {
    asMock(selectAgent).mockResolvedValue({ agent: null, note: 'no paired Mac' });
    asMock(listAgents).mockResolvedValue([]);
    const fb = await selectLocalFallbackDriver('u1', { sessionKey: 'user:u1' });
    expect(fb).not.toBeNull();
    expect(fb!.kind).toBe('hosted');
  });
});

describe('SOTA browser hardening — HostedBrowserDriver (Cloud Browser)', () => {
  beforeEach(() => jest.clearAllMocks());

  it('advertises multiTabCapable, forwards select_option/press_key/wait/tabs, and clips content at 12k', async () => {
    const drv = new HostedBrowserDriver('user:u1');
    expect(drv.multiTabCapable()).toBe(true);

    // c8c54edb: the driver first checks whether a shared context is live
    // (list_tabs — never hydrate a profile over a live context), then claims a
    // tab of its own (new_tab → stable id) and pins every following action.
    mockSessionBrowserAction.mockResolvedValueOnce({ ok: true, action: 'list_tabs', tabs: [] });
    mockSessionBrowserAction.mockResolvedValueOnce({
      ok: true,
      action: 'new_tab',
      tabId: 't1',
      tabs: [{ id: 't1', index: 1, url: 'about:blank', title: '', active: false }],
    });
    mockSessionBrowserAction.mockResolvedValueOnce({
      ok: true,
      action: 'select_option',
      url: 'https://portal.example.com',
      content: 'x'.repeat(13_500),
      tabs: [{ index: 0, url: 'https://portal.example.com', title: 'Portal', active: true }],
    });
    const obs1 = await drv.execute({
      name: 'select_option',
      ref: 'e7',
      label: 'Canada',
      value: 'CA',
      index: 2,
    });
    expect(mockSessionBrowserAction).toHaveBeenCalledWith(
      'user:u1',
      expect.objectContaining({ name: 'select_option', ref: 'e7', label: 'Canada', value: 'CA', index: 2, tabId: 't1' }),
    );
    expect(obs1.ok).toBe(true);
    expect(obs1.truncated).toBe(true);
    expect(obs1.content!.length).toBeLessThanOrEqual(12_000 + '\n…[truncated]'.length);
    expect(obs1.tabs).toHaveLength(1);

    mockSessionBrowserAction.mockResolvedValueOnce({ ok: true, action: 'press_key', url: 'https://portal.example.com' });
    await drv.execute({ name: 'press_key', ref: 'e8', key: 'Tab', modifiers: ['shift'] });
    expect(mockSessionBrowserAction).toHaveBeenLastCalledWith(
      'user:u1',
      expect.objectContaining({ name: 'press_key', ref: 'e8', key: 'Tab', modifiers: ['shift'] }),
    );

    mockSessionBrowserAction.mockResolvedValueOnce({ ok: true, action: 'wait', url: 'https://portal.example.com' });
    await drv.execute({ name: 'wait', seconds: 3, selector: '#done', text: 'Saved' });
    expect(mockSessionBrowserAction).toHaveBeenLastCalledWith(
      'user:u1',
      expect.objectContaining({ name: 'wait', seconds: 3, selector: '#done', text: 'Saved' }),
    );
  });
});

describe('SOTA browser hardening — DesktopSidebarDriver (Mac In-App Browser)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    __setDesktopSidebarStoreForTests(memoryControlStore());
  });
  afterEach(() => {
    __setDesktopSidebarStoreForTests(null);
  });

  it('forwards select_option, press_key, and type(clear) to Digby.app and degrades wait cleanly on <=0.2.6 apps', async () => {
    await registerDesktopSidebarPresence('u1', { clientId: 'ds_1', version: '0.2.6' });
    const drv = new DesktopSidebarDriver('u1', { pollMs: 10 });

    const selP = drv.execute({ name: 'select_option', ref: 'e3', label: 'United States' });
    const selCmd = await popDesktopSidebarCommand('u1');
    expect(selCmd!.action).toMatchObject({ name: 'select_option', ref: 'e3', label: 'United States' });
    await submitDesktopSidebarResult('u1', selCmd!.cmdId, { ok: true, result: { url: 'https://form.test', content: 'Selected' } });
    expect((await selP).ok).toBe(true);

    const pkP = drv.execute({ name: 'press_key', key: 'Escape', modifiers: [] });
    const pkCmd = await popDesktopSidebarCommand('u1');
    expect(pkCmd!.action).toMatchObject({ name: 'press_key', key: 'Escape' });
    await submitDesktopSidebarResult('u1', pkCmd!.cmdId, { ok: true, result: { url: 'https://form.test' } });
    expect((await pkP).ok).toBe(true);

    // Older Digby.app returns Unsupported sidebar browser action for wait -> driver sleeps boundedly then refreshes snapshot
    const waitP = drv.execute({ name: 'wait', seconds: 0.5 });
    const waitCmd = await popDesktopSidebarCommand('u1');
    expect(waitCmd!.action.name).toBe('wait');
    await submitDesktopSidebarResult('u1', waitCmd!.cmdId, { ok: false, error: 'Unsupported sidebar browser action: wait' });
    // Poll briefly until the driver dispatches the follow-up get_content snapshot command
    let snapCmd = await popDesktopSidebarCommand('u1');
    for (let i = 0; !snapCmd && i < 60; i++) {
      await new Promise((r) => setTimeout(r, 25));
      snapCmd = await popDesktopSidebarCommand('u1');
    }
    expect(snapCmd).not.toBeNull();
    expect(snapCmd!.action.name).toBe('get_content');
    await submitDesktopSidebarResult('u1', snapCmd!.cmdId, { ok: true, result: { url: 'https://form.test', content: 'Snapshot after wait' } });
    const waitObs = await waitP;
    expect(waitObs.ok).toBe(true);
    expect(waitObs.content).toContain('Snapshot after wait');
  });
});

describe('SOTA browser hardening — LocalBrowserDriver & CloudBrowserDriver', () => {
  beforeEach(() => jest.clearAllMocks());

  it('LocalBrowserDriver forwards select_option/press_key/wait and gracefully handles older agents returning Unknown method', async () => {
    const drv = new LocalBrowserDriver('mac-1', '0.9.39');

    mockDispatch.mockResolvedValueOnce({ ok: true, url: 'https://form.test', content: 'Selected Canada' });
    const s1 = await drv.execute({ name: 'select_option', ref: 'e4', label: 'Canada' });
    expect(mockDispatch).toHaveBeenCalledWith(
      'mac-1',
      'browser_select_option',
      expect.objectContaining({ ref: 'e4', label: 'Canada' }),
      45_000,
      { capability: 'browser' },
    );
    expect(s1.ok).toBe(true);

    mockDispatch.mockResolvedValueOnce({ ok: true, url: 'https://form.test' });
    const k1 = await drv.execute({ name: 'press_key', ref: 'e5', key: 'Tab', modifiers: ['shift'] });
    expect(mockDispatch).toHaveBeenLastCalledWith(
      'mac-1',
      'browser_press_key',
      expect.objectContaining({ ref: 'e5', key: 'Tab', modifiers: ['shift'] }),
      45_000,
      { capability: 'browser' },
    );
    expect(k1.ok).toBe(true);

    // Older agent returning Unknown method for wait degrades cleanly by sleeping then refreshing snapshot
    mockDispatch.mockRejectedValueOnce(new Error('Unknown method: browser_wait'));
    mockDispatch.mockResolvedValueOnce({ ok: true, url: 'https://form.test', content: 'Snapshot after local wait' });
    const w1 = await drv.execute({ name: 'wait', seconds: 0.5 });
    expect(w1.ok).toBe(true);
    expect(w1.content).toContain('Snapshot after local wait');

    // Older agent returning Unknown method for select_option returns helpful guidance
    mockDispatch.mockRejectedValueOnce(new Error('Unknown method: browser_select_option'));
    const sOld = await drv.execute({ name: 'select_option', selector: '#country', label: 'Canada' });
    expect(sOld.ok).toBe(false);
    expect(sOld.error).toContain('does not support browser_select_option yet');
  });

  it('CloudBrowserDriver flags interactiveRefused on select_option/press_key in read-only mode and handles wait boundedly', async () => {
    const drv1 = new CloudBrowserDriver();
    const sRes = await drv1.execute({ name: 'select_option', selector: '#role', label: 'Admin' });
    expect(sRes.ok).toBe(false);
    expect(drv1.wasInteractiveRefused()).toBe(true);

    const drv2 = new CloudBrowserDriver();
    const kRes = await drv2.execute({ name: 'press_key', key: 'Enter' });
    expect(kRes.ok).toBe(false);
    expect(drv2.wasInteractiveRefused()).toBe(true);

    const drv3 = new CloudBrowserDriver();
    const wRes = await drv3.execute({ name: 'wait', seconds: 0.5 });
    expect(wRes.ok).toBe(true);
  });
});

describe('SOTA browser hardening — glm-loop schema & execution + tool-executor contract', () => {
  const prevBsEnabled = process.env.BROWSER_SERVICE_ENABLED;

  beforeEach(() => {
    jest.clearAllMocks();
    __setControlStoreForTests(memoryControlStore());
    process.env.BROWSER_SERVICE_ENABLED = '1';
    mockSessionBrowserAvailable.mockResolvedValue(true);
    mockGlmConfigured.mockReturnValue(true);
    asMock(listAgents).mockResolvedValue([]);
    asMock(selectAgent).mockResolvedValue({ agent: null, note: 'no paired Mac' });
  });

  afterEach(() => {
    __setControlStoreForTests(null);
    if (prevBsEnabled === undefined) delete process.env.BROWSER_SERVICE_ENABLED;
    else process.env.BROWSER_SERVICE_ENABLED = prevBsEnabled;
  });

  it('BROWSER_TOOL_SCHEMA exposes select_option, press_key, and wait and executes them end-to-end through HostedBrowserDriver', async () => {
    const names = BROWSER_TOOL_SCHEMA.map((t: any) => t.function.name);
    expect(names).toEqual(expect.arrayContaining(['select_option', 'press_key', 'wait']));

    const executed: string[] = [];
    mockSessionBrowserAction.mockImplementation(async (_key: string, act: any) => {
      executed.push(act.name);
      // c8c54edb: the service answers the profile probe and the run's tab claim.
      if (act.name === 'list_tabs') return { ok: true, action: 'list_tabs', tabs: [] };
      if (act.name === 'new_tab') return { ok: true, action: 'new_tab', tabId: 't1' };
      return { ok: true, action: act.name, url: 'https://portal.example.com', content: `did ${act.name}` };
    });

    mockGlmChat
      .mockResolvedValueOnce({
        content: '',
        tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'select_option', arguments: JSON.stringify({ ref: 'e2', label: 'Canada' }) } }],
      })
      .mockResolvedValueOnce({
        content: '',
        tool_calls: [{ id: 'tc2', type: 'function', function: { name: 'press_key', arguments: JSON.stringify({ key: 'Tab' }) } }],
      })
      .mockResolvedValueOnce({
        content: '',
        tool_calls: [{ id: 'tc3', type: 'function', function: { name: 'wait', arguments: JSON.stringify({ seconds: 1, text: 'Saved' }) } }],
      })
      .mockResolvedValueOnce({
        content: 'Completed the onboarding portal fields.',
        tool_calls: [],
      });

    const res = await runBrowserAgentSession({
      userId: 'u1',
      chatId: null,
      message: 'Fill portal form',
      sendEvent: jest.fn(),
      sessionKey: 'user:u1',
      target: 'cloud',
      maxSteps: 6,
    });
    expect(res.driverUsed).toBe('hosted');
    // c8c54edb: profile probe → the run claims its own tab → pinned actions →
    // the run closes its tab when it ends.
    expect(executed.filter((n) => n !== 'screenshot')).toEqual(['list_tabs', 'new_tab', 'select_option', 'press_key', 'wait', 'close_tab']);
    expect(executed.filter((n) => n === 'screenshot')).toHaveLength(3);
    expect(res.finalResponse).toContain('Completed the onboarding portal fields.');
  });

  it('tool-executor exposes target enum on browser_task and bounded maxSteps on computer_task', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../tool-executor.ts'), 'utf8');
    expect(src).toContain("enum: ['auto', 'in_app', 'cloud', 'local', 'computer']");
    expect(src).toContain('const browserTarget = validTargets.has(rawTarget)');
    expect(src).toContain('target: browserTarget');
    expect(src).toContain('const rawCompSteps =');
    expect(src).toContain('maxSteps: compMaxSteps');
  });
});

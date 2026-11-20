/**
 * AGT-7 — the computer-control fallback for apps WITHOUT a connector
 * (connector-fallback.ts): the routing decision and the routing note in the
 * chat agent's tool guidance. Pins:
 *   - a connected app always routes to its connector (the fallback and its
 *     note apply only when there is no connector);
 *   - off / ask / allow are respected (decline / offer / use);
 *   - the device's computer-use consent: no consent, offline or no capable
 *     computer ⇒ never computer_task;
 *   - SUP-1: the note makes clicks that send / pay / delete / share confirm
 *     first, names the user's ask-first categories; unattended runs propose;
 *   - the loader reads the paired agents' consent (macOS Accessibility +
 *     Screen Recording) and the setting.
 */

const mockAgents: any[] = [];
jest.mock('../imessage/imessage.service', () => ({
  __esModule: true,
  listAgents: jest.fn(async () => mockAgents),
  isOnline: (d: Date | null) => !!d && Date.now() - new Date(d).getTime() < 120_000,
}));
jest.mock('../browser-agent/router', () => ({ __esModule: true, localBrowserAvailable: (a: any) => !!a?.browser }));
jest.mock('../browser-agent/session-browser-client', () => ({ __esModule: true, BROWSER_SERVICE_ENABLED: () => process.env.BROWSER_SERVICE_ENABLED === '1' }));
jest.mock('../computer-agent/availability', () => ({ __esModule: true, computerUseAvailable: (a: any) => !!a?.computer && !!a?.lastSeenAt && Date.now() - new Date(a.lastSeenAt).getTime() < 120_000 }));
const mockPrefs = { fallback: 'ask' as 'off' | 'ask' | 'allow' };
jest.mock('./connector-prefs', () => ({ __esModule: true, getConnectorPrefs: jest.fn(async () => ({ ...mockPrefs })) }));
jest.mock('./connector-catalog', () => ({ __esModule: true, connectedBuiltinsFor: jest.fn(async () => new Set(['google', 'slack'])) }));
jest.mock('../user-mcp/user-mcp.store', () => ({ __esModule: true, listUserServers: jest.fn(async () => [{ name: 'Linear', enabled: true }, { name: 'Paused', enabled: false }]) }));
jest.mock('../action-rules/action-rules.service', () => ({
  __esModule: true,
  loadRulesForRun: jest.fn(async () => ({ isChild: false, rules: [{ id: 'r1', scope: 'category', match: 'email_send', decision: 'ask' }] })),
  loadInstancePolicy: jest.fn(async () => ({ floors: { calendar: 'ask' } })),
}));

import { buildConnectorFallbackNote, connectorFallbackNoteFor, fallbackDevices, hasConnector, invalidateFallbackNote, loadFallbackContext, routeAppRequest, type FallbackContext } from './connector-fallback';

const ctx = (over: Partial<FallbackContext> = {}): FallbackContext => ({
  mode: 'ask', computer: 'ready', computerNoun: 'Mac', browser: 'read', connectedApps: ['Gmail / Google Calendar / Google Drive', 'Slack', 'Linear (MCP)'], askFirst: ['Sending email', 'Payments and purchases'], ...over,
});

describe('routeAppRequest', () => {
  it('a connected app ALWAYS goes to its connector, whatever the setting', () => {
    for (const mode of ['off', 'ask', 'allow'] as const) {
      expect(routeAppRequest('Slack', ctx({ mode }))).toMatchObject({ route: 'connector', reason: 'connected' });
      expect(routeAppRequest('linear', ctx({ mode })).route).toBe('connector');
    }
    expect(hasConnector('Gmail', ctx().connectedApps)).toBe(true);
    expect(hasConnector('Figma', ctx().connectedApps)).toBe(false);
  });

  it('off / ask / allow for an app with no connector', () => {
    expect(routeAppRequest('Figma', ctx({ mode: 'off' }))).toEqual({ route: 'decline', via: null, reason: 'setting_off' });
    expect(routeAppRequest('Figma', ctx({ mode: 'ask' }))).toEqual({ route: 'offer', via: 'computer', reason: 'setting_ask' });
    expect(routeAppRequest('Figma', ctx({ mode: 'allow' }))).toEqual({ route: 'use', via: 'computer', reason: 'setting_allow' });
  });

  it('computer-use consent: no consent / offline / nothing paired ⇒ never the computer; the browser only when it can act', () => {
    expect(routeAppRequest('Figma', ctx({ mode: 'allow', computer: 'no_consent' }))).toMatchObject({ route: 'decline', reason: 'no_consent' });
    expect(routeAppRequest('Figma', ctx({ mode: 'allow', computer: 'offline' }))).toMatchObject({ route: 'decline', reason: 'offline' });
    expect(routeAppRequest('Figma', ctx({ mode: 'allow', computer: 'none' }))).toMatchObject({ route: 'decline', reason: 'no_device' });
    expect(routeAppRequest('Figma', ctx({ mode: 'allow', computer: 'no_consent', browser: 'act' }))).toEqual({ route: 'use', via: 'browser', reason: 'setting_allow' });
  });

  it('an unattended run never USES the fallback, even with allow — it proposes', () => {
    expect(routeAppRequest('Figma', { ...ctx({ mode: 'allow' }), machine: true })).toEqual({ route: 'offer', via: 'computer', reason: 'unattended' });
  });
});

describe('buildConnectorFallbackNote', () => {
  it('is scoped to apps with NO connector and names the connected ones as connector-only', () => {
    const note = buildConnectorFallbackNote(ctx());
    expect(note).toMatch(/^\[APPS WITHOUT A CONNECTOR — ROUTING\]/);
    expect(note).toContain('This applies ONLY when the user asks you to do something in an app that none of your tools covers.');
    expect(note).toContain('Connected right now: Gmail / Google Calendar / Google Drive, Slack, Linear (MCP) — for these ALWAYS use the connector\'s own tools, never the computer or the browser.');
  });

  it('OFF: no offer, points to the catalogue and "Request a connector"', () => {
    const note = buildConnectorFallbackNote(ctx({ mode: 'off' }));
    expect(note).toContain('Setting: OFF');
    expect(note).toContain('Request a connector');
    expect(note).not.toContain('Setting: ASK');
    expect(note).not.toContain('Approval rules still apply');
  });

  it('ASK: offer and wait for a yes; ALLOW: act and say so — both under the approval rules', () => {
    const ask = buildConnectorFallbackNote(ctx({ mode: 'ask' }));
    expect(ask).toContain('Setting: ASK. OFFER, do not act');
    expect(ask).toContain('their Mac (computer_task');
    expect(ask).toContain('Wait for their yes in chat before calling the tool.');
    const allow = buildConnectorFallbackNote(ctx({ mode: 'allow', browser: 'act' }));
    expect(allow).toContain('Setting: ALLOW (standing permission)');
    expect(allow).toContain('or the browser (browser_task)');
    for (const note of [ask, allow]) {
      expect(note).toContain('Approval rules still apply when you act through the computer or the browser');
      expect(note).toContain('For this user that includes: Sending email, Payments and purchases.');
      expect(note).toContain('Payments, deleting data, public sharing and access changes ALWAYS need that confirmation.');
      expect(note).toContain('On an unattended (scheduled or automatic) run, never use the computer or the browser to change anything');
    }
  });

  it('consent: a computer without control permission is never offered; with nothing able to act, it says why', () => {
    const noConsent = buildConnectorFallbackNote(ctx({ mode: 'allow', computer: 'no_consent', browser: 'read' }));
    expect(noConsent).toContain('has not granted control (Accessibility and Screen Recording are off');
    expect(noConsent).not.toContain('computer_task —');
    const viaBrowser = buildConnectorFallbackNote(ctx({ mode: 'allow', computer: 'no_consent', browser: 'act' }));
    expect(viaBrowser).toContain('never call computer_task for this');
    expect(viaBrowser).toContain('the browser (browser_task)');
    expect(buildConnectorFallbackNote(ctx({ computer: 'none', computerNoun: 'computer' }))).toContain('pairing the Digby desktop app');
  });
});

describe('the loader — the device consent and the setting', () => {
  const now = () => new Date();
  beforeEach(() => { mockAgents.length = 0; mockPrefs.fallback = 'ask'; invalidateFallbackNote(); delete process.env.BROWSER_SERVICE_ENABLED; });

  it('a capable, online Mac that granted Accessibility + Screen Recording is ready; a revoked grant is no_consent', async () => {
    mockAgents.push({ id: 'a', isDefault: true, platform: 'macos', computer: true, lastSeenAt: now(), permissions: { ax: true, sr: true, fda: false, relaunch: false } });
    expect(await fallbackDevices('u1')).toEqual({ computer: 'ready', browser: 'read', computerNoun: 'Mac' });
    mockAgents[0].permissions = { ax: false, sr: true, fda: false, relaunch: false };
    expect((await fallbackDevices('u1')).computer).toBe('no_consent');
  });

  it('offline, nothing paired, a Windows PC, the hosted browser', async () => {
    expect(await fallbackDevices('u1')).toEqual({ computer: 'none', browser: 'read', computerNoun: 'computer' });
    mockAgents.push({ id: 'w', platform: 'windows', computer: true, browser: true, lastSeenAt: new Date(Date.now() - 3_600_000) });
    expect(await fallbackDevices('u1')).toMatchObject({ computer: 'offline', computerNoun: 'PC' });
    mockAgents[0].lastSeenAt = now();
    expect(await fallbackDevices('u1')).toEqual({ computer: 'ready', browser: 'act', computerNoun: 'PC' });
    mockAgents.length = 0;
    process.env.BROWSER_SERVICE_ENABLED = '1';
    expect((await fallbackDevices('u1')).browser).toBe('act');
  });

  it('context: connected apps = built-in connections + ENABLED MCP servers; ask-first = never-auto-approvable + the user rule + the admin floor', async () => {
    mockAgents.push({ id: 'a', platform: 'macos', computer: true, lastSeenAt: now() });
    const c = await loadFallbackContext('u1');
    expect(c.connectedApps).toEqual(['Gmail / Google Calendar / Google Drive', 'Slack', 'Linear (MCP)']);
    expect(c.askFirst).toEqual(expect.arrayContaining(['Sending email', 'Calendar changes', 'Payments and purchases', 'Deleting data', 'Sharing publicly', 'Access and account security']));
    expect(c.askFirst).not.toContain('Tasks');
    expect(c.askFirst).not.toContain('Your MCP servers');
  });

  it('connectorFallbackNoteFor: anonymous ⇒ no note; the setting is respected and cached until invalidated', async () => {
    expect(await connectorFallbackNoteFor(null)).toBe('');
    expect(await connectorFallbackNoteFor('anonymous')).toBe('');
    mockAgents.push({ id: 'a', platform: 'macos', computer: true, lastSeenAt: now() });
    mockPrefs.fallback = 'allow';
    expect(await connectorFallbackNoteFor('u2')).toContain('Setting: ALLOW');
    mockPrefs.fallback = 'off';
    expect(await connectorFallbackNoteFor('u2')).toContain('Setting: ALLOW'); // cached
    invalidateFallbackNote('u2');
    expect(await connectorFallbackNoteFor('u2')).toContain('Setting: OFF');
  });
});

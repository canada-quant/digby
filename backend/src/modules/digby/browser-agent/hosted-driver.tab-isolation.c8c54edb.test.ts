/**
 * Ticket c8c54edb — per-run tab ownership in the hosted browser.
 *
 * Every browser_task of one user shares a single hosted Chromium context
 * (`user:<id>` — one saved login across chats is the feature), and the service
 * used to aim each un-indexed action at the context's ONE active page. Two
 * concurrent runs (parallel research workers, another chat, the sidebar) then
 * navigated each other's tab: "my e-tar.lt tab was replaced by
 * mevzuat.gov.tr". The driver now claims a tab of its own and pins every action
 * to it by the service's STABLE tab id.
 *
 * The fake service below keeps the OLD semantics for un-pinned actions (they
 * hit the active page) so each test proves the pinning is what prevents the
 * collision.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockAction = jest.fn();
const mockSave = jest.fn(async () => {});
const mockHydrate = jest.fn(async (_uid: string, _force: boolean, _opts?: { onlyWhenEmpty?: boolean }) => false);
jest.mock('./session-relay', () => ({
  __esModule: true,
  hydrateSharedProfileState: (uid: string, force: boolean, opts?: { onlyWhenEmpty?: boolean }) => mockHydrate(uid, force, opts),
  saveSharedProfileState: () => mockSave(),
}));
jest.mock('./session-browser-client', () => ({
  __esModule: true,
  BROWSER_SERVICE_ENABLED: () => true,
  sessionBrowserAvailable: jest.fn(async () => true),
  sessionBrowserClose: jest.fn(async () => {}),
  sessionBrowserAction: (...a: any[]) => mockAction(...a),
}));

import { HostedBrowserDriver } from './hosted-driver';
import { __setControlStoreForTests, memoryControlStore } from './run-control';

interface FakeTab { id: string | null; url: string; active: boolean; closed: boolean }

const svc: {
  tabs: FakeTab[];
  seq: number;
  legacy: boolean;
  refuseClaims: boolean;
  dropNextPinned: boolean;
  calls: any[];
} = { tabs: [], seq: 0, legacy: false, refuseClaims: false, dropNextPinned: false, calls: [] };

const open = () => svc.tabs.filter((t) => !t.closed);
const active = () => open().find((t) => t.active) ?? null;
const listTabs = () => open().map((t, i) => ({ ...(t.id ? { id: t.id } : {}), index: i, url: t.url, title: '', active: t.active }));

function ensureActive(): FakeTab {
  const cur = active();
  if (cur) return cur;
  const t: FakeTab = { id: svc.legacy ? null : `t${++svc.seq}`, url: 'about:blank', active: true, closed: false };
  svc.tabs.push(t);
  return t;
}

/** What page does this action target? tabId → that tab; index → that tab; else the ACTIVE page. */
function resolve(a: any): FakeTab | null {
  if (a.tabId) return open().find((t) => t.id === a.tabId) ?? null;
  if (typeof a.tabIndex === 'number') return open()[a.tabIndex] ?? null;
  return ensureActive();
}

function tabNotFound(tabId: string) {
  return { ok: false, action: 'navigate', error: `tab ${tabId} not found (it was closed or its context was reset)`, errorCode: 'tab_not_found', status: 404 };
}

mockAction.mockImplementation(async (_key: string, a: any) => {
  svc.calls.push(a);
  switch (a.name) {
    case 'new_tab': {
      if (svc.refuseClaims) {
        return { ok: false, action: 'new_tab', error: 'maximum open tabs (16) reached — close a tab first', errorCode: 'browser_error', status: 500 };
      }
      const tab: FakeTab = { id: svc.legacy ? null : `t${++svc.seq}`, url: a.url || 'about:blank', active: a.activate !== false, closed: false };
      svc.tabs.push(tab);
      if (tab.active) for (const t of svc.tabs) if (t !== tab) t.active = false;
      return { ok: true, action: 'new_tab', url: tab.url, ...(tab.id ? { tabId: tab.id } : {}), tabs: listTabs() };
    }
    case 'navigate': {
      const t = resolve(a);
      if (svc.dropNextPinned && a.tabId && t) {
        // Another caller reset the shared context between our claim and this action.
        svc.dropNextPinned = false;
        t.closed = true;
        return tabNotFound(a.tabId);
      }
      if (!t) return a.tabId ? tabNotFound(a.tabId) : { ok: false, action: 'navigate', error: 'tab not found', errorCode: 'invalid_request', status: 400 };
      t.url = a.url;
      return { ok: true, action: 'navigate', url: t.url, ...(t.id ? { tabId: t.id } : {}), tabs: listTabs() };
    }
    case 'get_content': {
      const t = resolve(a);
      if (!t) return a.tabId ? tabNotFound(a.tabId) : { ok: false, action: 'get_content', error: 'no page', errorCode: 'browser_error' };
      return { ok: true, action: 'get_content', url: t.url, content: `content of ${t.url}` };
    }
    case 'list_tabs':
      return { ok: true, action: 'list_tabs', content: 'tabs', tabs: listTabs() };
    case 'close_tab': {
      const t = resolve(a);
      if (!t) return { ok: false, action: 'close_tab', error: 'tab not found', errorCode: 'invalid_request', status: 400 };
      t.closed = true;
      t.active = false;
      return { ok: true, action: 'close_tab', tabs: listTabs() };
    }
    default: {
      const t = resolve(a);
      return t ? { ok: true, action: a.name, url: t.url } : { ok: false, action: a.name, error: 'no page' };
    }
  }
});

/** A driver past its first-action profile check, so the tests below assert
 *  exactly the action stream of the task itself. */
function mkDriver(opts?: { onTabChange?: (id: string | null) => void }) {
  const d = new HostedBrowserDriver('user:u', opts);
  (d as any).hydrated = true;
  return d;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockHydrate.mockClear();
  __setControlStoreForTests(memoryControlStore()); // the hydrate/close profile sync reads the control store
  svc.tabs = [];
  svc.seq = 0;
  svc.legacy = false;
  svc.refuseClaims = false;
  svc.dropNextPinned = false;
  svc.calls = [];
});

afterAll(() => {
  __setControlStoreForTests(null);
});

/** The user's own tab in the shared context (what the sidebar shows). */
function userTab(url = 'https://user.example/'): FakeTab {
  const t: FakeTab = { id: svc.legacy ? null : `t${++svc.seq}`, url, active: true, closed: false };
  svc.tabs.push(t);
  return t;
}

describe('HostedBrowserDriver per-run tab ownership (c8c54edb)', () => {
  it('two runs on ONE shared context key never drive each other\u2019s page', async () => {
    const user = userTab();
    const runA = mkDriver();
    const runB = mkDriver();

    await runA.execute({ name: 'navigate', url: 'https://e-tar.lt/' } as any);
    await runB.execute({ name: 'navigate', url: 'https://mevzuat.gov.tr/' } as any);

    // Run A keeps reading ITS page — the old active-page behaviour would have
    // returned run B's page here.
    const a = await runA.execute({ name: 'get_content', format: 'text' } as any);
    expect(a.ok).toBe(true);
    expect(a.content).toBe('content of https://e-tar.lt/');
    const b = await runB.execute({ name: 'get_content', format: 'text' } as any);
    expect(b.content).toBe('content of https://mevzuat.gov.tr/');

    // Three distinct tabs: the user's, run A's, run B's.
    expect(open().map((t) => t.url)).toEqual(['https://user.example/', 'https://e-tar.lt/', 'https://mevzuat.gov.tr/']);
    // The user's tab stayed the active one — a run's claim is never activated.
    expect(active()).toBe(user);

    // Every action after the claim was pinned by stable id, never by index.
    const pinned = svc.calls.filter((c) => c.name === 'navigate' || c.name === 'get_content');
    expect(pinned).toHaveLength(4);
    for (const c of pinned) {
      expect(typeof c.tabId).toBe('string');
      expect(c.tabIndex).toBeUndefined();
    }
    expect(pinned[0].tabId).not.toBe(pinned[1].tabId);
  });

  it('reports the owned tab id through onTabChange and closes ITS tab when the run ends', async () => {
    const user = userTab();
    const changes: Array<string | null> = [];
    const run = mkDriver({ onTabChange: (id) => changes.push(id) });
    await run.execute({ name: 'navigate', url: 'https://e-tar.lt/' } as any);
    const owned = run.currentTabId();
    expect(owned).toMatch(/^t\d+$/);
    expect(changes).toEqual([owned]);

    await run.close();
    expect(changes[changes.length - 1]).toBeNull();
    expect(run.currentTabId()).toBeNull();
    // Only the run's tab was closed; the user's tab is untouched and still active.
    expect(open()).toEqual([user]);
    expect(svc.calls.at(-1)).toEqual(expect.objectContaining({ name: 'close_tab', tabId: owned }));
    expect(svc.calls.at(-1).tabIndex).toBeUndefined();
  });

  it('a claim refused by the service (16-tab cap) fails that action with the service\u2019s own message — nothing throws', async () => {
    userTab();
    svc.refuseClaims = true;
    const run = mkDriver();
    const obs = await run.execute({ name: 'navigate', url: 'https://e-tar.lt/' } as any);
    expect(obs.ok).toBe(false);
    expect(obs.error).toMatch(/maximum open tabs \(16\) reached/);
    expect(svc.calls.map((c) => c.name)).toEqual(['new_tab']); // never fell back to the active page
    expect(open()).toHaveLength(1);
  });

  it('an older service without stable tab ids: the probe tab is closed again and the run proceeds un-pinned (legacy behaviour)', async () => {
    svc.legacy = true;
    userTab('https://user.example/');
    const run = mkDriver();
    const obs = await run.execute({ name: 'navigate', url: 'https://e-tar.lt/' } as any);
    expect(obs.ok).toBe(true);
    expect(run.currentTabId()).toBeNull();

    expect(svc.calls.map((c) => c.name)).toEqual(['new_tab', 'close_tab', 'navigate']);
    expect(svc.calls[0]).toEqual(expect.objectContaining({ name: 'new_tab', activate: false }));
    expect(svc.calls[1].tabIndex).toBe(1); // the probe tab (last in the list) — not the user's tab 0
    expect(svc.calls[2].tabId).toBeUndefined();
    // Exactly one tab is open: the probe did not leak.
    expect(open()).toHaveLength(1);
    // And the capability verdict is remembered: later actions do not probe again.
    await run.execute({ name: 'get_content', format: 'text' } as any);
    expect(svc.calls.filter((c) => c.name === 'new_tab')).toHaveLength(1);
  });

  it('navigate{newTab:true} opens the new tab WITHOUT activating it and adopts its id', async () => {
    const user = userTab();
    const run = mkDriver();
    const obs = await run.execute({ name: 'navigate', url: 'https://e-tar.lt/', newTab: true } as any);
    expect(obs.ok).toBe(true);
    expect(svc.calls).toHaveLength(1);
    expect(svc.calls[0]).toEqual(expect.objectContaining({ name: 'navigate', newTab: true, activate: false }));
    expect(svc.calls[0].tabId).toBeUndefined();
    expect(active()).toBe(user);
    await run.execute({ name: 'get_content', format: 'text' } as any);
    expect(svc.calls[1].tabId).toBe(run.currentTabId());
    expect(open().find((t) => t.id === run.currentTabId())?.url).toBe('https://e-tar.lt/');
  });

  it('a tab the model picked by index (from list_tabs) is targeted by its STABLE id', async () => {
    const user = userTab();
    const run = mkDriver();
    await run.execute({ name: 'list_tabs' } as any);
    expect(svc.calls[0]).toEqual(expect.objectContaining({ name: 'list_tabs' }));
    expect(svc.calls[0].tabId).toBeUndefined(); // the tab list is never pinned

    const obs = await run.execute({ name: 'switch_tab', tabIndex: 0 } as any);
    expect(obs.ok).toBe(true);
    expect(svc.calls[1]).toEqual(expect.objectContaining({ name: 'switch_tab', tabId: user.id, activate: false }));
    expect(svc.calls[1].tabIndex).toBeUndefined();
    expect(run.currentTabId()).toBe(user.id);
    expect(active()).toBe(user); // switching between tabs does not move the user's view
  });

  it('close_tab without an index closes the run\u2019s OWN tab (not the user\u2019s active one)', async () => {
    const user = userTab();
    const run = mkDriver();
    await run.execute({ name: 'navigate', url: 'https://e-tar.lt/' } as any);
    const owned = run.currentTabId();
    await run.execute({ name: 'close_tab' } as any);
    expect(svc.calls.at(-1)).toEqual(expect.objectContaining({ name: 'close_tab', tabId: owned }));
    expect(run.currentTabId()).toBeNull();
    expect(open()).toEqual([user]);
  });

  it('a pinned navigate whose tab vanished (the shared context was reset) re-claims a fresh tab and retries ONCE', async () => {
    userTab();
    svc.dropNextPinned = true;
    const run = mkDriver();
    const obs = await run.execute({ name: 'navigate', url: 'https://e-tar.lt/' } as any);
    expect(obs.ok).toBe(true);
    const navs = svc.calls.filter((c) => c.name === 'navigate');
    expect(navs).toHaveLength(2);
    expect(navs[0].tabId).not.toBe(navs[1].tabId);
    expect(navs[1].tabId).toBe(run.currentTabId());
  });

  it('a non-navigate action on a vanished tab fails with tab_not_found (no silent landing on another page) and drops the stale id', async () => {
    userTab();
    const run = mkDriver();
    await run.execute({ name: 'navigate', url: 'https://e-tar.lt/' } as any);
    // Another caller resets the shared context out from under this run.
    for (const t of open()) if (t.id === run.currentTabId()) t.closed = true;
    const obs = await run.execute({ name: 'get_content', format: 'text' } as any);
    expect(obs.ok).toBe(false);
    expect(obs.error).toMatch(/tab .* not found/);
    expect(run.currentTabId()).toBeNull();
    // The next action claims a fresh tab instead of failing for the rest of the run.
    const next = await run.execute({ name: 'get_content', format: 'text' } as any);
    expect(next.ok).toBe(true);
  });

  it('liveView screenshots the RUN\u2019S tab, never whichever page is active in the shared context', async () => {
    userTab('https://user.example/');
    const run = mkDriver();
    await run.execute({ name: 'navigate', url: 'https://e-tar.lt/' } as any);
    mockAction.mockImplementationOnce(async (_k: string, a: any) => {
      svc.calls.push(a);
      return { ok: true, action: 'screenshot', url: a.tabId ? 'https://e-tar.lt/' : 'https://user.example/', screenshotBase64: 'AAA', mime: 'image/jpeg' };
    });
    const frame = await run.liveView();
    expect(frame?.url).toBe('https://e-tar.lt/');
    expect(svc.calls.at(-1).tabId).toBe(run.currentTabId());
  });

  it('review F-1: never replaces a LIVE shared context to hydrate a profile — another run’s tab stays open', async () => {
    // Another run's (or the user's) live tab in the shared context. Hydrating
    // the profile here would close the WHOLE context and lose that tab.
    const other = userTab('https://e-tar.lt/');
    const run = new HostedBrowserDriver('user:u'); // first action: profile check runs
    const obs = await run.execute({ name: 'navigate', url: 'https://mevzuat.gov.tr/' } as any);
    expect(obs.ok).toBe(true);
    expect(svc.calls[0]).toEqual(expect.objectContaining({ name: 'list_tabs' }));
    expect(mockHydrate).not.toHaveBeenCalled();
    expect(other.closed).toBe(false);
    expect(open().map((t) => t.url)).toEqual(['https://e-tar.lt/', 'https://mevzuat.gov.tr/']);
  });

  it('review F-1: hydrates the profile only while NO live context exists yet (a fresh box) — once per driver', async () => {
    const run = new HostedBrowserDriver('user:u');
    await run.execute({ name: 'navigate', url: 'https://e-tar.lt/' } as any);
    expect(mockHydrate).toHaveBeenCalledTimes(1);
    // The service is asked to apply the state only while no tab is open.
    expect(mockHydrate).toHaveBeenCalledWith('u', true, { onlyWhenEmpty: true });
    userTab(); // a context is live now — still no second hydration
    await run.execute({ name: 'get_content', format: 'text' } as any);
    expect(mockHydrate).toHaveBeenCalledTimes(1);
  });

  it('review F-3: adoptTab follows a tab chosen outside the driver (the user switching tabs in a takeover)', async () => {
    const user = userTab();
    const changes: Array<string | null> = [];
    const run = mkDriver({ onTabChange: (id) => changes.push(id) });
    run.adoptTab(user.id);
    expect(run.currentTabId()).toBe(user.id);
    expect(changes).toEqual([user.id]);
    await run.execute({ name: 'get_content', format: 'text' } as any);
    expect(svc.calls.at(-1).tabId).toBe(user.id);
    // The user closed the run's tab: the next action claims a fresh one.
    run.adoptTab(null);
    expect(run.currentTabId()).toBeNull();
    expect(changes.at(-1)).toBeNull();
    await run.execute({ name: 'get_content', format: 'text' } as any);
    expect(run.currentTabId()).not.toBeNull();
    expect(run.currentTabId()).not.toBe(user.id);
  });

  it('review P-1: a FAILED or malformed probe never leads to a hydration (fail closed)', async () => {
    const probes: unknown[] = [undefined, { ok: false, error: 'HTTP 500' }, { ok: true, action: 'list_tabs' }, { ok: true, tabs: 'not-a-list' }];
    for (const probe of probes) {
      svc.calls.length = 0;
      mockAction.mockResolvedValueOnce(probe as any);
      const run = new HostedBrowserDriver('user:u');
      await run.execute({ name: 'navigate', url: 'https://e-tar.lt/' } as any);
    }
    expect(mockHydrate).not.toHaveBeenCalled();
  });

  it('review P-5: closes its own tab BEFORE the slower profile export', async () => {
    const run = mkDriver();
    await run.execute({ name: 'navigate', url: 'https://e-tar.lt/' } as any);
    svc.calls.length = 0;
    let release!: () => void;
    mockSave.mockImplementationOnce(() => new Promise<void>((r) => { release = r; }));
    const closing = run.close();
    await new Promise((r) => setTimeout(r, 20));
    // The export is still waiting: the tab close has already been sent.
    expect(svc.calls.map((c) => c.name)).toEqual(['close_tab']);
    release();
    await closing;
    expect(mockSave).toHaveBeenCalledTimes(1);
  });

  it('review K6: a close the service did NOT confirm leaves teardown unconfirmed', async () => {
    const run = mkDriver();
    await run.execute({ name: 'navigate', url: 'https://e-tar.lt/' } as any);
    expect(run.teardownConfirmed()).toBe(false); // a tab is claimed and still open
    mockAction.mockResolvedValue({ ok: false, error: 'transport blew up' });
    await run.close();
    expect(run.teardownConfirmed()).toBe(false);
    expect(mockAction.mock.calls.filter((c) => c[1]?.name === 'close_tab')).toHaveLength(2); // one retry
  });

  it('review K6: "tab not found" on close counts as closed', async () => {
    const run = mkDriver();
    await run.execute({ name: 'navigate', url: 'https://e-tar.lt/' } as any);
    mockAction.mockResolvedValue({ ok: false, error: 'no such tab', errorCode: 'tab_not_found' });
    await run.close();
    expect(run.teardownConfirmed()).toBe(true);
  });
});

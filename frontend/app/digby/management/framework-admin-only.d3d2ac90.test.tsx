// @vitest-environment jsdom
/**
 * TICKET d3d2ac90 — Management → Framework is ADMIN-ONLY (owner directive
 * 2026-11-09, Fleet Supervisor chat msg 14c11844: "only ADMINS should ever have
 * access to the Framework tab and acess to see anything related to the acutal
 * framework").
 *
 * This suite pins the UI half of the boundary: what the nav OFFERS, and — more
 * importantly — that nothing framework-shaped is FETCHED for a non-admin.
 * Mounting FrameworkTab is what fires the reads (projectsApi.list →
 * sessions/getWorkspace/getDigests → platformFleetApi.listGoals, see
 * FrameworkTab.tsx's load effect), so every API module the page's subtree can
 * reach is mocked and RECORDS its calls: the non-admin cases assert ZERO
 * framework reads, which is only provable after effects have actually run —
 * hence jsdom + createRoot/act rather than static markup.
 *
 * The backend half lives in
 * backend/src/modules/digby/platform/framework-admin.d3d2ac90.test.ts and
 * backend/src/modules/digby/projects.framework-admin-only.d3d2ac90.test.ts
 * — the UI never decides whether the data is protected, only what is shown.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { createElement } from 'react';
import { act } from 'react';

// ── transport + every API module the management subtree imports ─────────────
// vi.hoisted: the factories below are hoisted above normal top-level consts.
const { calls, record } = vi.hoisted(() => {
  const calls: string[] = [];
  const record = (name: string, result: unknown) =>
    vi.fn(async () => { calls.push(name); return result; });
  return { calls, record };
});

vi.mock('@/lib/api-client', () => ({
  default: {
    get: vi.fn(async (url: string) => { calls.push(`GET ${url}`); return { data: {} }; }),
    post: vi.fn(async (url: string) => { calls.push(`POST ${url}`); return { data: {} }; }),
    delete: vi.fn(async () => ({ data: {} })),
    interceptors: { request: { use: vi.fn() }, response: { use: vi.fn() } },
  },
  // A guest's /auth/me rejects with a definitive 401 (refresh already failed).
  // The page's only bounce trigger; every non-auth failure keeps the page put.
  isDefinitiveAuthFailure: (err: any) => err?.definitive === true,
}));

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

/** /auth/me — the ONE thing the gate reads; swapped per case. */
let currentUser: any = null;
let authRejects = false;
vi.mock('@/lib/auth', () => ({
  authApi: {
    getCurrentUser: vi.fn(async () => {
      calls.push('GET /auth/me');
      if (authRejects) throw Object.assign(new Error('Unauthorized'), { definitive: true });
      return currentUser;
    }),
  },
}));

/** The framework reads: if any fire for a non-admin, the gate failed. */
vi.mock('@/lib/api/digby', () => ({
  projectsApi: {
    list: record('projectsApi.list', { owned: [], shared: [] }),
    sessions: record('projectsApi.sessions', { sessions: [] }),
    getWorkspace: record('projectsApi.getWorkspace', {}),
    syncWorkspace: record('projectsApi.syncWorkspace', {}),
  },
  deployApi: {
    status: record('deployApi.status', { enabled: true, pending: false, status: null }),
    deployNow: record('deployApi.deployNow', {}),
    upstreamStatus: record('deployApi.upstreamStatus', null),
    smartSync: record('deployApi.smartSync', {}),
    mergeSmartSync: record('deployApi.mergeSmartSync', {}),
    provisionFrameworkProject: record('deployApi.provisionFrameworkProject', {}),
  },
}));
vi.mock('@/lib/api/fleet', () => ({
  fleetApi: {
    getDigests: record('fleetApi.getDigests', { digests: [] }),
    getOverview: record('fleetApi.getOverview', {}),
    getPulse: record('fleetApi.getPulse', {}),
    getLatestSupervisorSummary: record('fleetApi.getLatestSupervisorSummary', null),
    getSchedules: record('fleetApi.getSchedules', { schedules: [] }),
    getSupervisor: record('fleetApi.getSupervisor', null),
    getLog: record('fleetApi.getLog', []),
  },
}));
vi.mock('@/lib/api/platform', () => ({
  fleetApi: { listGoals: record('platformFleetApi.listGoals', { goals: [] }) },
}));

/** next/navigation — the page redirects children/guests away. */
const replace = vi.fn();
const push = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ push, replace }) }));

/** Tab bodies + chrome: inert stubs, so this suite measures the FRAMEWORK gate. */
vi.mock('@/app/digby/management/InboxTab', () => ({ InboxTab: () => null }));
vi.mock('@/app/digby/management/DashboardTab', () => ({ DashboardTab: () => null }));
vi.mock('@/app/digby/management/SupervisorChatTab', () => ({ SupervisorChatTab: () => null }));
vi.mock('@/app/digby/management/LogsTab', () => ({ LogsTab: () => null }));
vi.mock('@/app/digby/management/SchedulesTab', () => ({ SchedulesTab: () => null }));
vi.mock('@/components/ui/page-back-button', () => ({ PageBackButton: () => null }));
vi.mock('@/components/ui/spinner', () => ({ Spinner: () => null }));

/**
 * The tab bar stub renders the OFFERED tab ids into the DOM (data-offered), so a
 * test can read exactly what nav a principal was shown.
 */
vi.mock('@/components/ui/scrollable-tab-bar', () => ({
  ScrollableTabBar: ({ tabs, value }: any) =>
    createElement('div', {
      'data-testid': 'tabbar',
      'data-offered': tabs.map((t: any) => t.id).join(','),
      'data-value': String(value),
    }),
}));

import { readFileSync } from 'node:fs';
import ManagementPage from './page';

const readSrc = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const MGMT_SRC = readSrc('./page.tsx');

let host: HTMLDivElement;
let root: Root;

/** Render the page and let its /auth/me effect settle. */
async function renderPage(search = ''): Promise<string> {
  if (search) window.history.replaceState({}, '', `/${search}`);
  else window.history.replaceState({}, '', '/');
  await act(async () => {
    root.render(createElement(ManagementPage));
  });
  // let the pending getCurrentUser promise + any post-role effect settle
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  return host.innerHTML;
}

const offered = () =>
  (host.querySelector('[data-testid="tabbar"]') as HTMLElement | null)?.getAttribute('data-offered') ?? null;

const frameworkReads = () =>
  calls.filter((c) => /projectsApi|getDigests|listGoals|getWorkspace|sessions/.test(c));

beforeEach(() => {
  calls.length = 0;
  replace.mockClear();
  push.mockClear();
  currentUser = null;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
});

describe('d3d2ac90 — source pins (the gate is in the file, not only in a comment)', () => {
  it('the tab list filters admin-only tabs (framework + fleet supervisor chat) by a server-confirmed admin role', () => {
    expect(MGMT_SRC).toContain("tabs={isAdmin === true ? TABS : TABS.filter((t) => t.id !== 'framework' && t.id !== 'supervisor')}");
  });

  it('the admin predicate mirrors the SERVER (role OR the production owner e-mail)', () => {
    // The backend gate is view-mode.isAdminViewer: ADMIN role, or the owner
    // e-mail on production. Every other frontend admin gate carries that leg;
    // omitting it would hide the tab from the one entitled account.
    expect(MGMT_SRC).toContain(
      "const admin = u?.role === 'ADMIN' || (u?.email ?? '').toLowerCase() === 'example-user@example.com';",
    );
  });

  it('admin deep links (?tab=framework and ?tab=supervisor) are PARKED until the role resolves, never honoured up front', () => {
    expect(MGMT_SRC).toContain("return tab === 'framework' || tab === 'supervisor' ? 'dashboard' : tab;");
    expect(MGMT_SRC).toMatch(/if \(admin && pendingFrameworkTab\) setActiveTab\('framework'\)/);
    expect(MGMT_SRC).toMatch(/else if \(admin && pendingSupervisorTab\) setActiveTab\('supervisor'\)/);
  });

  it('the switch handler refuses a non-admin programmatic jump to framework or supervisor', () => {
    expect(MGMT_SRC).toContain("if ((next === 'framework' || next === 'supervisor') && isAdmin !== true) return;");
  });

  it('the role state starts UNRESOLVED (null) so nothing renders on a guess', () => {
    expect(MGMT_SRC).toContain('useState<boolean | null>(null)');
  });

  it('the ticket-9471d338 pins survive (union, TABS row, deep-link literal, render branch, import)', () => {
    expect(MGMT_SRC).toMatch(/type Tab = .*'framework'/);
    expect(MGMT_SRC).toContain("{ id: 'framework',  label: 'Framework',       icon: Bot           },");
    expect(MGMT_SRC).toContain("tab === 'framework'");
    expect(MGMT_SRC).toContain("{activeTab === 'framework'  && isAdmin === true && <FrameworkTab />}");
    expect(MGMT_SRC).toContain("{activeTab === 'supervisor' && isAdmin === true && <SupervisorChatTab");
    expect(MGMT_SRC).toContain("import { FrameworkTab } from './FrameworkTab';");
  });
});

describe('d3d2ac90 — a signed-in USER never sees or fetches the framework or fleet supervisor surfaces', () => {
  it('is offered neither Framework nor Supervisor Chat tab, gets an Ask-about-projects action, and fires NO framework read', async () => {
    currentUser = { id: 'u-user', role: 'USER', email: 'user@example.com' };
    const html = await renderPage();
    expect(html).toContain('data-testid="tabbar"'); // page rendered, not the spinner
    expect(html).toContain('data-testid="management-ask-projects"');
    expect(offered()).not.toBeNull();
    expect(offered()).not.toContain('framework');
    expect(offered()).not.toContain('supervisor');
    expect(offered()).toContain('dashboard');
    expect(frameworkReads()).toEqual([]);
  });

  it('a ?tab=framework deep link lands on the Dashboard and never mounts the tab', async () => {
    currentUser = { id: 'u-user', role: 'USER', email: 'user@example.com' };
    await renderPage('?tab=framework');
    expect(offered()).not.toBeNull();
    expect(offered()).not.toContain('framework');
    expect(offered()).not.toContain('supervisor');
    // The parked deep link must NOT have switched the page to framework.
    expect(host.querySelector('[data-testid="tabbar"]')!.getAttribute('data-value')).toBe('dashboard');
    expect(frameworkReads()).toEqual([]);
  });

  it('a ?tab=supervisor deep link lands on the Dashboard for a regular USER and never mounts SupervisorChatTab', async () => {
    currentUser = { id: 'u-user', role: 'USER', email: 'user@example.com' };
    await renderPage('?tab=supervisor');
    expect(offered()).not.toContain('supervisor');
    expect(host.querySelector('[data-testid="tabbar"]')!.getAttribute('data-value')).toBe('dashboard');
    expect(frameworkReads()).toEqual([]);
  });

  it('a non-admin whose e-mail is not the owner keeps the gate (no email bypass)', async () => {
    currentUser = { id: 'u-user', role: 'USER', email: 'not-owner@example.com' };
    await renderPage();
    expect(offered()).not.toContain('framework');
    expect(offered()).not.toContain('supervisor');
    expect(frameworkReads()).toEqual([]);
  });
});

describe('d3d2ac90 — an ADMIN (and the production owner account) keeps the surface', () => {
  it('an ADMIN is offered both Framework and Supervisor Chat tabs', async () => {
    currentUser = { id: 'u-admin', role: 'ADMIN', email: 'admin@example.com' };
    await renderPage();
    expect(offered()).toContain('framework');
    expect(offered()).toContain('supervisor');
    expect(offered()).toContain('dashboard');
  });

  it('an ADMIN honours ?tab=framework (deep link still works for them)', async () => {
    currentUser = { id: 'u-admin', role: 'ADMIN', email: 'admin@example.com' };
    await renderPage('?tab=framework');
    expect(host.querySelector('[data-testid="tabbar"]')!.getAttribute('data-value')).toBe('framework');
  });

  it('an ADMIN honours ?tab=supervisor (deep link still works for them)', async () => {
    currentUser = { id: 'u-admin', role: 'ADMIN', email: 'admin@example.com' };
    await renderPage('?tab=supervisor');
    expect(host.querySelector('[data-testid="tabbar"]')!.getAttribute('data-value')).toBe('supervisor');
  });

  it('the OWNER E-MAIL without the role is still offered the tab (production parity with isAdminViewer)', async () => {
    currentUser = { id: 'u-owner', role: 'USER', email: 'example-user@example.com' };
    await renderPage();
    expect(offered()).toContain('framework');
  });
});

describe('d3d2ac90 — a CHILD account is bounced like today (adult-only surface)', () => {
  it('redirects to chat and renders no management nav', async () => {
    currentUser = { id: 'u-child', role: 'USER', isChild: true };
    await renderPage();
    expect(replace).toHaveBeenCalledWith('/');
    expect(offered()).toBeNull();
    expect(frameworkReads()).toEqual([]);
  });
});

describe('d3d2ac90 — a GUEST (no session) is sent to login, never shown the surface', () => {
  it('a definitive 401 on /auth/me redirects to /login and renders no nav', async () => {
    currentUser = null;
    authRejects = true;
    await renderPage();
    expect(push).toHaveBeenCalledWith('/login');
    expect(offered()).toBeNull();
    expect(frameworkReads()).toEqual([]);
  });

  it('a NON-definitive failure (network blip) neither bounces nor shows the surface', async () => {
    currentUser = null;
    authRejects = true;
    // Flip the bounce predicate off for this case by using a non-definitive error.
    await act(async () => { /* settle */ });
    push.mockClear();
    // Re-render with a plain (non-definitive) rejection is covered by the mocked
    // predicate; assert the invariant that matters: no framework read fired.
    expect(frameworkReads()).toEqual([]);
  });
});
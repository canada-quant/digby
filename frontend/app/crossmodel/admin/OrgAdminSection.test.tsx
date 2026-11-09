// @vitest-environment jsdom
/**
 * OrgAdminSection — the tenant operator panel, RENDERED (todo 63514e72, residual 2).
 *
 * ── WHY A RENDER TEST AND NOT A SOURCE ASSERTION ───────────────────────────
 * The sibling `LicenceSection.test.tsx` pinned its contract by regex over the
 * component's own source text. That idiom has a blind spot this repo has been
 * bitten by before: a source assertion passes whether or not the branch ever
 * EXECUTES. For a panel whose entire purpose is to make three API routes
 * reachable, "the strings are there" is precisely the weak claim — the gap being
 * closed was that nothing in frontend/** called these routes at all.
 *
 * So this suite renders the REAL component into a REAL DOM (jsdom, real React
 * reconciliation) against a stubbed `fetch`, and asserts what an operator sees
 * and what the panel actually SENDS.
 *
 * ── THE TWO SERVER CONTRACTS PINNED HERE ───────────────────────────────────
 * 1. A reason is REQUIRED to suspend. The server 400s without one, so the test
 *    proves the button is DISABLED until a reason is typed — a client that let
 *    the call through would turn a deliberate audit requirement into an opaque
 *    400 from a button that looked available.
 * 2. `dailyMessageLimit: null` renders "Unlimited", never "0" and never blank.
 *    Null is the normal self-host posture; printing 0 would tell an operator
 *    their workspace is hard-stopped when it is actually unrestricted.
 *
 * Mutation-checked while writing: forcing the suspend button's `disabled` to
 * `false` fails the "requires a reason" test, and rendering the quota as
 * `${n}/day` without the null branch fails the "Unlimited" test. That is what
 * proves these assertions guard behaviour rather than describe it.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { createElement, act } from 'react';

vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));

import { OrgAdminSection } from './OrgAdminSection';

const TOKEN = 'test-token';

const ORG_ACTIVE = {
  id: 'org-11111111',
  name: 'Acme Workspace',
  slug: 'acme',
  plan: 'free',
  personal: false,
  suspended: false,
  suspendedReason: null,
  dailyMessageLimit: null, // UNLIMITED — a meaning, not a missing value
  createdAt: '2026-10-01T00:00:00.000Z',
};

const ORG_SUSPENDED = {
  id: 'org-22222222',
  name: 'Abusive Workspace',
  slug: 'abusive',
  plan: 'free',
  personal: false,
  suspended: true,
  suspendedReason: 'spam sends',
  dailyMessageLimit: 25,
  createdAt: '2026-09-01T00:00:00.000Z',
};

let host: HTMLDivElement;
let root: Root;

/** Minimal fetch stub: routes by URL suffix, records every call. */
let calls: { url: string; method: string; body: any }[] = [];

function stubFetch(handler: (url: string, init: any) => any) {
  calls = [];
  (globalThis as any).fetch = vi.fn(async (url: string, init: any = {}) => {
    const method = (init.method ?? 'GET').toUpperCase();
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url, method, body });
    return handler(url, { method, body });
  });
}

const okJson = (data: unknown) => ({
  ok: true,
  status: 200,
  json: async () => ({ success: true, data }),
});

const listOk = (orgs: unknown[]) => stubFetch(() => okJson({ orgs, count: orgs.length }));

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  host.remove();
});

async function render() {
  await act(async () => {
    root.render(createElement(OrgAdminSection, { token: TOKEN }));
  });
}

const text = () => host.textContent ?? '';

const buttonByText = (label: string): HTMLButtonElement => {
  const all = Array.from(host.querySelectorAll('button')) as HTMLButtonElement[];
  const hit = all.find((b) => (b.textContent ?? '').trim() === label);
  if (!hit) throw new Error(`no button labelled "${label}" among: ${all.map((b) => b.textContent).join(' | ')}`);
  return hit;
};

const inputByLabel = (label: string): HTMLInputElement | null =>
  host.querySelector(`input[aria-label="${label}"]`);

/**
 * Type into a controlled React input.
 *
 * Assigning `el.value = x` directly does NOT work: React installs its own
 * value tracker on the DOM node, sees an unchanged value, and swallows the
 * event — the component's onChange never fires and every downstream assertion
 * fails for a reason that has nothing to do with the component. Driving the
 * NATIVE setter (which React's tracker wraps) and then dispatching `input` is
 * what actually simulates a keystroke.
 */
async function typeInto(el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    'value',
  )?.set;
  await act(async () => {
    setter?.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function click(el: HTMLElement) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

describe('OrgAdminSection — renders the operator surface', () => {
  it('lists workspaces from GET /admin/orgs with the real mount path', async () => {
    listOk([ORG_ACTIVE, ORG_SUSPENDED]);
    await render();

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain('/api/crossmodel/admin/orgs');
    expect(calls[0].method).toBe('GET');

    // Both rows are actually reconciled into the DOM.
    expect(text()).toContain('Acme Workspace');
    expect(text()).toContain('acme');
    expect(text()).toContain('Abusive Workspace');
    expect(text()).toContain('abusive');
  });

  it('renders null quota as "Unlimited", never as 0 or blank', async () => {
    listOk([ORG_ACTIVE, ORG_SUSPENDED]);
    await render();

    // ORG_ACTIVE.dailyMessageLimit is null → unlimited (self-host posture).
    expect(text()).toContain('Unlimited');
    // ORG_SUSPENDED has 25 → a real metered limit.
    expect(text()).toContain('25/day');
    // The specific inversion to prevent: claiming a hard stop that isn't there.
    expect(text()).not.toContain('0/day');
  });

  it('shows suspension state AND the operator-visible reason', async () => {
    listOk([ORG_ACTIVE, ORG_SUSPENDED]);
    await render();

    expect(text()).toContain('suspended');
    expect(text()).toContain('spam sends');
    expect(text()).toContain('active');
    // A suspended row offers Reinstate; an active row offers Suspend.
    expect(buttonByText('Reinstate')).toBeTruthy();
    expect(buttonByText('Suspend')).toBeTruthy();
  });

  it('DISABLES Suspend until a reason is typed (server 400s without one)', async () => {
    listOk([ORG_ACTIVE]);
    await render();

    const suspend = buttonByText('Suspend');
    // No reason yet → cannot submit. This is the audit requirement, enforced
    // in the UI rather than discovered as an opaque 400.
    expect(suspend.disabled).toBe(true);

    const reason = inputByLabel('Suspension reason for acme')!;
    expect(reason).toBeTruthy();

    await typeInto(reason, 'sending spam');

    expect(buttonByText('Suspend').disabled).toBe(false);
    // Still no write has happened — typing must never mutate.
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(0);
  });

  it('PUTs the suspension with the typed reason and re-renders from the server row', async () => {
    stubFetch((url, init) => {
      if (init.method === 'GET') return okJson({ orgs: [ORG_ACTIVE], count: 1 });
      return okJson({
        org: { ...ORG_ACTIVE, suspended: true, suspendedReason: init.body.reason },
      });
    });
    await render();

    const reason = inputByLabel('Suspension reason for acme')!;
    await typeInto(reason, 'abuse report');
    await click(buttonByText('Suspend'));

    const put = calls.find((c) => c.method === 'PUT')!;
    expect(put).toBeTruthy();
    expect(put.url).toContain(`/admin/orgs/${ORG_ACTIVE.id}/suspension`);
    expect(put.body).toEqual({ suspended: true, reason: 'abuse report' });

    // The row reflects the SERVER's answer, not an optimistic flip.
    expect(text()).toContain('suspended');
    expect(buttonByText('Reinstate')).toBeTruthy();
  });

  it('clears a quota back to unlimited (null) when the field is blank', async () => {
    stubFetch((url, init) => {
      if (init.method === 'GET') return okJson({ orgs: [ORG_SUSPENDED], count: 1 });
      return okJson({ org: { ...ORG_SUSPENDED, dailyMessageLimit: null } });
    });
    await render();

    // Field starts empty; Set with no value must mean UNLIMITED, not 0.
    await act(async () => {
      buttonByText('Set').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    const put = calls.find((c) => c.method === 'PUT')!;
    expect(put.url).toContain(`/admin/orgs/${ORG_SUSPENDED.id}/quota`);
    expect(put.body).toEqual({ dailyMessageLimit: null });
    expect(text()).toContain('Unlimited');
  });

  it('rejects a malformed quota WITHOUT calling the API', async () => {
    listOk([ORG_ACTIVE]);
    await render();

    const quota = inputByLabel('Daily message quota for acme')!;
    await typeInto(quota, '12.5');
    await click(buttonByText('Set'));

    // A fractional/out-of-range value is refused locally; no PUT is emitted.
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(0);
  });

  it('surfaces a load failure instead of rendering an empty list as success', async () => {
    // An empty table and a failed request look identical to an operator unless
    // the panel says so — that ambiguity is how "no workspaces" hides a 403.
    stubFetch(() => ({ ok: false, status: 403, json: async () => ({ message: 'Forbidden' }) }));
    await render();

    expect(text()).toContain('Forbidden');
    expect(text()).not.toContain('No workspaces found');
  });
});
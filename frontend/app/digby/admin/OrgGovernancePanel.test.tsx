// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { createElement, act } from 'react';

vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));

import { OrgGovernancePanel } from './OrgGovernancePanel';

let host: HTMLDivElement;
let root: Root;
let calls: Array<{ url: string; method: string; body: any }> = [];

function stubFetch(handler: (url: string, init: { method: string; body: any }) => any) {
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

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
});

async function clickByText(label: string) {
  const btns = Array.from(host.querySelectorAll('button')) as HTMLButtonElement[];
  const hit = btns.find((b) => (b.textContent ?? '').trim().includes(label));
  if (!hit) throw new Error(`Button "${label}" not found`);
  await act(async () => {
    hit.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

async function typeInto(label: string, value: string) {
  const el = host.querySelector(`input[aria-label="${label}"]`) as HTMLInputElement;
  if (!el) throw new Error(`Input "${label}" not found`);
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
  await act(async () => {
    setter?.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('OrgGovernancePanel — Spend Budgets, Chargeback & DLP UI', () => {
  it('loads spend budgets and DLP policy on mount, saves budget caps, and switches to DLP tab to save policy', async () => {
    stubFetch((url, init) => {
      if (url.includes('/spend-budgets') && init.method === 'GET') {
        return okJson({
          organizationId: 'org-1',
          config: {
            orgDailyUsd: 250,
            orgMonthlyUsd: 5000,
            defaultUserDailyUsd: null,
            defaultUserMonthlyUsd: 100,
            memberCaps: {},
            teamCaps: {},
            alertThresholdsPct: [50, 80, 90],
            alertWebhookUrl: null,
          },
          utilization: {
            dayStartUtc: '2026-12-21T00:00:00Z',
            monthStartUtc: '2026-12-01T00:00:00Z',
            orgDailySpentUsd: 12.5,
            orgMonthlySpentUsd: 145.25,
            memberCount: 8,
          },
        });
      }
      if (url.includes('/spend-budgets') && init.method === 'PUT') {
        return okJson({ organizationId: 'org-1', config: init.body });
      }
      if (url.includes('/dlp-policy') && init.method === 'GET') {
        return okJson({
          organizationId: 'org-1',
          policy: { mode: 'off', categories: ['PAYMENT_CARD', 'US_SSN'], customRules: [] },
        });
      }
      if (url.includes('/dlp-policy') && init.method === 'PUT') {
        return okJson({ organizationId: 'org-1', policy: init.body });
      }
      if (url.includes('/chargeback')) {
        return okJson({
          organizationId: 'org-1',
          from: '2026-12-01',
          to: '2026-12-21',
          totalUsd: 145.25,
          totalRuns: 42,
          byCostCenter: [{ costCenter: 'CC-ENG', spendUsd: 145.25, runs: 42, members: 8 }],
          members: [],
        });
      }
      return okJson({});
    });

    await act(async () => {
      root.render(createElement(OrgGovernancePanel, { orgId: 'org-1', orgName: 'Acme Corp', token: 'tok-1' }));
    });

    expect(host.textContent).toContain('$12.50');
    expect(host.textContent).toContain('$145.25');

    await typeInto('Workspace monthly cap USD', '7500');
    await clickByText('Save budgets');

    const budgetPut = calls.find((c) => c.method === 'PUT' && c.url.includes('/spend-budgets'));
    expect(budgetPut).toBeTruthy();
    expect(budgetPut!.body.orgMonthlyUsd).toBe(7500);

    await clickByText('Preview report');
    expect(host.textContent).toContain('CC-ENG');

    await clickByText('DLP Policy');
    await clickByText('Redact PII');
    await clickByText('Save DLP policy');

    const dlpPut = calls.find((c) => c.method === 'PUT' && c.url.includes('/dlp-policy'));
    expect(dlpPut).toBeTruthy();
    expect(dlpPut!.body.mode).toBe('redact');
  });
});

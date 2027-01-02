// @vitest-environment jsdom
/**
 * Account → Approvals → Capped checkout limits UI tests (Phase 5C).
 *
 * Pins:
 *  - Progressive disclosure: collapsed by default when disabled, displaying
 *    "Off — Digby cannot authorize payments".
 *  - Expanding shows honest "Card rail not configured on this server" notice
 *    when `railConfigured: false`, bounded cap inputs, merchant allowlist, and
 *    checkout requests.
 *  - Saving policy sends integer cents + parsed merchant allowlist; client-side
 *    validation rejects invalid/unbounded drafts before calling the API.
 *  - Pending requests surface a pending badge and 1-tap Approve / Deny buttons;
 *    PAYMENT_RAIL_NOT_CONFIGURED shows an honest error toast; approved requests
 *    show ONLY opaque token ID + last4 (never PAN/CVV).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement } from 'react';

const mockCommerceApi = vi.hoisted(() => ({
  getPolicy: vi.fn(),
  updatePolicy: vi.fn(),
  listRequests: vi.fn(),
  createRequest: vi.fn(),
  approveRequest: vi.fn(),
  denyRequest: vi.fn(),
}));

vi.mock('@/lib/api/commerce', async (orig) => {
  const real = await orig<typeof import('@/lib/api/commerce')>();
  return { ...real, commerceApi: mockCommerceApi };
});

const mockToast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn() }));
vi.mock('sonner', () => ({ toast: mockToast }));

import { CommerceLimitsSection, dollarsToCents, policyToDraft } from './CommerceLimitsSection';
import type { CappedCheckoutPolicyView, CheckoutAuthorizationRequest } from '@/lib/api/commerce';

const OFF_VIEW: CappedCheckoutPolicyView = {
  policy: {
    enabled: false,
    perTxLimitCents: 0,
    dailyLimitCents: 0,
    currency: 'CAD',
    allowedMerchants: [],
    updatedAt: null,
  },
  dailySpentCents: 0,
  dailyRemainingCents: 0,
  railConfigured: false,
  limits: { maxPerTxCents: 50_000, maxDailyCents: 100_000, maxAllowedMerchants: 50 },
};

const ON_VIEW: CappedCheckoutPolicyView = {
  policy: {
    enabled: true,
    perTxLimitCents: 5_000,
    dailyLimitCents: 15_000,
    currency: 'CAD',
    allowedMerchants: ['amazon.ca'],
    updatedAt: '2026-12-03T12:00:00.000Z',
  },
  dailySpentCents: 2_500,
  dailyRemainingCents: 12_500,
  railConfigured: true,
  limits: { maxPerTxCents: 50_000, maxDailyCents: 100_000, maxAllowedMerchants: 50 },
};

const PENDING_REQ: CheckoutAuthorizationRequest = {
  id: '11111111-1111-4111-8111-111111111111',
  userId: 'u1',
  merchant: 'amazon.ca',
  amountCents: 2_499,
  currency: 'CAD',
  reason: 'Printer ink cartridge',
  checkoutUrl: 'https://amazon.ca/checkout',
  status: 'pending_approval',
  createdAt: '2026-12-03T12:05:00.000Z',
  decidedAt: null,
  decidedByUserId: null,
  denyReason: null,
  token: null,
};

let host: HTMLDivElement;
let root: Root;

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function mount() {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(createElement(CommerceLimitsSection));
  });
  await flush();
}

const $ = <T extends Element = HTMLElement>(sel: string) => host.querySelector(sel) as T | null;

async function click(el: Element | null) {
  if (!el) throw new Error('element not found');
  await act(async () => {
    (el as HTMLElement).click();
  });
  await flush();
}

async function fillInput(el: HTMLInputElement | HTMLTextAreaElement | null, value: string) {
  if (!el) throw new Error('input not found');
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!;
  await act(async () => {
    setter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  for (const fn of Object.values(mockCommerceApi)) fn.mockReset();
  for (const fn of Object.values(mockToast)) fn.mockReset();
  mockCommerceApi.getPolicy.mockResolvedValue(OFF_VIEW);
  mockCommerceApi.listRequests.mockResolvedValue({
    requests: [],
    dailySpentCents: 0,
    dailyRemainingCents: 0,
    railConfigured: false,
  });
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
});

describe('CommerceLimitsSection', () => {
  it('starts collapsed by default when disabled with clear off status and expands to show rail notice', async () => {
    await mount();
    expect($('[data-commerce-status]')?.textContent).toBe('Off — Digby cannot authorize payments');
    expect($('[data-commerce-panel]')).toBeNull();

    await click($('[data-commerce-toggle]'));
    expect($('[data-commerce-panel]')).not.toBeNull();
    expect($('[data-commerce-rail-notice]')?.textContent).toContain('Card rail not configured on this server');
    expect($('[data-commerce-requests-empty]')?.textContent).toContain('No checkout requests yet.');
  });

  it('validates caps & merchant allowlist client-side, then saves valid policy to commerceApi', async () => {
    mockCommerceApi.updatePolicy.mockResolvedValue(ON_VIEW);
    await mount();
    await click($('[data-commerce-toggle]'));

    // Toggle enable without caps/merchants → blocked client-side
    await click($('[data-commerce-enable-checkbox]'));
    await act(async () => {
      $('[data-commerce-policy-form]')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(mockCommerceApi.updatePolicy).not.toHaveBeenCalled();
    expect($('[data-commerce-form-error]')?.textContent).toContain('Set positive per-transaction and daily caps');

    // Fill valid caps and merchant allowlist
    await fillInput($<HTMLInputElement>('[data-commerce-pertx]'), '50');
    await fillInput($<HTMLInputElement>('[data-commerce-daily]'), '150');
    await fillInput($<HTMLTextAreaElement>('[data-commerce-merchants]'), 'amazon.ca');
    await act(async () => {
      $('[data-commerce-policy-form]')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();

    expect(mockCommerceApi.updatePolicy).toHaveBeenCalledWith({
      enabled: true,
      perTxLimitCents: 5_000,
      dailyLimitCents: 15_000,
      currency: 'CAD',
      allowedMerchants: ['amazon.ca'],
    });
    expect(mockToast.success).toHaveBeenCalledWith('Capped checkout limits saved.');
    expect($('[data-commerce-status]')?.textContent).toContain('On — up to $50.00 CAD/tx · $150.00 CAD/day');
    expect($('[data-commerce-status]')?.textContent).toContain('1 merchant');
  });

  it('handles 1-tap Approve (fail-closed rail error & tokenized success) and 1-tap Deny', async () => {
    mockCommerceApi.getPolicy.mockResolvedValue({ ...ON_VIEW, railConfigured: false });
    mockCommerceApi.listRequests.mockResolvedValue({
      requests: [PENDING_REQ],
      dailySpentCents: 2_500,
      dailyRemainingCents: 12_500,
      railConfigured: false,
    });

    await mount();
    expect($('[data-commerce-pending-badge]')?.textContent).toContain('1 pending');
    await click($('[data-commerce-toggle]'));

    // Approve when server reports PAYMENT_RAIL_NOT_CONFIGURED → honest toast error
    mockCommerceApi.approveRequest.mockRejectedValueOnce({
      response: { status: 503, data: { code: 'PAYMENT_RAIL_NOT_CONFIGURED', error: 'Not configured' } },
    });
    await click($(`[data-commerce-approve="${PENDING_REQ.id}"]`));
    expect(mockToast.error).toHaveBeenCalledWith('Card rail not configured on this server — approval blocked.');

    // Approve when rail succeeds → shows ONLY opaque token ID + last4 (never raw PAN/CVV)
    mockCommerceApi.approveRequest.mockResolvedValueOnce({
      ...PENDING_REQ,
      status: 'approved',
      decidedAt: '2026-12-03T12:10:00.000Z',
      decidedByUserId: 'u1',
      token: {
        checkoutTokenId: 'chk_abc123',
        last4: '4242',
        expiresAt: '2026-12-03T12:25:00.000Z',
        amountCents: 2_499,
        currency: 'CAD',
        merchant: 'amazon.ca',
        singleUse: true,
      },
    });
    await click($(`[data-commerce-approve="${PENDING_REQ.id}"]`));
    expect($(`[data-commerce-token="${PENDING_REQ.id}"]`)?.textContent).toContain('4242');
    expect($(`[data-commerce-token="${PENDING_REQ.id}"]`)?.textContent).toContain('chk_abc123');
    expect($(`[data-commerce-approve="${PENDING_REQ.id}"]`)).toBeNull();
  });

  it('denies a pending request cleanly with 1-tap Deny', async () => {
    mockCommerceApi.getPolicy.mockResolvedValue(ON_VIEW);
    mockCommerceApi.listRequests.mockResolvedValue({
      requests: [PENDING_REQ],
      dailySpentCents: 2_500,
      dailyRemainingCents: 12_500,
      railConfigured: true,
    });
    mockCommerceApi.denyRequest.mockResolvedValueOnce({
      ...PENDING_REQ,
      status: 'denied',
      decidedAt: '2026-12-03T12:11:00.000Z',
      decidedByUserId: 'u1',
    });

    await mount();
    await click($('[data-commerce-toggle]'));
    await click($(`[data-commerce-deny="${PENDING_REQ.id}"]`));

    expect(mockCommerceApi.denyRequest).toHaveBeenCalledWith(PENDING_REQ.id);
    expect($(`[data-commerce-request="${PENDING_REQ.id}"]`)?.getAttribute('data-commerce-request-status')).toBe('denied');
    expect(mockToast.message).toHaveBeenCalledWith('Checkout request denied.');
  });

  it('ignores a load settle that lands after unmount — no post-unmount setState (unmount-ref guard)', async () => {
    // ApprovalsTab.test flake: CommerceLimitsSection's initial load settles after the
    // component unmounted, and a stale setLoadError(true) still reached React's
    // scheduler, which read `window` after jsdom teardown → "ReferenceError: window
    // is not defined". Pin: a settle that lands after unmount is a no-op.
    let rejectPolicy!: (err: unknown) => void;
    let rejectRequests!: (err: unknown) => void;
    mockCommerceApi.getPolicy.mockReturnValue(new Promise((_, reject) => { rejectPolicy = reject; }));
    mockCommerceApi.listRequests.mockReturnValue(new Promise((_, reject) => { rejectRequests = reject; }));

    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => { root.render(createElement(CommerceLimitsSection)); });

    // Unmount while the load is still in flight, then drop the test DOM.
    await act(async () => { root.unmount(); });
    root = undefined as unknown as Root;
    host.remove();

    // Simulate environment teardown: React reads `window` when an update is
    // scheduled, so any post-unmount setState would throw here.
    const savedWindow = globalThis.window;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    // deliberate: simulate jsdom teardown removing `window`
    delete (globalThis as { window?: unknown }).window;
    try {
      rejectPolicy(new Error('network down'));
      rejectRequests(new Error('network down'));
      for (let i = 0; i < 8; i++) await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    } finally {
      Object.defineProperty(globalThis, 'window', { value: savedWindow, configurable: true, writable: true });
      process.off('unhandledRejection', onUnhandled);
    }
    expect(unhandled).toEqual([]);
    expect(mockToast.error).not.toHaveBeenCalled();
  });

  it('pure helpers convert dollars and policies accurately', () => {
    expect(dollarsToCents('49.99')).toBe(4_999);
    expect(dollarsToCents('')).toBe(0);
    expect(policyToDraft(ON_VIEW.policy)).toEqual({
      enabled: true,
      currency: 'CAD',
      perTxDollars: '50',
      dailyDollars: '150',
      merchantsText: 'amazon.ca',
    });
  });
});

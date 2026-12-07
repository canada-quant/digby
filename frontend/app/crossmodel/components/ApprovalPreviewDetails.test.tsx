// @vitest-environment jsdom
/**
 * G09 — ApprovalPreviewDetails & ApprovalReceiptBanner component tests.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement } from 'react';

const toastMock = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
}));
vi.mock('sonner', () => ({ toast: toastMock }));

import {
  ApprovalPreviewDetails,
  ApprovalReceiptBanner,
  isSafeReceiptUrl,
  surfaceConfirmReceipt,
} from './ApprovalPreviewDetails';

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe('ApprovalPreviewDetails', () => {
  it('renders Who, Where, What changes, Amount, and Irreversible badge', async () => {
    await act(async () => {
      root.render(createElement(ApprovalPreviewDetails, {
        preview: {
          who: 'cfo@acme.com',
          where: 'MCP · Stripe',
          whatChanges: 'Create Charge: Annual renewal',
          amount: '49.99 USD',
          reversible: false,
        },
      }));
    });

    expect(host.querySelector('[data-approval-preview]')).toBeTruthy();
    expect(host.querySelector('[data-approval-who]')?.textContent).toBe('cfo@acme.com');
    expect(host.querySelector('[data-approval-where]')?.textContent).toBe('MCP · Stripe');
    expect(host.querySelector('[data-approval-what]')?.textContent).toBe('Create Charge: Annual renewal');
    expect(host.querySelector('[data-approval-amount]')?.textContent).toBe('49.99 USD');
    const badge = host.querySelector('[data-approval-reversibility="irreversible"]');
    expect(badge?.textContent).toContain('Irreversible');
  });

  it('renders Reversible badge and omits optional Who/Amount when absent', async () => {
    await act(async () => {
      root.render(createElement(ApprovalPreviewDetails, {
        preview: {
          where: 'Google Docs',
          whatChanges: 'Create doc "Q4 Spec"',
          reversible: true,
        },
      }));
    });

    expect(host.querySelector('[data-approval-who]')).toBeNull();
    expect(host.querySelector('[data-approval-amount]')).toBeNull();
    expect(host.querySelector('[data-approval-where]')?.textContent).toBe('Google Docs');
    expect(host.querySelector('[data-approval-reversibility="reversible"]')?.textContent).toContain('Reversible');
  });

  it('returns null on legacy confirmations without approvalPreview', async () => {
    await act(async () => {
      root.render(createElement(ApprovalPreviewDetails, { preview: undefined }));
    });
    expect(host.innerHTML).toBe('');
  });
});

describe('ApprovalReceiptBanner & isSafeReceiptUrl', () => {
  it('validates only safe external HTTPS receipt URLs', () => {
    expect(isSafeReceiptUrl('https://calendar.google.com/calendar/event?eid=1')).toBe(true);
    expect(isSafeReceiptUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeReceiptUrl('http://example.com/item')).toBe(false);
    expect(isSafeReceiptUrl('https://localhost:3000/item')).toBe(false);
    expect(isSafeReceiptUrl('https://user:pass@example.com/item')).toBe(false);
    expect(isSafeReceiptUrl('')).toBe(false);
  });

  it('renders a clickable external HTTPS receipt anchor with target=_blank and rel=noopener noreferrer', async () => {
    const onDismiss = vi.fn();
    await act(async () => {
      root.render(createElement(ApprovalReceiptBanner, {
        receipt: {
          url: 'https://docs.google.com/document/d/abc123/edit',
          recordId: 'abc123',
          label: 'Google Doc',
        },
        onDismiss,
      }));
    });

    const link = host.querySelector('a[data-approval-receipt-link]') as HTMLAnchorElement | null;
    expect(link).toBeTruthy();
    expect(link?.getAttribute('href')).toBe('https://docs.google.com/document/d/abc123/edit');
    expect(link?.getAttribute('target')).toBe('_blank');
    expect(link?.getAttribute('rel')).toBe('noopener noreferrer');
    expect(host.textContent).toContain('Google Doc');
    expect(host.textContent).toContain('Open receipt');

    const dismiss = host.querySelector('button[aria-label="Dismiss receipt"]') as HTMLButtonElement;
    expect(dismiss).toBeTruthy();
    await act(async () => {
      dismiss.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('falls back to recordId when no safe URL is present (and never renders unsafe href)', async () => {
    await act(async () => {
      root.render(createElement(ApprovalReceiptBanner, {
        receipt: {
          url: 'javascript:alert(1)',
          recordId: 'msg_987',
          label: 'Sent email in Gmail',
        },
      }));
    });

    expect(host.querySelector('a[data-approval-receipt-link]')).toBeNull();
    expect(host.querySelector('[data-approval-receipt-id]')?.textContent).toContain('msg_987');
  });

  it('surfaceConfirmReceipt shows toast with action button for safe URLs', () => {
    const shown = surfaceConfirmReceipt(
      { url: 'https://app.asana.com/0/1/2', label: 'Asana task' },
      { confirmed: 'Confirmed', openReceipt: 'Open receipt' },
    );
    expect(shown).toBe(true);
    expect(toastMock.success).toHaveBeenCalledWith(
      'Confirmed — Asana task',
      expect.objectContaining({
        action: expect.objectContaining({ label: 'Open receipt' }),
      }),
    );
  });

  it('renders Verified external record pill when live read-back succeeded', async () => {
    await act(async () => {
      root.render(createElement(ApprovalReceiptBanner, {
        receipt: {
          url: 'https://calendar.google.com/calendar/event?eid=ev1',
          recordId: 'ev1',
          label: 'Google Calendar event',
          verification: {
            status: 'verified',
            summary: 'Verified Google Calendar event "Design Sync" via live read-back.',
            checkedAt: '2026-12-03T18:00:00.000Z',
          },
        },
      }));
    });

    const badge = host.querySelector('[data-external-record-status="verified"]');
    expect(badge?.textContent).toContain('Verified external record');
    const link = host.querySelector('a[data-approval-receipt-link]') as HTMLAnchorElement | null;
    expect(link?.getAttribute('href')).toBe('https://calendar.google.com/calendar/event?eid=ev1');
  });

  it('renders Record mismatch detected pill and mismatch list when live read-back finds a discrepancy', async () => {
    await act(async () => {
      root.render(createElement(ApprovalReceiptBanner, {
        receipt: {
          url: 'https://app.asana.com/0/1/120044',
          recordId: '120044',
          label: 'Asana task',
          verification: {
            status: 'mismatch',
            summary: 'Record mismatch detected on Asana task.',
            mismatches: ['Due date mismatch: requested 2026-12-10, found 2026-12-20'],
            checkedAt: '2026-12-03T18:00:00.000Z',
          },
        },
      }));
    });

    const badge = host.querySelector('[data-external-record-status="mismatch"]');
    expect(badge?.textContent).toContain('Record mismatch detected');
    const mismatchList = host.querySelector('[data-external-record-mismatches]');
    expect(mismatchList?.textContent).toContain('Due date mismatch');
    expect(host.querySelector('a[data-approval-receipt-link]')?.getAttribute('href')).toBe('https://app.asana.com/0/1/120044');
  });

  it('renders Could not verify live pill when read-back is unverifiable', async () => {
    await act(async () => {
      root.render(createElement(ApprovalReceiptBanner, {
        receipt: {
          recordId: 'draft_1',
          label: 'Gmail draft',
          verification: {
            status: 'unverifiable',
            summary: 'Could not verify Gmail draft live (read-back timed out).',
            checkedAt: '2026-12-03T18:00:00.000Z',
          },
        },
      }));
    });

    expect(host.querySelector('[data-external-record-status="unverifiable"]')?.textContent).toContain('Could not verify live');
  });
});

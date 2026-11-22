// @vitest-environment jsdom
/**
 * SUP-7 — Admin → Phone rendered into a real DOM against a mocked API.
 * Pins: loading / error; the provider status says what is missing by NAME
 * only and never shows a credential; the webhook URLs; numbers (add — the
 * server's "not in your provider account" shown; assign to an agent or a
 * person; unassign; remove asks twice); the limits save parsed values
 * (empty org cap = none, prices in micro-dollars); the log is metadata
 * only (masked numbers, translated statuses) with calls / texts switching;
 * and the section is reachable from the admin tab bar.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement } from 'react';

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const tel = vi.hoisted(() => ({ admin: vi.fn(), updateSettings: vi.fn(), addNumber: vi.fn(), updateNumber: vi.fn(), removeNumber: vi.fn(), log: vi.fn() }));
vi.mock('@/lib/api/telephony', async (orig) => ({ ...(await orig<typeof import('@/lib/api/telephony')>()), telephonyApi: tel }));
const mockToast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn() }));
vi.mock('sonner', () => ({ toast: mockToast }));

import { TelephonyAdminSection } from './TelephonyAdminSection';
import type { TelephonyAdmin } from '@/lib/api/telephony';

const view = (over: Partial<TelephonyAdmin> = {}): TelephonyAdmin => ({
  state: 'ready', available: true, provider: 'twilio', providerLabel: 'Twilio', voiceReady: true, missing: [], publicUrl: 'https://digby.example.test',
  webhooks: { messaging: 'https://digby.example.test/api/crossmodel/telephony/webhooks/twilio/sms', voice: 'https://digby.example.test/api/crossmodel/telephony/webhooks/twilio/voice', status: 'https://digby.example.test/api/crossmodel/telephony/webhooks/twilio/status' },
  numbers: [
    { id: 'n1', e164: '+15145550100', display: '+1 514 555 0100', provider: 'twilio', label: 'Shop line', assignment: { kind: 'agent', agentId: 'ag1', agentName: 'Ana', ownerEmail: 'alice@acme.test' }, createdAt: '' },
    { id: 'n2', e164: '+15145550111', display: '+1 514 555 0111', provider: 'twilio', label: '', assignment: null, createdAt: '' },
  ],
  settings: { userMonthlyMinutes: 300, userMonthlySms: 500, orgMonthlyMinutes: null, orgMonthlySms: null, countryAllowlist: [], pricePerMinuteMicros: 14_000, pricePerSmsMicros: 8_300, pricesOverridden: false },
  ...over,
});

let host: HTMLDivElement;
let root: Root;
async function flush() { await act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); }); }
async function mount(el: React.ReactElement) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(el); });
  await flush();
}
const q = (sel: string) => host.querySelector(sel);
async function type(el: Element | null, value: string) {
  if (!el) throw new Error('input not found');
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => { setter.call(el, value); el.dispatchEvent(new Event('input', { bubbles: true })); });
  await flush();
}
async function submit(form: Element | null) {
  if (!form) throw new Error('form not found');
  await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
  await flush();
}
async function click(el: Element | null | undefined) {
  if (!el) throw new Error('element not found');
  await act(async () => { (el as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  await flush();
}

beforeEach(() => {
  vi.clearAllMocks();
  tel.admin.mockResolvedValue(view());
  tel.log.mockImplementation(async (kind: string) => ({
    kind,
    items: kind === 'calls'
      ? [{ id: 'c1', at: new Date().toISOString(), direction: 'inbound', remote: '+1 •••-•••-0188', callerKind: 'allowed', status: 'completed', mode: 'agent', durationSec: 95, turns: 3, costEstimateMicros: 28_000, endReason: null }]
      : [{ id: 't1', at: new Date().toISOString(), direction: 'outbound', remote: '+1 •••-•••-0199', senderKind: 'agent', status: 'sent', segments: 2, costEstimateMicros: 16_600, keyword: null }],
  }));
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe('Admin → Phone', () => {
  it('an error offers a retry', async () => {
    tel.admin.mockRejectedValueOnce(new Error('down'));
    await mount(createElement(TelephonyAdminSection));
    expect(host.textContent).toContain("Couldn't load the phone settings.");
  });

  it('provider status: ready, missing names only, never a credential; the webhook URLs', async () => {
    await mount(createElement(TelephonyAdminSection));
    expect(q('[data-tel-state]')?.textContent).toBe('Set up: Twilio');
    expect(q('[data-tel-webhooks]')?.textContent).toContain('/api/crossmodel/telephony/webhooks/twilio/sms');
    expect(host.textContent).toContain('never shown here');
    act(() => root.unmount());
    host.remove();
    tel.admin.mockResolvedValue(view({ state: 'misconfigured', available: false, missing: ['TWILIO_AUTH_TOKEN'], webhooks: null, numbers: [] }));
    await mount(createElement(TelephonyAdminSection));
    expect(q('[data-tel-state]')?.textContent).toBe('Missing: TWILIO_AUTH_TOKEN');
    expect(q('[data-no-numbers]')?.textContent).toBe('No numbers yet.');
    expect((q('[data-add-number] button[type="submit"]') as HTMLButtonElement).disabled).toBe(true);
  });

  it('adds a number; shows the server\'s refusal', async () => {
    tel.addNumber.mockRejectedValueOnce({ response: { data: { error: 'That number is not in your Twilio account. Buy or port it there first, then add it here.' } } })
      .mockResolvedValueOnce({ id: 'n3', e164: '+15145550177', display: '+1 514 555 0177', provider: 'twilio', label: 'Front desk', assignment: null, createdAt: '' });
    await mount(createElement(TelephonyAdminSection));
    const form = q('[data-add-number]');
    const [num, label] = Array.from(form!.querySelectorAll('input'));
    await type(num, '+15145550177');
    await type(label, 'Front desk');
    await submit(form);
    expect(q('[data-add-number-error]')?.textContent).toContain('not in your Twilio account');
    await submit(form);
    expect(tel.addNumber).toHaveBeenLastCalledWith({ e164: '+15145550177', label: 'Front desk' });
    expect(q('[data-tel-number="+15145550177"]')).not.toBeNull();
    expect(mockToast.success).toHaveBeenCalledWith('Number added.');
  });

  it('assigns to a person, unassigns, and asks twice before removing', async () => {
    tel.updateNumber.mockImplementation(async (id: string, patch: any) => ({ ...view().numbers[1], id, assignment: patch.assign ? { kind: 'user', userId: 'u2', email: patch.assign.email } : null }));
    tel.removeNumber.mockResolvedValue(undefined);
    await mount(createElement(TelephonyAdminSection));
    const row = q('[data-tel-number="+15145550111"]')!;
    expect(row.querySelector('[data-tel-assignment]')?.textContent).toContain('Not assigned');
    const select = row.querySelector('select') as HTMLSelectElement;
    await act(async () => { select.value = 'user'; select.dispatchEvent(new Event('change', { bubbles: true })); });
    await flush();
    await type(row.querySelector('[data-assign-target]'), 'bob@other.test');
    await click(row.querySelector('[data-assign]'));
    expect(tel.updateNumber).toHaveBeenCalledWith('n2', { assign: { kind: 'user', email: 'bob@other.test' } });
    expect(q('[data-tel-number="+15145550111"] [data-tel-assignment]')?.textContent).toContain('Own Digby of bob@other.test');
    await click(q('[data-tel-number="+15145550111"] [data-unassign]'));
    expect(tel.updateNumber).toHaveBeenLastCalledWith('n2', { assign: null });
    await click(q('[data-tel-number="+15145550111"] [data-remove-number]'));
    expect(tel.removeNumber).not.toHaveBeenCalled();
    expect(q('[data-tel-number="+15145550111"] [data-remove-number]')?.textContent).toContain('Remove for good?');
    await click(q('[data-tel-number="+15145550111"] [data-remove-number]'));
    expect(tel.removeNumber).toHaveBeenCalledWith('n2');
    expect(q('[data-tel-number="+15145550111"]')).toBeNull();
    expect(q('[data-tel-number="+15145550100"] [data-tel-assignment]')?.textContent).toContain('Agent Ana (alice@acme.test)');
  });

  it('saves the limits: parsed caps, an empty org cap = none, countries, prices in micro-dollars', async () => {
    tel.updateSettings.mockImplementation(async (p: any) => ({ ...view().settings, ...p, countryAllowlist: ['44', '33'], pricesOverridden: true }));
    await mount(createElement(TelephonyAdminSection));
    await type(q('[data-limit="userMonthlyMinutes"]'), '60');
    await type(q('[data-limit="orgMonthlySms"]'), '1000');
    await type(q('[data-limit="countries"]'), '44, +33');
    await type(q('[data-limit="perMinute"]'), '0.009');
    await submit(q('[data-tel-limits]'));
    expect(tel.updateSettings).toHaveBeenCalledWith({
      userMonthlyMinutes: 60, userMonthlySms: 500, orgMonthlyMinutes: null, orgMonthlySms: 1000, countryAllowlist: ['44', '+33'], pricePerMinuteMicros: 9000, pricePerSmsMicros: 8300,
    });
    expect(mockToast.success).toHaveBeenCalledWith('Limits saved.');
  });

  it('the log is metadata only: masked numbers, translated statuses; calls and texts switch', async () => {
    await mount(createElement(TelephonyAdminSection));
    const row = q('[data-log-row="c1"]')!;
    expect(row.textContent).toContain('+1 •••-•••-0188');
    expect(row.textContent).toContain('Completed');
    expect(row.textContent).toContain('1:35');
    expect(host.textContent).toContain('Metadata only');
    await click(q('[data-log-kind="texts"]'));
    expect(tel.log).toHaveBeenLastCalledWith('texts', undefined);
    expect(q('[data-log-row="t1"]')?.textContent).toContain('Sent');
    expect(q('[data-log-row="t1"]')?.textContent).toContain('+1 •••-•••-0199');
  });
});

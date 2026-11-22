// @vitest-environment jsdom
/**
 * SUP-7 — Account → Phone rendered into a real DOM against a mocked API.
 * Pins: loading / error / "not set up" states (and no verify form on an
 * air-gapped Digby); the verify flow (validation before any request, the
 * code sent, the 6-digit check, the server's refusal shown, the verified
 * state, remove); the person's own line (number, settings save, usage,
 * calls and texts) or "no Digby number"; an fr-CA render.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement } from 'react';

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const tel = vi.hoisted(() => ({ me: vi.fn(), startVerify: vi.fn(), confirmVerify: vi.fn(), removePhone: vi.fn(), updateMyLine: vi.fn(), myActivity: vi.fn() }));
vi.mock('@/lib/api/telephony', async (orig) => ({ ...(await orig<typeof import('@/lib/api/telephony')>()), telephonyApi: tel }));
const mockToast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn() }));
vi.mock('sonner', () => ({ toast: mockToast }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }), useServerInsertedHTML: vi.fn() }));
vi.mock('next/link', () => ({ default: ({ href, children, ...rest }: any) => createElement('a', { href, ...rest }, children) }));

import { PhoneTab } from './PhoneTab';
import { LocaleProvider } from '@/lib/i18n/client';
import { localeMessages } from '@/lib/i18n/messages';
import type { MyPhone } from '@/lib/api/telephony';

const SETTINGS = { allowedCallers: [], allowedTexters: [], greeting: '', voicemailEnabled: true, unknownSenderPolicy: 'ignore' as const, allowConnectors: false, allowOwnerMemory: false };
const me = (over: Partial<MyPhone> = {}): MyPhone => ({
  state: 'ready', available: true, provider: 'twilio', providerLabel: 'Twilio', voiceReady: true, isAdmin: false,
  verifiedPhone: null, pending: null, line: null, usage: { minutes: 12, sms: 40, minutesCap: 300, smsCap: 500 },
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
  tel.me.mockResolvedValue(me());
  tel.myActivity.mockResolvedValue({ items: [] });
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe('Account → Phone', () => {
  it('loading, then an error with a retry', async () => {
    let reject!: (e: unknown) => void;
    tel.me.mockReturnValueOnce(new Promise((_, r) => { reject = r; }));
    await mount(createElement(PhoneTab));
    expect(q('[data-phone-tab-loading]')).not.toBeNull();
    await act(async () => { reject(new Error('down')); });
    await flush();
    expect(host.textContent).toContain("Couldn't load the phone settings.");
  });

  it('not set up: says so, and the verify form is disabled; air-gapped: no verify form at all', async () => {
    tel.me.mockResolvedValue(me({ state: 'off', available: false, usage: null }));
    await mount(createElement(PhoneTab));
    expect(q('[data-phone-unavailable]')?.textContent).toContain("Phone calls and texts aren't set up on this Digby");
    expect((q('[data-send-code] button[type="submit"]') as HTMLButtonElement).disabled).toBe(true);
    expect(q('[data-own-line]')).toBeNull();
    act(() => root.unmount());
    host.remove();
    tel.me.mockResolvedValue(me({ state: 'airgap', available: false, usage: null }));
    await mount(createElement(PhoneTab));
    expect(q('[data-phone-unavailable]')?.textContent).toContain('air-gapped');
    expect(q('[data-verify-phone]')).toBeNull();
  });

  it('verify: validation first, the code sent, a wrong code refused, then verified', async () => {
    tel.startVerify.mockResolvedValue({ phone: '+1 416 555 0123', expiresInSeconds: 600 });
    tel.confirmVerify.mockRejectedValueOnce({ response: { data: { error: 'That code is not right. Check the text and try again.' } } }).mockResolvedValueOnce({ verifiedPhone: '+1 416 555 0123' });
    await mount(createElement(PhoneTab));
    await submit(q('[data-send-code]'));
    expect(q('[data-verify-error]')?.textContent).toBe('Enter your mobile number');
    expect(tel.startVerify).not.toHaveBeenCalled();
    await type(q('[data-send-code] input'), '(416) 555-0123');
    await submit(q('[data-send-code]'));
    expect(tel.startVerify).toHaveBeenCalledWith('(416) 555-0123');
    expect(q('[data-code-sent]')?.textContent).toBe('We texted a code to +1 416 555 0123. It expires in 10 minutes.');
    await type(q('[data-confirm-code] input'), '12');
    await submit(q('[data-confirm-code]'));
    expect(q('[data-verify-error]')?.textContent).toBe('Enter the 6-digit code');
    await type(q('[data-confirm-code] input'), '123456');
    await submit(q('[data-confirm-code]'));
    expect(q('[data-verify-error]')?.textContent).toContain('That code is not right');
    tel.me.mockResolvedValue(me({ verifiedPhone: '+1 416 555 0123' }));
    await submit(q('[data-confirm-code]'));
    expect(mockToast.success).toHaveBeenCalledWith('Your phone is verified.');
    expect(q('[data-verified]')?.textContent).toContain('Verified: +1 416 555 0123');
  });

  it('removes the verified phone', async () => {
    tel.me.mockResolvedValue(me({ verifiedPhone: '+1 416 555 0123' }));
    tel.removePhone.mockResolvedValue(undefined);
    await mount(createElement(PhoneTab));
    tel.me.mockResolvedValue(me());
    await click(q('[data-remove-phone]'));
    expect(tel.removePhone).toHaveBeenCalled();
    expect(mockToast.message).toHaveBeenCalledWith('Your verified phone was removed.');
  });

  it('the person\'s own line: number, settings, usage and its calls and texts; or "no Digby number"', async () => {
    await mount(createElement(PhoneTab));
    expect(q('[data-no-line]')?.textContent).toContain("You don't have a Digby number.");
    expect(q('[data-phone-usage]')?.textContent).toContain('12 of 300 minutes');
    act(() => root.unmount());
    host.remove();
    tel.me.mockResolvedValue(me({ line: { number: '+1 514 555 0111', label: '', settings: SETTINGS } }));
    tel.myActivity.mockResolvedValue({ items: [{ id: 't1', kind: 'text', direction: 'inbound', at: new Date().toISOString(), remote: '+1 604 555 0188', senderKind: 'allowed', status: 'replied', body: 'Hi!', segments: 1, costEstimateMicros: 8300, chatId: null }] });
    tel.updateMyLine.mockResolvedValue({ settings: { ...SETTINGS, voicemailEnabled: false } });
    await mount(createElement(PhoneTab));
    expect(q('[data-own-line] [data-phone-number]')?.textContent).toBe('+1 514 555 0111');
    expect(q('[data-phone-text="t1"]')?.textContent).toContain('Hi!');
    expect(q('[data-phone-text="t1"]')?.textContent).toContain('< $0.01');
    await click(q('[data-line-toggle="voicemail"] button'));
    await submit(q('[data-line-settings]'));
    expect(tel.updateMyLine).toHaveBeenCalledWith(expect.objectContaining({ voicemailEnabled: false }));
  });
});

describe('in French (fr-CA)', () => {
  it('renders from the fr-CA catalog — no English copy left', async () => {
    tel.me.mockResolvedValue(me({ line: { number: '+1 514 555 0111', label: '', settings: SETTINGS } }));
    await mount(createElement(LocaleProvider, { locale: 'fr-CA', messages: localeMessages('fr-CA') }, createElement(PhoneTab)));
    const text = host.textContent ?? '';
    expect(text).toContain('Votre téléphone');
    expect(text).toContain('Envoyer le code');
    expect(text).toContain('Votre numéro Digby');
    expect(text).toContain('12 sur 300 minutes');
    expect(text).toContain('Chaque appel commence par préciser qu’il s’agit d’un assistant IA');
    for (const english of ['Your phone', 'Send code', 'Your Digby number', 'This month', 'Allowed callers', 'Save']) {
      expect(text).not.toContain(english);
    }
  });
});

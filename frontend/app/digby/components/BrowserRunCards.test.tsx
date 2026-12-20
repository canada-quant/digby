// @vitest-environment jsdom
/**
 * AGT-4 — the private sign-in form card and the saved-login card, RENDERED
 * into a real DOM against a mocked browser-agent API.
 *
 * Pins:
 *  - one labelled input per requested field with the right type and
 *    autocomplete (password → type=password + current-password; a code →
 *    one-time-code); the first field is focused;
 *  - the values go to the API with the run id + one-time token, are cleared
 *    from the inputs the moment they are sent, and are never echoed into the
 *    card's text;
 *  - "Save this login" shows only when the run allows saving (never in a ghost
 *    chat) and is sent only when ticked;
 *  - a missing field is refused client-side; an expired form says so;
 *  - "Not now" cancels with the same proof;
 *  - the saved-login card sends once / always / deny.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement } from 'react';

const api = vi.hoisted(() => ({ submitCredentials: vi.fn(), cancelCredentials: vi.fn(), answerSavedLogin: vi.fn() }));
vi.mock('@/lib/api/browser-agent', async (orig) => {
  const real = await orig<typeof import('@/lib/api/browser-agent')>();
  return { ...real, browserAgentApi: api };
});

vi.mock('next/link', () => ({ default: ({ href, children, ...rest }: any) => createElement('a', { href, ...rest }, children) }));

import { BrowserCredentialCard, BrowserSavedLoginCard } from './BrowserRunCards';

const PASSWORD = 'hunter2-test';
const EMAIL = 'jo.test@example.test';
const REQUEST = {
  runId: 'br_11111111-1111-4111-8111-111111111111', requestId: 'cr_1', token: 'one-time-token',
  origin: 'https://login.example.test', host: 'login.example.test', fields: ['email', 'password'] as Array<'email' | 'password' | 'otp' | 'username'>,
  allowSave: true, expiresAt: Date.now() + 60_000,
};

let host: HTMLDivElement;
let root: Root;
async function flush() { await act(async () => { await Promise.resolve(); await Promise.resolve(); }); }
async function mount(el: any) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(el); });
  await flush();
}
const $ = <T extends Element = HTMLElement>(sel: string) => host.querySelector(sel) as T | null;
const button = (label: string) => Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.trim() === label) as HTMLButtonElement | undefined;
async function click(el: Element | null | undefined) {
  if (!el) throw new Error('element not found');
  await act(async () => { (el as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  await flush();
}
async function fill(el: HTMLInputElement | null, value: string) {
  if (!el) throw new Error('field not found');
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => { setter.call(el, value); el.dispatchEvent(new Event('input', { bubbles: true })); });
}
async function submit() {
  const form = $('form')!;
  await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
  await flush();
}

beforeEach(() => { vi.clearAllMocks(); api.submitCredentials.mockResolvedValue({ accepted: true, saved: false }); api.cancelCredentials.mockResolvedValue(undefined); api.answerSavedLogin.mockResolvedValue(undefined); });
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });

describe('private sign-in form card', () => {
  it('renders labelled inputs with the right types and autocomplete, first field focused', async () => {
    await mount(createElement(BrowserCredentialCard, { request: { ...REQUEST, fields: ['email', 'password', 'otp'] } }));
    const inputs = Array.from(host.querySelectorAll('input:not([type=checkbox])')) as HTMLInputElement[];
    expect(inputs.map((i) => [i.type, i.autocomplete])).toEqual([['email', 'username'], ['password', 'current-password'], ['text', 'one-time-code']]);
    for (const i of inputs) expect(host.querySelector(`label[for="${i.id}"]`)?.textContent).toBeTruthy();
    expect(document.activeElement).toBe(inputs[0]);
    expect($('form')?.getAttribute('aria-labelledby')).toBeTruthy();
    expect(host.textContent).toContain('Sign in to login.example.test');
  });

  it('sends the values with the run id and token, clears them at once, and never echoes them', async () => {
    await mount(createElement(BrowserCredentialCard, { request: REQUEST }));
    await fill($('input[type=email]'), EMAIL);
    await fill($('input[type=password]'), PASSWORD);
    await click($('input[type=checkbox]'));
    await submit();
    expect(api.submitCredentials).toHaveBeenCalledWith(REQUEST.runId, { requestId: 'cr_1', token: 'one-time-token', values: { email: EMAIL, password: PASSWORD }, save: true });
    expect(host.innerHTML).not.toContain(PASSWORD);
    expect(host.innerHTML).not.toContain(EMAIL);
    expect(host.textContent).toContain('Signing you in to login.example.test');
  });

  it('offers no "Save this login" when the run does not allow saving (ghost chat), and sends save:false', async () => {
    await mount(createElement(BrowserCredentialCard, { request: { ...REQUEST, allowSave: false } }));
    expect($('input[type=checkbox]')).toBeNull();
    expect(host.textContent).toContain("This login won't be saved from this chat.");
    await fill($('input[type=email]'), EMAIL);
    await fill($('input[type=password]'), PASSWORD);
    await submit();
    expect(api.submitCredentials.mock.calls[0][1].save).toBe(false);
  });

  it('refuses a missing field client-side', async () => {
    await mount(createElement(BrowserCredentialCard, { request: REQUEST }));
    await fill($('input[type=email]'), EMAIL);
    await submit();
    expect(api.submitCredentials).not.toHaveBeenCalled();
    expect($('[role=alert]')?.textContent).toContain('password');
  });

  it('says so when the form expired server-side', async () => {
    api.submitCredentials.mockRejectedValueOnce({ response: { status: 410, data: { error: 'gone' } } });
    await mount(createElement(BrowserCredentialCard, { request: REQUEST }));
    await fill($('input[type=email]'), EMAIL);
    await fill($('input[type=password]'), PASSWORD);
    await submit();
    expect($('[role=alert]')?.textContent).toContain('expired');
    expect(($('input[type=password]') as HTMLInputElement).value).toBe('');
  });

  it('"Not now" cancels with the same proof and closes the card', async () => {
    await mount(createElement(BrowserCredentialCard, { request: REQUEST }));
    await click(button('Not now'));
    expect(api.cancelCredentials).toHaveBeenCalledWith(REQUEST.runId, { requestId: 'cr_1', token: 'one-time-token' });
    expect($('form')).toBeNull();
  });

  it('is not shown once expired', async () => {
    await mount(createElement(BrowserCredentialCard, { request: { ...REQUEST, expiresAt: Date.now() - 1 } }));
    expect($('form')).toBeNull();
  });
});

describe('saved-login card', () => {
  const CONFIRM = { runId: REQUEST.runId, confirmationId: 'cf_1', origin: REQUEST.origin, host: REQUEST.host, summary: 'Sign in to login.example.test as j•••@e•••.test?' };
  it.each([['Allow once', 'once'], ['Always for this site', 'always'], ["Don't use", 'deny']])('%s → %s', async (label, decision) => {
    await mount(createElement(BrowserSavedLoginCard, { confirm: CONFIRM }));
    expect(host.textContent).toContain(CONFIRM.summary);
    await click(button(label));
    expect(api.answerSavedLogin).toHaveBeenCalledWith('cf_1', decision);
    expect($('[data-saved-login-card]')).toBeNull();
  });

  it('SUP-1: with no rule there is no rule line', async () => {
    await mount(createElement(BrowserSavedLoginCard, { confirm: CONFIRM }));
    expect($('[data-confirm-rule]')).toBeNull();
  });

  it('SUP-1: when an approval rule made Digby ask, the card names it and drops "Always for this site"', async () => {
    await mount(createElement(BrowserSavedLoginCard, { confirm: { ...CONFIRM, rule: 'Your rule: Signing in with saved logins → Ask' } }));
    expect($('[data-confirm-rule]')!.textContent).toContain('Your rule: Signing in with saved logins → Ask');
    expect($('[data-confirm-rule] a')!.getAttribute('href')).toBe('/account?tab=approvals');
    expect(button('Always for this site')).toBeUndefined();
    expect(button('Allow once')).toBeDefined();
    expect(button("Don't use")).toBeDefined();
  });
});

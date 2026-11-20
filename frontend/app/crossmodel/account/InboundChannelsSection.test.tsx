// @vitest-environment jsdom
/**
 * Account → Integrations → inbound channels (AGT-2), rendered into a real DOM
 * (jsdom, real React) with a mocked inboundApi. Pins what a person sees:
 *  - one card per channel with its status, blurb and the outside-content note;
 *  - a channel the instance has not set up says so and offers no controls;
 *  - "Get a pairing code" shows exactly what to send; Unpair removes the link;
 *  - the switch turns a channel off/on;
 *  - iMessage: the contact allowlist (add / remove) and the group opt-in;
 *  - admins see the missing env names.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { createElement, act } from 'react';

const mockApi = vi.hoisted(() => ({ list: vi.fn(), pairingCode: vi.fn(), update: vi.fn(), unlink: vi.fn() }));
vi.mock('@/lib/api/inbound', () => ({ inboundApi: mockApi }));
const mockToast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('sonner', () => ({ toast: mockToast }));

import { InboundChannelsSection, INBOUND_SAFETY_NOTE } from './InboundChannelsSection';

const CHANNELS = () => [
  { channel: 'slack', label: 'Slack', configured: true, enabled: true, linked: null, lastInboundAt: null },
  { channel: 'discord', label: 'Discord', configured: true, enabled: true, linked: { displayName: '@ana', linkedAt: '2026-11-19T10:00:00.000Z', lastInboundAt: null }, lastInboundAt: new Date(Date.now() - 5 * 60_000).toISOString() },
  { channel: 'whatsapp', label: 'WhatsApp', configured: false, missing: ['WHATSAPP_TOKEN'], enabled: true, linked: null, lastInboundAt: null },
  { channel: 'email', label: 'Email', configured: true, enabled: false, linked: { displayName: 'ana@example.com', linkedAt: '2026-11-19T10:00:00.000Z', lastInboundAt: null }, lastInboundAt: null },
  { channel: 'imessage', label: 'iMessage', configured: true, enabled: true, linked: null, lastInboundAt: null, agentPaired: true, allowlist: [{ handle: '+15551234567', label: 'Mom' }], allowGroups: false },
];

let host: HTMLDivElement;
let root: Root;
const card = (c: string) => host.querySelector(`[data-testid="inbound-card-${c}"]`) as HTMLElement;
const click = async (el: Element | null) => { await act(async () => { (el as HTMLElement).click(); }); };
async function render() {
  await act(async () => { root.render(createElement(InboundChannelsSection)); });
  await act(async () => { await Promise.resolve(); });
}
function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

beforeEach(() => {
  vi.clearAllMocks();
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  mockApi.list.mockResolvedValue(CHANNELS());
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe('InboundChannelsSection', () => {
  it('renders one card per channel, the outside-content note, and each status', async () => {
    await render();
    for (const c of ['slack', 'discord', 'whatsapp', 'email', 'imessage']) expect(card(c)).toBeTruthy();
    expect(host.textContent).toContain(INBOUND_SAFETY_NOTE);
    expect(card('slack').textContent).toContain('Not paired');
    expect(card('discord').textContent).toContain('On');
    expect(card('discord').textContent).toContain('Paired as @ana');
    expect(card('discord').textContent).toMatch(/last message 5m ago/);
    expect(card('email').textContent).toContain('Off');
    expect(card('whatsapp').textContent).toContain('Not set up on this instance');
  });

  it('a channel the instance has not set up has no controls; admins see what it needs', async () => {
    await render();
    expect(card('whatsapp').querySelector('[data-testid="inbound-toggle-whatsapp"]')).toBeNull();
    expect(card('whatsapp').querySelector('[data-testid="inbound-pair-whatsapp"]')).toBeNull();
    expect(card('whatsapp').querySelector('[data-testid="inbound-missing-whatsapp"]')?.textContent).toContain('WHATSAPP_TOKEN');
  });

  it('"Get a pairing code" shows exactly what to send', async () => {
    mockApi.pairingCode.mockResolvedValue({ code: 'ABCD2345', expiresInSec: 600, send: 'pair ABCD2345' });
    await render();
    await click(card('slack').querySelector('[data-testid="inbound-pair-slack"]'));
    expect(mockApi.pairingCode).toHaveBeenCalledWith('slack');
    expect(card('slack').querySelector('[data-testid="inbound-code-slack"]')?.textContent).toContain('pair ABCD2345');
  });

  it('Unpair removes the link; the switch turns a channel off', async () => {
    mockApi.unlink.mockResolvedValue(undefined);
    mockApi.update.mockResolvedValue({ channel: 'discord', enabled: false });
    await render();
    await click(card('discord').querySelector('[data-testid="inbound-toggle-discord"]'));
    expect(mockApi.update).toHaveBeenCalledWith('discord', { enabled: false });
    expect(card('discord').textContent).toContain('Off');
    await click(card('discord').querySelector('[data-testid="inbound-unlink-discord"]'));
    expect(mockApi.unlink).toHaveBeenCalledWith('discord');
    expect(card('discord').querySelector('[data-testid="inbound-pair-discord"]')).toBeTruthy();
  });

  it('iMessage: lists the allowlist, adds and removes contacts, and toggles groups', async () => {
    await render();
    const im = card('imessage');
    expect(im.querySelectorAll('[data-testid="inbound-allowlist-entry"]')).toHaveLength(1);
    expect(im.textContent).toContain('Mom');
    mockApi.update.mockResolvedValueOnce({ channel: 'imessage', enabled: true, allowlist: [{ handle: '+15551234567', label: 'Mom' }, { handle: 'friend@example.com' }], allowGroups: false });
    const [phone] = Array.from(im.querySelectorAll('input')) as HTMLInputElement[];
    await act(async () => { type(phone, 'Friend@Example.com'); });
    await click(im.querySelector('[data-testid="inbound-allowlist-add"]'));
    expect(mockApi.update).toHaveBeenCalledWith('imessage', { allowlist: [{ handle: '+15551234567', label: 'Mom' }, { handle: 'Friend@Example.com' }], allowGroups: false });
    expect(card('imessage').querySelectorAll('[data-testid="inbound-allowlist-entry"]')).toHaveLength(2);
    mockApi.update.mockResolvedValueOnce({ channel: 'imessage', enabled: true, allowlist: [{ handle: 'friend@example.com' }], allowGroups: false });
    await click(card('imessage').querySelector('button[aria-label="Remove Mom"]'));
    expect(mockApi.update).toHaveBeenLastCalledWith('imessage', { allowlist: [{ handle: 'friend@example.com' }], allowGroups: false });
    mockApi.update.mockResolvedValueOnce({ channel: 'imessage', enabled: true, allowlist: [{ handle: 'friend@example.com' }], allowGroups: true });
    await click(card('imessage').querySelector('[data-testid="inbound-allow-groups"]'));
    expect(mockApi.update).toHaveBeenLastCalledWith('imessage', { allowlist: [{ handle: 'friend@example.com' }], allowGroups: true });
  });

  it('an invalid handle the server drops is called out, not silently swallowed', async () => {
    await render();
    mockApi.update.mockResolvedValueOnce({ channel: 'imessage', enabled: true, allowlist: [{ handle: '+15551234567', label: 'Mom' }], allowGroups: false });
    const [phone] = Array.from(card('imessage').querySelectorAll('input')) as HTMLInputElement[];
    await act(async () => { type(phone, 'not a handle'); });
    await click(card('imessage').querySelector('[data-testid="inbound-allowlist-add"]'));
    expect(mockToast.error).toHaveBeenCalledWith(expect.stringContaining('phone number or email'));
  });

  it('a load failure offers a retry', async () => {
    mockApi.list.mockRejectedValueOnce(new Error('500'));
    await render();
    expect(host.querySelector('[data-testid="inbound-load-failed"]')).toBeTruthy();
  });
});

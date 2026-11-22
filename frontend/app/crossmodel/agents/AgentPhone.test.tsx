// @vitest-environment jsdom
/**
 * SUP-7 — an agent's Phone tab rendered into a real DOM against a mocked API.
 * Pins: the tab on the agent page (before Settings); loading / error / "not
 * set up" states; the number (or "no number yet"), the verify nudge; the line
 * settings save the parsed lists; the outbound note links the approval rules;
 * calls and texts render as transcript cards whose transcript opens in place
 * (the caller's words shown as text); and an fr-CA render with no English.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement } from 'react';

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
Element.prototype.scrollIntoView ??= function scrollIntoView() {};

const tel = vi.hoisted(() => ({ agentPhone: vi.fn(), updateAgentPhone: vi.fn() }));
vi.mock('@/lib/api/telephony', async (orig) => ({ ...(await orig<typeof import('@/lib/api/telephony')>()), telephonyApi: tel }));
const agentsApi = vi.hoisted(() => ({ get: vi.fn(), meta: vi.fn(), activity: vi.fn() }));
vi.mock('@/lib/api/named-agents', async (orig) => ({ ...(await orig<typeof import('@/lib/api/named-agents')>()), namedAgentsApi: agentsApi }));
const mockToast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn() }));
vi.mock('sonner', () => ({ toast: mockToast }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }), useServerInsertedHTML: vi.fn() }));
vi.mock('next/link', () => ({ default: ({ href, children, ...rest }: any) => createElement('a', { href, ...rest }, children) }));

import { AgentPhone, withPhoneTab } from './AgentPhone';
import { AgentDetail } from './AgentDetail';
import { LocaleProvider } from '@/lib/i18n/client';
import { localeMessages } from '@/lib/i18n/messages';
import type { AgentPhone as AgentPhoneView } from '@/lib/api/telephony';

const agent = { id: 'ag1', name: 'Ana' };
const view = (over: Partial<AgentPhoneView> = {}): AgentPhoneView => ({
  state: 'ready', available: true, provider: 'twilio', providerLabel: 'Twilio', voiceReady: true,
  number: { number: '+1 514 555 0100', label: 'Shop line' },
  settings: { allowedCallers: ['+16045550188'], allowedTexters: ['+16045550188'], greeting: '', voicemailEnabled: true, unknownSenderPolicy: 'ignore', allowConnectors: false, allowOwnerMemory: false },
  verifiedPhone: true,
  activity: [
    { id: 'c1', kind: 'call', direction: 'inbound', at: new Date(Date.now() - 60_000).toISOString(), remote: '+1 604 555 0188', callerKind: 'allowed', status: 'completed', mode: 'agent', durationSec: 75, costEstimateMicros: 28_000, turns: 2, chatId: 'chat-c1',
      transcript: [
        { speaker: 'system', text: 'Hello, you\'ve reached Ana, an AI assistant. This call is transcribed.', at: '' },
        { speaker: 'caller', text: '<b>Are you open Sunday?</b>', at: '' },
        { speaker: 'agent', text: 'Yes, from ten.', at: '' },
      ] },
    { id: 't1', kind: 'text', direction: 'inbound', at: new Date(Date.now() - 120_000).toISOString(), remote: '+1 604 555 0188', senderKind: 'allowed', status: 'replied', body: 'Do you deliver?', segments: 1, costEstimateMicros: 0, chatId: 'chat-t1' },
  ],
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
async function click(el: Element | null | undefined) {
  if (!el) throw new Error('element not found');
  await act(async () => { (el as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  await flush();
}
async function typeArea(el: Element | null, value: string) {
  if (!el) throw new Error('field not found');
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!;
  await act(async () => { setter.call(el, value); el.dispatchEvent(new Event('input', { bubbles: true })); });
  await flush();
}
async function submit(form: Element | null) {
  if (!form) throw new Error('form not found');
  await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
  await flush();
}

beforeEach(() => {
  vi.clearAllMocks();
  tel.agentPhone.mockResolvedValue(view());
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe('the Phone tab', () => {
  it('sits before Settings on the agent page', async () => {
    expect(withPhoneTab([{ id: 'activity', label: 'Activity', icon: () => null }, { id: 'settings', label: 'Settings', icon: () => null }] as any, 'Phone').map((x) => x.id)).toEqual(['activity', 'phone', 'settings']);
    agentsApi.get.mockResolvedValue({ id: 'ag1', name: 'Ana', description: '', emoji: null, color: null, status: 'active', statusNote: '', statusChangedAt: null, toolGroups: null, readsUserMemory: false, homeChatId: null, ruleCount: 0, scheduleCount: 0, nextRunAt: null, running: false, waitingCount: 0, lastHandoffAt: null, createdAt: '', updatedAt: '', instructions: '', approvalRules: [], schedules: [], memoryCount: 0 });
    agentsApi.meta.mockResolvedValue({ limits: {}, toolGroups: [], colors: [], ruleCategories: [], isAdmin: false });
    agentsApi.activity.mockResolvedValue({ items: [], nextCursor: null, agents: [] });
    await mount(createElement(AgentDetail, { agentId: 'ag1' }));
    const tabs = Array.from(host.querySelectorAll('[role="tab"]')).map((t) => t.textContent?.trim());
    // Right after Proactive, before the team tabs and Settings (owner only).
    expect(tabs.indexOf('Phone')).toBe(tabs.indexOf('Proactive') + 1);
    expect(tabs.indexOf('Phone')).toBeLessThan(tabs.indexOf('Settings'));
    await click(Array.from(host.querySelectorAll('[role="tab"]')).find((t) => t.textContent?.includes('Phone')));
    expect(q('[data-agent-phone]')).not.toBeNull();
  });

  it('loading → content; an error offers a retry', async () => {
    let resolve!: (v: unknown) => void;
    tel.agentPhone.mockReturnValueOnce(new Promise((r) => { resolve = r; }));
    await mount(createElement(AgentPhone, { agent }));
    expect(q('[aria-label="Loading phone settings"]')).not.toBeNull();
    await act(async () => { resolve(view()); });
    await flush();
    expect(q('[data-phone-number]')?.textContent).toBe('+1 514 555 0100');
    act(() => root.unmount());
    host.remove();
    tel.agentPhone.mockRejectedValueOnce(new Error('down'));
    await mount(createElement(AgentPhone, { agent }));
    expect(host.textContent).toContain("Couldn't load the phone settings.");
  });

  it('says plainly when phone calls and texts are not set up', async () => {
    tel.agentPhone.mockResolvedValue(view({ state: 'off', available: false, number: null }));
    await mount(createElement(AgentPhone, { agent }));
    expect(q('[data-phone-unavailable="off"]')?.textContent).toContain("Phone calls and texts aren't set up on this Digby");
    expect(q('[data-line-settings]')).toBeNull();
  });

  it('no number yet, and the verify nudge when the owner has no verified phone', async () => {
    tel.agentPhone.mockResolvedValue(view({ number: null, verifiedPhone: false, activity: [] }));
    await mount(createElement(AgentPhone, { agent }));
    expect(q('[data-no-number]')?.textContent).toContain('Ana has no number yet.');
    expect(q('[data-verify-nudge] a')?.getAttribute('href')).toBe('/account?tab=phone');
    expect(q('[data-phone-activity-empty]')?.textContent).toBe('No calls or texts yet.');
  });

  it('saves the settings with the lists parsed one number per line', async () => {
    tel.updateAgentPhone.mockImplementation(async (_id: string, patch: any) => ({ settings: { ...view().settings, ...patch, allowedCallers: ['+16045550188', '+14165550123'] } }));
    await mount(createElement(AgentPhone, { agent }));
    await typeArea(q('[data-allowed-callers]'), '+1 604 555 0188\n416 555 0123\n');
    await typeArea(q('[data-greeting]'), 'Thanks for calling the shop.');
    await click(q('[data-unknown="inbox"]'));
    await submit(q('[data-line-settings]'));
    expect(tel.updateAgentPhone).toHaveBeenCalledWith('ag1', expect.objectContaining({ allowedCallers: ['+1 604 555 0188', '416 555 0123'], greeting: 'Thanks for calling the shop.', unknownSenderPolicy: 'inbox', voicemailEnabled: true }));
    expect(mockToast.success).toHaveBeenCalledWith('Phone settings saved.');
    expect((q('[data-allowed-callers]') as HTMLTextAreaElement).value).toBe('+16045550188\n+14165550123');
  });

  it('shows a save error from the server', async () => {
    tel.updateAgentPhone.mockRejectedValue({ response: { data: { error: 'Not a phone number: nope. Use the international form, such as +1 514 555 0123.' } } });
    await mount(createElement(AgentPhone, { agent }));
    await submit(q('[data-line-settings]'));
    expect(q('[data-line-error]')?.textContent).toContain('Not a phone number: nope');
  });

  it('calls and texts are transcript cards; the transcript opens in place as text', async () => {
    await mount(createElement(AgentPhone, { agent }));
    const call = q('[data-phone-call="c1"]')!;
    expect(call.textContent).toContain('Call from +1 604 555 0188');
    expect(call.textContent).toContain('Allowed');
    expect(call.textContent).toContain('1:15');
    expect(call.textContent).toContain('2 turns');
    expect(call.querySelector('[data-transcript]')).toBeNull();
    await click(call.querySelector('[data-toggle-transcript]'));
    const lines = call.querySelector('[data-transcript]')!;
    expect(lines.textContent).toContain('an AI assistant. This call is transcribed.');
    expect(lines.textContent).toContain('<b>Are you open Sunday?</b>');
    expect(lines.querySelector('b')).toBeNull();
    expect(q('[data-phone-text="t1"]')?.textContent).toContain('Do you deliver?');
    expect(q('[data-outbound-note] a')?.getAttribute('href')).toBeTruthy();
  });
});

describe('in French (fr-CA)', () => {
  it('renders from the fr-CA catalog — no English copy left', async () => {
    await mount(createElement(LocaleProvider, { locale: 'fr-CA', messages: localeMessages('fr-CA') }, createElement(AgentPhone, { agent })));
    const text = host.textContent ?? '';
    expect(text).toContain('Ana répond aux textos et aux appels reçus à son numéro');
    expect(text).toContain('Qui peut le joindre');
    expect(text).toContain('Appelants autorisés');
    expect(text).toContain('Appels et textos récents');
    expect(q('[data-phone-call="c1"]')!.textContent).toContain('Appel de +1 604 555 0188');
    expect(q('[data-phone-call="c1"]')!.textContent).toContain('2 échanges');
    for (const english of ['Who can reach it', 'Allowed callers', 'Recent calls and texts', 'Show the transcript', 'Save', 'Call from']) {
      expect(text).not.toContain(english);
    }
  });
});

// @vitest-environment jsdom
/**
 * Account → Profile → Browser notifications (AGT-1), RENDERED into a real DOM
 * (jsdom, real React) with the REAL lib/web-push flow over faked browser
 * globals (Notification, PushManager, navigator.serviceWorker) and a mocked
 * webPushApi. Pins what a person sees and what the switch does:
 *  - off by default; switching on prompts for permission, subscribes with the
 *    server's key and saves THIS browser's subscription; "Send a test" appears;
 *  - a denied prompt leaves it off and says how to unblock;
 *  - switching off unsubscribes locally and removes the server row;
 *  - the privacy note always shows; the sovereign note only on a sovereign
 *    instance; an insecure origin explains why the switch is disabled.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { createElement, act } from 'react';

const mockApi = vi.hoisted(() => ({
  getConfig: vi.fn(),
  listDevices: vi.fn(),
  subscribe: vi.fn(),
  unsubscribe: vi.fn(),
  removeDevice: vi.fn(),
  sendTest: vi.fn(),
}));
vi.mock('@/lib/api/web-push', () => ({ webPushApi: mockApi }));
const mockToast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('sonner', () => ({ toast: mockToast }));

import { BrowserNotificationsSection, PUSH_PRIVACY_NOTE, PUSH_SOVEREIGN_NOTE } from './BrowserNotificationsSection';

// Placeholder VAPID key: 0x04 + 64 × 0x01 (low entropy by construction).
const KEY = btoa(String.fromCharCode(4, ...new Array(64).fill(1))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

type Sub = { endpoint: string; options: { applicationServerKey: ArrayBuffer }; toJSON: () => unknown; unsubscribe: ReturnType<typeof vi.fn> };
let currentSub: Sub | null = null;
const pushManager = {
  getSubscription: vi.fn(async () => currentSub),
  subscribe: vi.fn(async (o: { applicationServerKey: Uint8Array }) => {
    const endpoint = 'https://fcm.googleapis.com/fcm/send/this-browser';
    currentSub = {
      endpoint,
      options: { applicationServerKey: new Uint8Array(o.applicationServerKey).buffer },
      toJSON: () => ({ endpoint, keys: { p256dh: 'p256dh-placeholder', auth: 'auth-placeholder' } }),
      unsubscribe: vi.fn(async () => { currentSub = null; return true; }),
    };
    return currentSub;
  }),
};
const registration = { active: {}, pushManager };
const notification = { permission: 'default' as NotificationPermission, requestPermission: vi.fn() };

let host: HTMLDivElement;
let root: Root;

function setGlobals(opts: { secure?: boolean } = {}) {
  Object.defineProperty(window, 'isSecureContext', { value: opts.secure ?? true, configurable: true });
  Object.defineProperty(window, 'PushManager', { value: function PushManager() {}, configurable: true });
  Object.defineProperty(window, 'Notification', { value: notification, configurable: true });
  Object.defineProperty(navigator, 'serviceWorker', {
    value: { getRegistration: vi.fn(async () => registration), register: vi.fn(async () => registration), ready: Promise.resolve(registration) },
    configurable: true,
  });
}

async function settle() {
  for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve(); });
}

async function mount() {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(createElement(BrowserNotificationsSection)); });
  await settle();
}

const toggle = () => host.querySelector('[data-testid="browser-notifications-toggle"]') as HTMLButtonElement;
const text = () => host.textContent || '';

async function click(el: Element) {
  await act(async () => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  await settle();
}

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  currentSub = null;
  notification.permission = 'default';
  notification.requestPermission.mockReset().mockImplementation(async () => { notification.permission = 'granted'; return 'granted'; });
  pushManager.subscribe.mockClear();
  for (const fn of Object.values(mockApi)) fn.mockReset();
  mockApi.getConfig.mockResolvedValue({ available: true, publicKey: KEY, sovereign: false });
  mockApi.listDevices.mockResolvedValue([]);
  mockApi.subscribe.mockResolvedValue({ id: 'sub-1' });
  mockApi.unsubscribe.mockResolvedValue(undefined);
  mockApi.sendTest.mockResolvedValue({ sent: 1, pruned: 0, failed: 0 });
  mockToast.success.mockReset();
  mockToast.error.mockReset();
  setGlobals();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('BrowserNotificationsSection', () => {
  it('renders off by default with the privacy note (no sovereign note on a hosted instance)', async () => {
    await mount();
    expect(text()).toContain('Browser notifications');
    expect(toggle().getAttribute('aria-checked')).toBe('false');
    expect(toggle().disabled).toBe(false);
    expect(text()).toContain(PUSH_PRIVACY_NOTE);
    expect(text()).not.toContain(PUSH_SOVEREIGN_NOTE);
    expect(host.querySelector('[data-testid="browser-notifications-test"]')).toBeNull();
    expect(notification.requestPermission).not.toHaveBeenCalled(); // never prompts on load
  });

  it('switching on prompts for permission, subscribes with the server key and saves this browser', async () => {
    await mount();
    await click(toggle());
    expect(notification.requestPermission).toHaveBeenCalledTimes(1);
    expect(pushManager.subscribe).toHaveBeenCalledTimes(1);
    expect(pushManager.subscribe.mock.calls[0][0]).toMatchObject({ userVisibleOnly: true });
    expect(mockApi.subscribe).toHaveBeenCalledWith(expect.objectContaining({
      endpoint: 'https://fcm.googleapis.com/fcm/send/this-browser',
      keys: { p256dh: 'p256dh-placeholder', auth: 'auth-placeholder' },
    }));
    expect(toggle().getAttribute('aria-checked')).toBe('true');
    expect(mockToast.success).toHaveBeenCalledWith('Browser notifications are on for this device.');

    const test = host.querySelector('[data-testid="browser-notifications-test"]')!;
    expect(test).not.toBeNull();
    await click(test);
    expect(mockApi.sendTest).toHaveBeenCalledTimes(1);
    expect(mockToast.success).toHaveBeenCalledWith('Test sent — check your notifications.');
  });

  it('a denied prompt leaves it off, saves nothing, and explains how to unblock', async () => {
    notification.requestPermission.mockImplementation(async () => { notification.permission = 'denied'; return 'denied'; });
    await mount();
    await click(toggle());
    expect(pushManager.subscribe).not.toHaveBeenCalled();
    expect(mockApi.subscribe).not.toHaveBeenCalled();
    expect(toggle().getAttribute('aria-checked')).toBe('false');
    expect(mockToast.error).toHaveBeenCalledWith(expect.stringContaining('blocked for this site'));
    expect(toggle().disabled).toBe(true);
    expect(host.querySelector('[data-testid="browser-notifications-status"]')?.textContent).toContain('blocked for this site');
  });

  it('switching off unsubscribes this browser and removes its server row', async () => {
    await mount();
    await click(toggle());
    expect(toggle().getAttribute('aria-checked')).toBe('true');
    const sub = currentSub!;
    await click(toggle());
    expect(sub.unsubscribe).toHaveBeenCalledTimes(1);
    expect(mockApi.unsubscribe).toHaveBeenCalledWith('https://fcm.googleapis.com/fcm/send/this-browser');
    expect(toggle().getAttribute('aria-checked')).toBe('false');
  });

  it('shows ON for a browser already subscribed (and re-saves it so the server has it)', async () => {
    notification.permission = 'granted';
    await pushManager.subscribe({ applicationServerKey: new Uint8Array([4, ...new Array(64).fill(1)]) });
    await mount();
    expect(toggle().getAttribute('aria-checked')).toBe('true');
    expect(mockApi.subscribe).toHaveBeenCalledTimes(1);
  });

  it('a sovereign instance adds the relay note', async () => {
    mockApi.getConfig.mockResolvedValue({ available: true, publicKey: KEY, sovereign: true });
    await mount();
    expect(text()).toContain(PUSH_SOVEREIGN_NOTE);
    expect(text()).toContain(PUSH_PRIVACY_NOTE);
    expect(toggle().getAttribute('aria-checked')).toBe('false'); // still opt-in
  });

  it('an insecure origin disables the switch and says why', async () => {
    setGlobals({ secure: false });
    await mount();
    expect(toggle().disabled).toBe(true);
    expect(host.querySelector('[data-testid="browser-notifications-status"]')?.textContent).toContain('secure connection');
  });

  it('a server that cannot sign pushes disables the switch', async () => {
    mockApi.getConfig.mockResolvedValue({ available: false, publicKey: null, sovereign: false });
    await mount();
    expect(toggle().disabled).toBe(true);
    expect(text()).toContain('not available on this server');
  });

  it('lists the other browsers with notifications on, each removable', async () => {
    mockApi.listDevices.mockResolvedValue([
      { id: 'd1', userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0', createdAt: '2026-11-01T00:00:00Z', lastSuccessAt: null },
    ]);
    mockApi.removeDevice.mockResolvedValue(undefined);
    await mount();
    expect(text()).toContain('Firefox on Linux');
    const remove = Array.from(host.querySelectorAll('button')).find((b) => b.textContent === 'Remove')!;
    await click(remove);
    expect(mockApi.removeDevice).toHaveBeenCalledWith('d1');
  });
});

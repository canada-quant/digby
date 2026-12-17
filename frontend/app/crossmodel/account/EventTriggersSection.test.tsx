// @vitest-environment jsdom
/**
 * Account → Routines → Real-time Event Triggers (`EventTriggersSection.tsx`) tests:
 *  - SSR + fr-CA render of active watches (Gmail Push, Google Calendar, Microsoft Graph)
 *    with expiry/last-fired timestamps, renewal health badges, and debounce info.
 *  - DOM CRUD flow: list watches, open "+ New Event Trigger" dialog (provider picker,
 *    friendly label, resource/inbox target, debounce, target chat), register watch,
 *    Renew watch, and Remove watch.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;

const watchApi = vi.hoisted(() => ({
  list: vi.fn(),
  register: vi.fn(),
  renew: vi.fn(),
  remove: vi.fn(),
}));
const chatsApi = vi.hoisted(() => ({
  listChats: vi.fn(),
}));
const mockToast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }));

vi.mock('@/lib/api/event-watches', async (orig) => {
  const actual = await orig<typeof import('@/lib/api/event-watches')>();
  return { ...actual, eventWatchesApi: watchApi };
});
vi.mock('@/lib/api/crossmodel', async (orig) => {
  const actual = await orig<typeof import('@/lib/api/crossmodel')>();
  return { ...actual, crossModelApi: { ...actual.crossModelApi, listChats: chatsApi.listChats } };
});
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }), useServerInsertedHTML: vi.fn() }));
vi.mock('sonner', () => ({ toast: mockToast }));

import {
  EventTriggersSection,
  EventTriggersSectionView,
  isWatchExpiringSoon,
} from './EventTriggersSection';
import { LocaleProvider } from '@/lib/i18n/client';
import { localeMessages } from '@/lib/i18n/messages';
import type { EventWatch } from '@/lib/api/event-watches';

const GMAIL_WATCH: EventWatch = {
  provider: 'gmail',
  channelId: 'dg-gm-1',
  targetChatId: '11111111-1111-4111-8111-111111111111',
  name: 'VIP Inbox Alerts',
  label: null,
  resource: 'gmail:INBOX',
  externalId: '1042',
  accountEmail: 'alice@example.com',
  debounceMs: 30_000,
  expiresAt: '2026-12-09T12:00:00.000Z',
  lastFiredAt: '2026-12-03T11:30:00.000Z',
  suppressedCount: 2,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-03T11:30:00.000Z',
  lastRenewedAt: '2026-12-03T00:00:00.000Z',
  renewalError: null,
};

const CAL_WATCH: EventWatch = {
  provider: 'google_calendar',
  channelId: 'dg-cal-2',
  targetChatId: '11111111-1111-4111-8111-111111111111',
  name: null,
  label: null,
  resource: 'primary',
  externalId: 'res-cal-2',
  accountEmail: null,
  debounceMs: 60_000,
  expiresAt: '2026-12-03T18:00:00.000Z',
  lastFiredAt: null,
  suppressedCount: 0,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  lastRenewedAt: null,
  renewalError: null,
};

const GRAPH_WATCH: EventWatch = {
  provider: 'microsoft_graph',
  channelId: 'ms-sub-3',
  targetChatId: '22222222-2222-4222-8222-222222222222',
  name: 'Outlook Mail Watcher',
  label: null,
  resource: "me/mailFolders('Inbox')/messages",
  externalId: 'ms-sub-3',
  accountEmail: null,
  debounceMs: 15_000,
  expiresAt: '2026-12-06T00:00:00.000Z',
  lastFiredAt: null,
  suppressedCount: 0,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  lastRenewedAt: null,
  renewalError: 'Microsoft Graph renewal failed (HTTP 401).',
};

const NOW_MS = Date.parse('2026-12-03T12:00:00.000Z');

let host: HTMLDivElement | null = null;
let root: Root | null = null;

const flush = async () => {
  for (let i = 0; i < 6; i++) {
    await act(async () => { await Promise.resolve(); });
  }
};

function type(el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => { setter.call(el, value); el.dispatchEvent(new Event('input', { bubbles: true })); });
}

function choose(el: HTMLSelectElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!;
  act(() => { setter.call(el, value); el.dispatchEvent(new Event('change', { bubbles: true })); });
}

beforeEach(() => {
  vi.clearAllMocks();
  chatsApi.listChats.mockResolvedValue({
    chats: [
      { id: '11111111-1111-4111-8111-111111111111', title: 'Daily Ops' },
      { id: '22222222-2222-4222-8222-222222222222', title: 'Executive Inbox' },
    ],
  });
});

afterEach(async () => {
  if (root) {
    await act(async () => { root!.unmount(); });
    root = null;
  }
  host?.remove();
  host = null;
  document.body.innerHTML = '';
});

describe('EventTriggersSectionView (SSR + i18n)', () => {
  it('computes expiring-soon window accurately per provider', () => {
    expect(isWatchExpiringSoon(GMAIL_WATCH, NOW_MS)).toBe(false);
    expect(isWatchExpiringSoon(CAL_WATCH, NOW_MS)).toBe(true);
    expect(isWatchExpiringSoon(GRAPH_WATCH, NOW_MS)).toBe(false);
  });

  it('renders Gmail Push, Google Calendar, and Microsoft Graph watches with statuses, timestamps, and fr-CA translations', () => {
    const chatTitles = new Map([
      ['11111111-1111-4111-8111-111111111111', 'Daily Ops'],
      ['22222222-2222-4222-8222-222222222222', 'Executive Inbox'],
    ]);
    const el = createElement(EventTriggersSectionView, {
      watches: [GMAIL_WATCH, CAL_WATCH, GRAPH_WATCH],
      chatTitles,
      loadError: false,
      refreshing: false,
      busyKey: null,
      nowMs: NOW_MS,
      onNewTrigger: () => {},
      onRefresh: () => {},
      onRetry: () => {},
      onRenew: () => {},
      onRemove: () => {},
    });

    const html = renderToStaticMarkup(el);
    expect(html).toContain('Real-time event triggers');
    expect(html).toContain('VIP Inbox Alerts');
    expect(html).toContain('Gmail Push');
    expect(html).toContain('Google Calendar');
    expect(html).toContain('Microsoft Graph');
    expect(html).toContain('Wakes: Daily Ops');
    expect(html).toContain('2 bursts coalesced');
    expect(html).toContain('data-testid="event-watch-status-active"');
    expect(html).toContain('data-testid="event-watch-status-expiring"');
    expect(html).toContain('data-testid="event-watch-status-error"');
    expect(html).toContain('Microsoft Graph renewal failed (HTTP 401).');
    expect(html).toContain('+ New Event Trigger');

    const frHtml = renderToStaticMarkup(
      createElement(LocaleProvider, { locale: 'fr-CA', messages: localeMessages('fr-CA') }, el),
    );
    expect(frHtml).toContain('Déclencheurs en temps réel');
    expect(frHtml).toContain('+ Nouveau déclencheur');
    expect(frHtml).toContain('Google Agenda');
    expect(frHtml).toContain('Renouveler');
    expect(frHtml).toContain('Retirer');
    expect(frHtml).not.toContain('+ New Event Trigger');
  });
});

describe('EventTriggersSection (DOM CRUD)', () => {
  it('lists watches, registers a new watch via "+ New Event Trigger", renews, and removes', async () => {
    watchApi.list.mockResolvedValue([GMAIL_WATCH]);
    watchApi.register.mockResolvedValue({
      watch: {
        ...GRAPH_WATCH,
        channelId: 'ms-sub-new',
        name: 'Outlook Inbox Watch',
        renewalError: null,
      },
      verificationToken: 'secret-tok-shown-once',
    });
    watchApi.renew.mockResolvedValue({ ...GMAIL_WATCH, lastRenewedAt: '2026-12-03T12:05:00.000Z' });
    watchApi.remove.mockResolvedValue(undefined);

    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => { root!.render(createElement(EventTriggersSection)); });
    await flush();

    expect(watchApi.list).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('VIP Inbox Alerts');
    expect(host.textContent).toContain('Wakes: Daily Ops');

    // Open "+ New Event Trigger" dialog
    const newBtn = host.querySelector('[data-testid="new-event-trigger-btn"]') as HTMLButtonElement;
    await act(async () => { newBtn.click(); });
    await flush();

    const dialog = document.querySelector('[data-testid="event-trigger-dialog"]')!;
    expect(dialog).not.toBeNull();

    // Pick Microsoft Graph, set label, target chat, debounce, and submit
    const msRadio = dialog.querySelector('[data-trigger-provider="microsoft_graph"]') as HTMLButtonElement;
    await act(async () => { msRadio.click(); });
    type(dialog.querySelector('[data-testid="event-trigger-name"]') as HTMLInputElement, 'Outlook Inbox Watch');
    choose(dialog.querySelector('[data-testid="event-trigger-chat"]') as HTMLSelectElement, '22222222-2222-4222-8222-222222222222');
    choose(dialog.querySelector('[data-testid="event-trigger-debounce"]') as HTMLSelectElement, '60');

    const submit = dialog.querySelector('[data-testid="event-trigger-submit"]') as HTMLButtonElement;
    await act(async () => { submit.click(); });
    await flush();

    expect(watchApi.register).toHaveBeenCalledWith({
      provider: 'microsoft_graph',
      targetChatId: '22222222-2222-4222-8222-222222222222',
      name: 'Outlook Inbox Watch',
      resource: 'mail',
      debounceMs: 60_000,
    });
    expect(host.textContent).toContain('Outlook Inbox Watch');

    // Renew existing Gmail watch
    const gmailCard = host.querySelector('[data-event-watch="gmail:dg-gm-1"]')!;
    await act(async () => { (gmailCard.querySelector('[data-testid="event-watch-renew"]') as HTMLButtonElement).click(); });
    await flush();
    expect(watchApi.renew).toHaveBeenCalledWith('gmail', 'dg-gm-1');

    // Remove Gmail watch
    await act(async () => { (gmailCard.querySelector('[data-testid="event-watch-remove"]') as HTMLButtonElement).click(); });
    await flush();
    expect(watchApi.remove).toHaveBeenCalledWith('gmail', 'dg-gm-1');
    expect(host.querySelector('[data-event-watch="gmail:dg-gm-1"]')).toBeNull();
  });
});

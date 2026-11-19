/**
 * AGT-1 — the service worker's push + notificationclick handlers.
 *
 * Runs the REAL public/sw.js as a classic script in a vm context with a fake
 * ServiceWorkerGlobalScope (no browser), then drives:
 *  - digbyNotificationFromPayload / digbySafeUrl directly (the handler
 *    functions are top-level declarations, so they land on the context);
 *  - the registered 'push' listener → showNotification(title, options);
 *  - the registered 'notificationclick' listener → focus / navigate / open.
 * Also pins that adding push did not drop the existing install / activate /
 * message / fetch listeners and that nothing push-related touches caching.
 */

import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const SW_SRC = readFileSync(fileURLToPath(new URL('../public/sw.js', import.meta.url)), 'utf8');
const ORIGIN = 'https://digby.example';

type Listener = (event: any) => void;
type FakeClient = { url: string; focus: ReturnType<typeof vi.fn>; navigate?: ReturnType<typeof vi.fn> };

function loadSw(clientsList: FakeClient[] = []) {
  const listeners: Record<string, Listener[]> = {};
  const showNotification = vi.fn(async (_title: string, _options?: unknown) => {});
  const openWindow = vi.fn(async (u: string) => ({ url: u }));
  const matchAll = vi.fn(async () => clientsList);
  const self: any = {
    addEventListener: (type: string, fn: Listener) => { (listeners[type] ||= []).push(fn); },
    registration: { showNotification },
    clients: { matchAll, openWindow, claim: vi.fn() },
    location: { origin: ORIGIN },
    skipWaiting: vi.fn(),
  };
  const ctx: any = { self, URL, Promise, caches: {}, fetch: vi.fn(), console };
  vm.createContext(ctx);
  vm.runInContext(SW_SRC, ctx, { filename: 'sw.js' });
  /** Dispatch like the browser: the listener calls event.waitUntil(promise). */
  const dispatch = async (type: string, event: any) => {
    const waits: Promise<unknown>[] = [];
    for (const fn of listeners[type] ?? []) fn({ ...event, waitUntil: (p: Promise<unknown>) => waits.push(p) });
    await Promise.all(waits);
    return waits.length;
  };
  return { ctx, listeners, dispatch, showNotification, openWindow, matchAll };
}

const pushEvent = (payload: unknown) => ({ data: { json: () => (typeof payload === 'string' ? JSON.parse(payload) : payload) } });

describe('sw.js — existing listeners survive', () => {
  it('still registers install / activate / message / fetch, plus exactly one push and one notificationclick', () => {
    const { listeners } = loadSw();
    for (const t of ['install', 'activate', 'message', 'fetch']) expect(listeners[t]).toHaveLength(1);
    expect(listeners.push).toHaveLength(1);
    expect(listeners.notificationclick).toHaveLength(1);
    // No pushsubscriptionchange / sync handlers sneaked in — push + click only.
    expect(Object.keys(listeners).sort()).toEqual(['activate', 'fetch', 'install', 'message', 'notificationclick', 'push']);
  });

  it('the push block never touches the cache API', () => {
    const block = SW_SRC.slice(SW_SRC.indexOf('Browser notifications (AGT-1 Web Push)'));
    expect(block.length).toBeGreaterThan(100);
    expect(block).not.toMatch(/caches\.|cache\.put|CACHE_NAME/);
  });
});

describe('digbySafeUrl / digbyNotificationFromPayload', () => {
  it('only same-origin paths survive', () => {
    const { ctx } = loadSw();
    expect(ctx.digbySafeUrl('/?chatId=abc')).toBe('/?chatId=abc');
    for (const bad of ['https://evil.example/', '//evil.example/x', '/\\evil.example', 'javascript:alert(1)', '', null, 42]) {
      expect(ctx.digbySafeUrl(bad)).toBe('/');
    }
  });

  it('maps the server payload to the notification, with a generic fallback', () => {
    const { ctx } = loadSw();
    const n = ctx.digbyNotificationFromPayload({
      v: 1, kind: 'question', title: 'Digby has a question', body: 'Open the chat to answer.',
      url: '/?chatId=c-1', tag: 'digby-question-c-1', chatId: 'c-1', ts: 1,
    });
    expect(n.title).toBe('Digby has a question');
    expect(n.options).toMatchObject({
      body: 'Open the chat to answer.', tag: 'digby-question-c-1', icon: '/icon-192x192.png',
      data: { url: '/?chatId=c-1', kind: 'question' },
    });
    const generic = ctx.digbyNotificationFromPayload(null);
    expect(generic.title).toBe('Digby');
    expect(generic.options.body).toBe('Open Digby to see what changed.');
    expect(generic.options.data.url).toBe('/');
  });
});

describe("'push' listener", () => {
  it('shows exactly one notification from the payload', async () => {
    const { dispatch, showNotification } = loadSw();
    const waited = await dispatch('push', pushEvent({ kind: 'approval', title: 'Approval needed', body: 'Digby is waiting for your go-ahead.', url: '/?chatId=c-9', tag: 'digby-approval-c-9' }));
    expect(waited).toBe(1);
    expect(showNotification).toHaveBeenCalledTimes(1);
    expect(showNotification).toHaveBeenCalledWith('Approval needed', expect.objectContaining({ tag: 'digby-approval-c-9', data: { url: '/?chatId=c-9', kind: 'approval' } }));
  });

  it('an unreadable or empty push still shows the generic card (never a silent push)', async () => {
    const { dispatch, showNotification } = loadSw();
    await dispatch('push', { data: { json: () => { throw new SyntaxError('bad'); } } });
    await dispatch('push', { data: null });
    expect(showNotification).toHaveBeenCalledTimes(2);
    expect(showNotification.mock.calls[0][0]).toBe('Digby');
  });
});

describe("'notificationclick' listener", () => {
  const click = (url: unknown) => ({ notification: { data: { url }, close: vi.fn() } });

  it('opens a new window on the chat when no Digby window exists', async () => {
    const { dispatch, openWindow } = loadSw([]);
    const ev = click('/?chatId=c-1');
    await dispatch('notificationclick', ev);
    expect(ev.notification.close).toHaveBeenCalled();
    expect(openWindow).toHaveBeenCalledWith(`${ORIGIN}/?chatId=c-1`);
  });

  it('focuses a window already on that exact URL', async () => {
    const exact: FakeClient = { url: `${ORIGIN}/?chatId=c-1`, focus: vi.fn(async () => exact) };
    const { dispatch, openWindow } = loadSw([exact]);
    await dispatch('notificationclick', click('/?chatId=c-1'));
    expect(exact.focus).toHaveBeenCalledTimes(1);
    expect(openWindow).not.toHaveBeenCalled();
  });

  it('otherwise focuses an open Digby window and navigates it to the chat', async () => {
    const other: FakeClient = { url: 'https://elsewhere.example/', focus: vi.fn() };
    const win: FakeClient = { url: `${ORIGIN}/crossmodel`, focus: vi.fn(async () => win), navigate: vi.fn(async () => win) };
    const { dispatch, openWindow } = loadSw([other, win]);
    await dispatch('notificationclick', click('/?chatId=c-2'));
    expect(other.focus).not.toHaveBeenCalled();
    expect(win.focus).toHaveBeenCalledTimes(1);
    expect(win.navigate).toHaveBeenCalledWith(`${ORIGIN}/?chatId=c-2`);
    expect(openWindow).not.toHaveBeenCalled();
  });

  it('falls back to opening a window when navigate is refused (uncontrolled client)', async () => {
    const win: FakeClient = { url: `${ORIGIN}/`, focus: vi.fn(async () => win), navigate: vi.fn(async () => { throw new TypeError('not controlled'); }) };
    const { dispatch, openWindow } = loadSw([win]);
    await dispatch('notificationclick', click('/?chatId=c-3'));
    expect(openWindow).toHaveBeenCalledWith(`${ORIGIN}/?chatId=c-3`);
  });

  it('a hostile link in the notification data can only ever open the app root', async () => {
    const { dispatch, openWindow } = loadSw([]);
    await dispatch('notificationclick', click('https://evil.example/phish'));
    expect(openWindow).toHaveBeenCalledWith(`${ORIGIN}/`);
  });
});

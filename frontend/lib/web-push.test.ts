/**
 * AGT-1 — the browser half of Web Push (lib/web-push.ts), driven through a
 * fake BrowserPushEnv (no real browser): support detection, the permission
 * flow (prompt FIRST, from the click), subscribe with the server's key, the
 * subscription handed to the server, stale-key resubscribe, turning off,
 * and the sign-out cleanup that never calls the server.
 */

import { describe, expect, it, vi } from 'vitest';
import {
  describeUserAgent,
  disableBrowserPush,
  enableBrowserPush,
  forgetBrowserPushLocally,
  pushSupport,
  readBrowserPushState,
  subscriptionMatchesKey,
  urlBase64ToUint8Array,
  type BrowserPushEnv,
} from './web-push';

// A placeholder 65-byte "public key": 0x04 then 64 bytes of 0x01 — low entropy by construction.
const KEY_BYTES = new Uint8Array([4, ...new Array(64).fill(1)]);
const toB64Url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const SERVER_KEY = toB64Url(KEY_BYTES);
const OTHER_KEY = toB64Url(new Uint8Array([4, ...new Array(64).fill(2)]));

function fakeSubscription(endpoint: string, keyBytes: Uint8Array | null) {
  return {
    endpoint,
    options: { applicationServerKey: keyBytes ? keyBytes.buffer : null },
    toJSON: () => ({ endpoint, keys: { p256dh: 'p256dh-placeholder', auth: 'auth-placeholder' } }),
    unsubscribe: vi.fn(async () => true),
  };
}

function fakeEnv(opts: {
  permission?: NotificationPermission;
  promptAnswer?: NotificationPermission;
  existing?: ReturnType<typeof fakeSubscription> | null;
  subscribeFails?: boolean;
  secure?: boolean;
  noPush?: boolean;
  ua?: string;
} = {}) {
  const order: string[] = [];
  let current = opts.existing ?? null;
  const pushManager = {
    getSubscription: vi.fn(async () => current),
    subscribe: vi.fn(async (o: { userVisibleOnly: boolean; applicationServerKey: Uint8Array }) => {
      order.push('subscribe');
      if (opts.subscribeFails) throw new DOMException('Registration failed - push service error', 'AbortError');
      current = fakeSubscription('https://fcm.googleapis.com/fcm/send/new-device', new Uint8Array(o.applicationServerKey));
      return current;
    }),
  };
  const registration = { active: {}, pushManager };
  const notification = {
    permission: opts.permission ?? 'default',
    requestPermission: vi.fn(async () => { order.push('prompt'); notification.permission = opts.promptAnswer ?? 'granted'; return notification.permission; }),
  };
  const serviceWorker = {
    getRegistration: vi.fn(async () => registration),
    register: vi.fn(async () => registration),
    ready: Promise.resolve(registration),
  };
  const env: BrowserPushEnv = {
    secure: opts.secure ?? true,
    serviceWorker: serviceWorker as unknown as ServiceWorkerContainer,
    hasPushManager: !opts.noPush,
    notification: opts.noPush ? null : notification,
    userAgent: opts.ua ?? 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
  };
  return { env, order, pushManager, notification, serviceWorker };
}

function fakeApi(over: Partial<{ available: boolean; publicKey: string | null; subscribeFails: boolean }> = {}) {
  const order: string[] = [];
  return {
    order,
    getConfig: vi.fn(async () => { order.push('config'); return { available: over.available ?? true, publicKey: over.publicKey === undefined ? SERVER_KEY : over.publicKey, sovereign: false }; }),
    subscribe: vi.fn(async (_b: unknown) => { if (over.subscribeFails) throw new Error('500'); return { id: 'sub-1' }; }),
    unsubscribe: vi.fn(async (_e: string) => {}),
  };
}

describe('pushSupport', () => {
  it('supported only with a service worker, PushManager and Notification on a secure origin', () => {
    expect(pushSupport(fakeEnv().env)).toBe('supported');
    expect(pushSupport(fakeEnv({ secure: false }).env)).toBe('insecure');
    expect(pushSupport(fakeEnv({ noPush: true, ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari/604.1' }).env)).toBe('ios-install');
    expect(pushSupport(fakeEnv({ noPush: true }).env)).toBe('unsupported');
  });
});

describe('enableBrowserPush', () => {
  it('prompts for permission FIRST, then subscribes with the server key and saves the subscription', async () => {
    const f = fakeEnv();
    const api = fakeApi();
    const res = await enableBrowserPush(api, f.env);
    expect(res).toEqual({ ok: true, id: 'sub-1' });
    expect(f.notification.requestPermission).toHaveBeenCalledTimes(1);
    expect(f.order[0]).toBe('prompt'); // before any network or subscribe
    expect(api.order).toEqual(['config']);
    const arg = f.pushManager.subscribe.mock.calls[0][0];
    expect(arg.userVisibleOnly).toBe(true);
    expect(Array.from(arg.applicationServerKey)).toEqual(Array.from(KEY_BYTES));
    expect(api.subscribe).toHaveBeenCalledWith({
      endpoint: 'https://fcm.googleapis.com/fcm/send/new-device',
      keys: { p256dh: 'p256dh-placeholder', auth: 'auth-placeholder' },
      userAgent: f.env.userAgent,
    });
  });

  it('does not prompt again when permission is already granted', async () => {
    const f = fakeEnv({ permission: 'granted' });
    expect((await enableBrowserPush(fakeApi(), f.env)).ok).toBe(true);
    expect(f.notification.requestPermission).not.toHaveBeenCalled();
  });

  it('denied / dismissed prompts stop before any server call or subscribe', async () => {
    for (const [answer, reason] of [['denied', 'denied'], ['default', 'dismissed']] as const) {
      const f = fakeEnv({ promptAnswer: answer });
      const api = fakeApi();
      expect(await enableBrowserPush(api, f.env)).toEqual({ ok: false, reason });
      expect(api.getConfig).not.toHaveBeenCalled();
      expect(f.pushManager.subscribe).not.toHaveBeenCalled();
    }
  });

  it('reports the server being unable to sign (no key) without subscribing', async () => {
    const f = fakeEnv({ permission: 'granted' });
    expect(await enableBrowserPush(fakeApi({ available: false, publicKey: null }), f.env)).toEqual({ ok: false, reason: 'unavailable' });
    expect(f.pushManager.subscribe).not.toHaveBeenCalled();
  });

  it('a push-service failure (offline / air-gapped) is reported, nothing is saved', async () => {
    const f = fakeEnv({ permission: 'granted', subscribeFails: true });
    const api = fakeApi();
    expect(await enableBrowserPush(api, f.env)).toEqual({ ok: false, reason: 'push-service' });
    expect(api.subscribe).not.toHaveBeenCalled();
  });

  it('reuses a live subscription for the current key (re-saves it, no new subscribe)', async () => {
    const existing = fakeSubscription('https://updates.push.services.mozilla.com/wpush/v2/old', KEY_BYTES);
    const f = fakeEnv({ permission: 'granted', existing });
    const api = fakeApi();
    expect((await enableBrowserPush(api, f.env)).ok).toBe(true);
    expect(f.pushManager.subscribe).not.toHaveBeenCalled();
    expect(api.subscribe.mock.calls[0][0]).toMatchObject({ endpoint: existing.endpoint });
  });

  it('drops a subscription made for an OLD server key and subscribes afresh', async () => {
    const stale = fakeSubscription('https://fcm.googleapis.com/fcm/send/stale', new Uint8Array([4, ...new Array(64).fill(9)]));
    const f = fakeEnv({ permission: 'granted', existing: stale });
    expect((await enableBrowserPush(fakeApi(), f.env)).ok).toBe(true);
    expect(stale.unsubscribe).toHaveBeenCalledTimes(1);
    expect(f.pushManager.subscribe).toHaveBeenCalledTimes(1);
  });

  it('an unsupported or insecure browser is refused up front', async () => {
    expect(await enableBrowserPush(fakeApi(), fakeEnv({ secure: false }).env)).toEqual({ ok: false, reason: 'insecure' });
    expect(await enableBrowserPush(fakeApi(), fakeEnv({ noPush: true }).env)).toEqual({ ok: false, reason: 'unsupported' });
  });
});

describe('disable / state / sign-out', () => {
  it('disable unsubscribes locally and removes the server row by endpoint', async () => {
    const existing = fakeSubscription('https://fcm.googleapis.com/fcm/send/mine', KEY_BYTES);
    const f = fakeEnv({ permission: 'granted', existing });
    const api = fakeApi();
    await disableBrowserPush(api, f.env);
    expect(existing.unsubscribe).toHaveBeenCalledTimes(1);
    expect(api.unsubscribe).toHaveBeenCalledWith('https://fcm.googleapis.com/fcm/send/mine');
  });

  it('state: on only with permission granted and a subscription for the current key', async () => {
    const live = fakeSubscription('https://fcm.googleapis.com/fcm/send/x', KEY_BYTES);
    expect((await readBrowserPushState(SERVER_KEY, fakeEnv({ permission: 'granted', existing: live }).env)).subscription).toBe(live);
    expect((await readBrowserPushState(OTHER_KEY, fakeEnv({ permission: 'granted', existing: live }).env)).subscription).toBeNull();
    expect((await readBrowserPushState(SERVER_KEY, fakeEnv({ permission: 'denied', existing: live }).env))).toEqual({ permission: 'denied', subscription: null });
    expect((await readBrowserPushState(SERVER_KEY, fakeEnv({ noPush: true }).env)).permission).toBe('unsupported');
  });

  it('sign-out drops the local subscription without any server call', async () => {
    const existing = fakeSubscription('https://fcm.googleapis.com/fcm/send/mine', KEY_BYTES);
    const f = fakeEnv({ permission: 'granted', existing });
    await forgetBrowserPushLocally(f.env);
    expect(existing.unsubscribe).toHaveBeenCalledTimes(1);
    await expect(forgetBrowserPushLocally({ secure: false, serviceWorker: null, hasPushManager: false, notification: null, userAgent: '' })).resolves.toBeUndefined();
  });
});

describe('helpers', () => {
  it('urlBase64ToUint8Array decodes base64url without padding', () => {
    expect(Array.from(urlBase64ToUint8Array(SERVER_KEY))).toEqual(Array.from(KEY_BYTES));
    expect(Array.from(urlBase64ToUint8Array('-_8'))).toEqual([0xfb, 0xff]);
  });

  it('subscriptionMatchesKey compares the subscription key bytes', () => {
    const sub = fakeSubscription('https://x', KEY_BYTES) as unknown as PushSubscription;
    expect(subscriptionMatchesKey(sub, SERVER_KEY)).toBe(true);
    expect(subscriptionMatchesKey(sub, OTHER_KEY)).toBe(false);
    expect(subscriptionMatchesKey(fakeSubscription('https://x', null) as unknown as PushSubscription, OTHER_KEY)).toBe(true);
  });

  it('describeUserAgent labels the device list', () => {
    expect(describeUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36')).toBe('Chrome on macOS');
    expect(describeUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 Edg/131.0')).toBe('Edge on Windows');
    expect(describeUserAgent('Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0')).toBe('Firefox on Linux');
    expect(describeUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1')).toBe('Safari on iOS');
    expect(describeUserAgent(null)).toBe('Browser');
  });
});

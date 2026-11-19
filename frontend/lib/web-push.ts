/**
 * Browser notifications (AGT-1 Web Push) — the browser half.
 *
 * Turning notifications on for THIS browser: ask for notification permission
 * (from the click — browsers require a user gesture), fetch the server's VAPID
 * applicationServerKey, subscribe through the existing service worker
 * (public/sw.js, which shows the notification and opens the chat on click),
 * and hand the subscription to the server. Turning off unsubscribes locally
 * and removes the server row. Every browser API is reached through a
 * BrowserPushEnv so the flow is unit-testable without a real browser.
 */

import type { WebPushApi, WebPushSubscriptionBody } from './api/web-push';

export interface NotificationApi {
  permission: NotificationPermission;
  requestPermission(): Promise<NotificationPermission>;
}

export interface BrowserPushEnv {
  /** window.isSecureContext — push and service workers need HTTPS or localhost. */
  secure: boolean;
  serviceWorker: ServiceWorkerContainer | null;
  hasPushManager: boolean;
  notification: NotificationApi | null;
  userAgent: string;
}

export function readBrowserPushEnv(): BrowserPushEnv {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return { secure: false, serviceWorker: null, hasPushManager: false, notification: null, userAgent: '' };
  }
  return {
    secure: window.isSecureContext === true,
    serviceWorker: 'serviceWorker' in navigator ? navigator.serviceWorker : null,
    hasPushManager: 'PushManager' in window,
    notification: 'Notification' in window ? (window.Notification as unknown as NotificationApi) : null,
    userAgent: navigator.userAgent || '',
  };
}

export type PushSupport = 'supported' | 'insecure' | 'ios-install' | 'unsupported';

/** Can this browser do Web Push here? iOS/iPadOS only offers it to Home Screen apps. */
export function pushSupport(env: BrowserPushEnv): PushSupport {
  if (env.serviceWorker && env.hasPushManager && env.notification) return env.secure ? 'supported' : 'insecure';
  if (!env.secure) return 'insecure';
  if (/iPad|iPhone|iPod/.test(env.userAgent)) return 'ios-install';
  return 'unsupported';
}

/** base64url (the VAPID public key) → bytes for PushManager.subscribe. */
export function urlBase64ToUint8Array(s: string): Uint8Array<ArrayBuffer> {
  const b64 = (s + '='.repeat((4 - (s.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

/** Was this subscription made for the server's CURRENT key? (A stale one can never be delivered to.) */
export function subscriptionMatchesKey(sub: PushSubscription, publicKey: string): boolean {
  const k = sub.options?.applicationServerKey;
  if (!k) return true; // not exposed by this browser — assume it matches
  const a = new Uint8Array(k);
  const b = urlBase64ToUint8Array(publicKey);
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/** The JSON the server stores — endpoint + keys only (+ a UA string for the device list). */
export function subscriptionBody(sub: PushSubscription, userAgent: string): WebPushSubscriptionBody | null {
  const j = sub.toJSON();
  if (!j.endpoint || !j.keys?.p256dh || !j.keys?.auth) return null;
  return { endpoint: j.endpoint, keys: { p256dh: j.keys.p256dh, auth: j.keys.auth }, ...(userAgent ? { userAgent: userAgent.slice(0, 300) } : {}) };
}

const WORKER_READY_TIMEOUT_MS = 10_000;

/** The page's service-worker registration with an ACTIVE worker (registers /sw.js if the page has none yet). */
async function activeRegistration(env: BrowserPushEnv): Promise<ServiceWorkerRegistration | null> {
  const sw = env.serviceWorker;
  if (!sw) return null;
  let reg = await sw.getRegistration().catch(() => undefined);
  if (!reg) reg = await sw.register('/sw.js').catch(() => undefined);
  if (!reg) return null;
  if (reg.active) return reg;
  return Promise.race([
    sw.ready.then((r) => r).catch(() => null),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), WORKER_READY_TIMEOUT_MS)),
  ]);
}

/** The existing registration's subscription, without registering anything. */
async function existingSubscription(env: BrowserPushEnv): Promise<PushSubscription | null> {
  if (!env.serviceWorker) return null;
  const reg = await env.serviceWorker.getRegistration().catch(() => undefined);
  if (!reg) return null;
  return reg.pushManager.getSubscription().catch(() => null);
}

export type EnableFailure = Exclude<PushSupport, 'supported'> | 'denied' | 'dismissed' | 'unavailable' | 'no-worker' | 'push-service' | 'server';
export type EnableResult = { ok: true; id: string } | { ok: false; reason: EnableFailure };

/** Turn notifications on for this browser. Call it straight from the click. */
export async function enableBrowserPush(
  api: Pick<WebPushApi, 'getConfig' | 'subscribe'>,
  env: BrowserPushEnv = readBrowserPushEnv(),
): Promise<EnableResult> {
  const support = pushSupport(env);
  if (support !== 'supported') return { ok: false, reason: support };
  // Permission FIRST, before any other await: Safari only honours the prompt
  // inside the click's user activation.
  let permission = env.notification!.permission;
  if (permission === 'default') permission = await env.notification!.requestPermission();
  if (permission === 'denied') return { ok: false, reason: 'denied' };
  if (permission !== 'granted') return { ok: false, reason: 'dismissed' };

  let publicKey: string | null = null;
  try {
    const cfg = await api.getConfig();
    publicKey = cfg.available ? cfg.publicKey : null;
  } catch {
    return { ok: false, reason: 'server' };
  }
  if (!publicKey) return { ok: false, reason: 'unavailable' };

  const reg = await activeRegistration(env);
  if (!reg) return { ok: false, reason: 'no-worker' };
  let sub = await reg.pushManager.getSubscription().catch(() => null);
  if (sub && !subscriptionMatchesKey(sub, publicKey)) {
    await sub.unsubscribe().catch(() => false);
    sub = null;
  }
  if (!sub) {
    try {
      sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(publicKey) });
    } catch {
      // The browser could not reach its vendor's push service (offline,
      // air-gapped network, or push disabled by policy).
      return { ok: false, reason: 'push-service' };
    }
  }
  const body = subscriptionBody(sub, env.userAgent);
  if (!body) return { ok: false, reason: 'push-service' };
  try {
    const saved = await api.subscribe(body);
    return { ok: true, id: saved.id };
  } catch {
    return { ok: false, reason: 'server' };
  }
}

/** Turn notifications off for this browser: unsubscribe here, drop the server row. */
export async function disableBrowserPush(
  api: Pick<WebPushApi, 'unsubscribe'>,
  env: BrowserPushEnv = readBrowserPushEnv(),
): Promise<void> {
  const sub = await existingSubscription(env);
  if (!sub) return;
  const endpoint = sub.endpoint;
  await sub.unsubscribe().catch(() => false);
  // Best-effort: a dead endpoint is also pruned by the server's next send (404/410).
  await api.unsubscribe(endpoint).catch(() => {});
}

export interface BrowserPushState {
  permission: NotificationPermission | 'unsupported';
  /** This browser's live subscription for the server's current key, if any. */
  subscription: PushSubscription | null;
}

/** What the settings toggle shows for this browser (registers nothing, prompts nothing). */
export async function readBrowserPushState(publicKey: string | null, env: BrowserPushEnv = readBrowserPushEnv()): Promise<BrowserPushState> {
  if (pushSupport(env) !== 'supported') return { permission: 'unsupported', subscription: null };
  const permission = env.notification!.permission;
  let subscription = await existingSubscription(env);
  if (subscription && publicKey && !subscriptionMatchesKey(subscription, publicKey)) subscription = null;
  return { permission, subscription: permission === 'granted' ? subscription : null };
}

/**
 * Sign-out: drop this browser's push subscription locally (no server call —
 * the token is going away; the server prunes the dead endpoint on its next
 * send with a 404/410). The next person on this browser starts with
 * notifications off.
 */
export async function forgetBrowserPushLocally(env: BrowserPushEnv = readBrowserPushEnv()): Promise<void> {
  try {
    const sub = await existingSubscription(env);
    if (sub) await sub.unsubscribe();
  } catch { /* best-effort */ }
}

/** "Chrome on macOS" — a short label for the settings device list. */
export function describeUserAgent(ua: string | null | undefined): string {
  const s = ua || '';
  const browser = /Edg\//.test(s) ? 'Edge'
    : /OPR\/|Opera/.test(s) ? 'Opera'
    : /SamsungBrowser/.test(s) ? 'Samsung Internet'
    : /Firefox\/|FxiOS/.test(s) ? 'Firefox'
    : /Chrome\/|CriOS/.test(s) ? 'Chrome'
    : /Safari\//.test(s) ? 'Safari'
    : 'Browser';
  const os = /Android/.test(s) ? 'Android'
    : /iPhone|iPad|iPod/.test(s) ? 'iOS'
    : /CrOS/.test(s) ? 'ChromeOS'
    : /Windows/.test(s) ? 'Windows'
    : /Mac OS X|Macintosh/.test(s) ? 'macOS'
    : /Linux/.test(s) ? 'Linux'
    : '';
  return os ? `${browser} on ${os}` : browser;
}

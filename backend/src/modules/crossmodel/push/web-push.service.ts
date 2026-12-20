/**
 * Browser Web Push (AGT-1 — W3C Push API + VAPID).
 *
 * A signed-in user who opts in (Account → Profile → Browser notifications) gets
 * a browser notification when:
 *   1. Digby asks them a question — a live ask_user card (coding/agent.ts
 *      askUser) or a "Needs owner" inbox card that is delivered to them now
 *      (platform/owner-questions.ts notifyOwnerOfNewFlag, the same seam as the
 *      Telegram DM, so supervisor triage and the 12 h digest rules apply);
 *   2. an approval waits for them — an ask-mode tool approval (coding/agent.ts
 *      requestApproval) or a staged consequential action
 *      (platform/pending-confirmations.ts registerPendingConfirmation);
 *   3. a run they started finishes in the background — the same signal and
 *      the same condition as the mobile run-finished push (chat-agent.service.ts,
 *      gated by chat-agent/run-finished-push.ts shouldPushRunFinished).
 *
 * Every trigger calls push/web-push-notify.ts notifyWebPushLazy (one entry
 * point, pinned by web-push-triggers.agt1.test.ts).
 *
 * PRIVACY: a push payload transits a third-party relay (the browser vendor's
 * push service), so it carries a fixed title, a fixed generic body and a link
 * to the chat by id — NEVER message text, a question, a tool name or tool
 * output. buildWebPushPayload builds it from the event KIND alone; callers
 * cannot pass free text.
 *
 * ZERO CONFIG: the VAPID key pair is generated on first use and stored in
 * web_push_vapid_keys with the private key encrypted by the same
 * encryptValue (AES-256-GCM, JWT_SECRET-derived key) used for stored provider
 * credentials. No env var is required; the VAPID `sub` claim is the
 * instance's FRONTEND_URL when that is a public https origin.
 *
 * NEVER BLOCKS A TURN: notifyWebPush never throws. An instance that cannot
 * reach the push services (air-gapped) logs ONE warning per process and
 * carries on. Child (Digby Kids) accounts never get push — the routes reject
 * them and the send path re-checks the account.
 */

import { isSovereignProfile } from '../../../config/model-profile';
import {
  AUTH_SECRET_BYTES,
  encryptPushPayload,
  fromB64Url,
  generateVapidKeys,
  isP256PublicKey,
  pushTopic,
  vapidAuthorizationHeader,
  vapidKeysMatch,
  type VapidKeyPair,
} from './web-push-crypto';

// ── Payload (kind-driven — no caller-supplied text) ─────────────────────────

export type WebPushKind = 'question' | 'approval' | 'run_finished' | 'chat_invite' | 'test';

export interface WebPushEvent {
  kind: WebPushKind;
  /** The chat the notification opens. Must be an opaque id; anything else is dropped. */
  chatId?: string | null;
  /** run_finished only: a turn continuation ("task") rather than a queued turn ("run"). */
  continuation?: boolean;
}

/** The exact JSON the service worker receives (frontend/public/sw.js digbyNotificationFromPayload). */
export interface WebPushPayload {
  v: 1;
  kind: WebPushKind;
  title: string;
  body: string;
  /** Same-origin path the notification click opens. */
  url: string;
  /** Notification tag — a newer card for the same chat+kind replaces the older one. */
  tag: string;
  chatId?: string;
  ts: number;
}

const COPY: Record<WebPushKind, { title: string; body: string }> = {
  question: { title: 'Digby has a question', body: 'Open the chat to answer.' },
  approval: { title: 'Approval needed', body: 'Digby is waiting for your go-ahead.' },
  run_finished: { title: 'Digby finished', body: 'Your run finished — tap to open.' },
  // CHAT-14: someone invited this user into a shared conversation (opens the app; the invite waits in "Shared with you").
  chat_invite: { title: 'New shared chat', body: 'You were invited to a conversation — tap to open.' },
  test: { title: 'Digby', body: 'Browser notifications are on.' },
};

/** Per-kind delivery hints (RFC 8030 TTL seconds + Urgency). */
const DELIVERY: Record<WebPushKind, { ttl: number; urgency: 'high' | 'normal' }> = {
  question: { ttl: 24 * 3600, urgency: 'high' },
  approval: { ttl: 24 * 3600, urgency: 'high' },
  run_finished: { ttl: 6 * 3600, urgency: 'normal' },
  chat_invite: { ttl: 24 * 3600, urgency: 'normal' },
  test: { ttl: 300, urgency: 'high' },
};

const CHAT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * The privacy-safe payload: fixed copy per kind + a chat link. Exported for
 * the test that pins "never message content".
 */
export function buildWebPushPayload(event: WebPushEvent, nowMs: number = Date.now()): WebPushPayload {
  const kind: WebPushKind = (Object.keys(COPY) as WebPushKind[]).includes(event?.kind) ? event.kind : 'test';
  // An opaque id only; anon-/chatless- sentinels are not openable chats.
  const chatId = typeof event?.chatId === 'string' && CHAT_ID_RE.test(event.chatId) && !/^(anon|chatless)-/.test(event.chatId)
    ? event.chatId
    : undefined;
  const body = kind === 'run_finished' && event.continuation ? 'Your task finished — tap to open.' : COPY[kind].body;
  return {
    v: 1,
    kind,
    title: COPY[kind].title,
    body,
    url: chatId ? `/?chatId=${encodeURIComponent(chatId)}` : '/',
    tag: `digby-${kind}-${chatId ?? 'none'}`,
    ...(chatId ? { chatId } : {}),
    ts: nowMs,
  };
}

// ── Lazy deps ───────────────────────────────────────────────────────────────
// Importing this module has NO side effects: prisma, the logger and the
// credential cipher load on first use (config/database and utils/logger pull
// config/env, which exits the process when env is missing — the hot paths
// that reach notifyWebPush keep a clean import-time graph, the same reason
// pending-confirmations.ts loads prisma lazily).

type Prisma = typeof import('../../../config/database').default;
let _db: Prisma | null = null;
async function db(): Promise<Prisma> {
  if (!_db) _db = (await import('../../../config/database')).default;
  return _db;
}

async function log(level: 'warn' | 'info' | 'debug', message: string): Promise<void> {
  try {
    const logger = (await import('../../../utils/logger')).default;
    logger[level](message);
  } catch { /* logging is best-effort */ }
}

// ── Log-once (air-gap: one line per failure class per process) ──────────────

const loggedOnce = new Set<string>();
function logOnce(key: string, level: 'warn' | 'info', message: string): void {
  const first = !loggedOnce.has(key);
  loggedOnce.add(key);
  void log(first ? level : 'debug', message);
}

// ── VAPID key custody ───────────────────────────────────────────────────────

const VAPID_ROW_ID = 'default';
let vapidKeysPromise: Promise<VapidKeyPair> | null = null;

async function loadOrCreateVapidKeys(): Promise<VapidKeyPair> {
  const prisma = await db();
  const { encryptValue, decryptValue } = await import('../../digby/coding/credentials.service');
  let row = await prisma.webPushVapidKey.findUnique({ where: { id: VAPID_ROW_ID } });
  if (!row) {
    const fresh = generateVapidKeys();
    try {
      row = await prisma.webPushVapidKey.create({
        data: { id: VAPID_ROW_ID, publicKey: fresh.publicKey, privateKeyEnc: encryptValue(fresh.privateKey) },
      });
      void log('info', 'web-push: generated this instance\'s VAPID key pair (private key stored encrypted)');
    } catch (err) {
      // A peer process (web / worker / the other colour) created it first:
      // everyone uses the winner — subscriptions are bound to ONE public key.
      row = await prisma.webPushVapidKey.findUnique({ where: { id: VAPID_ROW_ID } });
      if (!row) throw err;
    }
  }
  // decryptValue throws when JWT_SECRET changed since the key was stored. The
  // key is NOT regenerated automatically: every subscription is bound to the
  // stored public key, and a misconfigured process must not wipe them.
  const keys: VapidKeyPair = { publicKey: row.publicKey, privateKey: decryptValue(row.privateKeyEnc) };
  if (!vapidKeysMatch(keys)) throw new Error('stored VAPID private key does not match its public key');
  return keys;
}

/** The instance VAPID key pair — generated once, cached per process. Throws when unusable. */
export async function getVapidKeys(): Promise<VapidKeyPair> {
  if (!vapidKeysPromise) {
    vapidKeysPromise = loadOrCreateVapidKeys().catch((err) => {
      vapidKeysPromise = null; // retry on the next call (DB blip), never cache a failure
      throw err;
    });
  }
  return vapidKeysPromise;
}

/** RFC 8292 `sub`: the instance's public https origin, else the project's. */
export function vapidSubject(env: NodeJS.ProcessEnv = process.env): string {
  const raw = String(env.FRONTEND_URL || '').split(',')[0].trim();
  try {
    const u = new URL(raw);
    const host = u.hostname.toLowerCase();
    const local = host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || /^(127\.|10\.|192\.168\.|0\.0\.0\.0$|\[?::1\]?$)/.test(host);
    if (u.protocol === 'https:' && !local) return u.origin;
  } catch { /* unset / malformed → default */ }
  return 'https://digby.ai';
}

/** What the settings page needs: the applicationServerKey, or why push is unavailable. */
export async function getWebPushConfig(): Promise<{ available: boolean; publicKey: string | null; sovereign: boolean }> {
  const sovereign = isSovereignProfile();
  try {
    const keys = await getVapidKeys();
    return { available: true, publicKey: keys.publicKey, sovereign };
  } catch (err: any) {
    logOnce('vapid', 'warn', `web-push: VAPID keys unavailable — browser notifications are off on this instance (${err?.message ?? err})`);
    return { available: false, publicKey: null, sovereign };
  }
}

// ── Subscriptions (always scoped to the calling user) ───────────────────────

/** Oldest subscriptions beyond this are dropped when a user adds another browser. */
export const WEB_PUSH_MAX_SUBSCRIPTIONS_PER_USER = 20;
const MAX_ENDPOINT_LENGTH = 2048;

/**
 * Known browser push services. The server POSTs to the subscription endpoint,
 * so an arbitrary user-supplied URL would be a blind-POST SSRF primitive —
 * only real push-service hosts are accepted.
 *   Chrome / Edge-on-Android / Opera / Samsung / Brave → fcm.googleapis.com
 *   Firefox → updates.push.services.mozilla.com
 *   Safari (macOS / iOS home-screen apps) → web.push.apple.com
 *   Edge on Windows → *.notify.windows.com
 */
const PUSH_SERVICE_HOSTS: readonly RegExp[] = [
  /^fcm\.googleapis\.com$/,
  /^android\.googleapis\.com$/,
  /^updates\.push\.services\.mozilla\.com$/,
  /^push\.services\.mozilla\.com$/,
  /^web\.push\.apple\.com$/,
  /^[a-z0-9-]+\.notify\.windows\.com$/,
];

export function isAllowedPushEndpoint(endpoint: string): boolean {
  if (typeof endpoint !== 'string' || !endpoint || endpoint.length > MAX_ENDPOINT_LENGTH) return false;
  try {
    const u = new URL(endpoint);
    if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) return false;
    return PUSH_SERVICE_HOSTS.some((re) => re.test(u.hostname.toLowerCase()));
  } catch {
    return false;
  }
}

export interface WebPushSubscriptionInput {
  endpoint: string;
  p256dh: string;
  auth: string;
  userAgent?: string | null;
}

/** Shape-check a browser subscription (PushSubscription.toJSON()). */
export function validateSubscriptionInput(input: WebPushSubscriptionInput): { ok: true } | { ok: false; error: string } {
  if (!isAllowedPushEndpoint(input?.endpoint)) return { ok: false, error: 'endpoint must be an https URL on a known browser push service' };
  let p256dh: Buffer;
  let auth: Buffer;
  try {
    p256dh = fromB64Url(input.p256dh);
    auth = fromB64Url(input.auth);
  } catch {
    return { ok: false, error: 'keys must be base64url' };
  }
  if (!isP256PublicKey(p256dh)) return { ok: false, error: 'keys.p256dh must be an uncompressed P-256 public key' };
  if (auth.length !== AUTH_SECRET_BYTES) return { ok: false, error: 'keys.auth must be 16 bytes' };
  return { ok: true };
}

/**
 * Save (or refresh) the caller's subscription for this browser. The endpoint
 * is globally unique: re-subscribing the same browser under another account
 * moves the row to that account, so a shared browser never notifies two people.
 */
export async function saveWebPushSubscription(userId: string, input: WebPushSubscriptionInput): Promise<{ id: string }> {
  const check = validateSubscriptionInput(input);
  if (!check.ok) throw Object.assign(new Error(check.error), { statusCode: 400 });
  const userAgent = typeof input.userAgent === 'string' && input.userAgent.trim() ? input.userAgent.trim().slice(0, 300) : null;
  const prisma = await db();
  const row = await prisma.webPushSubscription.upsert({
    where: { endpoint: input.endpoint },
    create: { userId, endpoint: input.endpoint, p256dh: input.p256dh, auth: input.auth, userAgent },
    update: { userId, p256dh: input.p256dh, auth: input.auth, userAgent },
    select: { id: true },
  });
  // Cap per user: the oldest browsers beyond the cap are dropped.
  const extra = await prisma.webPushSubscription.findMany({
    where: { userId },
    orderBy: { createdAt: 'desc' },
    skip: WEB_PUSH_MAX_SUBSCRIPTIONS_PER_USER,
    select: { id: true },
  });
  if (extra.length) await prisma.webPushSubscription.deleteMany({ where: { userId, id: { in: extra.map((r) => r.id) } } });
  return { id: row.id };
}

/** Remove the caller's subscription for one browser (by its endpoint). Another user's row is never touched. */
export async function removeWebPushSubscriptionByEndpoint(userId: string, endpoint: string): Promise<boolean> {
  const { count } = await (await db()).webPushSubscription.deleteMany({ where: { userId, endpoint: String(endpoint || '') } });
  return count > 0;
}

/** Remove one of the caller's subscriptions by id (the settings device list). */
export async function removeWebPushSubscriptionById(userId: string, id: string): Promise<boolean> {
  const { count } = await (await db()).webPushSubscription.deleteMany({ where: { userId, id: String(id || '') } });
  return count > 0;
}

export interface WebPushDevice {
  id: string;
  userAgent: string | null;
  createdAt: Date;
  lastSuccessAt: Date | null;
}

/** The caller's subscribed browsers — never the endpoint or keys. */
export async function listWebPushSubscriptions(userId: string): Promise<WebPushDevice[]> {
  return (await db()).webPushSubscription.findMany({
    where: { userId },
    orderBy: { createdAt: 'desc' },
    select: { id: true, userAgent: true, createdAt: true, lastSuccessAt: true },
  });
}

// ── Send ────────────────────────────────────────────────────────────────────

const SEND_TIMEOUT_MS = 10_000;

type SendOutcome = 'ok' | 'gone' | 'failed';

async function sendOne(
  sub: { id: string; endpoint: string; p256dh: string; auth: string },
  payload: WebPushPayload,
  keys: VapidKeyPair,
): Promise<SendOutcome> {
  try {
    const body = encryptPushPayload({
      plaintext: Buffer.from(JSON.stringify(payload), 'utf8'),
      uaPublicKey: fromB64Url(sub.p256dh),
      authSecret: fromB64Url(sub.auth),
    });
    const delivery = DELIVERY[payload.kind];
    const res = await fetch(sub.endpoint, {
      method: 'POST',
      headers: {
        TTL: String(delivery.ttl),
        Urgency: delivery.urgency,
        Topic: pushTopic(payload.kind, payload.chatId),
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        Authorization: vapidAuthorizationHeader({ endpoint: sub.endpoint, subject: vapidSubject(), keys }),
      },
      body,
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    if (res.status >= 200 && res.status < 300) return 'ok';
    // RFC 8030 §7.3: 404/410 — the subscription is gone for good.
    if (res.status === 404 || res.status === 410) return 'gone';
    // Status only — never the endpoint (a capability URL) or the body.
    logOnce(`status:${res.status}`, 'warn', `web-push: a push service answered ${res.status} — notification not delivered`);
    return 'failed';
  } catch (err: any) {
    logOnce('network', 'warn', `web-push: could not reach a browser push service (${err?.name ?? 'error'}) — browser notifications need outbound HTTPS to the vendor's push service (not available on an air-gapped network)`);
    return 'failed';
  }
}

export interface WebPushResult {
  sent: number;
  pruned: number;
  failed: number;
}

const NOTHING: WebPushResult = { sent: 0, pruned: 0, failed: 0 };

/**
 * Notify every browser the user opted in on. NEVER throws (callers run it
 * fire-and-forget off the turn). No subscriptions → no DB read beyond one
 * findMany, no key load, no network. Child accounts are skipped.
 */
export async function notifyWebPush(userId: string, event: WebPushEvent): Promise<WebPushResult> {
  try {
    if (!userId || typeof userId !== 'string') return NOTHING;
    const prisma = await db();
    // A client without the table (a pre-migration stand-in, a narrow test
    // double of prisma) has nothing to send to — quietly, no log.
    if (typeof (prisma as any)?.webPushSubscription?.findMany !== 'function') return NOTHING;
    const subs = await prisma.webPushSubscription.findMany({
      where: { userId },
      select: { id: true, endpoint: true, p256dh: true, auth: true },
    });
    if (!Array.isArray(subs) || !subs.length) return NOTHING;
    // Digby Kids: a child account never receives push (same rule as mobile
    // push and the Telegram DM) — re-checked here in case an account changed.
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { isChild: true } });
    if (!user || user.isChild) return NOTHING;
    const keys = await getVapidKeys();
    const payload = buildWebPushPayload(event);
    const outcomes = await Promise.all(subs.map((s) => sendOne(s, payload, keys)));
    const okIds = subs.filter((_, i) => outcomes[i] === 'ok').map((s) => s.id);
    const goneIds = subs.filter((_, i) => outcomes[i] === 'gone').map((s) => s.id);
    if (goneIds.length) await prisma.webPushSubscription.deleteMany({ where: { id: { in: goneIds } } }).catch(() => {});
    if (okIds.length) await prisma.webPushSubscription.updateMany({ where: { id: { in: okIds } }, data: { lastSuccessAt: new Date() } }).catch(() => {});
    return { sent: okIds.length, pruned: goneIds.length, failed: outcomes.filter((o) => o === 'failed').length };
  } catch (err: any) {
    logOnce('notify', 'warn', `web-push: notification skipped (${err?.message ?? err?.name ?? 'error'})`);
    return NOTHING;
  }
}

/** Test hook: forget the cached key pair and the log-once memory. */
export function resetWebPushStateForTests(): void {
  vapidKeysPromise = null;
  loggedOnce.clear();
}

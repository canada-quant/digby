/**
 * Real-Time Push Event Triggers (Phase 4B / G17) — Gmail Pub/Sub, Google
 * Calendar watch channels, and Microsoft Graph mail/calendar subscriptions.
 *
 * Modeled directly on `google/drive-watch.service.ts`, persisted with zero
 * Prisma migrations in `context-store.ts` under:
 *   namespace `['event-watch', provider, channelId]`, key `'channel'`
 * plus a lightweight lookup index under `['event-watch', 'index']`.
 *
 * Security & Wake-Economy invariants:
 *  - Fail-closed verification on every webhook POST (`401` on missing/unknown
 *    channel, mismatched resourceId, or bad token/`clientState`).
 *  - Channel secrets / Microsoft Graph `clientState` are stored ONLY as
 *    SHA-256 hashes and verified via `crypto.timingSafeEqual` — never stored
 *    in plaintext, never logged, never returned in list/status views.
 *  - Microsoft Graph `validationToken` handshake answers `200 text/plain` with
 *    the exact token body (bounded & control-char checked).
 *  - Per-channel deduplication (messageNumber / Pub/Sub messageId + monotonic
 *    historyId / Graph resource+changeType key) + bounded per-channel debounce
 *    (`debounceMs`, default 30 s, clamped 5 s–300 s) so burst notifications
 *    trigger at most ONE proactive wake per debounce window (zero idle LLM
 *    burn and zero storm wakes).
 *  - Same-owner chat gate on registration (`targetChatId` must belong to the
 *    registering user, matching `drive-watch.service.ts` and `hooks.service.ts`).
 *  - Import-light leaf: database / context-store / token managers / hooks are
 *    lazy-imported inside default adapters so unit tests and `route-posture`
 *    stay 100% keyless.
 */

import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import { EXTERNAL_API_PREFIX } from '../../../api-prefixes';
import { AppError } from '../../../middleware/app-error';
import { publicBaseUrl } from '../../digby/platform/instance-identity';

// ── Constants ────────────────────────────────────────────────────────────────

export const EVENT_WATCH_PROVIDERS = ['gmail', 'google_calendar', 'microsoft_graph'] as const;
export type EventWatchProvider = (typeof EVENT_WATCH_PROVIDERS)[number];

/** Matches `/webhooks/google/push` and `/webhooks/microsoft/push` (case-insensitive, optional trailing slash). */
export const EVENT_WATCH_WEBHOOK_PATH_RE = /^\/webhooks\/(?:google|microsoft)\/push\/?$/i;

const GMAIL_API = 'https://gmail.googleapis.com/gmail/v1';
const CALENDAR_API = 'https://www.googleapis.com/calendar/v3';
const GRAPH_API = 'https://graph.microsoft.com/v1.0';

export const DEFAULT_DEBOUNCE_MS = 30_000;
export const MIN_DEBOUNCE_MS = 5_000;
export const MAX_DEBOUNCE_MS = 300_000;
export const MAX_RECENT_EVENT_KEYS = 200;
export const MAX_GRAPH_BATCH_ITEMS = 100;
export const MAX_VALIDATION_TOKEN_LEN = 1024;
/** Microsoft Graph caps mail & calendar subscriptions at 4,230 minutes (~2.93 days). */
export const GRAPH_MAX_SUBSCRIPTION_MINUTES = 4_230;
export const GRAPH_DEFAULT_SUBSCRIPTION_MINUTES = 4_200;
export const GOOGLE_RENEWAL_WINDOW_MS = 24 * 60 * 60 * 1000; // 24 h
export const GRAPH_RENEWAL_WINDOW_MS = 12 * 60 * 60 * 1000;  // 12 h
/** Durable worker cron registration (worker.ts): renew expiring push watch channels every 15 min. */
export const EVENT_WATCH_RENEW_JOB_ID = 'event-watch-renew';
export const EVENT_WATCH_RENEW_INTERVAL_SEC = 900;
export const EVENT_WATCH_RENEW_CONCURRENCY = 4;
const HTTP_TIMEOUT_MS = 15_000;

const EVENT_WATCH_CHANNEL_KEY = 'channel';
const EVENT_WATCH_INDEX_NS = ['event-watch', 'index'];
const PUBSUB_TOPIC_RE = /^projects\/[A-Za-z0-9._-]+\/topics\/[A-Za-z0-9._~%+-]+$/;

export function eventWatchNamespace(provider: EventWatchProvider, channelId: string): string[] {
  return ['event-watch', provider, channelId];
}

function indexKey(provider: EventWatchProvider, channelId: string): string {
  return `${provider}:${channelId}`;
}

// ── Types ────────────────────────────────────────────────────────────────────

export interface StoredEventWatch {
  provider: EventWatchProvider;
  channelId: string;
  userId: string;
  targetChatId: string;
  /** Optional user-facing friendly trigger name (does not affect Google account label routing). */
  name?: string | null;
  label: string | null;
  resource: string;
  /** Google Calendar resourceId, Gmail initial historyId, or Microsoft Graph subscriptionId. */
  externalId: string | null;
  /** Gmail Pub/Sub topicName, Calendar webhook URL, or Graph notificationUrl. */
  deliveryTarget: string;
  /** SHA-256 hex digest of the per-channel verification secret / Graph clientState. */
  secretHash: string;
  accountEmail: string | null;
  labelIds?: string[];
  changeType?: string;
  /** Monotonic cursor (e.g., Gmail historyId). */
  cursor: string | null;
  promptTemplate: string;
  debounceMs: number;
  expiresAt: string | null;
  lastFiredAtMs: number | null;
  recentEventKeys: string[];
  suppressedCount: number;
  /** Durable trailing-edge summary persisted while events are suppressed inside a debounce window. */
  pendingTrailingSummary?: string | null;
  pendingTrailingMeta?: Record<string, unknown> | null;
  /** ISO timestamp of the latest debounced write (immune to channel renewal touching `updatedAt`). */
  pendingTrailingUpdatedAt?: string | null;
  createdAt: string;
  updatedAt: string;
  lastRenewedAt: string | null;
  renewalError: string | null;
}

export interface EventWatchIndexEntry {
  provider: EventWatchProvider;
  channelId: string;
  userId: string;
  targetChatId: string;
  accountEmail: string | null;
  expiresAt: string | null;
}

/** Public / API view — NEVER exposes `secretHash`. */
export interface EventWatchView {
  provider: EventWatchProvider;
  channelId: string;
  targetChatId: string;
  name: string | null;
  label: string | null;
  resource: string;
  externalId: string | null;
  accountEmail: string | null;
  debounceMs: number;
  expiresAt: string | null;
  lastFiredAt: string | null;
  suppressedCount: number;
  createdAt: string;
  updatedAt: string;
  lastRenewedAt: string | null;
  renewalError: string | null;
}

export interface RegisterEventWatchInput {
  provider: EventWatchProvider;
  userId: string;
  targetChatId: string;
  /** Optional user-facing friendly name for this trigger. */
  name?: string | null;
  /** Google account label (optional, multi-account routing). */
  label?: string | null;
  /** Gmail: Pub/Sub topic (`projects/<p>/topics/<t>`). */
  topicName?: string;
  /** Gmail: optional labelIds filter (defaults to `['INBOX']`). */
  labelIds?: string[];
  /** Gmail: optional watched account email address (for Pub/Sub message matching). */
  accountEmail?: string | null;
  /** Google Calendar: calendarId (defaults to `'primary'`). */
  calendarId?: string;
  /** Google Calendar: channel TTL in seconds (defaults to 6 days). */
  ttlSeconds?: number;
  /** Microsoft Graph: `'mail' | 'calendar'` or explicit allowlisted Graph resource path. */
  resource?: string;
  /** Microsoft Graph: changeType (defaults to `'created,updated'`). */
  changeType?: string;
  /** Microsoft Graph: subscription duration in minutes (clamped to <= 4230). */
  expirationMinutes?: number;
  /** Optional custom verification token (defaults to freshly minted 192-bit random secret). */
  verificationToken?: string;
  /** Optional wake prompt template (`{{provider}}`, `{{summary}}`, `{{resource}}`). */
  promptTemplate?: string;
  /** Per-channel wake debounce window in ms (default 30_000, clamped 5_000..300_000). */
  debounceMs?: number;
}

export interface RegisterEventWatchResult {
  watch: EventWatchView;
  /** Returned ONCE at registration time for operator/Pub/Sub configuration; never stored raw. */
  verificationToken: string;
}

export interface EventWatchFetchResponse {
  ok: boolean;
  status: number;
  text(): Promise<string>;
}

export type EventWatchFetch = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<EventWatchFetchResponse>;

export interface EventWatchStore {
  get(provider: EventWatchProvider, channelId: string): Promise<StoredEventWatch | null>;
  put(watch: StoredEventWatch): Promise<void>;
  delete(provider: EventWatchProvider, channelId: string): Promise<void>;
  listIndex(): Promise<EventWatchIndexEntry[]>;
}

export interface EventWatchWakeInput {
  targetChatId: string;
  prompt: string;
  meta?: Record<string, unknown>;
}

export interface EventWatchAtomicGate {
  /** Atomically claim an event key for a channel (returns false if already claimed). */
  claimEventKey(channelKey: string, eventKey: string, ttlMs: number): Promise<boolean>;
  /**
   * Read-only existence probe for an event key without creating a claim.
   * Used by trailing-debounce recovery to verify a batch was already marked
   * delivered AFTER `enqueueWake` succeeded, avoiding pre-enqueue stale claims
   * that could discard undelivered wakes on crash or lost release.
   */
  hasEventKey?(channelKey: string, eventKey: string): Promise<boolean>;
  /** Release a previously claimed event key when downstream wake enqueue fails. */
  releaseEventKey(channelKey: string, eventKey: string): Promise<void>;
  /** Atomically claim the debounce slot for a channel (returns false if already in debounce window). */
  claimDebounce(channelKey: string, ttlMs: number): Promise<boolean>;
  /** Release a previously claimed debounce slot when downstream wake enqueue fails. */
  releaseDebounce(channelKey: string): Promise<void>;
}

export interface EventWatchDeps {
  store?: EventWatchStore;
  fetchFn?: EventWatchFetch;
  nowMs?: () => number;
  env?: NodeJS.ProcessEnv;
  getGoogleToken?: (userId: string, label?: string) => Promise<string | null>;
  getMicrosoftToken?: (userId: string) => Promise<string | null>;
  verifyChatOwner?: (userId: string, chatId: string) => Promise<boolean>;
  enqueueWake?: (input: EventWatchWakeInput) => Promise<{ ok: boolean; hookEventId?: string; error?: string }>;
  /** Optional cross-process atomic gate (defaults to Redis NX in production when using the default store). */
  atomicGate?: EventWatchAtomicGate | null;
  /** Optional timer scheduler override for deterministic trailing-edge debounce tests. */
  scheduleTrailingWake?: (delayMs: number, fn: () => void) => ReturnType<typeof setTimeout>;
}

export interface PushWebhookOutcome {
  status: number;
  contentType?: string;
  body?: unknown;
  woken: boolean;
  deduped?: boolean;
  debounced?: boolean;
  provider?: EventWatchProvider;
  channelId?: string;
}

export interface RenewalSummary {
  checked: number;
  renewed: number;
  failed: number;
}

// ── Pure helpers ─────────────────────────────────────────────────────────────

export function isEventWatchProvider(v: unknown): v is EventWatchProvider {
  return v === 'gmail' || v === 'google_calendar' || v === 'microsoft_graph';
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return timingSafeEqual(bufA, bufB);
}

/** Timing-safe verification of a caller-provided secret against a stored SHA-256 hex digest. */
export function timingSafeSecretMatch(providedSecret: string | null | undefined, expectedHashHex: string): boolean {
  if (!providedSecret || !expectedHashHex) return false;
  if (!/^[0-9a-f]{64}$/i.test(expectedHashHex)) return false;
  const providedHash = Buffer.from(sha256Hex(providedSecret), 'hex');
  const expectedHash = Buffer.from(expectedHashHex, 'hex');
  if (providedHash.length !== expectedHash.length) return false;
  return timingSafeEqual(providedHash, expectedHash);
}

export function clampDebounceMs(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) return DEFAULT_DEBOUNCE_MS;
  return Math.max(MIN_DEBOUNCE_MS, Math.min(MAX_DEBOUNCE_MS, Math.floor(raw)));
}

/** Public webhook URL handed to Google Calendar / Gmail Pub/Sub. */
export function googlePushWebhookUrl(env: NodeJS.ProcessEnv = process.env): string {
  return `${publicBaseUrl(env)}${EXTERNAL_API_PREFIX}/webhooks/google/push`;
}

/** Public webhook URL handed to Microsoft Graph subscriptions. */
export function microsoftPushWebhookUrl(env: NodeJS.ProcessEnv = process.env): string {
  return `${publicBaseUrl(env)}${EXTERNAL_API_PREFIX}/webhooks/microsoft/push`;
}

export function shouldRenewEventWatch(watch: Pick<StoredEventWatch, 'provider' | 'expiresAt'>, nowMs = Date.now()): boolean {
  if (!watch.expiresAt) return true;
  const expMs = Date.parse(watch.expiresAt);
  if (!Number.isFinite(expMs)) return false;
  const windowMs = watch.provider === 'microsoft_graph' ? GRAPH_RENEWAL_WINDOW_MS : GOOGLE_RENEWAL_WINDOW_MS;
  return expMs - nowMs <= windowMs;
}

export function toEventWatchView(w: StoredEventWatch): EventWatchView {
  return {
    provider: w.provider,
    channelId: w.channelId,
    targetChatId: w.targetChatId,
    name: w.name ?? null,
    label: w.label,
    resource: w.resource,
    externalId: w.externalId,
    accountEmail: w.accountEmail,
    debounceMs: w.debounceMs,
    expiresAt: w.expiresAt,
    lastFiredAt: w.lastFiredAtMs ? new Date(w.lastFiredAtMs).toISOString() : null,
    suppressedCount: w.suppressedCount,
    createdAt: w.createdAt,
    updatedAt: w.updatedAt,
    lastRenewedAt: w.lastRenewedAt,
    renewalError: w.renewalError,
  };
}

function appendRecentKeys(existing: string[], fresh: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const k of [...fresh, ...existing]) {
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(k);
    if (out.length >= MAX_RECENT_EVENT_KEYS) break;
  }
  return out;
}

function headerValue(headers: Record<string, string | string[] | undefined>, name: string): string | null {
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers || {})) {
    if (k.toLowerCase() !== target) continue;
    if (Array.isArray(v)) return typeof v[0] === 'string' && v[0].trim() ? v[0].trim() : null;
    return typeof v === 'string' && v.trim() ? v.trim() : null;
  }
  return null;
}

function queryValue(query: Record<string, unknown> | undefined, name: string): string | null {
  if (!query) return null;
  const v = query[name];
  if (Array.isArray(v)) return typeof v[0] === 'string' && v[0].length > 0 ? v[0] : null;
  return typeof v === 'string' && v.length > 0 ? v : null;
}

function extractBearerToken(authHeader: string | null): string | null {
  if (!authHeader) return null;
  const m = authHeader.match(/^Bearer\s+(\S+)$/i);
  return m ? m[1] : null;
}

function resolveGraphResource(raw: string | undefined): string {
  const v = (raw || 'mail').trim();
  if (v === 'mail' || v === 'inbox') return "me/mailFolders('Inbox')/messages";
  if (v === 'calendar' || v === 'events') return 'me/events';
  if (/^me\/(?:messages|events|mailFolders\('[^']+'\)\/messages|calendars\/[^/]+\/events)$/.test(v)) {
    return v;
  }
  throw new AppError(
    400,
    'Unsupported Microsoft Graph watch resource — use "mail", "calendar", or a supported me/messages|me/events resource path.',
  );
}

function buildPushWakePrompt(watch: StoredEventWatch, summary: string): string {
  if (watch.promptTemplate) {
    return watch.promptTemplate
      .replaceAll('{{provider}}', watch.provider)
      .replaceAll('{{resource}}', watch.resource)
      .replaceAll('{{summary}}', summary);
  }
  const tag =
    watch.provider === 'gmail'
      ? 'GMAIL PUSH'
      : watch.provider === 'google_calendar'
        ? 'CALENDAR PUSH'
        : 'MICROSOFT GRAPH PUSH';
  const suppressedNote =
    watch.suppressedCount > 0
      ? ` (${watch.suppressedCount} additional burst notification(s) coalesced in the previous window)`
      : '';
  return `[${tag}] Real-time change detected on ${watch.resource}: ${summary}${suppressedNote}. Inspect the latest changes and act according to this chat's instructions.`;
}

function isMonotonicLowerOrEqual(candidate: string, cursor: string | null): boolean {
  if (!cursor) return false;
  if (/^\d+$/.test(candidate) && /^\d+$/.test(cursor)) {
    try {
      return BigInt(candidate) <= BigInt(cursor);
    } catch {
      return candidate === cursor;
    }
  }
  return candidate === cursor;
}

// ── Persistence adapters (context-store.ts default + in-memory test store) ───

export function createContextEventWatchStore(): EventWatchStore {
  return {
    async get(provider, channelId) {
      const { storeGet } = await import('../memory/context-store');
      return storeGet<StoredEventWatch>(eventWatchNamespace(provider, channelId), EVENT_WATCH_CHANNEL_KEY);
    },
    async put(watch) {
      const { storePut } = await import('../memory/context-store');
      await storePut(
        eventWatchNamespace(watch.provider, watch.channelId),
        EVENT_WATCH_CHANNEL_KEY,
        watch as unknown as Record<string, unknown>,
      );
      const entry: EventWatchIndexEntry = {
        provider: watch.provider,
        channelId: watch.channelId,
        userId: watch.userId,
        targetChatId: watch.targetChatId,
        accountEmail: watch.accountEmail,
        expiresAt: watch.expiresAt,
      };
      await storePut(
        EVENT_WATCH_INDEX_NS,
        indexKey(watch.provider, watch.channelId),
        entry as unknown as Record<string, unknown>,
      );
    },
    async delete(provider, channelId) {
      const { storeDelete } = await import('../memory/context-store');
      await storeDelete(eventWatchNamespace(provider, channelId), EVENT_WATCH_CHANNEL_KEY);
      await storeDelete(EVENT_WATCH_INDEX_NS, indexKey(provider, channelId));
    },
    async listIndex() {
      const { storeListNamespace } = await import('../memory/context-store');
      const rows = await storeListNamespace<EventWatchIndexEntry>(EVENT_WATCH_INDEX_NS, { limit: 1000 });
      return rows.map((r) => r.value).filter((v): v is EventWatchIndexEntry => Boolean(v && v.provider && v.channelId));
    },
  };
}

/** Hermetic in-memory store mirroring `['event-watch', provider, channelId]` semantics for unit tests. */
export function createMemoryEventWatchStore(): EventWatchStore & {
  _namespaces(): string[];
} {
  const rows = new Map<string, StoredEventWatch>();
  const idx = new Map<string, EventWatchIndexEntry>();
  const keyOf = (provider: EventWatchProvider, channelId: string) =>
    `${eventWatchNamespace(provider, channelId).join(':')}::${EVENT_WATCH_CHANNEL_KEY}`;
  return {
    async get(provider, channelId) {
      const r = rows.get(keyOf(provider, channelId));
      return r ? JSON.parse(JSON.stringify(r)) as StoredEventWatch : null;
    },
    async put(watch) {
      rows.set(keyOf(watch.provider, watch.channelId), JSON.parse(JSON.stringify(watch)));
      idx.set(indexKey(watch.provider, watch.channelId), {
        provider: watch.provider,
        channelId: watch.channelId,
        userId: watch.userId,
        targetChatId: watch.targetChatId,
        accountEmail: watch.accountEmail,
        expiresAt: watch.expiresAt,
      });
    },
    async delete(provider, channelId) {
      rows.delete(keyOf(provider, channelId));
      idx.delete(indexKey(provider, channelId));
    },
    async listIndex() {
      return [...idx.values()].map((v) => ({ ...v }));
    },
    _namespaces() {
      return [...rows.keys()].map((k) => k.split('::')[0]);
    },
  };
}

// ── Default runtime deps (lazy-imported so the module stays keyless) ─────────

const defaultStore = createContextEventWatchStore();

async function defaultFetch(
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<EventWatchFetchResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS);
  (timer as any).unref?.();
  try {
    const res = await globalThis.fetch(url, {
      method: init.method ?? 'GET',
      headers: init.headers,
      body: init.body,
      signal: controller.signal,
    });
    return {
      ok: res.ok,
      status: res.status,
      text: () => res.text(),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function defaultGetGoogleToken(userId: string, label?: string): Promise<string | null> {
  const { getValidToken } = await import('../google/token-manager');
  return getValidToken(userId, label);
}

async function defaultGetMicrosoftToken(userId: string): Promise<string | null> {
  const { getValidMicrosoftToken } = await import('../microsoft/token-manager');
  const res = await getValidMicrosoftToken(userId);
  return res.ok ? res.token : null;
}

async function defaultVerifyChatOwner(userId: string, chatId: string): Promise<boolean> {
  const { default: prisma } = await import('../../../config/database');
  const chat = await prisma.crossModelChat.findUnique({
    where: { id: chatId },
    select: { userId: true },
  });
  return Boolean(chat && chat.userId === userId);
}

async function defaultEnqueueWake(input: EventWatchWakeInput): Promise<{ ok: boolean; hookEventId?: string; error?: string }> {
  const { enqueueDirectWake } = await import('../../digby/platform/hooks.service');
  return enqueueDirectWake(input);
}

const EVENT_WATCH_DEDUPE_TTL_MS = 24 * 60 * 60 * 1000;
const channelLocks = new Map<string, Promise<void>>();

async function withChannelLock<T>(channelKey: string, fn: () => Promise<T>): Promise<T> {
  const prev = channelLocks.get(channelKey) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  const tail = prev.then(() => current);
  channelLocks.set(channelKey, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (channelLocks.get(channelKey) === tail) {
      channelLocks.delete(channelKey);
    }
  }
}

const MAX_TRAILING_REARM_ATTEMPTS = 5;

interface PendingTrailingWake {
  timer: ReturnType<typeof setTimeout>;
  summary: string;
  meta: Record<string, unknown>;
  attempts: number;
}

const trailingWakes = new Map<string, PendingTrailingWake>();

function cancelTrailingWake(channelKey: string): void {
  const existing = trailingWakes.get(channelKey);
  if (existing) {
    clearTimeout(existing.timer);
    trailingWakes.delete(channelKey);
  }
}

/** Test seam: clear in-process channel locks and pending trailing-edge timers. */
export function __resetEventWatchRuntimeForTests(): void {
  for (const [, entry] of trailingWakes) {
    clearTimeout(entry.timer);
  }
  trailingWakes.clear();
  channelLocks.clear();
}

const defaultRedisAtomicGate: EventWatchAtomicGate = {
  async claimEventKey(channelKey: string, eventKey: string, ttlMs: number): Promise<boolean> {
    if (process.env.JEST_WORKER_ID && !process.env.REDIS_URL) return true;
    try {
      const { default: redisClient } = await import('../../../config/redis');
      if (typeof (redisClient as any)?.isReady === 'boolean' && !(redisClient as any).isReady) return true;
      const hash = sha256Hex(`${channelKey}:${eventKey}`);
      const res = await (redisClient as any).set(`event_watch:seen:${hash}`, '1', { NX: true, PX: Math.max(1_000, ttlMs) });
      return res === 'OK';
    } catch {
      return true;
    }
  },
  async hasEventKey(channelKey: string, eventKey: string): Promise<boolean> {
    if (process.env.JEST_WORKER_ID && !process.env.REDIS_URL) return false;
    try {
      const { default: redisClient } = await import('../../../config/redis');
      if (typeof (redisClient as any)?.isReady === 'boolean' && !(redisClient as any).isReady) return false;
      const hash = sha256Hex(`${channelKey}:${eventKey}`);
      const res = await (redisClient as any).exists(`event_watch:seen:${hash}`);
      return Number(res) > 0;
    } catch {
      return false;
    }
  },
  async releaseEventKey(channelKey: string, eventKey: string): Promise<void> {
    if (process.env.JEST_WORKER_ID && !process.env.REDIS_URL) return;
    try {
      const { default: redisClient } = await import('../../../config/redis');
      if (typeof (redisClient as any)?.isReady === 'boolean' && !(redisClient as any).isReady) return;
      const hash = sha256Hex(`${channelKey}:${eventKey}`);
      await (redisClient as any).del(`event_watch:seen:${hash}`);
    } catch { /* best-effort release */ }
  },
  async claimDebounce(channelKey: string, ttlMs: number): Promise<boolean> {
    if (process.env.JEST_WORKER_ID && !process.env.REDIS_URL) return true;
    try {
      const { default: redisClient } = await import('../../../config/redis');
      if (typeof (redisClient as any)?.isReady === 'boolean' && !(redisClient as any).isReady) return true;
      const res = await (redisClient as any).set(`event_watch:debounce:${channelKey}`, '1', { NX: true, PX: Math.max(1_000, ttlMs) });
      return res === 'OK';
    } catch {
      return true;
    }
  },
  async releaseDebounce(channelKey: string): Promise<void> {
    if (process.env.JEST_WORKER_ID && !process.env.REDIS_URL) return;
    try {
      const { default: redisClient } = await import('../../../config/redis');
      if (typeof (redisClient as any)?.isReady === 'boolean' && !(redisClient as any).isReady) return;
      await (redisClient as any).del(`event_watch:debounce:${channelKey}`);
    } catch { /* best-effort release */ }
  },
};

function defaultScheduleTrailingWake(delayMs: number, fn: () => void): ReturnType<typeof setTimeout> {
  const timer = setTimeout(fn, delayMs);
  if (typeof (timer as any).unref === 'function') (timer as any).unref();
  return timer;
}

function resolveDeps(deps?: EventWatchDeps) {
  const usesCustomStore = Boolean(deps?.store);
  return {
    store: deps?.store ?? defaultStore,
    fetchFn: deps?.fetchFn ?? defaultFetch,
    nowMs: deps?.nowMs ?? (() => Date.now()),
    env: deps?.env ?? process.env,
    getGoogleToken: deps?.getGoogleToken ?? defaultGetGoogleToken,
    getMicrosoftToken: deps?.getMicrosoftToken ?? defaultGetMicrosoftToken,
    verifyChatOwner: deps?.verifyChatOwner ?? defaultVerifyChatOwner,
    enqueueWake: deps?.enqueueWake ?? defaultEnqueueWake,
    atomicGate: deps?.atomicGate !== undefined ? deps.atomicGate : (usesCustomStore ? null : defaultRedisAtomicGate),
    scheduleTrailingWake: deps?.scheduleTrailingWake ?? defaultScheduleTrailingWake,
  };
}

async function providerJsonRequest(
  fetchFn: EventWatchFetch,
  url: string,
  token: string,
  init: { method: string; body?: unknown },
): Promise<{ ok: boolean; status: number; data: Record<string, unknown> | null; raw: string }> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
  };
  let body: string | undefined;
  if (init.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(init.body);
  }
  const res = await fetchFn(url, { method: init.method, headers, body });
  const raw = await res.text();
  let data: Record<string, unknown> | null = null;
  if (raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        data = parsed as Record<string, unknown>;
      }
    } catch {
      data = null;
    }
  }
  return { ok: res.ok, status: res.status, data, raw };
}

// ── Channel Lifecycle: Register / Renew / Stop / List ────────────────────────

/**
 * Register a real-time push watch channel for Gmail (`users.watch`),
 * Google Calendar (`events.watch`), or Microsoft Graph (`POST /subscriptions`).
 */
export async function registerEventWatch(
  input: RegisterEventWatchInput,
  deps?: EventWatchDeps,
): Promise<RegisterEventWatchResult> {
  if (!isEventWatchProvider(input.provider)) {
    throw new AppError(400, `Unsupported event watch provider "${String(input.provider)}".`);
  }
  const userId = String(input.userId || '').trim();
  const targetChatId = String(input.targetChatId || '').trim();
  if (!userId || !targetChatId) {
    throw new AppError(400, 'userId and targetChatId are required.');
  }

  const d = resolveDeps(deps);
  const ownsChat = await d.verifyChatOwner(userId, targetChatId);
  if (!ownsChat) {
    throw new AppError(403, 'targetChatId must belong to the authenticated user.');
  }

  const verificationToken = (input.verificationToken || '').trim() || randomBytes(24).toString('base64url');
  if (verificationToken.length < 16 || verificationToken.length > 256) {
    throw new AppError(400, 'verificationToken must be between 16 and 256 characters.');
  }
  const secretHash = sha256Hex(verificationToken);
  const debounceMs = clampDebounceMs(input.debounceMs);
  const displayName = typeof input.name === 'string' && input.name.trim() ? input.name.trim().slice(0, 120) : null;
  const now = d.nowMs();
  const nowIso = new Date(now).toISOString();

  if (input.provider === 'gmail') {
    const topicName = (input.topicName || d.env.GMAIL_PUBSUB_TOPIC || '').trim();
    if (!PUBSUB_TOPIC_RE.test(topicName)) {
      throw new AppError(400, 'Gmail push watch requires a valid Pub/Sub topicName (projects/<project>/topics/<topic>).');
    }
    const token = await d.getGoogleToken(userId, input.label ?? undefined);
    if (!token) {
      throw new AppError(400, 'No connected Google account available for Gmail watch.');
    }
    const labelIds = input.labelIds?.length ? input.labelIds : ['INBOX'];
    const res = await providerJsonRequest(d.fetchFn, `${GMAIL_API}/users/me/watch`, token, {
      method: 'POST',
      body: { topicName, labelIds, labelFilterAction: 'include' },
    });
    if (!res.ok || !res.data) {
      throw new AppError(502, `Gmail users.watch failed (HTTP ${res.status}).`);
    }
    const historyId = res.data.historyId != null ? String(res.data.historyId) : null;
    const expMs = Number(res.data.expiration);
    const expiresAt = Number.isFinite(expMs) && expMs > 0
      ? new Date(expMs).toISOString()
      : new Date(now + 6 * 24 * 3600 * 1000).toISOString();
    const channelId = `dg-gm-${now}-${randomBytes(6).toString('hex')}`;

    const watch: StoredEventWatch = {
      provider: 'gmail',
      channelId,
      userId,
      targetChatId,
      name: displayName,
      label: input.label ?? null,
      resource: `gmail:${labelIds.join(',')}`,
      externalId: historyId,
      deliveryTarget: topicName,
      secretHash,
      accountEmail: input.accountEmail ? input.accountEmail.trim().toLowerCase() : null,
      labelIds,
      cursor: historyId,
      promptTemplate: input.promptTemplate ?? '',
      debounceMs,
      expiresAt,
      lastFiredAtMs: null,
      recentEventKeys: [],
      suppressedCount: 0,
      createdAt: nowIso,
      updatedAt: nowIso,
      lastRenewedAt: nowIso,
      renewalError: null,
    };
    await d.store.put(watch);
    return { watch: toEventWatchView(watch), verificationToken };
  }

  if (input.provider === 'google_calendar') {
    const token = await d.getGoogleToken(userId, input.label ?? undefined);
    if (!token) {
      throw new AppError(400, 'No connected Google account available for Calendar watch.');
    }
    const calendarId = (input.calendarId || 'primary').trim();
    const channelId = `dg-cal-${now}-${randomBytes(6).toString('hex')}`;
    const address = googlePushWebhookUrl(d.env);
    const ttlSec = Math.max(300, Math.min(30 * 24 * 3600, Math.floor(input.ttlSeconds ?? 6 * 24 * 3600)));

    const res = await providerJsonRequest(
      d.fetchFn,
      `${CALENDAR_API}/calendars/${encodeURIComponent(calendarId)}/events/watch`,
      token,
      {
        method: 'POST',
        body: {
          id: channelId,
          type: 'web_hook',
          address,
          token: verificationToken,
          params: { ttl: String(ttlSec) },
        },
      },
    );
    if (!res.ok || !res.data || typeof res.data.resourceId !== 'string' || !res.data.resourceId) {
      throw new AppError(502, `Google Calendar events.watch failed (HTTP ${res.status}).`);
    }
    const expMs = Number(res.data.expiration);
    const expiresAt = Number.isFinite(expMs) && expMs > 0
      ? new Date(expMs).toISOString()
      : new Date(now + ttlSec * 1000).toISOString();

    const watch: StoredEventWatch = {
      provider: 'google_calendar',
      channelId,
      userId,
      targetChatId,
      name: displayName,
      label: input.label ?? null,
      resource: calendarId,
      externalId: res.data.resourceId,
      deliveryTarget: address,
      secretHash,
      accountEmail: input.accountEmail ? input.accountEmail.trim().toLowerCase() : null,
      cursor: null,
      promptTemplate: input.promptTemplate ?? '',
      debounceMs,
      expiresAt,
      lastFiredAtMs: null,
      recentEventKeys: [],
      suppressedCount: 0,
      createdAt: nowIso,
      updatedAt: nowIso,
      lastRenewedAt: nowIso,
      renewalError: null,
    };
    await d.store.put(watch);
    return { watch: toEventWatchView(watch), verificationToken };
  }

  // Microsoft Graph subscription (mail or calendar)
  const msToken = await d.getMicrosoftToken(userId);
  if (!msToken) {
    throw new AppError(400, 'No connected Microsoft 365 account available for Graph push subscription.');
  }
  const resource = resolveGraphResource(input.resource);
  const changeType = (input.changeType || 'created,updated').trim();
  const minutes = Math.max(
    15,
    Math.min(GRAPH_MAX_SUBSCRIPTION_MINUTES, Math.floor(input.expirationMinutes ?? GRAPH_DEFAULT_SUBSCRIPTION_MINUTES)),
  );
  const expirationDateTime = new Date(now + minutes * 60_000).toISOString();
  const notificationUrl = microsoftPushWebhookUrl(d.env);

  const res = await providerJsonRequest(d.fetchFn, `${GRAPH_API}/subscriptions`, msToken, {
    method: 'POST',
    body: {
      changeType,
      notificationUrl,
      resource,
      expirationDateTime,
      clientState: verificationToken,
    },
  });
  if (!res.ok || !res.data || typeof res.data.id !== 'string' || !res.data.id) {
    throw new AppError(502, `Microsoft Graph subscription creation failed (HTTP ${res.status}).`);
  }
  const subscriptionId = res.data.id;
  const expiresAt =
    typeof res.data.expirationDateTime === 'string' && res.data.expirationDateTime
      ? res.data.expirationDateTime
      : expirationDateTime;

  const watch: StoredEventWatch = {
    provider: 'microsoft_graph',
    channelId: subscriptionId,
    userId,
    targetChatId,
    name: displayName,
    label: input.label ?? null,
    resource,
    externalId: subscriptionId,
    deliveryTarget: notificationUrl,
    secretHash,
    accountEmail: input.accountEmail ? input.accountEmail.trim().toLowerCase() : null,
    changeType,
    cursor: null,
    promptTemplate: input.promptTemplate ?? '',
    debounceMs,
    expiresAt,
    lastFiredAtMs: null,
    recentEventKeys: [],
    suppressedCount: 0,
    createdAt: nowIso,
    updatedAt: nowIso,
    lastRenewedAt: nowIso,
    renewalError: null,
  };
  await d.store.put(watch);
  return { watch: toEventWatchView(watch), verificationToken };
}

/** Renew a single watch channel (owner-checked when `userId` is passed). */
export async function renewEventWatch(
  provider: EventWatchProvider,
  channelId: string,
  deps?: EventWatchDeps & { userId?: string },
): Promise<EventWatchView | null> {
  const d = resolveDeps(deps);
  const watch = await d.store.get(provider, channelId);
  if (!watch) return null;
  if (deps?.userId && watch.userId !== deps.userId) return null;

  const now = d.nowMs();
  const nowIso = new Date(now).toISOString();

  const recordFailure = async (reason: string): Promise<EventWatchView> => {
    const failed: StoredEventWatch = {
      ...watch,
      renewalError: reason.slice(0, 400),
      updatedAt: nowIso,
    };
    await d.store.put(failed);
    return toEventWatchView(failed);
  };

  try {
    if (provider === 'gmail') {
      const token = await d.getGoogleToken(watch.userId, watch.label ?? undefined);
      if (!token) return recordFailure('No valid Google token for Gmail watch renewal.');
      const res = await providerJsonRequest(d.fetchFn, `${GMAIL_API}/users/me/watch`, token, {
        method: 'POST',
        body: {
          topicName: watch.deliveryTarget,
          labelIds: watch.labelIds?.length ? watch.labelIds : ['INBOX'],
          labelFilterAction: 'include',
        },
      });
      if (!res.ok || !res.data) return recordFailure(`Gmail watch renewal failed (HTTP ${res.status}).`);
      const expMs = Number(res.data.expiration);
      const updated: StoredEventWatch = {
        ...watch,
        cursor: res.data.historyId != null ? String(res.data.historyId) : watch.cursor,
        expiresAt: Number.isFinite(expMs) && expMs > 0 ? new Date(expMs).toISOString() : watch.expiresAt,
        lastRenewedAt: nowIso,
        renewalError: null,
        updatedAt: nowIso,
      };
      await d.store.put(updated);
      return toEventWatchView(updated);
    }

    if (provider === 'google_calendar') {
      const token = await d.getGoogleToken(watch.userId, watch.label ?? undefined);
      if (!token) return recordFailure('No valid Google token for Calendar watch renewal.');
      if (watch.externalId) {
        await providerJsonRequest(d.fetchFn, `${CALENDAR_API}/channels/stop`, token, {
          method: 'POST',
          body: { id: watch.channelId, resourceId: watch.externalId },
        }).catch(() => { /* old channel may already be expired */ });
      }
      const newChannelId = `dg-cal-${now}-${randomBytes(6).toString('hex')}`;
      const newSecret = randomBytes(24).toString('base64url');
      const address = googlePushWebhookUrl(d.env);
      const res = await providerJsonRequest(
        d.fetchFn,
        `${CALENDAR_API}/calendars/${encodeURIComponent(watch.resource)}/events/watch`,
        token,
        {
          method: 'POST',
          body: {
            id: newChannelId,
            type: 'web_hook',
            address,
            token: newSecret,
          },
        },
      );
      if (!res.ok || !res.data || typeof res.data.resourceId !== 'string' || !res.data.resourceId) {
        return recordFailure(`Google Calendar renewal failed (HTTP ${res.status}).`);
      }
      const expMs = Number(res.data.expiration);
      const renewed: StoredEventWatch = {
        ...watch,
        channelId: newChannelId,
        externalId: res.data.resourceId,
        deliveryTarget: address,
        secretHash: sha256Hex(newSecret),
        expiresAt: Number.isFinite(expMs) && expMs > 0
          ? new Date(expMs).toISOString()
          : new Date(now + 6 * 24 * 3600 * 1000).toISOString(),
        lastRenewedAt: nowIso,
        renewalError: null,
        updatedAt: nowIso,
      };
      await d.store.put(renewed);
      await d.store.delete('google_calendar', watch.channelId);
      return toEventWatchView(renewed);
    }

    // Microsoft Graph subscription PATCH renewal
    const msToken = await d.getMicrosoftToken(watch.userId);
    if (!msToken) return recordFailure('No valid Microsoft Graph token for subscription renewal.');
    const subId = watch.externalId ?? watch.channelId;
    const nextExpiration = new Date(now + GRAPH_DEFAULT_SUBSCRIPTION_MINUTES * 60_000).toISOString();
    const res = await providerJsonRequest(
      d.fetchFn,
      `${GRAPH_API}/subscriptions/${encodeURIComponent(subId)}`,
      msToken,
      { method: 'PATCH', body: { expirationDateTime: nextExpiration } },
    );
    if (!res.ok) return recordFailure(`Microsoft Graph renewal failed (HTTP ${res.status}).`);
    const updated: StoredEventWatch = {
      ...watch,
      expiresAt:
        typeof res.data?.expirationDateTime === 'string' && res.data.expirationDateTime
          ? res.data.expirationDateTime
          : nextExpiration,
      lastRenewedAt: nowIso,
      renewalError: null,
      updatedAt: nowIso,
    };
    await d.store.put(updated);
    return toEventWatchView(updated);
  } catch (err: any) {
    const rawMsg = String(err?.message ?? err ?? 'unknown')
      .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
      .replace(/(access_token|refresh_token|token|key|secret|password)=([^&\s]+)/gi, '$1=[REDACTED]')
      .replace(/[\r\n]+/g, ' ')
      .slice(0, 240);
    return recordFailure(`Renewal error: ${rawMsg}`);
  }
}

/**
 * Periodic renewal sweep for expiring event watch channels (zero LLM spend).
 * Runs with bounded concurrency and fail-safe per-watch error isolation so a
 * single failing watch never blocks subsequent renewals.
 */
export async function renewExpiringEventWatches(
  deps?: EventWatchDeps & { concurrency?: number },
): Promise<RenewalSummary> {
  const d = resolveDeps(deps);
  const entries = await d.store.listIndex();
  const now = d.nowMs();
  const summary: RenewalSummary = { checked: 0, renewed: 0, failed: 0 };
  if (entries.length === 0) return summary;

  const limit = Math.max(
    1,
    Math.min(16, Math.floor(deps?.concurrency ?? EVENT_WATCH_RENEW_CONCURRENCY)),
  );
  let idx = 0;

  const worker = async () => {
    while (idx < entries.length) {
      const entry = entries[idx++];
      await (async () => {
        const watch = await d.store.get(entry.provider, entry.channelId);
        if (!watch) return;
        summary.checked++;
        // Restart durability: flush any persisted trailing debounce wake whose
        // debounce window elapsed across a process restart.
        if (
          (watch.suppressedCount || 0) > 0 &&
          (watch.lastFiredAtMs === null || now - watch.lastFiredAtMs >= watch.debounceMs)
        ) {
          await flushTrailingDebounceWake(watch.provider, watch.channelId, d);
        }
        if (!shouldRenewEventWatch(watch, now)) return;
        const result = await renewEventWatch(watch.provider, watch.channelId, d);
        if (result && !result.renewalError) summary.renewed++;
        else summary.failed++;
      })().catch(() => {
        summary.failed++;
      });
    }
  };

  await Promise.all(Array.from({ length: Math.min(limit, entries.length) }, () => worker()));
  return summary;
}

/**
 * Durable worker cron entry point (`event-watch-renew`, every 15 min).
 * Never throws; returns a <=200-char pass summary for `cron_jobs.lastStatus`.
 */
export async function runEventWatchRenewalOnce(
  deps?: EventWatchDeps & { concurrency?: number },
): Promise<string> {
  const t0 = Date.now();
  try {
    const r = await renewExpiringEventWatches(deps);
    return `checked ${r.checked}, renewed ${r.renewed}, failed ${r.failed}, ${Date.now() - t0} ms`.slice(0, 200);
  } catch (err: any) {
    try {
      const { default: logger } = await import('../../../utils/logger');
      logger.warn(`event-watch-renew: sweep failed (non-fatal): ${err?.message ?? err}`);
    } catch { /* keep import-light in isolated unit tests */ }
    return `failed: ${String(err?.message ?? err).slice(0, 160)}`;
  }
}

/** Stop an upstream push channel and delete its stored row (owner-scoped). */
export async function stopEventWatch(
  userId: string,
  provider: EventWatchProvider,
  channelId: string,
  deps?: EventWatchDeps,
): Promise<boolean> {
  const d = resolveDeps(deps);
  const watch = await d.store.get(provider, channelId);
  if (!watch || watch.userId !== userId) return false;

  try {
    if (provider === 'gmail') {
      const token = await d.getGoogleToken(userId, watch.label ?? undefined);
      if (token) {
        await providerJsonRequest(d.fetchFn, `${GMAIL_API}/users/me/stop`, token, { method: 'POST' });
      }
    } else if (provider === 'google_calendar') {
      const token = await d.getGoogleToken(userId, watch.label ?? undefined);
      if (token && watch.externalId) {
        await providerJsonRequest(d.fetchFn, `${CALENDAR_API}/channels/stop`, token, {
          method: 'POST',
          body: { id: watch.channelId, resourceId: watch.externalId },
        });
      }
    } else if (provider === 'microsoft_graph') {
      const msToken = await d.getMicrosoftToken(userId);
      if (msToken) {
        const subId = watch.externalId ?? watch.channelId;
        await providerJsonRequest(d.fetchFn, `${GRAPH_API}/subscriptions/${encodeURIComponent(subId)}`, msToken, {
          method: 'DELETE',
        });
      }
    }
  } catch {
    // Best-effort upstream teardown; always remove our stored watch row cleanly.
  }

  cancelTrailingWake(indexKey(provider, channelId));
  await d.store.delete(provider, channelId);
  return true;
}

export async function getEventWatch(
  provider: EventWatchProvider,
  channelId: string,
  deps?: EventWatchDeps,
): Promise<EventWatchView | null> {
  const d = resolveDeps(deps);
  const watch = await d.store.get(provider, channelId);
  return watch ? toEventWatchView(watch) : null;
}

export async function listEventWatches(userId: string, deps?: EventWatchDeps): Promise<EventWatchView[]> {
  const d = resolveDeps(deps);
  const index = await d.store.listIndex();
  const mine = index.filter((e) => e.userId === userId);
  const out: EventWatchView[] = [];
  for (const e of mine) {
    const watch = await d.store.get(e.provider, e.channelId);
    if (watch && watch.userId === userId) out.push(toEventWatchView(watch));
  }
  return out;
}

// ── Shared dedupe + bounded debounce wake gate ───────────────────────────────

function logEventWatchWarn(context: string, err: unknown): void {
  const msg = String((err as any)?.message ?? err ?? 'unknown')
    .replace(/[\r\n]+/g, ' ')
    .slice(0, 200);
  void import('../../../utils/logger')
    .then(({ default: logger }) => {
      logger.warn(`event-watch: ${context}: ${msg}`);
    })
    .catch(() => { /* keep import-light in isolated unit tests */ });
}

function buildTrailingBatchKey(watch: StoredEventWatch): string {
  // Derived exclusively from persisted row state so multiple instances with
  // divergent in-memory timer summaries compute the exact same key.
  const pendingStamp = watch.pendingTrailingUpdatedAt ?? watch.updatedAt;
  return `trailing:${sha256Hex(
    `${watch.provider}:${watch.channelId}:${watch.lastFiredAtMs ?? 0}:${watch.suppressedCount}:${pendingStamp}`,
  ).slice(0, 24)}`;
}

async function clearConsumedTrailingBatch(
  provider: EventWatchProvider,
  channelId: string,
  flushedSnapshot: StoredEventWatch,
  trailingKey: string,
  now: number,
  nowIso: string,
  d: ReturnType<typeof resolveDeps>,
): Promise<StoredEventWatch | null> {
  // Re-read the latest persisted row after `enqueueWake` so any event debounced
  // concurrently by another instance (newer cursor, recentEventKeys,
  // suppressedCount, pendingTrailingSummary/Meta) is preserved rather than
  // overwritten by the stale pre-enqueue snapshot.
  const latest = await d.store.get(provider, channelId);
  if (!latest) return null;

  // If another instance already advanced `lastFiredAtMs`, it already flushed
  // and subtracted this batch — never double-subtract from a newer window.
  if (latest.lastFiredAtMs !== flushedSnapshot.lastFiredAtMs) {
    return latest;
  }

  const flushedCount = Math.max(0, flushedSnapshot.suppressedCount || 0);
  const remainingSuppressed = Math.max(0, (latest.suppressedCount || 0) - flushedCount);
  const updated: StoredEventWatch = {
    ...latest,
    lastFiredAtMs: Math.max(latest.lastFiredAtMs ?? 0, now),
    recentEventKeys: appendRecentKeys(latest.recentEventKeys ?? [], [trailingKey]),
    suppressedCount: remainingSuppressed,
    pendingTrailingSummary: remainingSuppressed > 0 ? (latest.pendingTrailingSummary ?? null) : null,
    pendingTrailingMeta: remainingSuppressed > 0 ? (latest.pendingTrailingMeta ?? null) : null,
    pendingTrailingUpdatedAt: remainingSuppressed > 0 ? (latest.pendingTrailingUpdatedAt ?? latest.updatedAt) : null,
    updatedAt: nowIso,
  };
  await d.store.put(updated);
  return updated;
}

function armTrailingTimer(
  provider: EventWatchProvider,
  channelId: string,
  delayMs: number,
  summary: string,
  meta: Record<string, unknown>,
  attempts: number,
  d: ReturnType<typeof resolveDeps>,
): void {
  const ck = indexKey(provider, channelId);
  cancelTrailingWake(ck);
  const timer = d.scheduleTrailingWake(Math.max(1, delayMs), () => {
    void flushTrailingDebounceWake(provider, channelId, d).catch((err: unknown) => {
      logEventWatchWarn(`trailing debounce flush failed for ${ck} (attempt ${attempts + 1})`, err);
      if (attempts < MAX_TRAILING_REARM_ATTEMPTS && !trailingWakes.has(ck)) {
        armTrailingTimer(provider, channelId, Math.max(MIN_DEBOUNCE_MS, delayMs), summary, meta, attempts + 1, d);
      }
    });
  });
  trailingWakes.set(ck, { timer, summary, meta, attempts });
}

async function flushTrailingDebounceWake(
  provider: EventWatchProvider,
  channelId: string,
  d: ReturnType<typeof resolveDeps>,
): Promise<void> {
  const ck = indexKey(provider, channelId);
  const pending = trailingWakes.get(ck);
  trailingWakes.delete(ck);

  await withChannelLock(ck, async () => {
    const current = await d.store.get(provider, channelId);
    if (!current || (current.suppressedCount || 0) <= 0) return;

    // Prefer persisted pending metadata over process-local timer state so every
    // instance renders the latest coalesced summary even after partial updates.
    const summary = current.pendingTrailingSummary ?? pending?.summary ?? `Pending ${current.provider} event(s) on ${current.resource}`;
    const meta = current.pendingTrailingMeta ?? pending?.meta ?? {};
    const attempts = pending?.attempts ?? 0;

    const now = d.nowMs();
    const nowIso = new Date(now).toISOString();
    let claimedDebounce = false;
    const releaseDebounceBestEffort = async () => {
      if (!claimedDebounce || !d.atomicGate) return;
      claimedDebounce = false;
      try {
        await d.atomicGate.releaseDebounce(ck);
      } catch {
        // Best-effort release; Redis debounce key expires naturally after `current.debounceMs`.
      }
    };

    if (d.atomicGate) {
      claimedDebounce = await d.atomicGate.claimDebounce(ck, current.debounceMs);
      if (!claimedDebounce) {
        if (attempts < MAX_TRAILING_REARM_ATTEMPTS) {
          armTrailingTimer(provider, channelId, current.debounceMs, summary, meta, attempts + 1, d);
        }
        return;
      }
    }

    try {
      const coalescedSummary = `${summary} (${current.suppressedCount} debounced event(s) coalesced)`;
      const trailingKey = buildTrailingBatchKey(current);

      // Delivery proof check: a trailing key is ONLY persisted in `recentEventKeys`
      // or recorded in `atomicGate` AFTER `enqueueWake` succeeds. Never claim the
      // key before `enqueueWake` (otherwise a crash before enqueue or a lost
      // release after a failed enqueue would leave a 24h stale claim that causes
      // recovery to silently discard an undelivered wake).
      const alreadyPersisted = (current.recentEventKeys ?? []).includes(trailingKey);
      const alreadyMarkedDelivered =
        !alreadyPersisted && typeof d.atomicGate?.hasEventKey === 'function'
          ? await d.atomicGate.hasEventKey(ck, trailingKey)
          : false;

      if (alreadyPersisted || alreadyMarkedDelivered) {
        const updated = await clearConsumedTrailingBatch(provider, channelId, current, trailingKey, now, nowIso, d);
        if (updated && (updated.suppressedCount || 0) > 0 && !trailingWakes.has(ck)) {
          armTrailingTimer(
            provider,
            channelId,
            updated.debounceMs,
            updated.pendingTrailingSummary ?? summary,
            updated.pendingTrailingMeta ?? meta,
            0,
            d,
          );
        }
        await releaseDebounceBestEffort();
        return;
      }

      const prompt = buildPushWakePrompt(current, coalescedSummary);

      // Enqueue FIRST, clear consumed persisted state AFTER so a crash before
      // enqueue never drops the wake.
      // Duplicate protection across a post-enqueue clear failure relies on
      // recording `trailingKey` in `atomicGate` immediately after `enqueueWake`
      // succeeds (checked via `hasEventKey` above). When `atomicGate` is null,
      // lacks `hasEventKey`, or fails open (Redis unavailable/erroring), or if
      // the process crashes between `enqueueWake` returning and `claimEventKey`
      // completing, recovery falls back to at-least-once delivery.
      const wake = await d
        .enqueueWake({
          targetChatId: current.targetChatId,
          prompt,
          meta: {
            eventWatchProvider: current.provider,
            eventWatchChannelId: current.channelId,
            resource: current.resource,
            trailingDebounce: true,
            suppressedCount: current.suppressedCount,
            ...meta,
          },
        })
        .catch((err: any) => ({ ok: false, error: String(err?.message ?? err) }));

      if (!wake.ok) {
        await releaseDebounceBestEffort();
        if (attempts < MAX_TRAILING_REARM_ATTEMPTS) {
          armTrailingTimer(provider, channelId, current.debounceMs, summary, meta, attempts + 1, d);
        }
        return;
      }

      // Record delivery marker strictly AFTER `enqueueWake` succeeded.
      if (d.atomicGate) {
        try {
          await d.atomicGate.claimEventKey(ck, trailingKey, EVENT_WATCH_DEDUPE_TTL_MS);
        } catch {
          // Best-effort delivery marker; if both this and the clearing write
          // fail, recovery falls back to at-least-once delivery.
        }
      }

      try {
        const updated = await clearConsumedTrailingBatch(provider, channelId, current, trailingKey, now, nowIso, d);
        if (updated && (updated.suppressedCount || 0) > 0 && !trailingWakes.has(ck)) {
          armTrailingTimer(
            provider,
            channelId,
            updated.debounceMs,
            updated.pendingTrailingSummary ?? `Pending ${updated.provider} event(s) on ${updated.resource}`,
            updated.pendingTrailingMeta ?? {},
            0,
            d,
          );
        }
      } catch (err: unknown) {
        // Best-effort clear: the wake is already enqueued. When `atomicGate` is
        // active with `hasEventKey` (healthy Redis), the post-enqueue marker
        // deduplicates recovery; when `atomicGate` is null, lacks `hasEventKey`,
        // or fails open, recovery is at-least-once.
        logEventWatchWarn(`trailing debounce post-enqueue state clear failed for ${ck}`, err);
      }
    } catch (err) {
      await releaseDebounceBestEffort();
      throw err;
    }
  });
}

async function applyDedupeDebounceAndWake(
  watch: StoredEventWatch,
  eventKeys: string[],
  summary: string,
  meta: Record<string, unknown>,
  d: ReturnType<typeof resolveDeps>,
  nextCursor?: string | null,
): Promise<{ woken: boolean; deduped: boolean; debounced: boolean }> {
  const ck = indexKey(watch.provider, watch.channelId);
  return withChannelLock(ck, async () => {
    // Re-read inside the per-channel lock so concurrent deliveries never race on stale state.
    const current = (await d.store.get(watch.provider, watch.channelId)) ?? watch;
    const now = d.nowMs();
    const nowIso = new Date(now).toISOString();
    const seenSet = new Set(current.recentEventKeys ?? []);
    let freshKeys = eventKeys.filter((k) => k && !seenSet.has(k));

    const claimedKeys: string[] = [];
    if (d.atomicGate && freshKeys.length > 0) {
      for (const k of freshKeys) {
        if (await d.atomicGate.claimEventKey(ck, k, EVENT_WATCH_DEDUPE_TTL_MS)) {
          claimedKeys.push(k);
        }
      }
      freshKeys = claimedKeys;
    }

    if (eventKeys.length > 0 && freshKeys.length === 0) {
      return { woken: false, deduped: true, debounced: false };
    }

    const nextRecent = appendRecentKeys(current.recentEventKeys ?? [], freshKeys);
    let inDebounceWindow =
      current.lastFiredAtMs !== null &&
      Number.isFinite(current.lastFiredAtMs) &&
      now - current.lastFiredAtMs < current.debounceMs;

    let claimedDebounce = false;
    if (!inDebounceWindow && d.atomicGate) {
      claimedDebounce = await d.atomicGate.claimDebounce(ck, current.debounceMs);
      if (!claimedDebounce) inDebounceWindow = true;
    }

    const releaseAtomicClaims = async () => {
      if (!d.atomicGate) return;
      for (const k of claimedKeys) {
        await d.atomicGate.releaseEventKey(ck, k);
      }
      if (claimedDebounce) {
        await d.atomicGate.releaseDebounce(ck);
      }
    };

    if (inDebounceWindow) {
      const updatedSuppressed = (current.suppressedCount || 0) + 1;
      try {
        await d.store.put({
          ...current,
          cursor: nextCursor ?? current.cursor,
          recentEventKeys: nextRecent,
          suppressedCount: updatedSuppressed,
          pendingTrailingSummary: summary,
          pendingTrailingMeta: meta,
          pendingTrailingUpdatedAt: nowIso,
          updatedAt: nowIso,
        });
      } catch (err) {
        // Release atomic dedupe/debounce claims when persisting debounced state fails
        // so provider retries are never dropped as deduped with no trailing wake armed.
        await releaseAtomicClaims();
        throw err;
      }

      const existingTrailing = trailingWakes.get(ck);
      if (existingTrailing) {
        existingTrailing.summary = summary;
        existingTrailing.meta = meta;
      } else {
        const elapsed = current.lastFiredAtMs !== null ? Math.max(0, now - current.lastFiredAtMs) : 0;
        const remainingMs = Math.max(1, current.debounceMs - elapsed);
        armTrailingTimer(current.provider, current.channelId, remainingMs, summary, meta, 0, d);
      }
      return { woken: false, deduped: false, debounced: true };
    }

    // Immediate wake supersedes any stale trailing timer.
    cancelTrailingWake(ck);

    const prompt = buildPushWakePrompt(current, summary);
    const wake = await d
      .enqueueWake({
        targetChatId: current.targetChatId,
        prompt,
        meta: {
          eventWatchProvider: current.provider,
          eventWatchChannelId: current.channelId,
          resource: current.resource,
          ...meta,
        },
      })
      .catch((err: any) => ({ ok: false, error: String(err?.message ?? err) }));

    if (!wake.ok) {
      // Release atomic claims so provider retries are never dropped for the TTL.
      await releaseAtomicClaims();
      return { woken: false, deduped: false, debounced: false };
    }

    // Re-read after `enqueueWake` so any event debounced concurrently by another
    // instance while `enqueueWake` was in flight is preserved rather than erased.
    const latest = (await d.store.get(watch.provider, watch.channelId)) ?? current;
    const addedDuringWake =
      latest.lastFiredAtMs === current.lastFiredAtMs
        ? Math.max(0, (latest.suppressedCount || 0) - (current.suppressedCount || 0))
        : (latest.suppressedCount || 0);
    const mergedCursor =
      nextCursor && (!latest.cursor || !isMonotonicLowerOrEqual(nextCursor, latest.cursor))
        ? nextCursor
        : (latest.cursor ?? nextCursor ?? current.cursor);
    const updatedWatch: StoredEventWatch = {
      ...latest,
      cursor: mergedCursor,
      lastFiredAtMs: Math.max(latest.lastFiredAtMs ?? 0, now),
      recentEventKeys: appendRecentKeys(latest.recentEventKeys ?? [], freshKeys),
      suppressedCount: addedDuringWake,
      pendingTrailingSummary: addedDuringWake > 0 ? (latest.pendingTrailingSummary ?? null) : null,
      pendingTrailingMeta: addedDuringWake > 0 ? (latest.pendingTrailingMeta ?? null) : null,
      pendingTrailingUpdatedAt: addedDuringWake > 0 ? (latest.pendingTrailingUpdatedAt ?? latest.updatedAt) : null,
      updatedAt: nowIso,
    };
    await d.store.put(updatedWatch);
    if (addedDuringWake > 0 && !trailingWakes.has(ck)) {
      armTrailingTimer(
        updatedWatch.provider,
        updatedWatch.channelId,
        updatedWatch.debounceMs,
        updatedWatch.pendingTrailingSummary ?? `Pending ${updatedWatch.provider} event(s) on ${updatedWatch.resource}`,
        updatedWatch.pendingTrailingMeta ?? {},
        0,
        d,
      );
    }
    return { woken: true, deduped: false, debounced: false };
  });
}

// ── Public Webhook Receivers ─────────────────────────────────────────────────

/**
 * Handle `POST /api/crossmodel/webhooks/google/push` for BOTH:
 *  1. Google Calendar push channels (`X-Goog-Channel-ID`, `X-Goog-Resource-ID`,
 *     `X-Goog-Resource-State`, `X-Goog-Channel-Token`)
 *  2. Gmail Cloud Pub/Sub push messages (`body.message.data` base64 JSON with
 *     `emailAddress` + `historyId`, verified via Bearer / `X-Goog-Channel-Token`
 *     / `?token=` against the channel's `secretHash`).
 *
 * Strictly fail-closed: invalid/missing tokens or unknown channels return `401`.
 */
export async function handleGooglePushWebhook(
  req: {
    headers: Record<string, string | string[] | undefined>;
    query?: Record<string, unknown>;
    body?: unknown;
  },
  deps?: EventWatchDeps,
): Promise<PushWebhookOutcome> {
  const d = resolveDeps(deps);
  const bodyObj = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
    ? (req.body as Record<string, unknown>)
    : null;
  const pubsubMessage =
    bodyObj?.message && typeof bodyObj.message === 'object' && !Array.isArray(bodyObj.message)
      ? (bodyObj.message as Record<string, unknown>)
      : null;

  const googResourceState = headerValue(req.headers, 'x-goog-resource-state');
  const googChannelId = headerValue(req.headers, 'x-goog-channel-id');

  // Route 1: Gmail Cloud Pub/Sub push payload
  if (pubsubMessage && typeof pubsubMessage.data === 'string' && !googResourceState) {
    return handleGmailPubSubNotification(req.headers, req.query, pubsubMessage, d);
  }

  // Route 2: Google Calendar channel push headers
  if (googChannelId || googResourceState) {
    return handleGoogleCalendarNotification(req.headers, d);
  }

  return { status: 401, body: { error: 'Unauthorized push notification' }, woken: false };
}

async function handleGoogleCalendarNotification(
  headers: Record<string, string | string[] | undefined>,
  d: ReturnType<typeof resolveDeps>,
): Promise<PushWebhookOutcome> {
  const channelId = headerValue(headers, 'x-goog-channel-id');
  const resourceId = headerValue(headers, 'x-goog-resource-id');
  const resourceState = headerValue(headers, 'x-goog-resource-state');
  const channelToken = headerValue(headers, 'x-goog-channel-token');
  const messageNumber = headerValue(headers, 'x-goog-message-number');

  if (!channelId || !resourceId || !resourceState || !channelToken) {
    return { status: 401, body: { error: 'Unauthorized Calendar push notification' }, woken: false };
  }

  const watch = await d.store.get('google_calendar', channelId);
  if (!watch || !watch.externalId) {
    return { status: 401, body: { error: 'Unauthorized Calendar push notification' }, woken: false };
  }

  if (!timingSafeStringEqual(resourceId, watch.externalId) || !timingSafeSecretMatch(channelToken, watch.secretHash)) {
    return { status: 401, body: { error: 'Unauthorized Calendar push notification' }, woken: false };
  }

  if (resourceState === 'sync' || resourceState === 'not_exists') {
    return {
      status: 200,
      body: { ok: true, state: resourceState, woken: false },
      woken: false,
      provider: 'google_calendar',
      channelId,
    };
  }

  if (watch.expiresAt && Date.parse(watch.expiresAt) < d.nowMs()) {
    return {
      status: 200,
      body: { ok: true, expired: true, woken: false },
      woken: false,
      provider: 'google_calendar',
      channelId,
    };
  }

  const eventKeys = messageNumber ? [`cal:${channelId}:${messageNumber}`] : [];
  const res = await applyDedupeDebounceAndWake(
    watch,
    eventKeys,
    `Calendar "${watch.resource}" reported state "${resourceState}"${messageNumber ? ` (message #${messageNumber})` : ''}`,
    { resourceState, messageNumber },
    d,
  );

  return {
    status: 202,
    body: { accepted: true, ...res },
    ...res,
    provider: 'google_calendar',
    channelId,
  };
}

async function handleGmailPubSubNotification(
  headers: Record<string, string | string[] | undefined>,
  query: Record<string, unknown> | undefined,
  message: Record<string, unknown>,
  d: ReturnType<typeof resolveDeps>,
): Promise<PushWebhookOutcome> {
  const providedToken =
    extractBearerToken(headerValue(headers, 'authorization')) ||
    headerValue(headers, 'x-goog-channel-token') ||
    queryValue(query, 'token');

  if (!providedToken) {
    return { status: 401, body: { error: 'Unauthorized Gmail push notification' }, woken: false };
  }

  let decoded: Record<string, unknown>;
  try {
    const raw = Buffer.from(String(message.data), 'base64').toString('utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { status: 400, body: { error: 'Malformed Gmail Pub/Sub data payload' }, woken: false };
    }
    decoded = parsed as Record<string, unknown>;
  } catch {
    return { status: 400, body: { error: 'Malformed Gmail Pub/Sub data payload' }, woken: false };
  }

  const emailAddress = typeof decoded.emailAddress === 'string' ? decoded.emailAddress.trim().toLowerCase() : '';
  const historyId = decoded.historyId != null ? String(decoded.historyId).trim() : '';
  if (!emailAddress || !historyId) {
    return { status: 400, body: { error: 'Gmail Pub/Sub payload missing emailAddress or historyId' }, woken: false };
  }

  const attrs = message.attributes && typeof message.attributes === 'object' && !Array.isArray(message.attributes)
    ? (message.attributes as Record<string, unknown>)
    : null;
  const explicitChannelId =
    queryValue(query, 'channelId') ||
    (typeof attrs?.channelId === 'string' ? attrs.channelId.trim() : null) ||
    headerValue(headers, 'x-goog-channel-id');

  let watch: StoredEventWatch | null = null;
  if (explicitChannelId) {
    watch = await d.store.get('gmail', explicitChannelId);
  } else {
    const entries = await d.store.listIndex();
    const candidates = entries.filter(
      (e) => e.provider === 'gmail' && (!e.accountEmail || e.accountEmail.toLowerCase() === emailAddress),
    );
    for (const c of candidates) {
      const row = await d.store.get('gmail', c.channelId);
      if (row && timingSafeSecretMatch(providedToken, row.secretHash)) {
        watch = row;
        break;
      }
    }
  }

  if (!watch || !timingSafeSecretMatch(providedToken, watch.secretHash)) {
    return { status: 401, body: { error: 'Unauthorized Gmail push notification' }, woken: false };
  }

  if (watch.accountEmail && watch.accountEmail.toLowerCase() !== emailAddress) {
    return { status: 401, body: { error: 'Unauthorized Gmail push notification' }, woken: false };
  }

  if (watch.expiresAt && Date.parse(watch.expiresAt) < d.nowMs()) {
    return {
      status: 200,
      body: { ok: true, expired: true, woken: false },
      woken: false,
      provider: 'gmail',
      channelId: watch.channelId,
    };
  }

  if (isMonotonicLowerOrEqual(historyId, watch.cursor)) {
    return {
      status: 202,
      body: { accepted: true, deduped: true, debounced: false, woken: false },
      woken: false,
      deduped: true,
      debounced: false,
      provider: 'gmail',
      channelId: watch.channelId,
    };
  }

  const messageId = typeof message.messageId === 'string' ? message.messageId.trim() : '';
  const eventKeys = [
    ...(messageId ? [`gmail-msg:${messageId}`] : []),
    `gmail-hist:${historyId}`,
  ];

  const res = await applyDedupeDebounceAndWake(
    watch,
    eventKeys,
    `New Gmail activity for ${emailAddress} (historyId ${historyId})`,
    { emailAddress, historyId, messageId: messageId || null },
    d,
    historyId,
  );

  return {
    status: 202,
    body: { accepted: true, ...res },
    ...res,
    provider: 'gmail',
    channelId: watch.channelId,
  };
}

/**
 * Handle `POST /api/crossmodel/webhooks/microsoft/push`:
 *  1. Microsoft Graph validation handshake (`?validationToken=...`):
 *     returns `200 text/plain; charset=utf-8` echoing the exact token.
 *  2. Change notification batch (`{ value: [...] }`):
 *     verifies EVERY item's `subscriptionId` and `clientState` via
 *     `crypto.timingSafeEqual` BEFORE triggering any wake (fail-closed `401`
 *     on any invalid/unknown notification), then applies per-channel
 *     deduplication + bounded debounce and returns `202`.
 */
export async function handleMicrosoftPushWebhook(
  req: {
    query?: Record<string, unknown>;
    body?: unknown;
  },
  deps?: EventWatchDeps,
): Promise<PushWebhookOutcome> {
  // 1. Microsoft Graph subscription validation handshake
  const validationToken = queryValue(req.query, 'validationToken');
  if (validationToken !== null) {
    if (validationToken.length > MAX_VALIDATION_TOKEN_LEN || /[\u0000-\u001f\u007f]/.test(validationToken)) {
      return { status: 400, body: { error: 'Invalid validationToken' }, woken: false };
    }
    return {
      status: 200,
      contentType: 'text/plain; charset=utf-8',
      body: validationToken,
      woken: false,
      provider: 'microsoft_graph',
    };
  }

  const d = resolveDeps(deps);
  const bodyObj = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
    ? (req.body as Record<string, unknown>)
    : null;
  const items = Array.isArray(bodyObj?.value) ? bodyObj!.value : null;
  if (!items || items.length === 0 || items.length > MAX_GRAPH_BATCH_ITEMS) {
    return { status: 401, body: { error: 'Unauthorized Microsoft Graph notification' }, woken: false };
  }

  // Verify ALL notifications in the batch fail-closed before waking any channel.
  interface VerifiedItem {
    watch: StoredEventWatch;
    subscriptionId: string;
    changeType: string;
    resource: string;
    resourceDataId: string;
    discriminator: string | null;
  }
  const verified: VerifiedItem[] = [];
  const watchCache = new Map<string, StoredEventWatch>();

  for (const rawItem of items) {
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
      return { status: 401, body: { error: 'Unauthorized Microsoft Graph notification' }, woken: false };
    }
    const item = rawItem as Record<string, unknown>;
    const subscriptionId = typeof item.subscriptionId === 'string' ? item.subscriptionId.trim() : '';
    const clientState = typeof item.clientState === 'string' ? item.clientState : '';
    if (!subscriptionId || !clientState) {
      return { status: 401, body: { error: 'Unauthorized Microsoft Graph notification' }, woken: false };
    }

    let watch = watchCache.get(subscriptionId);
    if (!watch) {
      const loaded = await d.store.get('microsoft_graph', subscriptionId);
      if (!loaded) {
        return { status: 401, body: { error: 'Unauthorized Microsoft Graph notification' }, woken: false };
      }
      watch = loaded;
      watchCache.set(subscriptionId, watch);
    }

    if (!timingSafeSecretMatch(clientState, watch.secretHash)) {
      return { status: 401, body: { error: 'Unauthorized Microsoft Graph notification' }, woken: false };
    }

    const changeType = typeof item.changeType === 'string' && item.changeType.trim() ? item.changeType.trim() : 'updated';
    const resource = typeof item.resource === 'string' ? item.resource.trim() : watch.resource;
    const rd = item.resourceData && typeof item.resourceData === 'object' && !Array.isArray(item.resourceData)
      ? (item.resourceData as Record<string, unknown>)
      : null;
    const resourceDataId = typeof rd?.id === 'string' ? rd.id.trim() : '';

    // Capture a notification-unique version/id/timestamp discriminator so
    // repeated real updates to the same resource are never dropped as duplicates.
    const notifId = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : '';
    const odataEtag = typeof rd?.['@odata.etag'] === 'string' && String(rd['@odata.etag']).trim() ? String(rd['@odata.etag']).trim() : '';
    const etag = typeof rd?.etag === 'string' && rd.etag.trim() ? rd.etag.trim() : '';
    const changeKey = typeof rd?.changeKey === 'string' && rd.changeKey.trim() ? rd.changeKey.trim() : '';
    const lastMod = typeof rd?.lastModifiedDateTime === 'string' && rd.lastModifiedDateTime.trim() ? rd.lastModifiedDateTime.trim() : '';
    const itemTs = typeof item.timestamp === 'string' && item.timestamp.trim() ? item.timestamp.trim() : '';
    const encData = item.encryptedContent && typeof item.encryptedContent === 'object' && typeof (item.encryptedContent as any).data === 'string'
      ? sha256Hex(String((item.encryptedContent as any).data)).slice(0, 16)
      : '';
    const discriminator = notifId || odataEtag || etag || changeKey || lastMod || itemTs || encData || null;

    verified.push({ watch, subscriptionId, changeType, resource, resourceDataId, discriminator });
  }

  // Group verified notifications by channel so a burst batch wakes each channel at most once.
  const grouped = new Map<string, VerifiedItem[]>();
  for (const v of verified) {
    const arr = grouped.get(v.subscriptionId) ?? [];
    arr.push(v);
    grouped.set(v.subscriptionId, arr);
  }

  let wokenAny = false;
  let dedupedAll = true;
  let debouncedAny = false;

  for (const [subId, group] of grouped) {
    const latestWatch = (await d.store.get('microsoft_graph', subId)) ?? group[0].watch;
    if (latestWatch.expiresAt && Date.parse(latestWatch.expiresAt) < d.nowMs()) {
      dedupedAll = false;
      continue;
    }

    const windowBucket = Math.floor(d.nowMs() / Math.max(1_000, latestWatch.debounceMs));
    const eventKeys = group.map(
      (g) => `ms:${subId}:${g.changeType}:${g.resourceDataId || g.resource}:${g.discriminator ?? `b${windowBucket}`}`,
    );
    const changeTypes = [...new Set(group.map((g) => g.changeType))].join(', ');
    const summary = `${group.length} Microsoft Graph ${changeTypes} notification(s) on ${latestWatch.resource}`;

    const res = await applyDedupeDebounceAndWake(
      latestWatch,
      eventKeys,
      summary,
      { subscriptionId: subId, count: group.length, changeTypes },
      d,
    );
    if (res.woken) wokenAny = true;
    if (res.debounced) debouncedAny = true;
    if (!res.deduped) dedupedAll = false;
  }

  return {
    status: 202,
    body: {
      accepted: true,
      woken: wokenAny,
      deduped: dedupedAll && !wokenAny && !debouncedAny,
      debounced: debouncedAny,
    },
    woken: wokenAny,
    deduped: dedupedAll && !wokenAny && !debouncedAny,
    debounced: debouncedAny,
    provider: 'microsoft_graph',
    channelId: verified[0]?.subscriptionId,
  };
}

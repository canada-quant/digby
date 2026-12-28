/**
 * Desktop Sidebar Browser Relay — Redis-backed command & presence channel
 * between any backend/worker box (Box A / Box B / Box C) and the user's open
 * Digby macOS desktop app (`Digby.app ≥ 0.2.1`, native `WKWebView` sidebar).
 *
 * How it works:
 *   1. When Digby.app is open and the user is signed in, the web shell inside
 *      its main WKWebView subscribes to `GET /browser-agent/desktop-sidebar/stream`
 *      (authenticated SSE, same pattern as takeover screencasts).
 *   2. The SSE handler registers `bagent:desktop-sidebar:presence:<userId>` in
 *      Redis (TTL 35s, refreshed every 15s, cleared on disconnect when clientId
 *      matches) and streams any queued commands pushed to
 *      `bagent:desktop-sidebar:cmd:<userId>`.
 *   3. The web shell forwards each command over `window.webkit.messageHandlers.digby`
 *      to native `SidebarBrowserController`, which executes it directly on the
 *      real native Safari/WebKit `WKWebView` (real residential IP, real Safari
 *      fingerprint, persistent local cookies, 120fps native rendering).
 *   4. Native dispatches the JSON result back via `digby:sidebar-agent-result`
 *      and the web shell POSTs it to `POST /browser-agent/desktop-sidebar/result`,
 *      storing it at `bagent:desktop-sidebar:res:<userId>:<cmdId>` for the
 *      awaiting `DesktopSidebarDriver`.
 *
 * Multi-box safe (all state in Redis, process-memory fallback for tests /
 * Redis-less setups) and strictly user-scoped: result keys include `userId`,
 * so one account can never spoof or read another account's command results.
 */

import { randomUUID } from 'crypto';
import { ControlStore, memoryControlStore } from './run-control';

export interface DesktopSidebarPresence {
  clientId: string;
  version: string;
  platform: string;
  deviceName?: string;
  connectedAt: number;
  lastHeartbeatAt: number;
}

export type ActiveClientSurface = 'mac_app' | 'ios' | 'ipados' | 'android' | 'web';

export interface ActiveClientContext {
  surface: ActiveClientSurface;
  browserClientId?: string;
  deviceName?: string;
  at: number;
}

export interface BrowserRoutingPreference {
  mode: 'auto' | 'cloud' | 'client';
  clientId?: string;
}

export interface DesktopSidebarActionPayload {
  name: string;
  url?: string;
  format?: 'text' | 'html' | 'snapshot';
  selector?: string;
  ref?: string;
  element?: string;
  text?: string;
  clear?: boolean;
  submit?: boolean;
  value?: string;
  label?: string;
  index?: number;
  key?: string;
  modifiers?: string[];
  seconds?: number;
  direction?: 'up' | 'down' | 'top' | 'bottom';
  amount?: number;
  instruction?: string;
  reasoning?: string;
  imageFormat?: 'jpeg' | 'png';
  quality?: number;
  // Status banner updates (driving / takeover / idle)
  mode?: 'driving' | 'takeover' | 'idle';
  runId?: string;
  reason?: string;
  // Multi-tab targeting & management (Digby.app ≥ 0.2.6)
  tabIndex?: number;
  tabId?: string;
  activate?: boolean;
  newTab?: boolean;
  background?: boolean;
}

export interface DesktopSidebarCommand {
  cmdId: string;
  userId: string;
  action: DesktopSidebarActionPayload;
  dispatchedAt: number;
  timeoutMs: number;
}

export interface DesktopSidebarResult {
  ok: boolean;
  result?: {
    url?: string;
    title?: string;
    content?: string;
    links?: Array<{ text: string; href: string }>;
    screenshotBase64?: string;
    screenshotMime?: string;
    /** Ticket 3676aa63 — `download` action: the file's raw bytes (base64)
     *  fetched by the Swift sidebar with the web view's own cookies. */
    downloadBase64?: string;
    downloadBytes?: number;
    downloadFilename?: string;
    downloadMime?: string;
    truncated?: boolean;
    /** ping (ticket 14e25b25): web-view health read-back from the Swift JS
     *  round-trip — {jsAlive, isLoading, estimatedProgress}. */
    health?: { jsAlive: boolean; isLoading: boolean; estimatedProgress: number };
    /** restart (ticket 14e25b25): true when the sidebar WKWebView was re-created. */
    restarted?: boolean;
    /** Open tabs snapshot reported by multi-tab Digby.app (≥ 0.2.6). */
    tabs?: Array<{
      index: number;
      id?: string;
      url: string;
      title: string;
      active: boolean;
      isLoading?: boolean;
      agentDriving?: boolean;
    }>;
    /** Active 0-based tab index in `tabs`. */
    activeTabIndex?: number;
  };
  error?: string;
}

export const DESKTOP_SIDEBAR_PRESENCE_TTL_SEC = 35;
export const DESKTOP_SIDEBAR_CMD_TTL_SEC = 120;
export const DESKTOP_SIDEBAR_RES_TTL_SEC = 60;
/** Ticket bb89fe35: how long a "last successful sidebar action" record is
 *  kept for the timeout diagnostic read-back. */
export const DESKTOP_SIDEBAR_LASTOK_TTL_SEC = 86_400;
export const CLIENT_BROWSER_HINT_TTL_SEC = 900;
export const BROWSER_LIVE_ACTIVITY_TTL_SEC = 1_800;
export const BROWSER_ROUTING_PREF_TTL_SEC = 30 * 86_400;
const DEFAULT_RESULT_POLL_MS = 150;

const PRESENCE_KEY = (userId: string) => `bagent:desktop-sidebar:presence:${userId}`;
const CLIENTS_KEY = (userId: string) => `bagent:desktop-sidebar:clients:${userId}`;
const CMD_KEY = (userId: string) => `bagent:desktop-sidebar:cmd:${userId}`;
const CMD_CLIENT_KEY = (userId: string, clientId: string) => `bagent:desktop-sidebar:cmd:${userId}:${clientId}`;
const PENDING_KEY = (userId: string, cmdId: string) => `bagent:desktop-sidebar:pending:${userId}:${cmdId}`;
const RES_KEY = (userId: string, cmdId: string) => `bagent:desktop-sidebar:res:${userId}:${cmdId}`;
const LASTOK_KEY = (userId: string) => `bagent:desktop-sidebar:lastok:${userId}`;
const CHAT_CLIENT_KEY = (userId: string, chatId: string) => `bagent:desktop-sidebar:chat-client:${userId}:${chatId}`;
const USER_CLIENT_KEY = (userId: string) => `bagent:desktop-sidebar:last-active:${userId}`;
const CHAT_CONTEXT_KEY = (userId: string, chatId: string) => `bagent:client-ctx:chat:${userId}:${chatId}`;
const USER_CONTEXT_KEY = (userId: string) => `bagent:client-ctx:user:${userId}`;
const ROUTING_PREF_KEY = (userId: string) => `bagent:routing-pref:${userId}`;
const LIVE_ACTIVITY_KEY = (userId: string, runId: string) => `bagent:live-activity:${userId}:${runId}`;

export function sanitizeClientSurface(raw: unknown): ActiveClientSurface | undefined {
  if (typeof raw !== 'string') return undefined;
  const s = raw.trim().toLowerCase();
  if (s === 'mac_app' || s === 'ios' || s === 'ipados' || s === 'android' || s === 'web') return s;
  return undefined;
}

export function sanitizeDeviceName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  return cleaned || undefined;
}

export function isClientBrowserPlatformMobile(platform?: string): boolean {
  const p = (platform || '').trim().toLowerCase();
  return p === 'ios' || p === 'ipados' || p === 'android';
}

export function clientBrowserDisplayName(platform?: string, deviceName?: string): string {
  const p = (platform || '').trim().toLowerCase();
  const base =
    p === 'ios' ? 'Digby iOS in-app browser'
    : p === 'ipados' ? 'Digby iPad in-app browser'
    : p === 'android' ? 'Digby Android in-app browser'
    : 'Digby macOS sidebar browser';
  const cleanName = sanitizeDeviceName(deviceName);
  return cleanName ? `${base} (${cleanName})` : base;
}

/** Ticket bb89fe35: the most recent sidebar action that completed — the
 *  read-back a stranded run reports ("last successful navigation …"). */
export interface DesktopSidebarLastSuccess {
  action: string;
  url?: string;
  at: number;
}

function redisStore(redis: any): ControlStore {
  return {
    async get(k) { return (await redis.get(k)) ?? null; },
    async set(k, v, ttl) { await redis.set(k, v, { EX: Math.max(1, Math.ceil(ttl)) }); },
    async getDel(k) {
      if (typeof redis.getDel === 'function') return (await redis.getDel(k)) ?? null;
      const [v] = await redis.multi().get(k).del(k).exec();
      return (v as string | null) ?? null;
    },
    async del(k) { await redis.del(k); },
    async rPush(k, v, ttl) { await redis.rPush(k, v); await redis.expire(k, Math.max(1, Math.ceil(ttl))); },
    async lPop(k) { return (await redis.lPop(k)) ?? null; },
  };
}

const fallbackStore = memoryControlStore();
let storeOverride: ControlStore | null = null;

/** Test hook: route all relay reads/writes through a custom store (null restores default). */
export function __setDesktopSidebarStoreForTests(s: ControlStore | null): void {
  storeOverride = s;
}

async function store(): Promise<ControlStore> {
  if (storeOverride) return storeOverride;
  // Unit-test workers without full env must not import config/redis (which
  // loads config/env and calls process.exit(1) when DATABASE_URL is absent).
  if (process.env.JEST_WORKER_ID && !process.env.REDIS_URL) {
    return fallbackStore;
  }
  try {
    const redis = (await import('../../../config/redis')).default as any;
    if (redis?.isOpen) return redisStore(redis);
  } catch { /* Redis unavailable — single-instance fallback */ }
  return fallbackStore;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const PRESENCE_FRESH_MS = (DESKTOP_SIDEBAR_PRESENCE_TTL_SEC + 5) * 1000;

function isFreshPresence(p: DesktopSidebarPresence | null | undefined, now = Date.now()): p is DesktopSidebarPresence {
  if (!p?.clientId) return false;
  return now - (p.lastHeartbeatAt || 0) <= PRESENCE_FRESH_MS;
}

async function readClientsMap(s: ControlStore, userId: string): Promise<Record<string, DesktopSidebarPresence>> {
  const raw = await s.get(CLIENTS_KEY(userId));
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, DesktopSidebarPresence>;
    if (!parsed || typeof parsed !== 'object') return {};
    const now = Date.now();
    const fresh: Record<string, DesktopSidebarPresence> = {};
    for (const [id, p] of Object.entries(parsed)) {
      if (isFreshPresence(p, now)) fresh[id] = p;
    }
    return fresh;
  } catch {
    return {};
  }
}

async function writeClientsMap(
  s: ControlStore,
  userId: string,
  map: Record<string, DesktopSidebarPresence>,
): Promise<void> {
  const keys = Object.keys(map);
  if (keys.length === 0) {
    await s.del(CLIENTS_KEY(userId));
    return;
  }
  await s.set(CLIENTS_KEY(userId), JSON.stringify(map), DESKTOP_SIDEBAR_PRESENCE_TTL_SEC + 10);
}

export async function registerDesktopSidebarPresence(
  userId: string,
  info: { clientId: string; version?: string; platform?: string; deviceName?: string },
): Promise<DesktopSidebarPresence> {
  const s = await store();
  const now = Date.now();
  const cleanDevice = sanitizeDeviceName(info.deviceName);
  const presence: DesktopSidebarPresence = {
    clientId: info.clientId,
    version: (info.version || '0.2.1').slice(0, 32),
    platform: (info.platform || 'mac').slice(0, 32),
    ...(cleanDevice ? { deviceName: cleanDevice } : {}),
    connectedAt: now,
    lastHeartbeatAt: now,
  };
  await s.set(PRESENCE_KEY(userId), JSON.stringify(presence), DESKTOP_SIDEBAR_PRESENCE_TTL_SEC);
  const clients = await readClientsMap(s, userId);
  clients[presence.clientId] = presence;
  await writeClientsMap(s, userId, clients);
  return presence;
}

export async function refreshDesktopSidebarPresence(
  userId: string,
  presence: DesktopSidebarPresence,
): Promise<void> {
  const s = await store();
  const updated: DesktopSidebarPresence = { ...presence, lastHeartbeatAt: Date.now() };
  // Always keep this device fresh in the multi-client registry (mac + iOS + Android).
  const clients = await readClientsMap(s, userId);
  clients[updated.clientId] = updated;
  await writeClientsMap(s, userId, clients);

  // Only refresh the legacy primary slot if we are still the active primary client
  // (a newer window may have taken ownership of the primary slot).
  const raw = await s.get(PRESENCE_KEY(userId));
  if (raw) {
    try {
      const existing = JSON.parse(raw) as DesktopSidebarPresence;
      if (existing.clientId && existing.clientId !== presence.clientId) return;
    } catch { /* overwrite malformed */ }
  }
  await s.set(PRESENCE_KEY(userId), JSON.stringify(updated), DESKTOP_SIDEBAR_PRESENCE_TTL_SEC);
}

export async function clearDesktopSidebarPresence(userId: string, clientId: string): Promise<void> {
  const s = await store();
  const clients = await readClientsMap(s, userId);
  if (clientId in clients) {
    delete clients[clientId];
    await writeClientsMap(s, userId, clients);
  }

  const raw = await s.get(PRESENCE_KEY(userId));
  if (!raw) return;
  try {
    const existing = JSON.parse(raw) as DesktopSidebarPresence;
    if (existing.clientId !== clientId) return; // another live connection owns presence
  } catch { /* delete malformed */ }

  // If another device (e.g. Mac while iPhone just backgrounded) is still live,
  // promote the freshest remaining client into the primary slot immediately.
  const remaining = Object.values(clients).sort((a, b) => (b.lastHeartbeatAt || 0) - (a.lastHeartbeatAt || 0));
  if (remaining.length > 0) {
    await s.set(PRESENCE_KEY(userId), JSON.stringify(remaining[0]), DESKTOP_SIDEBAR_PRESENCE_TTL_SEC);
  } else {
    await s.del(PRESENCE_KEY(userId));
  }
}

export async function getDesktopSidebarPresence(userId: string): Promise<DesktopSidebarPresence | null> {
  if (!userId) return null;
  const s = await store();
  const raw = await s.get(PRESENCE_KEY(userId));
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as DesktopSidebarPresence;
      if (isFreshPresence(parsed)) return parsed;
    } catch { /* fall through to clients map */ }
  }
  const clients = await readClientsMap(s, userId);
  const sorted = Object.values(clients).sort((a, b) => (b.lastHeartbeatAt || 0) - (a.lastHeartbeatAt || 0));
  return sorted[0] ?? null;
}

export async function listDesktopSidebarClients(userId: string): Promise<DesktopSidebarPresence[]> {
  if (!userId) return [];
  const s = await store();
  const clients = await readClientsMap(s, userId);
  const list = Object.values(clients).sort((a, b) => (b.lastHeartbeatAt || 0) - (a.lastHeartbeatAt || 0));
  if (list.length > 0) return list;
  const legacy = await getDesktopSidebarPresence(userId);
  return legacy ? [legacy] : [];
}

/**
 * Record which client browser (e.g. user's iPhone or Mac) initiated an
 * interactive chat turn so browser tasks in that chat drive the device the user
 * is actively holding when multiple devices are connected simultaneously.
 */
export async function noteActiveBrowserClient(
  userId: string,
  clientId: string,
  chatId?: string | null,
): Promise<void> {
  if (!userId || !clientId || !/^[a-zA-Z0-9_-]{8,80}$/.test(clientId)) return;
  try {
    const s = await store();
    await s.set(USER_CLIENT_KEY(userId), clientId, 300);
    if (chatId) {
      await s.set(CHAT_CLIENT_KEY(userId, chatId), clientId, CLIENT_BROWSER_HINT_TTL_SEC);
    }
  } catch { /* best-effort routing hint */ }
}

/**
 * Record the originating surface + optional browserClientId + deviceName on
 * every interactive chat turn so browser AND multi-Mac computer-use routing
 * follow the exact device the user is typing on right now.
 */
export async function noteActiveClientContext(
  userId: string,
  input: {
    surface?: ActiveClientSurface;
    browserClientId?: string;
    deviceName?: string;
  },
  chatId?: string | null,
): Promise<void> {
  if (!userId) return;
  const surface = sanitizeClientSurface(input.surface);
  const validClientId =
    typeof input.browserClientId === 'string' && /^[a-zA-Z0-9_-]{8,80}$/.test(input.browserClientId.trim())
      ? input.browserClientId.trim()
      : undefined;
  const deviceName = sanitizeDeviceName(input.deviceName);
  if (!surface && !validClientId && !deviceName) return;

  try {
    const s = await store();
    const ctx: ActiveClientContext = {
      surface: surface || (validClientId?.startsWith('mb_') ? 'ios' : 'mac_app'),
      ...(validClientId ? { browserClientId: validClientId } : {}),
      ...(deviceName ? { deviceName } : {}),
      at: Date.now(),
    };
    await s.set(USER_CONTEXT_KEY(userId), JSON.stringify(ctx), 300);
    if (chatId) {
      await s.set(CHAT_CONTEXT_KEY(userId, chatId), JSON.stringify(ctx), CLIENT_BROWSER_HINT_TTL_SEC);
    }
    if (validClientId) {
      await s.set(USER_CLIENT_KEY(userId), validClientId, 300);
      if (chatId) {
        await s.set(CHAT_CLIENT_KEY(userId, chatId), validClientId, CLIENT_BROWSER_HINT_TTL_SEC);
      }
    } else if (ctx.surface === 'web') {
      // User switched to a plain web browser tab — clear stale mobile/Mac hints
      // so Auto routing opens the Cloud Browser right inside their active tab
      // instead of invisibly driving an unattended device elsewhere.
      await s.del(USER_CLIENT_KEY(userId));
      if (chatId) await s.del(CHAT_CLIENT_KEY(userId, chatId));
    }
  } catch { /* best-effort routing hint */ }
}

export async function getActiveClientContext(
  userId: string,
  chatId?: string | null,
): Promise<ActiveClientContext | null> {
  if (!userId) return null;
  try {
    const s = await store();
    const parse = (raw: string | null): ActiveClientContext | null => {
      if (!raw) return null;
      const p = JSON.parse(raw) as ActiveClientContext;
      return p && sanitizeClientSurface(p.surface) ? p : null;
    };
    if (chatId) {
      const byChat = parse(await s.get(CHAT_CONTEXT_KEY(userId, chatId)));
      if (byChat) return byChat;
    }
    return parse(await s.get(USER_CONTEXT_KEY(userId)));
  } catch {
    return null;
  }
}

export async function getBrowserRoutingPreference(userId: string): Promise<BrowserRoutingPreference> {
  if (!userId) return { mode: 'auto' };
  try {
    const raw = await (await store()).get(ROUTING_PREF_KEY(userId));
    if (!raw) return { mode: 'auto' };
    const parsed = JSON.parse(raw) as BrowserRoutingPreference;
    if (parsed?.mode === 'cloud') return { mode: 'cloud' };
    if (parsed?.mode === 'client' && typeof parsed.clientId === 'string' && /^[a-zA-Z0-9_-]{8,80}$/.test(parsed.clientId)) {
      return { mode: 'client', clientId: parsed.clientId };
    }
    return { mode: 'auto' };
  } catch {
    return { mode: 'auto' };
  }
}

export async function setBrowserRoutingPreference(
  userId: string,
  pref: BrowserRoutingPreference,
): Promise<BrowserRoutingPreference> {
  const s = await store();
  if (pref.mode === 'cloud') {
    const next: BrowserRoutingPreference = { mode: 'cloud' };
    await s.set(ROUTING_PREF_KEY(userId), JSON.stringify(next), BROWSER_ROUTING_PREF_TTL_SEC);
    return next;
  }
  if (pref.mode === 'client' && typeof pref.clientId === 'string' && /^[a-zA-Z0-9_-]{8,80}$/.test(pref.clientId.trim())) {
    const next: BrowserRoutingPreference = { mode: 'client', clientId: pref.clientId.trim() };
    await s.set(ROUTING_PREF_KEY(userId), JSON.stringify(next), BROWSER_ROUTING_PREF_TTL_SEC);
    return next;
  }
  await s.del(ROUTING_PREF_KEY(userId));
  return { mode: 'auto' };
}

export async function selectDesktopSidebarClient(
  userId: string,
  opts: { preferredClientId?: string; preferredPlatform?: string; chatId?: string | null } = {},
): Promise<DesktopSidebarPresence | null> {
  const clients = await listDesktopSidebarClients(userId);
  if (clients.length === 0) return null;

  // 1. Explicit preferred clientId wins when online.
  if (opts.preferredClientId) {
    const exact = clients.find((c) => c.clientId === opts.preferredClientId);
    if (exact) return exact;
  }

  // 2. Active chat / recent send hint (e.g. chat was sent from iPhone while Mac is also open).
  try {
    const s = await store();
    const chatHint = opts.chatId ? await s.get(CHAT_CLIENT_KEY(userId, opts.chatId)) : null;
    if (chatHint) {
      const matched = clients.find((c) => c.clientId === chatHint);
      if (matched) return matched;
    }
    const userHint = await s.get(USER_CLIENT_KEY(userId));
    if (userHint) {
      const matched = clients.find((c) => c.clientId === userHint);
      if (matched) return matched;
    }
  } catch { /* ignore hint lookup errors */ }

  // 3. Explicit preferred platform if requested.
  if (opts.preferredPlatform) {
    const p = opts.preferredPlatform.toLowerCase();
    const byPlat = clients.find((c) => c.platform.toLowerCase() === p);
    if (byPlat) return byPlat;
  }

  // 4. Default priority when no explicit/chat hint exists: prefer desktop macOS
  // when connected alongside a phone so desktop sessions stay on the big screen;
  // otherwise return the freshest connected mobile client.
  const macClient = clients.find((c) => !isClientBrowserPlatformMobile(c.platform));
  return macClient ?? clients[0];
}

export async function isDesktopSidebarOnline(userId: string, clientId?: string): Promise<boolean> {
  if (clientId) {
    const clients = await listDesktopSidebarClients(userId);
    return clients.some((c) => c.clientId === clientId);
  }
  return (await getDesktopSidebarPresence(userId)) !== null;
}

// ── iOS Live Activity push token store (per browser run, Redis-backed) ──────

export async function registerBrowserLiveActivityToken(
  userId: string,
  runId: string,
  token: string,
): Promise<void> {
  if (!userId || !runId || !/^[0-9a-fA-F]{32,256}$/.test(token.trim())) return;
  await (await store()).set(LIVE_ACTIVITY_KEY(userId, runId), token.trim(), BROWSER_LIVE_ACTIVITY_TTL_SEC);
}

export async function getBrowserLiveActivityToken(userId: string, runId: string): Promise<string | null> {
  if (!userId || !runId) return null;
  try {
    return (await (await store()).get(LIVE_ACTIVITY_KEY(userId, runId))) || null;
  } catch {
    return null;
  }
}

export async function clearBrowserLiveActivityToken(userId: string, runId: string): Promise<void> {
  if (!userId || !runId) return;
  try {
    await (await store()).del(LIVE_ACTIVITY_KEY(userId, runId));
  } catch { /* best-effort */ }
}

function describeAge(ms: number): string {
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))}s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m`;
  return `${Math.round(ms / 3_600_000)}h`;
}

async function recordDesktopSidebarLastSuccess(
  s: ControlStore,
  userId: string,
  action: DesktopSidebarActionPayload,
  result?: DesktopSidebarResult['result'],
): Promise<void> {
  try {
    const rec: DesktopSidebarLastSuccess = {
      action: String(action?.name || 'action'),
      ...(result?.url ? { url: result.url.slice(0, 500) } : {}),
      at: Date.now(),
    };
    await s.set(LASTOK_KEY(userId), JSON.stringify(rec), DESKTOP_SIDEBAR_LASTOK_TTL_SEC);
  } catch { /* diagnostic read-back is best-effort */ }
}

export async function getDesktopSidebarLastSuccess(userId: string): Promise<DesktopSidebarLastSuccess | null> {
  if (!userId) return null;
  try {
    const raw = await (await store()).get(LASTOK_KEY(userId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as DesktopSidebarLastSuccess;
    return parsed && parsed.action ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Ticket bb89fe35 diagnostic read-back. A dispatch timeout used to say only
 * "did not respond within 35s" — which told the user nothing about WHICH
 * side died. The web shell (the SSE presence heartbeat) and the native
 * sidebar WKWebView are separate processes: a hung WebContent process keeps
 * the heartbeat alive while every evaluateJavaScript completion simply never
 * fires (the Swift side has no deadline on those). Pairing the live presence
 * (app version, heartbeat age) with the last action that DID complete lets a
 * stranded run name the actual fault and the recovery that works.
 */
function sidebarTimeoutDiagnostic(
  presence: DesktopSidebarPresence | null,
  last: DesktopSidebarLastSuccess | null,
): string {
  const bits: string[] = [];
  const isMobile = isClientBrowserPlatformMobile(presence?.platform);
  if (presence) {
    const heartbeatAge = Date.now() - (presence.lastHeartbeatAt || presence.connectedAt);
    bits.push(
      `app v${presence.version} on ${presence.platform} is connected (${isMobile ? 'mobile' : 'web-shell'} heartbeat ${describeAge(heartbeatAge)} old) ` +
        `but the native ${isMobile ? 'in-app' : 'sidebar'} browser is not executing commands — its web view is likely hung`,
    );
  } else {
    bits.push(
      isMobile
        ? 'no live mobile browser heartbeat — the Digby mobile app moved to the background or closed mid-task'
        : 'no live sidebar heartbeat — the Digby app window or its sidebar connection closed mid-task',
    );
  }
  bits.push(last
    ? `last successful sidebar action: ${last.action}${last.url ? ` to ${last.url}` : ''} (${describeAge(Date.now() - last.at)} ago)`
    : 'no successful sidebar action recorded in the last 24h');
  bits.push(
    isMobile
      ? 'recovery: keep the Digby mobile app in the foreground while browsing, or retry using Digby’s hosted cloud browser'
      : 'recovery: fully quit and reopen the Digby app (⌘Q) to re-create the sidebar web view — no reinstall is needed',
  );
  return bits.join('; ');
}

/**
 * Ticket bb89fe35 (e6b16c4e parity for the desktop sidebar): a run header
 * must reflect the sidebar's state AT THE END of the run, not at selection
 * time — a sidebar whose connection dropped mid-task reads 'offline …',
 * not a stale 'connected (Digby macOS native sidebar browser)'.
 */
export async function freshDesktopSidebarStatus(
  userId: string,
  fallback: string,
  opts: { targetClientId?: string; platform?: string } = {},
): Promise<string> {
  try {
    const clients = await listDesktopSidebarClients(userId);
    const presence = opts.targetClientId
      ? (clients.find((c) => c.clientId === opts.targetClientId) ?? null)
      : (await getDesktopSidebarPresence(userId));
    const plat = presence?.platform ?? opts.platform ?? 'mac';
    const label = isClientBrowserPlatformMobile(plat)
      ? `${clientBrowserDisplayName(plat)}`
      : 'Digby macOS native sidebar browser';
    if (!presence) {
      return `offline (${label} — app connection lost mid-task; was: ${fallback})`;
    }
    const heartbeatAge = Date.now() - (presence.lastHeartbeatAt || presence.connectedAt);
    return `connected (${label} · app v${presence.version} · heartbeat ${describeAge(heartbeatAge)} old)`;
  } catch {
    return fallback;
  }
}

async function popFromQueue(s: ControlStore, key: string): Promise<DesktopSidebarCommand | null> {
  for (;;) {
    const raw = await s.lPop(key);
    if (!raw) return null;
    try {
      const cmd = JSON.parse(raw) as DesktopSidebarCommand;
      if (!cmd?.cmdId || !cmd?.action) continue;
      if (Date.now() - cmd.dispatchedAt > cmd.timeoutMs) continue; // expired while queued
      return cmd;
    } catch {
      continue;
    }
  }
}

/** Pop the next non-expired queued command for `userId` (and optional `clientId`), or null if queue is empty. */
const inFlightEnqueues = new Map<string, Promise<unknown>>();

export async function popDesktopSidebarCommand(
  userId: string,
  clientId?: string,
): Promise<DesktopSidebarCommand | null> {
  const inflight = inFlightEnqueues.get(userId);
  if (inflight) await inflight.catch(() => {});
  const s = await store();
  if (clientId) {
    const targeted = await popFromQueue(s, CMD_CLIENT_KEY(userId, clientId));
    if (targeted) return targeted;
  }
  return popFromQueue(s, CMD_KEY(userId));
}

export async function submitDesktopSidebarResult(
  userId: string,
  cmdId: string,
  result: DesktopSidebarResult,
): Promise<void> {
  const s = await store();
  // Only store results for an active in-flight command dispatched for this user;
  // unsolicited or already-consumed cmdIds are inert no-ops (no Redis write).
  const pending = await s.get(PENDING_KEY(userId, cmdId));
  if (!pending) return;
  await s.set(RES_KEY(userId, cmdId), JSON.stringify(result), DESKTOP_SIDEBAR_RES_TTL_SEC);
}

/**
 * Push a command to the user's live Digby native client browser (macOS sidebar
 * or iOS/Android in-app browser) and wait for the result. Never throws on
 * timeout — returns `{ ok: false, error }` so callers can handle cleanly.
 */
export async function dispatchDesktopSidebarCommand(
  userId: string,
  action: DesktopSidebarActionPayload,
  timeoutMs = 35_000,
  opts: { pollMs?: number; fireAndForget?: boolean; targetClientId?: string; platform?: string } = {},
): Promise<DesktopSidebarResult> {
  const cmdId = `dsb_${randomUUID()}`;
  const cmd: DesktopSidebarCommand = {
    cmdId,
    userId,
    action,
    dispatchedAt: Date.now(),
    timeoutMs,
  };
  const queueKey = opts.targetClientId ? CMD_CLIENT_KEY(userId, opts.targetClientId) : CMD_KEY(userId);
  // Register synchronously before any `await` so a same-process pop immediately
  // following dispatch waits for the strict PENDING_KEY → rPush sequence.
  const enqueueP = (async () => {
    const s = await store();
    if (!opts.fireAndForget) {
      const pendingTtl = Math.max(DESKTOP_SIDEBAR_CMD_TTL_SEC, Math.ceil(timeoutMs / 1000) + 15);
      await s.set(PENDING_KEY(userId, cmdId), '1', pendingTtl);
    }
    await s.rPush(queueKey, JSON.stringify(cmd), DESKTOP_SIDEBAR_CMD_TTL_SEC);
    return s;
  })();
  const prev = inFlightEnqueues.get(userId);
  const chained = prev ? prev.catch(() => {}).then(() => enqueueP) : enqueueP;
  inFlightEnqueues.set(userId, chained);
  let s: ControlStore;
  try {
    s = await enqueueP;
  } finally {
    if (inFlightEnqueues.get(userId) === chained) inFlightEnqueues.delete(userId);
  }
  if (opts.fireAndForget) return { ok: true };

  const pollMs = Math.max(10, opts.pollMs ?? DEFAULT_RESULT_POLL_MS);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const raw = await s.getDel(RES_KEY(userId, cmdId));
    if (raw) {
      await s.del(PENDING_KEY(userId, cmdId)).catch(() => {});
      try {
        const parsed = JSON.parse(raw) as DesktopSidebarResult;
        // Ticket bb89fe35: remember the last action that completed so a later
        // timeout can report it in the diagnostic read-back.
        if (parsed.ok) await recordDesktopSidebarLastSuccess(s, userId, action, parsed.result);
        return parsed;
      } catch {
        return { ok: false, error: `Malformed response from ${clientBrowserDisplayName(opts.platform)}.` };
      }
    }
    await sleep(Math.min(pollMs, Math.max(10, deadline - Date.now())));
  }
  await s.del(PENDING_KEY(userId, cmdId)).catch(() => {});
  // Ticket bb89fe35: keep the signature sentence FIRST (glm-loop matches it
  // for the connected-but-unresponsive early abort), then the read-back.
  const clients = await listDesktopSidebarClients(userId).catch(() => [] as DesktopSidebarPresence[]);
  const presence = opts.targetClientId
    ? (clients.find((c) => c.clientId === opts.targetClientId) ?? null)
    : (await getDesktopSidebarPresence(userId).catch(() => null));
  const last = await getDesktopSidebarLastSuccess(userId).catch(() => null);
  const plat = presence?.platform ?? opts.platform ?? 'mac';
  const name = clientBrowserDisplayName(plat);
  const hint = isClientBrowserPlatformMobile(plat)
    ? 'make sure the Digby app is in the foreground'
    : 'make sure the Digby app window is open';
  return {
    ok: false,
    error:
      `${name} did not respond within ${Math.round(timeoutMs / 1000)}s (${hint}). ` +
      `[diagnostic: ${sidebarTimeoutDiagnostic(presence, last)}]`,
  };
}

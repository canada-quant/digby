/**
 * Multi-box standalone Cloud Browser session affinity & cross-box profile sync.
 *
 * Production runs behind an ALB across Box A + Box B (web) and Box C (coding
 * workers), each with its own local `digby-browser-service` container, all
 * sharing ONE Redis instance on Box A.
 *
 * Without affinity, consecutive sidebar requests (`open` → `navigate` → `back`
 * → `input` → `stream`) round-robin across Box A and Box B and hit two
 * separate Chromium contexts.
 *
 * This module pins each active standalone session (`user:<userId>`) to the
 * single owning backend process via Redis:
 *   - Same-box requests run directly against local `browser-service:3100`.
 *   - Other-box requests relay through Redis to the owning process's active
 *     pump (35ms poll, zero idle cost once the session closes or idles out).
 *   - Encrypted Playwright `storageState` snapshots sync to Redis so logins
 *     completed in the sidebar on Box A are automatically hydrated when an
 *     agent `browser_task` runs on Box A, Box B, or Box C.
 */

import { reduceErrorText, reduceObsUrls } from './report-guard';
import { randomUUID } from 'crypto';
import logger from '../../../utils/logger';
import { getControlStore, PROCESS_INSTANCE_ID } from './run-control';
import { sessionBrowserAction, type SessionBrowserTab } from './session-browser-client';
import type { LiveViewFrame } from './types';

const OWNER_KEY = (userId: string) => `bagent:sbrowser:owner:${userId}`;
const CMD_KEY = (instanceId: string, userId: string) => `bagent:sbrowser:cmd:${instanceId}:${userId}`;
const RES_KEY = (cmdId: string) => `bagent:sbrowser:res:${cmdId}`;
const FRAME_KEY = (userId: string) => `bagent:sbrowser:frame:${userId}`;
const VIEWER_KEY = (userId: string) => `bagent:sbrowser:viewing:${userId}`;
const STATE_KEY = (userId: string) => `bagent:sbrowser:state:${userId}`;

const OWNER_TTL_SEC = 10 * 60;
const OWNER_STALE_MS = 20_000;
const PUMP_IDLE_MS = 5 * 60_000;
const STATE_TTL_SEC = 7 * 24 * 60 * 60;

export interface SessionOwnerRecord {
  ownerInstanceId: string;
  heartbeatAt: number;
  lastActivityAt: number;
}

export interface SessionRelayRequest {
  id: string;
  op: 'status' | 'open' | 'navigate' | 'input' | 'frame' | 'reset';
  body?: Record<string, unknown>;
}

export interface SessionRelayResponse {
  status: number;
  data?: Record<string, unknown>;
  error?: string;
}

export interface RelayedSessionFrame extends LiveViewFrame {
  ts: number;
}

export type LocalSessionExecutor = (
  userId: string,
  op: SessionRelayRequest['op'],
  body?: Record<string, unknown>,
) => Promise<SessionRelayResponse>;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function getSessionOwner(userId: string): Promise<SessionOwnerRecord | null> {
  const raw = await (await getControlStore()).get(OWNER_KEY(userId));
  if (!raw) return null;
  try { return JSON.parse(raw) as SessionOwnerRecord; } catch { return null; }
}

export function isLiveRemoteOwner(owner: SessionOwnerRecord | null, now = Date.now()): owner is SessionOwnerRecord {
  return Boolean(
    owner
    && owner.ownerInstanceId
    && owner.ownerInstanceId !== PROCESS_INSTANCE_ID
    && now - owner.heartbeatAt < OWNER_STALE_MS,
  );
}

async function writeOwner(userId: string, lastActivityAt: number): Promise<void> {
  const rec: SessionOwnerRecord = {
    ownerInstanceId: PROCESS_INSTANCE_ID,
    heartbeatAt: Date.now(),
    lastActivityAt,
  };
  await (await getControlStore()).set(OWNER_KEY(userId), JSON.stringify(rec), OWNER_TTL_SEC);
}

export async function releaseSessionOwner(userId: string): Promise<void> {
  stopLocalSessionPump(userId);
  const s = await getControlStore();
  await Promise.all([
    s.del(OWNER_KEY(userId)),
    s.del(CMD_KEY(PROCESS_INSTANCE_ID, userId)),
    s.del(FRAME_KEY(userId)),
    s.del(VIEWER_KEY(userId)),
  ]);
}

export async function publishSessionFrame(userId: string, frame: LiveViewFrame | null | undefined): Promise<void> {
  if (!frame?.screenshotBase64) return;
  const safe = reduceObsUrls(frame);
  const payload: RelayedSessionFrame = {
    screenshotBase64: safe.screenshotBase64,
    mime: safe.mime || 'image/jpeg',
    url: safe.url,
    ...(safe.tabs ? { tabs: safe.tabs } : {}),
    ...(typeof frame.proxyUsed === 'boolean' ? { proxyUsed: frame.proxyUsed } : {}),
    ts: Date.now(),
  };
  await (await getControlStore()).set(FRAME_KEY(userId), JSON.stringify(payload), 60).catch(() => {});
}

export async function getRelayedSessionFrame(userId: string): Promise<RelayedSessionFrame | null> {
  const raw = await (await getControlStore()).get(FRAME_KEY(userId)).catch(() => null);
  if (!raw) return null;
  try { return JSON.parse(raw) as RelayedSessionFrame; } catch { return null; }
}

export async function markSessionViewer(userId: string): Promise<void> {
  await (await getControlStore()).set(VIEWER_KEY(userId), '1', 12).catch(() => {});
}

// ── Active per-user local pumps (only while a user's standalone session is open) ─

interface LocalPump {
  lastActivityAt: number;
  stopped: boolean;
  timer: NodeJS.Timeout | null;
}

const activePumps = new Map<string, LocalPump>();

export function stopLocalSessionPump(userId: string): void {
  const p = activePumps.get(userId);
  if (!p) return;
  p.stopped = true;
  if (p.timer) clearTimeout(p.timer);
  activePumps.delete(userId);
}

export function __stopAllSessionPumpsForTests(): void {
  for (const uid of [...activePumps.keys()]) stopLocalSessionPump(uid);
}

export async function ensureLocalSessionPump(userId: string, executor: LocalSessionExecutor): Promise<boolean> {
  const existing = activePumps.get(userId);
  if (existing && !existing.stopped) {
    existing.lastActivityAt = Date.now();
    await writeOwner(userId, existing.lastActivityAt).catch(() => {});
    return false;
  }

  const pump: LocalPump = { lastActivityAt: Date.now(), stopped: false, timer: null };
  activePumps.set(userId, pump);
  await writeOwner(userId, pump.lastActivityAt).catch(() => {});

  let lastHeartbeatAt = Date.now();
  let lastFramePushAt = 0;

  const tick = async () => {
    if (pump.stopped) return;
    try {
      const s = await getControlStore();
      // Drain queued remote commands from sibling web boxes behind the ALB.
      for (let i = 0; i < 8; i++) {
        if (pump.stopped) return;
        const raw = await s.lPop(CMD_KEY(PROCESS_INSTANCE_ID, userId)).catch(() => null);
        if (!raw) break;
        let cmd: SessionRelayRequest;
        try { cmd = JSON.parse(raw) as SessionRelayRequest; } catch { continue; }
        pump.lastActivityAt = Date.now();
        let resp: SessionRelayResponse;
        try {
          resp = await executor(userId, cmd.op, cmd.body);
          if (resp?.error) resp = { ...resp, error: reduceErrorText(resp.error).slice(0, 200) };
        } catch (e: any) {
          resp = { status: 500, error: reduceErrorText(e?.message || e).slice(0, 200) };
        }
        await s.set(RES_KEY(cmd.id), JSON.stringify(resp), 30).catch(() => {});
        if (cmd.op === 'reset') {
          await releaseSessionOwner(userId).catch(() => {});
          return;
        }
      }

      const now = Date.now();
      const hasViewer = Boolean(await s.get(VIEWER_KEY(userId)).catch(() => null));
      if (hasViewer) pump.lastActivityAt = now;

      if (now - pump.lastActivityAt >= PUMP_IDLE_MS) {
        await releaseSessionOwner(userId).catch(() => {});
        return;
      }

      if (now - lastHeartbeatAt >= 5_000) {
        lastHeartbeatAt = now;
        await writeOwner(userId, pump.lastActivityAt).catch(() => {});
      }

      // While a remote web box is streaming SSE for this user, push fresh JPEG frames.
      if (hasViewer && now - lastFramePushAt >= 400) {
        lastFramePushAt = now;
        const shot = await sessionBrowserAction(
          `user:${userId}`,
          { name: 'screenshot', imageFormat: 'jpeg', quality: 72 },
          10_000,
        ).catch(() => null);
        if (shot?.ok && shot.screenshotBase64) {
          await publishSessionFrame(userId, {
            screenshotBase64: shot.screenshotBase64,
            mime: shot.mime || 'image/jpeg',
            url: shot.url,
            tabs: shot.tabs as SessionBrowserTab[] | undefined,
            ...(typeof shot.proxyUsed === 'boolean' ? { proxyUsed: shot.proxyUsed } : {}),
          });
        }
      }
    } catch {
      /* best-effort pump tick */
    }
    if (!pump.stopped) {
      pump.timer = setTimeout(() => void tick(), 35);
      pump.timer.unref?.();
    }
  };

  pump.timer = setTimeout(() => void tick(), 35);
  pump.timer.unref?.();
  return true;
}

/**
 * Route a standalone Cloud Browser operation to the owning box if a live remote
 * box currently owns this user's browser; otherwise claim/run locally.
 */
export async function dispatchSessionOp(
  userId: string,
  op: SessionRelayRequest['op'],
  body: Record<string, unknown> | undefined,
  localExecutor: LocalSessionExecutor,
  opts: { claimIfUnowned?: boolean; timeoutMs?: number } = {},
): Promise<SessionRelayResponse> {
  const owner = await getSessionOwner(userId).catch(() => null);
  if (isLiveRemoteOwner(owner)) {
    const id = randomUUID();
    const s = await getControlStore();
    await s.rPush(CMD_KEY(owner.ownerInstanceId, userId), JSON.stringify({ id, op, ...(body ? { body } : {}) }), 60);
    const timeoutMs = opts.timeoutMs ?? (op === 'open' || op === 'navigate' ? 65_000 : 15_000);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const raw = await s.getDel(RES_KEY(id)).catch(() => null);
      if (raw) {
        try { return JSON.parse(raw) as SessionRelayResponse; } catch { break; }
      }
      await sleep(30);
    }
    // Owner went quiet mid-command — fall through and take over locally.
    logger.warn(`cloud-browser relay: owner ${owner.ownerInstanceId} timed out on ${op} for user ${userId} — taking over locally`);
  }

  if (opts.claimIfUnowned !== false && op !== 'reset' && op !== 'status') {
    const newlyClaimed = !activePumps.has(userId);
    if (newlyClaimed) {
      // Guarded like every other hydration: starting the standalone session must
      // not close tabs that other runs have open in the shared context.
      await hydrateSharedProfileState(userId, false, { onlyWhenEmpty: true }).catch(() => {});
    }
    await ensureLocalSessionPump(userId, localExecutor);
  }
  const resp = await localExecutor(userId, op, body);
  if (op === 'reset') {
    await releaseSessionOwner(userId).catch(() => {});
    await clearSharedProfileState(userId).catch(() => {});
  }
  return resp;
}

// ── Cross-box encrypted Playwright storageState sync (Box A ↔ Box B ↔ Box C) ─

const hydratedUsers = new Set<string>();

/** Export this user's local browser cookies/localStorage and store encrypted in Redis. */
export async function saveSharedProfileState(userId: string): Promise<void> {
  if (!userId) return;
  try {
    const res = await sessionBrowserAction(`user:${userId}`, { name: 'export_state' }, 10_000);
    if (!res.ok || !res.content) return;
    const { encryptValue } = await import('../coding/credentials.service');
    const enc = encryptValue(res.content);
    await (await getControlStore()).set(STATE_KEY(userId), enc, STATE_TTL_SEC);
    // This process already holds the latest state locally — never self-rehydrate and wipe page history.
    hydratedUsers.add(userId);
  } catch { /* best-effort: local disk persistence still holds it */ }
}

const inflightHydrations = new Map<string, Promise<boolean>>();

/** Hydrate this user's encrypted cookies/localStorage from Redis into local browser-service.
 *  Concurrent callers for one user share a single in-flight hydration. */
export async function hydrateSharedProfileState(
  userId: string,
  force = false,
  opts: { onlyWhenEmpty?: boolean } = {},
): Promise<boolean> {
  // In-flight calls are shared per user AND per import mode: a guarded
  // (`onlyWhenEmpty`) caller must never join an unguarded import, which
  // closes the whole shared context (ticket c8c54edb, review K1).
  const modeKey = `${userId}:${opts.onlyWhenEmpty ? 'guarded' : 'plain'}`;
  const running = inflightHydrations.get(modeKey);
  if (running) return running;
  const p = hydrateNow(userId, force, opts).finally(() => inflightHydrations.delete(modeKey));
  inflightHydrations.set(modeKey, p);
  return p;
}

async function hydrateNow(userId: string, force: boolean, opts: { onlyWhenEmpty?: boolean }): Promise<boolean> {
  if (!userId) return false;
  if (!force && hydratedUsers.has(userId)) return false;
  try {
    const enc = await (await getControlStore()).get(STATE_KEY(userId));
    if (!enc) return false;
    const { decryptValue } = await import('../coding/credentials.service');
    const stateJson = decryptValue(enc);
    if (!stateJson) return false;
    // `onlyWhenEmpty` (ticket c8c54edb): the service applies the state only while
    // no tab is open in the shared context — importing replaces the whole
    // context and must never close another run's tab.
    const res = await sessionBrowserAction(`user:${userId}`, { name: 'import_state', stateJson, ...(opts.onlyWhenEmpty ? { onlyWhenEmpty: true } : {}) }, 15_000);
    if (res.ok) {
      hydratedUsers.add(userId);
      return true;
    }
  } catch { /* best-effort */ }
  return false;
}

export async function clearSharedProfileState(userId: string): Promise<void> {
  hydratedUsers.delete(userId);
  await (await getControlStore()).del(STATE_KEY(userId)).catch(() => {});
}

export function __resetHydratedForTests(): void {
  hydratedUsers.clear();
}

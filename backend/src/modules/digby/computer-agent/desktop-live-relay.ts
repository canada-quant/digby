/**
 * Desktop Live Relay — multi-box safe (Box A / Box B / Box C) Redis Pub/Sub
 * + Presence command channel for native `Digby.app` WebSocket connections.
 *
 * Unlike `imessage-agent`'s 1000ms Redis LPOP long-poll (which adds ~1–2s of
 * pure polling overhead plus a second round-trip for every post-action
 * screenshot), Desktop Live pushes commands and results over Redis Pub/Sub
 * (<5ms cross-box wakeup) straight down the live `URLSessionWebSocketTask`.
 *
 * Keyless Jest safety: when `JEST_WORKER_ID` is set without `REDIS_URL`, falls
 * back to an in-process EventEmitter bus so unit tests never import
 * `config/redis` (which exits on missing env).
 */

import { randomUUID } from 'crypto';
import { EventEmitter } from 'events';

export interface DesktopLivePresence {
  userId: string;
  deviceId: string;
  deviceName: string;
  platform: 'darwin';
  version: string;
  capabilities: string[];
  accessibility: boolean;
  screenRecording: boolean;
  connectedAt: number;
  lastHeartbeatAt: number;
}

export interface DesktopLiveCommandEnvelope {
  cmdId: string;
  userId: string;
  deviceId: string;
  action: Record<string, unknown>;
  dispatchedAt: number;
  timeoutMs: number;
}

export type DesktopLiveResultPayload = Record<string, unknown> & {
  ok: boolean;
  error?: string;
};

export const DESKTOP_LIVE_PRESENCE_TTL_SEC = 45;
export const DESKTOP_LIVE_DEVICES_TTL_SEC = 180;
export const DESKTOP_LIVE_DEFAULT_TIMEOUT_MS = 25_000;

const PRESENCE_KEY = (userId: string, deviceId: string) =>
  `dlive:presence:${userId}:${deviceId}`;
const DEVICES_SET_KEY = (userId: string) => `dlive:devices:${userId}`;
const CMD_CHANNEL = (userId: string, deviceId: string) =>
  `dlive:cmd:${userId}:${deviceId}`;
const CANCEL_CHANNEL = (userId: string, deviceId: string) =>
  `dlive:cancel:${userId}:${deviceId}`;
const RES_CHANNEL = (userId: string, cmdId: string) =>
  `dlive:res:${userId}:${cmdId}`;

export interface DesktopLiveBus {
  setPresence(presence: DesktopLivePresence, ttlSec: number): Promise<void>;
  deletePresence(userId: string, deviceId: string): Promise<void>;
  listPresences(userId: string): Promise<DesktopLivePresence[]>;
  publish(channel: string, message: string): Promise<void>;
  subscribe(channel: string, handler: (message: string) => void): Promise<() => Promise<void>>;
}

/** In-memory bus used in keyless unit tests and Redis-less local runs. */
export class MemoryDesktopLiveBus implements DesktopLiveBus {
  private readonly presences = new Map<string, { data: DesktopLivePresence; expiresAt: number }>();
  private readonly userDevices = new Map<string, Set<string>>();
  private readonly emitter = new EventEmitter();

  constructor() {
    this.emitter.setMaxListeners(500);
  }

  async setPresence(presence: DesktopLivePresence, ttlSec: number): Promise<void> {
    const key = PRESENCE_KEY(presence.userId, presence.deviceId);
    this.presences.set(key, {
      data: { ...presence },
      expiresAt: Date.now() + ttlSec * 1000,
    });
    let set = this.userDevices.get(presence.userId);
    if (!set) {
      set = new Set<string>();
      this.userDevices.set(presence.userId, set);
    }
    set.add(presence.deviceId);
  }

  async deletePresence(userId: string, deviceId: string): Promise<void> {
    this.presences.delete(PRESENCE_KEY(userId, deviceId));
    this.userDevices.get(userId)?.delete(deviceId);
  }

  async listPresences(userId: string): Promise<DesktopLivePresence[]> {
    const now = Date.now();
    const ids = this.userDevices.get(userId);
    if (!ids || ids.size === 0) return [];
    const out: DesktopLivePresence[] = [];
    for (const deviceId of [...ids]) {
      const entry = this.presences.get(PRESENCE_KEY(userId, deviceId));
      if (!entry || entry.expiresAt <= now) {
        this.presences.delete(PRESENCE_KEY(userId, deviceId));
        ids.delete(deviceId);
        continue;
      }
      out.push({ ...entry.data });
    }
    return out;
  }

  async publish(channel: string, message: string): Promise<void> {
    // Deliver asynchronously on next microtask/tick to mimic real Pub/Sub semantics.
    setImmediate(() => {
      this.emitter.emit(channel, message);
    });
  }

  async subscribe(channel: string, handler: (message: string) => void): Promise<() => Promise<void>> {
    this.emitter.on(channel, handler);
    return async () => {
      this.emitter.off(channel, handler);
    };
  }

  clear(): void {
    this.presences.clear();
    this.userDevices.clear();
    this.emitter.removeAllListeners();
  }
}

const memoryBus = new MemoryDesktopLiveBus();
let customBusOverride: DesktopLiveBus | null = null;

/** Test hook: inject a custom or isolated in-memory bus. */
export function setDesktopLiveBusForTests(bus: DesktopLiveBus | null): void {
  customBusOverride = bus;
}

export function getMemoryDesktopLiveBusForTests(): MemoryDesktopLiveBus {
  return memoryBus;
}

// Lazy singleton Redis Pub/Sub adapter (never touches config/redis in keyless Jest tests)
let redisBusPromise: Promise<DesktopLiveBus | null> | null = null;

async function resolveBus(): Promise<DesktopLiveBus> {
  if (customBusOverride) return customBusOverride;
  if (process.env.JEST_WORKER_ID && !process.env.REDIS_URL) {
    return memoryBus;
  }
  if (!redisBusPromise) {
    redisBusPromise = createRedisDesktopLiveBus().catch((err) => {
      console.warn(`desktop-live-relay: Redis bus unavailable, falling back to memory bus: ${err?.message ?? err}`);
      redisBusPromise = null;
      return null;
    });
  }
  const bus = await redisBusPromise;
  return bus ?? memoryBus;
}

async function createRedisDesktopLiveBus(): Promise<DesktopLiveBus | null> {
  const mod = await import('../../../config/redis');
  const client: any = mod.default;
  if (!client || (typeof client.isReady === 'boolean' && !client.isReady) || client.isOpen === false) {
    return null;
  }

  const sub: any = client.duplicate();
  sub.on('error', (err: any) => {
    console.warn(`desktop-live-relay subscriber error: ${err?.message ?? err}`);
  });
  await sub.connect();

  const channelHandlers = new Map<string, Set<(msg: string) => void>>();

  return {
    async setPresence(presence, ttlSec) {
      const pKey = PRESENCE_KEY(presence.userId, presence.deviceId);
      const sKey = DEVICES_SET_KEY(presence.userId);
      await client.set(pKey, JSON.stringify(presence), { EX: Math.max(5, ttlSec) });
      await client.sAdd(sKey, presence.deviceId);
      await client.expire(sKey, DESKTOP_LIVE_DEVICES_TTL_SEC);
    },

    async deletePresence(userId, deviceId) {
      await client.del(PRESENCE_KEY(userId, deviceId));
      await client.sRem(DEVICES_SET_KEY(userId), deviceId);
    },

    async listPresences(userId) {
      const sKey = DEVICES_SET_KEY(userId);
      const members: string[] = await client.sMembers(sKey);
      if (!Array.isArray(members) || members.length === 0) return [];
      const keys = members.map((id) => PRESENCE_KEY(userId, id));
      const rawValues: Array<string | null> = await client.mGet(keys);
      const out: DesktopLivePresence[] = [];
      const staleIds: string[] = [];
      for (let i = 0; i < members.length; i++) {
        const raw = rawValues[i];
        if (!raw) {
          staleIds.push(members[i]);
          continue;
        }
        try {
          const parsed = JSON.parse(raw) as DesktopLivePresence;
          if (parsed && parsed.userId === userId && parsed.deviceId) {
            out.push(parsed);
          }
        } catch {
          staleIds.push(members[i]);
        }
      }
      if (staleIds.length > 0) {
        await client.sRem(sKey, staleIds).catch(() => undefined);
      }
      return out;
    },

    async publish(channel, message) {
      await client.publish(channel, message);
    },

    async subscribe(channel, handler) {
      let set = channelHandlers.get(channel);
      const isFirst = !set;
      if (!set) {
        set = new Set();
        channelHandlers.set(channel, set);
      }
      set.add(handler);
      if (isFirst) {
        await sub.subscribe(channel, (msg: string) => {
          const current = channelHandlers.get(channel);
          if (!current) return;
          for (const fn of [...current]) {
            try {
              fn(msg);
            } catch (err: any) {
              console.warn(`desktop-live-relay handler error on ${channel}: ${err?.message ?? err}`);
            }
          }
        });
      }
      return async () => {
        const current = channelHandlers.get(channel);
        if (!current) return;
        current.delete(handler);
        if (current.size === 0) {
          channelHandlers.delete(channel);
          await sub.unsubscribe(channel).catch(() => undefined);
        }
      };
    },
  };
}

// ── Public Relay API ─────────────────────────────────────────────────────────

export async function registerDesktopLiveDevice(
  presence: DesktopLivePresence,
  ttlSec = DESKTOP_LIVE_PRESENCE_TTL_SEC,
): Promise<void> {
  const bus = await resolveBus();
  await bus.setPresence(presence, ttlSec);
}

export async function heartbeatDesktopLiveDevice(
  presence: DesktopLivePresence,
  ttlSec = DESKTOP_LIVE_PRESENCE_TTL_SEC,
): Promise<void> {
  const bus = await resolveBus();
  await bus.setPresence({ ...presence, lastHeartbeatAt: Date.now() }, ttlSec);
}

export async function unregisterDesktopLiveDevice(userId: string, deviceId: string): Promise<void> {
  const bus = await resolveBus();
  await bus.deletePresence(userId, deviceId);
}

export async function listDesktopLiveDevices(userId: string): Promise<DesktopLivePresence[]> {
  const bus = await resolveBus();
  const list = await bus.listPresences(userId);
  return list.sort((a, b) => b.lastHeartbeatAt - a.lastHeartbeatAt);
}

export async function subscribeDesktopLiveCommands(
  userId: string,
  deviceId: string,
  onCommand: (cmd: DesktopLiveCommandEnvelope) => void,
  onCancel?: () => void,
): Promise<() => Promise<void>> {
  const bus = await resolveBus();
  const unsubCmd = await bus.subscribe(CMD_CHANNEL(userId, deviceId), (raw) => {
    try {
      const parsed = JSON.parse(raw) as DesktopLiveCommandEnvelope;
      if (parsed && parsed.cmdId && parsed.userId === userId && parsed.deviceId === deviceId) {
        onCommand(parsed);
      }
    } catch {
      // Ignore malformed frames
    }
  });
  const unsubCancel = onCancel
    ? await bus.subscribe(CANCEL_CHANNEL(userId, deviceId), () => onCancel())
    : async () => undefined;

  return async () => {
    await unsubCmd();
    await unsubCancel();
  };
}

export async function publishDesktopLiveResult(
  userId: string,
  cmdId: string,
  result: DesktopLiveResultPayload,
): Promise<void> {
  const bus = await resolveBus();
  await bus.publish(RES_CHANNEL(userId, cmdId), JSON.stringify({ cmdId, result }));
}

export async function sendDesktopLiveCancel(userId: string, deviceId: string): Promise<void> {
  const bus = await resolveBus();
  await bus.publish(CANCEL_CHANNEL(userId, deviceId), JSON.stringify({ ts: Date.now() }));
}

/**
 * Push one action to a connected `Digby.app` over Redis Pub/Sub and await its
 * single-round-trip result (action outcome + settled redacted screenshot + AX).
 * Subscribes to the reply channel BEFORE publishing the command (zero race).
 */
export async function dispatchDesktopLiveCommand(
  userId: string,
  deviceId: string,
  action: Record<string, unknown>,
  timeoutMs = DESKTOP_LIVE_DEFAULT_TIMEOUT_MS,
): Promise<DesktopLiveResultPayload> {
  const bus = await resolveBus();
  const cmdId = `dl_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const envelope: DesktopLiveCommandEnvelope = {
    cmdId,
    userId,
    deviceId,
    action,
    dispatchedAt: Date.now(),
    timeoutMs,
  };

  return new Promise<DesktopLiveResultPayload>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let unsubscribe: (() => Promise<void>) | null = null;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (unsubscribe) {
        const u = unsubscribe;
        unsubscribe = null;
        void u().catch(() => undefined);
      }
    };

    const finishOk = (res: DesktopLiveResultPayload) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(res);
    };

    const finishErr = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    timer = setTimeout(() => {
      finishErr(new Error(`Desktop Live command '${String(action.name ?? 'unknown')}' timed out after ${timeoutMs}ms`));
    }, Math.max(500, timeoutMs));

    void bus
      .subscribe(RES_CHANNEL(userId, cmdId), (raw) => {
        try {
          const parsed = JSON.parse(raw) as { cmdId?: string; result?: DesktopLiveResultPayload };
          if (parsed && parsed.cmdId === cmdId && parsed.result) {
            finishOk(parsed.result);
          }
        } catch {
          // Ignore malformed reply
        }
      })
      .then((unsub) => {
        if (settled) {
          void unsub().catch(() => undefined);
          return;
        }
        unsubscribe = unsub;
        return bus.publish(CMD_CHANNEL(userId, deviceId), JSON.stringify(envelope));
      })
      .catch((err) => {
        finishErr(err instanceof Error ? err : new Error(String(err)));
      });
  });
}

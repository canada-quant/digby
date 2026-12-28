/**
 * Desktop Live WebSocket Server — persistent bidirectional channel between
 * `Digby.app` (macOS Swift native) and Digby's Express HTTP server.
 *
 *   wss://<host>/api/digby/desktop-live/ws
 *   wss://<host>/api/digby/desktop-live/ws
 *
 * Security invariants:
 *   - Authenticates every upgrade request BEFORE completing the WebSocket
 *     handshake using `Authorization: Bearer <accessToken>` verified via
 *     `verifyAccessToken()` — rejects missing/invalid JWTs with HTTP 401.
 *   - Never accepts tokens in URL query parameters (prevents access-log leaks).
 *   - Strictly user-scoped: a socket can only register presence, receive
 *     commands, and publish results under its authenticated `userId`.
 *   - Caps live connections per process and enforces a 10s `hello` handshake
 *     timeout so idle/rogue sockets cannot pin server resources.
 */

import type { IncomingMessage, Server } from 'http';
import type { Duplex } from 'stream';
import { WebSocketServer } from 'ws';
import {
  DesktopLivePresence,
  DesktopLiveResultPayload,
  heartbeatDesktopLiveDevice,
  publishDesktopLiveResult,
  registerDesktopLiveDevice,
  subscribeDesktopLiveCommands,
  unregisterDesktopLiveDevice,
} from './desktop-live-relay';
import {
  DesktopLiveSession,
  type DesktopLiveSessionDeps,
  type LiveSessionMode,
} from './desktop-live-session';

export const DESKTOP_LIVE_WS_PATH_RE =
  /^\/api\/digby\/desktop-live\/ws\/?(?:\?.*)?$/i;

const HELLO_TIMEOUT_MS = 10_000;
const MAX_SESSIONS_PER_PROCESS = 500;
const MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;

// ── Binary WebSocket Frame Codec (13-byte DL v1 Header) ──────────────────────
// Wire layout (big-endian):
//   [0..1]  Magic "DL" (0x44, 0x4C)
//   [2]     Version = 0x01
//   [3]     FrameType (0x01 = screenshot JPEG result, 0x02 = zoom crop JPEG, 0x03 = PCM)
//   [4]     Flags
//   [5..8]  uint32BE metadata JSON length (UTF-8)
//   [9..12] uint32BE binary payload length (raw JPEG/PCM bytes)
export const BINARY_LIVE_FRAME_HEADER_BYTES = 13;
export const BINARY_FRAME_MAGIC_0 = 0x44; // 'D'
export const BINARY_FRAME_MAGIC_1 = 0x4c; // 'L'
export const BINARY_FRAME_VERSION = 0x01;

export type BinaryLiveFrameType = 0x01 | 0x02 | 0x03;

export interface DecodedBinaryLiveFrame {
  frameType: BinaryLiveFrameType;
  flags: number;
  metadata: Record<string, unknown>;
  payload: Buffer;
}

export function encodeBinaryLiveFrame(
  frameType: BinaryLiveFrameType,
  metadata: Record<string, unknown>,
  payload: Buffer,
  flags = 0,
): Buffer {
  const metaBuf = Buffer.from(JSON.stringify(metadata), 'utf8');
  const header = Buffer.allocUnsafe(BINARY_LIVE_FRAME_HEADER_BYTES);
  header[0] = BINARY_FRAME_MAGIC_0;
  header[1] = BINARY_FRAME_MAGIC_1;
  header[2] = BINARY_FRAME_VERSION;
  header[3] = frameType;
  header[4] = flags & 0xff;
  header.writeUInt32BE(metaBuf.length, 5);
  header.writeUInt32BE(payload.length, 9);
  return Buffer.concat([header, metaBuf, payload]);
}

export function decodeBinaryLiveFrame(raw: Buffer): DecodedBinaryLiveFrame | null {
  if (!Buffer.isBuffer(raw) || raw.length < BINARY_LIVE_FRAME_HEADER_BYTES) return null;
  if (raw[0] !== BINARY_FRAME_MAGIC_0 || raw[1] !== BINARY_FRAME_MAGIC_1 || raw[2] !== BINARY_FRAME_VERSION) {
    return null;
  }
  const ft = raw[3];
  if (ft !== 0x01 && ft !== 0x02 && ft !== 0x03) return null;
  const flags = raw[4];
  const metaLen = raw.readUInt32BE(5);
  const payloadLen = raw.readUInt32BE(9);
  if (BINARY_LIVE_FRAME_HEADER_BYTES + metaLen + payloadLen !== raw.length) return null;
  try {
    const metaStr = raw.subarray(BINARY_LIVE_FRAME_HEADER_BYTES, BINARY_LIVE_FRAME_HEADER_BYTES + metaLen).toString('utf8');
    const parsed = JSON.parse(metaStr);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const payload = raw.subarray(BINARY_LIVE_FRAME_HEADER_BYTES + metaLen);
    return {
      frameType: ft,
      flags,
      metadata: parsed as Record<string, unknown>,
      payload,
    };
  } catch {
    return null;
  }
}

export interface DesktopLiveSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(event: 'message', fn: (data: Buffer | string) => void): void;
  on(event: 'close', fn: () => void): void;
  on(event: 'error', fn: (err: Error) => void): void;
}

let activeSessions = 0;

export function extractBearerToken(req: Pick<IncomingMessage, 'headers'>): string | null {
  const raw = req.headers.authorization;
  if (typeof raw !== 'string') return null;
  const match = raw.match(/^Bearer\s+(\S+)$/i);
  return match ? match[1].trim() : null;
}

function sanitizeId(raw: unknown, fallback: string, maxLen = 64): string {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]/g, '').slice(0, maxLen);
  return cleaned || fallback;
}

function sanitizeName(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  return cleaned || fallback;
}

/**
 * Bridge one authenticated `Digby.app` WebSocket to the multi-box Redis relay
 * AND attach a direct standalone `DesktopLiveSession` so Digby Computer Use voice/text
 * commands execute directly over the same socket with zero chat creation.
 * Exported directly so unit tests can drive it with a fake socket.
 */
export function bridgeDesktopLiveSocket(
  ws: DesktopLiveSocket,
  userId: string,
  liveSessionDeps?: DesktopLiveSessionDeps,
): void {
  let presence: DesktopLivePresence | null = null;
  let liveSession: DesktopLiveSession | null = null;
  let unsubCommands: (() => Promise<void>) | null = null;
  let closed = false;
  activeSessions += 1;

  const helloTimer = setTimeout(() => {
    if (!presence) {
      ws.close(1008, 'hello timeout');
    }
  }, HELLO_TIMEOUT_MS);

  const cleanup = async () => {
    if (closed) return;
    closed = true;
    activeSessions = Math.max(0, activeSessions - 1);
    clearTimeout(helloTimer);
    if (liveSession) {
      liveSession.dispose();
      liveSession = null;
    }
    if (unsubCommands) {
      const u = unsubCommands;
      unsubCommands = null;
      await u().catch(() => undefined);
    }
    if (presence) {
      const p = presence;
      presence = null;
      await unregisterDesktopLiveDevice(p.userId, p.deviceId).catch(() => undefined);
    }
  };

  ws.on('close', () => {
    void cleanup();
  });
  ws.on('error', () => {
    void cleanup();
  });

  ws.on('message', (raw) => {
    let msg: Record<string, unknown>;
    if (Buffer.isBuffer(raw)) {
      const bin = decodeBinaryLiveFrame(raw);
      if (bin) {
        msg = bin.metadata;
        if (
          (bin.frameType === 0x01 || bin.frameType === 0x02) &&
          bin.payload.length > 0 &&
          msg.result &&
          typeof msg.result === 'object'
        ) {
          (msg.result as Record<string, unknown>).screenshotBase64 = bin.payload.toString('base64');
        }
      } else {
        try {
          const parsed = JSON.parse(raw.toString('utf8'));
          if (!parsed || typeof parsed !== 'object') return;
          msg = parsed as Record<string, unknown>;
        } catch {
          return;
        }
      }
    } else {
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') return;
        msg = parsed as Record<string, unknown>;
      } catch {
        return;
      }
    }

    const type = typeof msg.type === 'string' ? msg.type : '';

    if (type === 'hello') {
      if (presence) return;
      clearTimeout(helloTimer);
      const now = Date.now();
      const deviceId = sanitizeId(msg.deviceId, `mac_${now.toString(36)}`);
      const deviceName = sanitizeName(msg.deviceName, 'Mac');
      const version = sanitizeId(msg.version, '0.2.12', 32);
      const capabilities = Array.isArray(msg.capabilities)
        ? msg.capabilities.filter((c): c is string => typeof c === 'string').slice(0, 32)
        : ['computer'];

      const nextPresence: DesktopLivePresence = {
        userId,
        deviceId,
        deviceName,
        platform: 'darwin',
        version,
        capabilities,
        accessibility: msg.accessibility === true,
        screenRecording: msg.screenRecording === true,
        connectedAt: now,
        lastHeartbeatAt: now,
      };
      presence = nextPresence;
      liveSession = new DesktopLiveSession(ws, userId, deviceId, liveSessionDeps);

      void (async () => {
        try {
          unsubCommands = await subscribeDesktopLiveCommands(
            userId,
            deviceId,
            (cmd) => {
              if (closed) return;
              try {
                ws.send(JSON.stringify({ type: 'cmd', cmdId: cmd.cmdId, action: cmd.action }));
              } catch {
                void cleanup();
              }
            },
            () => {
              if (closed) return;
              try {
                ws.send(JSON.stringify({ type: 'cancel' }));
              } catch {
                // Ignore send errors on closing socket
              }
            },
          );
          await registerDesktopLiveDevice(nextPresence);
          if (!closed) {
            ws.send(JSON.stringify({ type: 'hello_ack', deviceId, ok: true, liveSessionReady: true }));
          }
        } catch (err: any) {
          console.warn(`desktop-live-ws: failed to register device ${deviceId}: ${err?.message ?? err}`);
          ws.close(1011, 'registration failed');
        }
      })();
      return;
    }

    if (type === 'live_turn') {
      if (!presence || !liveSession) return;
      const text = typeof msg.text === 'string' ? msg.text.trim() : '';
      if (!text) return;
      const turnId = sanitizeId(msg.turnId, `lt_${Date.now().toString(36)}`, 48);
      const rawMode = typeof msg.mode === 'string' ? msg.mode.trim().toLowerCase() : 'drive';
      const mode: LiveSessionMode =
        rawMode === 'guide' ? 'guide' : rawMode === 'background' ? 'background' : 'drive';
      const runningApps = Array.isArray(msg.runningApps)
        ? msg.runningApps.filter((a): a is string => typeof a === 'string').slice(0, 60)
        : undefined;
      const frontmostApp = typeof msg.frontmostApp === 'string' ? msg.frontmostApp : undefined;
      const speakReplies = msg.speakReplies !== false;
      const ghost = msg.ghost === true;
      void liveSession.startTurn({
        turnId,
        text,
        mode,
        runningApps,
        frontmostApp,
        speakReplies,
        ghost,
      });
      return;
    }

    if (type === 'live_steer') {
      if (!presence || !liveSession) return;
      const text = typeof msg.text === 'string' ? msg.text.trim() : '';
      if (!text) return;
      liveSession.steer(text);
      return;
    }

    if (type === 'live_cancel') {
      if (!presence || !liveSession) return;
      const reason = typeof msg.reason === 'string' && msg.reason.trim() ? msg.reason.trim().slice(0, 80) : 'Stopped';
      liveSession.cancel(reason);
      return;
    }

    if (type === 'live_reset') {
      if (!presence || !liveSession) return;
      liveSession.resetHistory();
      return;
    }

    if (type === 'heartbeat') {
      if (!presence) return;
      presence = {
        ...presence,
        deviceName: sanitizeName(msg.deviceName, presence.deviceName),
        version: sanitizeId(msg.version, presence.version, 32),
        accessibility: typeof msg.accessibility === 'boolean' ? msg.accessibility : presence.accessibility,
        screenRecording: typeof msg.screenRecording === 'boolean' ? msg.screenRecording : presence.screenRecording,
        lastHeartbeatAt: Date.now(),
      };
      void heartbeatDesktopLiveDevice(presence).catch(() => undefined);
      return;
    }

    if (type === 'result') {
      if (!presence) return;
      const cmdId = typeof msg.cmdId === 'string' ? msg.cmdId.trim() : '';
      const result = msg.result;
      if (!cmdId || !result || typeof result !== 'object') return;
      if (liveSession?.handleCommandResult(cmdId, result as Record<string, unknown>)) {
        return;
      }
      void publishDesktopLiveResult(
        userId,
        cmdId,
        result as DesktopLiveResultPayload,
      ).catch((err: any) => {
        console.warn(`desktop-live-ws: failed to publish result for ${cmdId}: ${err?.message ?? err}`);
      });
    }
  });
}

function rejectUpgrade(socket: Duplex, statusCode: number, statusText: string): void {
  try {
    socket.write(`HTTP/1.1 ${statusCode} ${statusText}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch {
    // Ignore write failure on already-closed socket
  }
  socket.destroy();
}

/**
 * Attach the Desktop Live WebSocket upgrade handler to the main HTTP server.
 * Only claims `/api/digby/desktop-live/ws`; all other upgrade paths
 * (such as telephony media streams) pass through untouched.
 */
export function attachDesktopLiveWsServer(
  httpServer: Server,
  opts: { verifyToken?: (token: string) => { userId: string } | null } = {},
): WebSocketServer {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD_BYTES });

  const verify =
    opts.verifyToken ??
    ((token: string) => {
      try {
        // Lazy require so pure/keyless unit tests importing this module do not
        // evaluate config/env at module load time.
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { verifyAccessToken } = require('../../../utils/jwt') as typeof import('../../../utils/jwt');
        const payload = verifyAccessToken(token);
        return payload && typeof payload.userId === 'string' && payload.userId
          ? { userId: payload.userId }
          : null;
      } catch {
        return null;
      }
    });

  httpServer.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = req.url ?? '';
    if (!DESKTOP_LIVE_WS_PATH_RE.test(url)) return;

    if (activeSessions >= MAX_SESSIONS_PER_PROCESS) {
      rejectUpgrade(socket, 503, 'Service Unavailable');
      return;
    }

    const token = extractBearerToken(req);
    if (!token) {
      rejectUpgrade(socket, 401, 'Unauthorized');
      return;
    }
    const auth = verify(token);
    if (!auth || !auth.userId) {
      rejectUpgrade(socket, 401, 'Unauthorized');
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      bridgeDesktopLiveSocket(ws as unknown as DesktopLiveSocket, auth.userId);
    });
  });

  void import('../../../utils/logger')
    .then(({ default: logger }) => logger.info('✅ Desktop Live WebSocket server attached (/api/digby/desktop-live/ws)'))
    .catch(() => undefined);
  return wss;
}

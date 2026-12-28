/**
 * Matrix Client-Server API v3 inbound/outbound adapter for self-hosted Digby.
 *
 * Works with Synapse, Conduit, Dendrite, and Tuwunel with zero external dependencies:
 *  - Push webhook / Appservice bridge (`POST /api/digby/inbound/matrix/events`)
 *    authenticated with constant-time `MATRIX_WEBHOOK_SECRET`;
 *  - Long-polling `/_matrix/client/v3/sync` client (`MatrixSyncClient`) for
 *    zero-ingress homelab deployments behind NAT;
 *  - Idempotent replies via `PUT /_matrix/client/v3/rooms/{roomId}/send/m.room.message/{txnId}`.
 */

import crypto from 'crypto';
import logger from '../../../../utils/logger';
import type { InboundMessage } from '../inbound.types';
import { splitForChannel } from './slack';

export const MATRIX_CHUNK = 8000;
const MXID_RE = /^@[^\s:]+:[^\s]+$/;
const ROOM_ID_RE = /^![^\s:]+:[^\s]+$/;

export interface MatrixInboundConfig {
  homeserverUrl: string;
  accessToken: string;
  userId: string;
  roomAllowlist: string[];
  webhookSecret: string;
  missing: string[];
}

function normalizeHomeserverUrl(raw: string | undefined): string {
  const s = String(raw ?? '').trim().replace(/\/+$/, '');
  if (!s) return '';
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    if (u.username || u.password) return '';
    return u.toString().replace(/\/+$/, '');
  } catch {
    return '';
  }
}

export function matrixInboundConfig(env: NodeJS.ProcessEnv = process.env): MatrixInboundConfig {
  const homeserverUrl = normalizeHomeserverUrl(env.MATRIX_HOMESERVER_URL);
  const accessToken = String(env.MATRIX_ACCESS_TOKEN ?? '').trim();
  const rawUser = String(env.MATRIX_USER_ID ?? '').trim();
  const userId = MXID_RE.test(rawUser) ? rawUser : '';
  const roomAllowlist = String(env.MATRIX_ROOM_ALLOWLIST ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => ROOM_ID_RE.test(s));
  const webhookSecret = String(env.MATRIX_WEBHOOK_SECRET ?? '').trim();

  const missing: string[] = [];
  if (!homeserverUrl) missing.push('MATRIX_HOMESERVER_URL');
  if (!accessToken) missing.push('MATRIX_ACCESS_TOKEN');
  if (!userId) missing.push('MATRIX_USER_ID');
  return { homeserverUrl, accessToken, userId, roomAllowlist, webhookSecret, missing };
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

/** Verify `Authorization: Bearer <secret>` or `?access_token=<secret>` (Matrix Appservice convention). Pure. */
export function verifyMatrixWebhookAuth(opts: {
  secret: string;
  authorization?: string | string[];
  queryToken?: string | string[];
}): boolean {
  if (!opts.secret) return false;
  const auth = Array.isArray(opts.authorization) ? opts.authorization[0] : opts.authorization;
  if (typeof auth === 'string') {
    const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (m && timingSafeEqualStr(m[1].trim(), opts.secret)) return true;
  }
  const qt = Array.isArray(opts.queryToken) ? opts.queryToken[0] : opts.queryToken;
  if (typeof qt === 'string' && qt.trim() && timingSafeEqualStr(qt.trim(), opts.secret)) {
    return true;
  }
  return false;
}

export type MatrixParse =
  | { kind: 'message'; message: InboundMessage }
  | { kind: 'ignore'; why: string };

/** Parse one Matrix room timeline event (`m.room.message`, `msgtype: 'm.text'`). Pure. */
export function parseMatrixRoomEvent(
  roomId: string,
  event: any,
  opts: { botUserId: string; roomAllowlist?: readonly string[]; isDirectRoom?: boolean; now?: Date },
): MatrixParse {
  if (!roomId || !ROOM_ID_RE.test(roomId)) return { kind: 'ignore', why: 'invalid roomId' };
  if (opts.roomAllowlist?.length && !opts.roomAllowlist.includes(roomId)) {
    return { kind: 'ignore', why: 'room not in allowlist' };
  }
  if (!event || typeof event !== 'object') return { kind: 'ignore', why: 'not an object' };
  if (event.type !== 'm.room.message') return { kind: 'ignore', why: 'not a message event' };
  const sender = String(event.sender ?? '').trim();
  const eventId = String(event.event_id ?? '').trim();
  if (!sender || !eventId) return { kind: 'ignore', why: 'missing sender/event_id' };
  if (opts.botUserId && sender === opts.botUserId) return { kind: 'ignore', why: 'self event' };

  const content = event.content;
  if (!content || typeof content !== 'object' || content.msgtype !== 'm.text') {
    return { kind: 'ignore', why: 'non-text msgtype' };
  }
  const rawBody = String(content.body ?? '').trim();
  if (!rawBody) return { kind: 'ignore', why: 'empty body' };

  const localpart = opts.botUserId.startsWith('@') ? opts.botUserId.slice(1).split(':')[0] : '';
  const mentioned =
    (opts.botUserId && rawBody.includes(opts.botUserId)) ||
    (localpart && new RegExp(`(?:^|\\s)@?${localpart.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[:,\\s]`, 'i').test(rawBody)) ||
    (Array.isArray(content['m.mentions']?.user_ids) && content['m.mentions'].user_ids.includes(opts.botUserId));

  const isDirect = opts.isDirectRoom === true;
  if (!isDirect && !mentioned && !/^pair\s+[A-Za-z0-9]{6,12}$/i.test(rawBody)) {
    return { kind: 'ignore', why: 'room message without mention' };
  }

  let text = rawBody;
  if (opts.botUserId) text = text.split(opts.botUserId).join('').trim();
  if (localpart) {
    text = text.replace(new RegExp(`^@?${localpart.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[:,]?\\s*`, 'i'), '').trim();
  }
  if (!text) return { kind: 'ignore', why: 'empty after mention strip' };

  const ts = Number(event.origin_server_ts) || (opts.now ?? new Date()).getTime();
  return {
    kind: 'message',
    message: {
      channel: 'matrix',
      providerMessageId: `mx:${eventId}`,
      externalThreadId: roomId,
      externalUserId: sender,
      senderLabel: sender,
      text,
      receivedAt: new Date(ts),
      replyTarget: {
        channel: 'matrix',
        roomId,
        replyToEventId: eventId,
        isPublic: !isDirect,
      },
      threadLabel: isDirect ? sender : `Matrix ${roomId.slice(0, 24)}`,
      isPublic: !isDirect,
      unknownSenderPolicy: isDirect ? 'hint' : 'ignore',
    },
  };
}

/** Send a Matrix room reply via `PUT /_matrix/client/v3/rooms/{roomId}/send/m.room.message/{txnId}`. */
export async function matrixSendMessage(
  target: { roomId: string; replyToEventId?: string },
  text: string,
  opts: { env?: NodeJS.ProcessEnv; fetch?: typeof fetch } = {},
): Promise<boolean> {
  const cfg = matrixInboundConfig(opts.env);
  if (cfg.missing.length || !ROOM_ID_RE.test(target.roomId)) return false;
  const fetchImpl = opts.fetch ?? fetch;
  const chunks = splitForChannel(String(text ?? ''), MATRIX_CHUNK);
  let allOk = true;
  for (let i = 0; i < chunks.length; i++) {
    const txnId = `digby-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
    const body: Record<string, unknown> = {
      msgtype: 'm.text',
      body: chunks[i],
      ...(i === 0 && target.replyToEventId
        ? { 'm.relates_to': { 'm.in_reply_to': { event_id: target.replyToEventId } } }
        : {}),
    };
    try {
      const url = `${cfg.homeserverUrl}/_matrix/client/v3/rooms/${encodeURIComponent(target.roomId)}/send/m.room.message/${encodeURIComponent(txnId)}`;
      const res = await fetchImpl(url, {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${cfg.accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        logger.warn(`inbound matrix: send failed (HTTP ${res.status})`);
        allOk = false;
      }
    } catch (err: any) {
      logger.warn(`inbound matrix: send error: ${err?.message ?? err}`);
      allOk = false;
    }
  }
  return allOk;
}

/**
 * Long-polling Matrix `/_matrix/client/v3/sync` runner for self-hosted instances
 * without a public Appservice webhook. Skips initial backlog on startup so
 * historical messages are never replayed.
 */
export class MatrixSyncClient {
  private stopped = false;
  private since: string | null = null;
  private abort: AbortController | null = null;
  private readonly directRoomIds = new Set<string>();
  private readonly joinedMemberCount = new Map<string, number>();

  constructor(
    private readonly deps: {
      onMessage: (msg: InboundMessage) => Promise<{ notice?: string }>;
      env?: NodeJS.ProcessEnv;
      fetch?: typeof fetch;
    },
  ) {}

  start(): boolean {
    const cfg = matrixInboundConfig(this.deps.env);
    if (cfg.missing.length) return false;
    this.stopped = false;
    void this.loop(cfg);
    return true;
  }

  /** Update cached `m.direct` rooms and per-room joined-member counts from any `/sync` batch (initial or incremental). */
  private updateRoomMetadata(data: any): void {
    const acctEvents = Array.isArray(data?.account_data?.events) ? data.account_data.events : [];
    for (const ev of acctEvents) {
      if (ev?.type !== 'm.direct' || !ev.content || typeof ev.content !== 'object') continue;
      this.directRoomIds.clear();
      for (const roomList of Object.values<any>(ev.content)) {
        if (!Array.isArray(roomList)) continue;
        for (const rid of roomList) {
          if (typeof rid === 'string' && rid.trim()) this.directRoomIds.add(rid.trim());
        }
      }
    }

    const joined = data?.rooms?.join;
    if (joined && typeof joined === 'object') {
      for (const [roomId, roomData] of Object.entries<any>(joined)) {
        const summaryCount = roomData?.summary?.['m.joined_member_count'];
        if (typeof summaryCount === 'number' && Number.isFinite(summaryCount) && summaryCount >= 0) {
          this.joinedMemberCount.set(roomId, summaryCount);
          continue;
        }
        // Fallback only when summary is absent and state.events actually carries join events
        if (!this.joinedMemberCount.has(roomId) && Array.isArray(roomData?.state?.events)) {
          const members = roomData.state.events.filter(
            (e: any) => e?.type === 'm.room.member' && e?.content?.membership === 'join',
          ).length;
          if (members > 0) this.joinedMemberCount.set(roomId, members);
        }
      }
    }

    const left = data?.rooms?.leave;
    if (left && typeof left === 'object') {
      for (const roomId of Object.keys(left)) {
        this.joinedMemberCount.delete(roomId);
      }
    }
  }

  private isDirectRoom(roomId: string): boolean {
    if (this.directRoomIds.has(roomId)) return true;
    const count = this.joinedMemberCount.get(roomId);
    return count !== undefined && count > 0 && count <= 2;
  }

  private async loop(cfg: MatrixInboundConfig): Promise<void> {
    const fetchImpl = this.deps.fetch ?? fetch;
    let backoffMs = 2_000;
    while (!this.stopped) {
      this.abort = new AbortController();
      try {
        const qs = new URLSearchParams({ timeout: this.since ? '30000' : '0' });
        if (this.since) qs.set('since', this.since);
        const res = await fetchImpl(`${cfg.homeserverUrl}/_matrix/client/v3/sync?${qs.toString()}`, {
          method: 'GET',
          headers: { authorization: `Bearer ${cfg.accessToken}`, accept: 'application/json' },
          signal: this.abort.signal,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data: any = await res.json();
        const wasInitial = this.since === null;
        if (typeof data?.next_batch === 'string') this.since = data.next_batch;
        this.updateRoomMetadata(data);
        backoffMs = 2_000;
        if (wasInitial) continue; // skip pre-start backlog (metadata already cached above)

        const joined = data?.rooms?.join;
        if (joined && typeof joined === 'object') {
          for (const [roomId, roomData] of Object.entries<any>(joined)) {
            const events = Array.isArray(roomData?.timeline?.events) ? roomData.timeline.events : [];
            const isDirectRoom = this.isDirectRoom(roomId);
            for (const ev of events) {
              const parsed = parseMatrixRoomEvent(roomId, ev, {
                botUserId: cfg.userId,
                roomAllowlist: cfg.roomAllowlist,
                isDirectRoom,
              });
              if (parsed.kind === 'message') {
                const r = await this.deps.onMessage(parsed.message).catch(() => ({ notice: undefined }));
                if (r?.notice && parsed.message.replyTarget.channel === 'matrix') {
                  await matrixSendMessage(parsed.message.replyTarget, r.notice, { env: this.deps.env, fetch: fetchImpl });
                }
              }
            }
          }
        }
      } catch (err: any) {
        if (this.stopped) break;
        logger.warn(`inbound matrix sync: ${err?.message ?? err} (retrying in ${backoffMs}ms)`);
        await new Promise((r) => setTimeout(r, backoffMs));
        backoffMs = Math.min(60_000, backoffMs * 2);
      }
    }
  }

  stop(): void {
    this.stopped = true;
    try { this.abort?.abort(); } catch { /* ignore */ }
    this.abort = null;
  }
}

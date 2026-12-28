/**
 * Opt-in Discord Gateway WebSocket adapter for single-replica / self-hosted instances.
 *
 * Complements Discord's stateless Interactions webhook (`channels/discord.ts`) so
 * self-hosters who set `DISCORD_GATEWAY_BOT_TOKEN` get native Discord DMs, server
 * `@Digby` mentions, and thread replies without typing `/digby`.
 *
 * Uses Node's built-in global `WebSocket` + `fetch` (zero extra dependencies).
 * Inert unless `DISCORD_GATEWAY_BOT_TOKEN` is configured.
 */

import logger from '../../../../utils/logger';
import type { InboundMessage } from '../inbound.types';
import { splitForChannel } from './slack';

export const DISCORD_GATEWAY_DEFAULT_URL = 'wss://gateway.discord.gg/?v=10&encoding=json';
export const DISCORD_REST_API = 'https://discord.com/api/v10';
export const DISCORD_GATEWAY_CHUNK = 1900;

/** Intents: GUILDS (1) | GUILD_MESSAGES (512) | DIRECT_MESSAGES (4096) | MESSAGE_CONTENT (32768). */
export const DISCORD_GATEWAY_INTENTS = 1 | 512 | 4096 | 32768;

export interface DiscordGatewayConfig {
  botToken: string;
  gatewayUrl: string;
  guildAllowlist: string[];
  missing: string[];
}

export function discordGatewayConfig(env: NodeJS.ProcessEnv = process.env): DiscordGatewayConfig {
  const botToken = String(env.DISCORD_GATEWAY_BOT_TOKEN ?? '').trim();
  const rawUrl = String(env.DISCORD_GATEWAY_URL ?? '').trim();
  const gatewayUrl = /^wss:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?(?:\/[^\s]*)?$/.test(rawUrl)
    ? rawUrl
    : DISCORD_GATEWAY_DEFAULT_URL;
  const guildAllowlist = String(env.DISCORD_GATEWAY_GUILD_ALLOWLIST ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => /^\d{15,22}$/.test(s));
  return {
    botToken,
    gatewayUrl,
    guildAllowlist,
    missing: botToken ? [] : ['DISCORD_GATEWAY_BOT_TOKEN'],
  };
}

export type DiscordGatewayParse =
  | { kind: 'message'; message: InboundMessage }
  | { kind: 'ignore'; why: string };

/** Strip leading/inline `<@botId>` / `<@!botId>` mentions from a Discord message. Pure. */
export function stripDiscordBotMention(text: string, botUserId: string): string {
  if (!botUserId) return text.trim();
  const escaped = botUserId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text.replace(new RegExp(`<@!?${escaped}>`, 'g'), '').replace(/\s+/g, ' ').trim();
}

/**
 * Parse one Discord Gateway `MESSAGE_CREATE` payload into a normalized `InboundMessage`.
 * - Ignores bot/webhook messages and self-messages.
 * - Accepts all DMs (`!guild_id`).
 * - In guild channels, requires an explicit bot mention (`mentions` includes `botUserId`)
 *   and enforces `guildAllowlist` when configured.
 * Pure.
 */
export function parseDiscordGatewayMessage(
  data: any,
  botUserId: string,
  opts: { guildAllowlist?: readonly string[]; now?: Date } = {},
): DiscordGatewayParse {
  if (!data || typeof data !== 'object') return { kind: 'ignore', why: 'not an object' };
  const author = data.author;
  if (!author || typeof author !== 'object' || author.bot === true || data.webhook_id) {
    return { kind: 'ignore', why: 'bot or webhook author' };
  }
  const authorId = String(author.id ?? '').trim();
  const channelId = String(data.channel_id ?? '').trim();
  const messageId = String(data.id ?? '').trim();
  if (!authorId || !channelId || !messageId) return { kind: 'ignore', why: 'missing ids' };
  if (botUserId && authorId === botUserId) return { kind: 'ignore', why: 'self message' };

  const guildId = data.guild_id ? String(data.guild_id).trim() : null;
  if (guildId && opts.guildAllowlist?.length && !opts.guildAllowlist.includes(guildId)) {
    return { kind: 'ignore', why: 'guild not in allowlist' };
  }

  const mentions: Array<{ id?: string }> = Array.isArray(data.mentions) ? data.mentions : [];
  const rawContent = String(data.content ?? '');
  const mentionedBot = !!botUserId && (
    mentions.some((m) => String(m?.id ?? '') === botUserId) ||
    rawContent.includes(`<@${botUserId}>`) ||
    rawContent.includes(`<@!${botUserId}>`)
  );

  if (guildId && !mentionedBot) {
    return { kind: 'ignore', why: 'guild message without bot mention' };
  }

  const cleanedText = stripDiscordBotMention(rawContent, botUserId);
  if (!cleanedText) return { kind: 'ignore', why: 'empty text' };

  const now = opts.now ?? new Date();
  const senderLabel = author.global_name || author.username ? `@${String(author.global_name || author.username)}` : undefined;
  return {
    kind: 'message',
    message: {
      channel: 'discord',
      providerMessageId: `gw:${messageId}`,
      externalThreadId: guildId ? `${guildId}:${channelId}` : `dm:${channelId}`,
      externalUserId: authorId,
      ...(senderLabel ? { senderLabel } : {}),
      text: cleanedText,
      receivedAt: now,
      replyTarget: {
        channel: 'discord',
        applicationId: '',
        interactionToken: '',
        channelId,
        isGuild: !!guildId,
        tokenExpiresAt: 0,
        gatewayMode: true,
        messageId,
      },
      threadLabel: guildId ? `channel ${channelId}` : 'Direct message',
      isPublic: !!guildId,
      unknownSenderPolicy: guildId ? 'ignore' : 'hint',
    },
  };
}

/** Send a reply directly via the Discord Bot REST API (with allowed_mentions disabled). */
export async function discordGatewayReply(
  target: { channelId: string; messageId?: string },
  text: string,
  opts: { env?: NodeJS.ProcessEnv; fetch?: typeof fetch } = {},
): Promise<boolean> {
  const cfg = discordGatewayConfig(opts.env);
  if (!cfg.botToken || !target.channelId) return false;
  const fetchImpl = opts.fetch ?? fetch;
  const chunks = splitForChannel(String(text ?? ''), DISCORD_GATEWAY_CHUNK);
  let allOk = true;
  for (let i = 0; i < chunks.length; i++) {
    const body: Record<string, unknown> = {
      content: chunks[i],
      allowed_mentions: { parse: [] },
      ...(i === 0 && target.messageId
        ? { message_reference: { message_id: target.messageId, fail_if_not_exists: false } }
        : {}),
    };
    try {
      const res = await fetchImpl(`${DISCORD_REST_API}/channels/${encodeURIComponent(target.channelId)}/messages`, {
        method: 'POST',
        headers: {
          authorization: `Bot ${cfg.botToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        logger.warn(`inbound discord gateway: send failed (HTTP ${res.status})`);
        allOk = false;
      }
    } catch (err: any) {
      logger.warn(`inbound discord gateway: send error: ${err?.message ?? err}`);
      allOk = false;
    }
  }
  return allOk;
}

export interface DiscordGatewayClientDeps {
  onMessage: (msg: InboundMessage) => Promise<{ notice?: string }>;
  env?: NodeJS.ProcessEnv;
  WebSocketCtor?: typeof WebSocket;
}

/**
 * Lightweight self-hosted Discord Gateway WebSocket client (HELLO, HEARTBEAT,
 * IDENTIFY, MESSAGE_CREATE, RECONNECT backoff). Safe to start only when
 * `DISCORD_GATEWAY_BOT_TOKEN` is set on a single-replica/self-host instance.
 */
export class DiscordGatewayClient {
  private ws: WebSocket | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private seq: number | null = null;
  private botUserId = '';
  private stopped = false;
  private reconnectDelayMs = 2_000;

  constructor(private readonly deps: DiscordGatewayClientDeps) {}

  start(): boolean {
    const cfg = discordGatewayConfig(this.deps.env);
    if (!cfg.botToken) return false;
    const WsCtor = this.deps.WebSocketCtor ?? (globalThis as any).WebSocket;
    if (typeof WsCtor !== 'function') {
      logger.warn('inbound discord gateway: global WebSocket unavailable in this Node runtime');
      return false;
    }
    this.stopped = false;
    this.connect(cfg, WsCtor);
    return true;
  }

  private connect(cfg: DiscordGatewayConfig, WsCtor: typeof WebSocket): void {
    if (this.stopped) return;
    this.seq = null;
    const ws = new WsCtor(cfg.gatewayUrl);
    this.ws = ws;

    ws.addEventListener('message', (ev: any) => {
      try {
        const payload = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data));
        if (typeof payload.s === 'number') this.seq = payload.s;

        if (payload.op === 10) {
          // HELLO: start heartbeat + send IDENTIFY
          const intervalMs = Math.max(5_000, Number(payload.d?.heartbeat_interval) || 41_250);
          this.clearHeartbeat();
          this.heartbeatTimer = setInterval(() => {
            try { ws.send(JSON.stringify({ op: 1, d: this.seq })); } catch { /* reconnect handles close */ }
          }, intervalMs);
          (this.heartbeatTimer as any).unref?.();
          ws.send(JSON.stringify({
            op: 2,
            d: {
              token: cfg.botToken,
              intents: DISCORD_GATEWAY_INTENTS,
              properties: { os: process.platform, browser: 'digby', device: 'digby' },
            },
          }));
          return;
        }

        if (payload.op === 7 || payload.op === 9) {
          try { ws.close(); } catch { /* ignore */ }
          return;
        }

        if (payload.op === 0 && payload.t === 'READY') {
          this.botUserId = String(payload.d?.user?.id ?? '');
          this.reconnectDelayMs = 2_000;
          logger.info(`inbound discord gateway: READY as bot user ${this.botUserId}`);
          return;
        }

        if (payload.op === 0 && payload.t === 'MESSAGE_CREATE') {
          const parsed = parseDiscordGatewayMessage(payload.d, this.botUserId, { guildAllowlist: cfg.guildAllowlist });
          if (parsed.kind === 'message') {
            void this.deps.onMessage(parsed.message)
              .then(async (r) => {
                if (r?.notice && parsed.message.replyTarget.channel === 'discord') {
                  await discordGatewayReply(parsed.message.replyTarget, r.notice, { env: this.deps.env });
                }
              })
              .catch((err) => logger.warn(`inbound discord gateway: message error: ${err?.message ?? err}`));
          }
        }
      } catch (err: any) {
        logger.warn(`inbound discord gateway: frame parse error: ${err?.message ?? err}`);
      }
    });

    ws.addEventListener('close', () => {
      this.clearHeartbeat();
      if (this.stopped) return;
      const delay = this.reconnectDelayMs;
      this.reconnectDelayMs = Math.min(60_000, this.reconnectDelayMs * 2);
      this.reconnectTimer = setTimeout(() => this.connect(cfg, WsCtor), delay);
      (this.reconnectTimer as any).unref?.();
    });

    ws.addEventListener('error', () => {
      try { ws.close(); } catch { /* ignore */ }
    });
  }

  private clearHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }

  stop(): void {
    this.stopped = true;
    this.clearHeartbeat();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    try { this.ws?.close(); } catch { /* ignore */ }
    this.ws = null;
  }
}

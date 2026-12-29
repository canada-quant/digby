/**
 * AGT-2 — Discord bot over the INTERACTIONS endpoint (no Gateway).
 *
 * Why Interactions and not a Gateway connection: plain channel messages
 * (MESSAGE_CREATE, including @mentions) reach a bot only over the Gateway — a
 * long-lived websocket with heartbeats, resume, sharding and a privileged
 * MESSAGE_CONTENT intent. In this multi-process deployment that means a
 * singleton worker with leader election just to hear mentions. The
 * Interactions endpoint is a signed HTTPS webhook like every other channel
 * here, so Digby takes:
 *   - `/digby prompt:<text>` (CHAT_INPUT slash command) — in server channels
 *     and in DMs with the bot; `/digby pair:<code>` pairs;
 *   - "Ask Digby" (MESSAGE context-menu command) — the mention handler without
 *     the Gateway: right-click any message → Apps → Ask Digby sends that
 *     message's text as the prompt.
 *
 * Discord requires an answer within 3 seconds, so the controller ACKs every
 * command with a DEFERRED response (type 5) before any work, then the answer
 * (or the pipeline's fixed notice) EDITS that deferred message through the
 * interaction webhook (valid 15 minutes). A run that outlives the token falls
 * back to the bot posting in the channel through discord-mcp (the bot token
 * lives in that container only). Every outgoing message carries
 * allowed_mentions {parse: []} — model output can never ping @everyone.
 *
 * Signature: Ed25519 over timestamp + raw body with DISCORD_PUBLIC_KEY
 * (signatures.ts verifyDiscordSignature).
 */

import axios from 'axios';
import logger from '../../../../utils/logger';
import type { InboundMessage } from '../inbound.types';
import { discordGatewayConfig, discordGatewayReply } from './discord-gateway';
import { splitForChannel } from './slack';

export const DISCORD_API = 'https://discord.com/api/v10';
export const DISCORD_CHUNK = 1900; // hard limit 2000
/** Interaction tokens are valid for 15 minutes. */
export const INTERACTION_TOKEN_TTL_MS = 15 * 60 * 1000;

export const InteractionType = { PING: 1, APPLICATION_COMMAND: 2 } as const;
export const ResponseType = { PONG: 1, CHANNEL_MESSAGE: 4, DEFERRED_CHANNEL_MESSAGE: 5 } as const;
export const EPHEMERAL = 64;

export function discordInboundConfig(env: NodeJS.ProcessEnv = process.env): { publicKey: string; missing: string[] } {
  const publicKey = (env.DISCORD_PUBLIC_KEY ?? '').trim();
  return { publicKey, missing: publicKey ? [] : ['DISCORD_PUBLIC_KEY'] };
}

/** The command definitions to register once (PUT /applications/{id}/commands) — documented in docs/INBOUND_CHANNELS.md. */
export const DISCORD_COMMANDS = [
  {
    name: 'digby',
    type: 1,
    description: 'Ask Digby',
    // contexts: 0 guild, 1 bot DM, 2 private channel · integration_types: 0 guild install, 1 user install
    contexts: [0, 1, 2],
    integration_types: [0, 1],
    options: [
      { type: 3, name: 'prompt', description: 'What to ask Digby', required: false, max_length: 4000 },
      { type: 3, name: 'pair', description: 'Your pairing code from Digby → Account → Integrations', required: false, max_length: 20 },
    ],
  },
  { name: 'Ask Digby', type: 3, contexts: [0, 1, 2], integration_types: [0, 1] },
];

export type DiscordParse =
  | { kind: 'pong' }
  | { kind: 'message'; message: InboundMessage; pairing: boolean }
  | { kind: 'usage' }
  | { kind: 'ignore'; why: string };

function optionValue(data: any, name: string): string {
  const opt = Array.isArray(data?.options) ? data.options.find((o: any) => o?.name === name) : null;
  return typeof opt?.value === 'string' ? opt.value : '';
}

/** Parse a VERIFIED interaction body. Pure. */
export function parseDiscordInteraction(body: any, now = new Date()): DiscordParse {
  if (!body || typeof body !== 'object') return { kind: 'ignore', why: 'not an object' };
  if (body.type === InteractionType.PING) return { kind: 'pong' };
  if (body.type !== InteractionType.APPLICATION_COMMAND) return { kind: 'ignore', why: `type ${String(body.type)}` };
  const user = body.member?.user ?? body.user;
  if (!user?.id || user.bot) return { kind: 'ignore', why: 'no user' };
  const data = body.data ?? {};
  let text = '';
  let pairing = false;
  let attachments: import('../inbound.types').InboundAttachment[] | undefined;
  if (data.type === 3) {
    const target = data.resolved?.messages?.[String(data.target_id ?? '')];
    text = typeof target?.content === 'string' ? target.content : '';
    const rawAtts = Array.isArray(target?.attachments) ? target.attachments : [];
    if (rawAtts.length) {
      attachments = rawAtts.slice(0, 10).map((a: any) => ({
        filename: String(a?.filename ?? 'attachment'),
        contentType: String(a?.content_type ?? 'application/octet-stream').split(';')[0].trim(),
        ...(typeof a?.size === 'number' ? { size: a.size } : {}),
        ...(typeof a?.url === 'string' && a.url.trim() ? { downloadUrl: a.url.trim() } : {}),
      }));
    }
    if (!text.trim() && !attachments?.length) return { kind: 'usage' };
  } else {
    const pair = optionValue(data, 'pair').trim();
    const prompt = optionValue(data, 'prompt').trim();
    const resolvedAtts = data.resolved?.attachments && typeof data.resolved.attachments === 'object'
      ? Object.values(data.resolved.attachments)
      : [];
    if (resolvedAtts.length) {
      attachments = (resolvedAtts as any[]).slice(0, 10).map((a: any) => ({
        filename: String(a?.filename ?? 'attachment'),
        contentType: String(a?.content_type ?? 'application/octet-stream').split(';')[0].trim(),
        ...(typeof a?.size === 'number' ? { size: a.size } : {}),
        ...(typeof a?.url === 'string' && a.url.trim() ? { downloadUrl: a.url.trim() } : {}),
      }));
    }
    if (pair) { text = `pair ${pair}`; pairing = true; }
    else if (prompt) { text = prompt; }
    else if (attachments?.length) { text = ''; }
    else return { kind: 'usage' };
  }
  const guildId = body.guild_id ? String(body.guild_id) : null;
  const channelId = String(body.channel_id ?? body.channel?.id ?? '');
  if (!channelId || !body.token || !body.application_id || !body.id) return { kind: 'ignore', why: 'missing ids' };
  const channelName = typeof body.channel?.name === 'string' ? body.channel.name : '';
  return {
    kind: 'message',
    pairing,
    message: {
      channel: 'discord',
      providerMessageId: String(body.id),
      externalThreadId: guildId ? `${guildId}:${channelId}` : `dm:${channelId}`,
      externalUserId: String(user.id),
      senderLabel: user.global_name || user.username ? `@${String(user.global_name || user.username)}` : undefined,
      text,
      ...(attachments?.length ? { attachments } : {}),
      receivedAt: now,
      replyTarget: {
        channel: 'discord',
        applicationId: String(body.application_id),
        interactionToken: String(body.token),
        channelId,
        isGuild: !!guildId,
        tokenExpiresAt: now.getTime() + INTERACTION_TOKEN_TTL_MS,
      },
      threadLabel: guildId ? (channelName ? `#${channelName}` : `channel ${channelId}`) : 'Direct message',
      isPublic: !!guildId,
      unknownSenderPolicy: 'always',
    },
  };
}

export const DISCORD_USAGE = 'Use /digby prompt:<your question>, or /digby pair:<code> to link this Discord account (get a code at Account → Integrations in Digby). You can also right-click a message → Apps → Ask Digby.';

const noPings = { parse: [] as string[] };

/** Edit the deferred response, then follow up for the overflow. Falls back to the Gateway bot token or discord-mcp once the token is past its 15 minutes (or for Gateway-origin messages). */
export async function discordReply(
  target: { applicationId: string; interactionToken: string; channelId: string; tokenExpiresAt: number; gatewayMode?: boolean; messageId?: string },
  text: string,
): Promise<boolean> {
  if (target.gatewayMode) {
    return discordGatewayReply({ channelId: target.channelId, messageId: target.messageId }, text);
  }
  const chunks = splitForChannel(String(text ?? ''), DISCORD_CHUNK);
  if (Date.now() < target.tokenExpiresAt - 5_000 && target.interactionToken) {
    const hook = `${DISCORD_API}/webhooks/${encodeURIComponent(target.applicationId)}/${encodeURIComponent(target.interactionToken)}`;
    try {
      await axios.patch(`${hook}/messages/@original`, { content: chunks[0], allowed_mentions: noPings }, { timeout: 15_000 });
      for (const chunk of chunks.slice(1)) {
        await axios.post(hook, { content: chunk, allowed_mentions: noPings }, { timeout: 15_000 });
      }
      return true;
    } catch (err: any) {
      logger.warn(`inbound discord: interaction follow-up failed (${err?.response?.status ?? err?.message ?? err}) — trying the bot`);
    }
  }
  if (discordGatewayConfig().botToken) {
    const ok = await discordGatewayReply({ channelId: target.channelId, messageId: target.messageId }, text);
    if (ok) return true;
  }
  try {
    const { sendMessage } = await import('../../discord/discord-mcp');
    for (const chunk of chunks) {
      const r = await sendMessage(target.channelId, chunk);
      if (r === null) return false;
    }
    return true;
  } catch (err: any) {
    logger.warn(`inbound discord: bot fallback failed: ${err?.message ?? err}`);
    return false;
  }
}

export interface DiscordEditResult {
  ok: boolean;
  messageId?: string;
  status?: number;
  retryAfterMs?: number;
  error?: string;
  permanent?: boolean;
}

/**
 * Edit an interaction webhook message in place via PATCH (used by `ChannelStreamConsumer`).
 * Defaults to `@original` (the deferred response message).
 */
export async function discordEditMessage(
  target: { applicationId: string; interactionToken: string; messageId?: string; tokenExpiresAt?: number },
  text: string,
): Promise<DiscordEditResult> {
  if (!target.applicationId || !target.interactionToken) {
    return { ok: false, error: 'missing Discord interaction credentials' };
  }
  if (typeof target.tokenExpiresAt === 'number' && Date.now() >= target.tokenExpiresAt - 5_000) {
    return { ok: false, error: 'interaction token expired', permanent: true };
  }
  const msgId = target.messageId && target.messageId !== '@original'
    ? encodeURIComponent(target.messageId)
    : '@original';
  const hook = `${DISCORD_API}/webhooks/${encodeURIComponent(target.applicationId)}/${encodeURIComponent(target.interactionToken)}`;
  const body = String(text ?? '').slice(0, DISCORD_CHUNK);
  try {
    const res = await axios.patch(
      `${hook}/messages/${msgId}`,
      { content: body, allowed_mentions: noPings },
      { timeout: 15_000 },
    );
    const id = typeof res?.data?.id === 'string' ? res.data.id : (target.messageId ?? '@original');
    return { ok: true, messageId: id };
  } catch (err: any) {
    const status = typeof err?.response?.status === 'number' ? err.response.status : undefined;
    const retrySec = Number(err?.response?.data?.retry_after ?? err?.response?.headers?.['retry-after']);
    const retryAfterMs = Number.isFinite(retrySec) && retrySec > 0 ? retrySec * 1000 : undefined;
    const code = Number(err?.response?.data?.code);
    const permanent = status === 403 || code === 10003 || code === 50001 || code === 50007;
    const detail = String(err?.response?.data?.message ?? err?.message ?? err);
    logger.warn(`inbound discord: webhook edit failed (${status ?? detail})`);
    return { ok: false, status, retryAfterMs, error: detail, ...(permanent ? { permanent: true } : {}) };
  }
}

/**
 * Fail-open enrichment of Discord CDN audio attachments into voice transcripts.
 * No-ops when no audio attachments are present or ASR is unavailable.
 */
export async function enrichDiscordInboundMedia(
  msg: InboundMessage,
  deps?: import('../inbound-media').InboundMediaDeps,
): Promise<InboundMessage> {
  if (!msg.attachments?.length) return msg;
  const { isAudioAttachment, mergeVoiceTranscriptIntoText, transcribeInboundAudioAttachments } = await import('../inbound-media');
  if (!msg.attachments.some(isAudioAttachment)) return msg;
  try {
    const res = await transcribeInboundAudioAttachments({
      channel: 'discord',
      attachments: msg.attachments,
      deps,
    });
    if (!res.combinedText) return msg;
    return { ...msg, text: mergeVoiceTranscriptIntoText(msg.text, res.combinedText) };
  } catch (err: any) {
    logger.warn(`inbound discord: voice media enrichment failed (fail-open): ${err?.message ?? err}`);
    return msg;
  }
}

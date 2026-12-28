/**
 * AGT-2 — the channel-agnostic shape every inbound channel produces.
 *
 * Telegram was the only channel that took messages in. Slack, Discord,
 * WhatsApp, inbound email and iMessage now all normalise their provider
 * payloads into ONE InboundMessage and hand it to the same pipeline
 * (inbound-pipeline.ts): dedupe → sender pairing → kid / ghost guards → rate
 * limit → thread→chat map → the existing busy-chat message queue
 * (platform.service sendChatMessage) → the run's answer goes back through the
 * channel's own send path (inbound-reply.ts).
 *
 * Pure leaf: types and constants only, no imports with side effects.
 */

export type InboundChannel = 'slack' | 'discord' | 'whatsapp' | 'email' | 'imessage' | 'signal' | 'matrix' | 'homeassistant';

export const INBOUND_CHANNELS: readonly InboundChannel[] = [
  'slack',
  'discord',
  'whatsapp',
  'email',
  'imessage',
  'signal',
  'matrix',
  'homeassistant',
];

export const CHANNEL_LABEL: Record<InboundChannel, string> = {
  slack: 'Slack',
  discord: 'Discord',
  whatsapp: 'WhatsApp',
  email: 'email',
  imessage: 'iMessage',
  signal: 'Signal',
  matrix: 'Matrix',
  homeassistant: 'Home Assistant',
};

export function isInboundChannel(v: unknown): v is InboundChannel {
  return typeof v === 'string' && (INBOUND_CHANNELS as readonly string[]).includes(v);
}

/** One file that rode in with a message. Only metadata and (for small text files) the text are kept. */
export interface InboundAttachment {
  filename: string;
  contentType: string;
  /** Bytes, when the provider says. */
  size?: number;
  /** Decoded text for small text/* attachments (capped by the parser); never binary. */
  text?: string;
  /** Provider media id (WhatsApp) — resolved via Graph media endpoint when downloading. */
  providerId?: string;
  /** Provider media download URL (Slack url_private_download, Discord CDN attachment URL). */
  downloadUrl?: string;
}

/**
 * Where (and how) the answer goes back. One variant per channel; everything a
 * channel's send path needs, and nothing secret (tokens come from env at send
 * time — this object is persisted on the inbound_messages row).
 */
export type ReplyTarget =
  | { channel: 'slack'; teamId: string; channelId: string; threadTs: string; isDm: boolean }
  | {
      channel: 'discord';
      applicationId: string;
      /** The interaction token — valid for 15 minutes after the interaction. */
      interactionToken: string;
      channelId: string;
      /** True for a guild (server) channel — a public place; false for a DM with the bot. */
      isGuild: boolean;
      /** When the interaction token expires (ms epoch). */
      tokenExpiresAt: number;
      /** True when the message arrived over the self-hosted Discord Gateway WebSocket. */
      gatewayMode?: boolean;
      /** Original message id for Discord Gateway reply threading. */
      messageId?: string;
    }
  | { channel: 'whatsapp'; to: string; phoneNumberId: string; contextMessageId: string; isGroup?: boolean; groupId?: string }
  | { channel: 'email'; to: string; subject: string; inReplyTo: string; references: string[] }
  | { channel: 'imessage'; to: string; agentId: string; chatGuid?: string; isGroup?: boolean }
  | { channel: 'signal'; recipient: string; groupId?: string }
  | { channel: 'matrix'; roomId: string; replyToEventId?: string; isPublic: boolean }
  | { channel: 'homeassistant'; conversationId: string };

export interface InboundMessage {
  channel: InboundChannel;
  /** The provider's stable id for this message — the dedupe key (idempotent across provider retries). */
  providerMessageId: string;
  /** The external conversation/thread this message belongs to — maps to ONE Digby chat per paired user. */
  externalThreadId: string;
  /** The sender as the provider identifies them (Slack 'T…:U…', Discord user id, WhatsApp wa_id, email address, iMessage handle). */
  externalUserId: string;
  /** A display label for the sender (never trusted for anything but copy). */
  senderLabel?: string;
  text: string;
  attachments?: InboundAttachment[];
  /** G11: compact redacted structured summary extracted from a forwarded email (flights/hotels/invoices/invites). */
  forwardedHint?: string;
  receivedAt: Date;
  replyTarget: ReplyTarget;
  /** iMessage only: the Digby user who owns the paired Mac that forwarded this (the agent token's user). */
  ownerUserId?: string;
  /** A human label for the thread, used as the new chat's title ("#general", "WhatsApp +1 555…"). */
  threadLabel?: string;
  /** Public place (a Slack channel, a Discord server channel): replies go through SUP-1's public_post content check. */
  isPublic?: boolean;
  /** Multi-party group chat (iMessage group, Slack channel/group, WhatsApp group — refused unless owner opted into Group Privacy Mode). */
  isGroup?: boolean;
  /** Explicit group identifier (iMessage chatGuid, Slack channelId, WhatsApp group_id) for allowlist enforcement. */
  groupId?: string;
  /** True when the platform explicitly confirmed a bot mention (e.g. Slack `app_mention`). */
  platformMentioned?: boolean;
  /**
   * Where an unknown (unpaired) sender is concerned: 'hint' = one pairing
   * instruction a day; 'always' = every time (Discord answers every command
   * privately); 'ignore' = silence (public mentions, email, iMessage).
   */
  unknownSenderPolicy?: 'hint' | 'always' | 'ignore';
}

/** What the pipeline decided — returned for tests and for the webhook handlers that must answer synchronously (Discord). */
export type InboundOutcome =
  | { status: 'duplicate' }
  | { status: 'disabled' }
  | { status: 'paired'; userId: string }
  | { status: 'pairing_failed' }
  | { status: 'unknown_sender'; hinted: boolean }
  | {
      status: 'refused';
      reason: 'child' | 'missing' | 'unreadable' | 'ghost' | 'not_allowlisted' | 'group' | 'group_not_allowlisted' | 'group_no_mention';
    }
  | { status: 'rate_limited' }
  | { status: 'empty' }
  | { status: 'queued'; inboundId: string; chatId: string; delivery: 'started' | 'queued' | 'coding'; steeredTitle?: string }
  | { status: 'steered'; action: 'approved' | 'cancelled' | 'disambiguate' | 'error'; confirmationId?: string; chatId?: string }
  | { status: 'command'; command: string; chatId?: string }
  | { status: 'muted' }
  | { status: 'failed'; error: string };

/** Max characters of inbound text that reach a run (the rest is cut with a note). */
export const INBOUND_MAX_TEXT = 8_000;
/** Max characters of all attachment text appended to a run. */
export const INBOUND_MAX_ATTACHMENT_TEXT = 12_000;

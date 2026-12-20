/**
 * SUP-3 — the provider-agnostic shapes of the teammate pipeline.
 *
 * Each provider adapter (slack-teammate.ts, teams/teams-activity.ts) turns a
 * VERIFIED provider payload into one ChannelEvent; channel-router.ts decides
 * which agent (if any) acts on it; channel-dispatch.ts hands it to that
 * agent's thread chat through the AGT-2 ledger + frame + queue; the run's
 * answer comes back through inbound-reply.ts → channel-reply.ts, which reads
 * the TeammateReplyTarget stored on the ledger row.
 *
 * Pure leaf: types and tiny guards only.
 */

import type { InboundAttachment } from '../inbound/inbound.types';
import type { ChannelProvider } from './channel-binding';

/** Everything needed to post into one external thread — ids only, never a token. */
export type ChannelReplyRoute =
  | { provider: 'slack'; teamId: string; channelId: string; threadTs: string }
  | {
      provider: 'teams';
      /** The Bot Connector base the activity came from (verified against the token's serviceUrl claim). */
      serviceUrl: string;
      /** The thread's conversation id (19:…@thread.tacv2;messageid=<root>). */
      conversationId: string;
      /** The activity to reply to (keeps the answer in the thread). */
      replyToId: string;
      tenantId: string;
      channelId: string;
    };

export interface ChannelEvent {
  provider: ChannelProvider;
  /** Slack team id / Teams tenant id. */
  workspaceId: string;
  channelId: string;
  /** Slack ts / Teams activity id. */
  messageId: string;
  /** The thread root (== messageId for a top-level message). */
  threadKey: string;
  isThreadReply: boolean;
  /** Slack member id (U…) / Teams Entra object id (lower-case GUID; else the 29:… id). */
  senderId: string;
  /** A display label for the sender (copy only, never trusted). */
  senderLabel: string;
  /** Plain text with the bot's own mention removed. */
  text: string;
  /** The message names the bot (@Digby). */
  mentionsBot: boolean;
  /** The message names someone other than the bot (it may be addressed to them). */
  mentionsOthers: boolean;
  receivedAt: Date;
  /** A label for chat titles ("#general"), when the provider gave one. */
  channelLabel?: string;
  attachments?: InboundAttachment[];
  reply: ChannelReplyRoute;
}

/** Why an agent run started in a channel. */
export type TeammateKind = 'mention' | 'follow' | 'watch' | 'offer' | 'handoff';

export const TEAMMATE_KINDS: readonly TeammateKind[] = ['mention', 'follow', 'watch', 'offer', 'handoff'];

export interface TeammateMeta {
  agentId: string;
  ownerId: string;
  bindingId: string | null;
  kind: TeammateKind;
  /** The thread's claim key (channel-thread.ts threadClaimKey). */
  claimKey: string;
  /** How the answer is signed in the channel. */
  persona: { name: string; emoji: string | null };
  /** watch / follow runs may decide to stay quiet (NO_REPLY). */
  silentOk: boolean;
}

/**
 * The reply target a teammate run's inbound_messages row carries. `channel`
 * is the ledger's channel ('slack' | 'teams'); `teammate` marks it as a
 * teammate row (inbound-reply.ts hands it to channel-reply.ts).
 */
export interface TeammateReplyTarget {
  channel: ChannelProvider;
  route: ChannelReplyRoute;
  teammate: TeammateMeta;
}

export function isTeammateTarget(v: unknown): v is TeammateReplyTarget {
  if (!v || typeof v !== 'object') return false;
  const t = v as Record<string, any>;
  return (t.channel === 'slack' || t.channel === 'teams')
    && !!t.teammate && typeof t.teammate === 'object' && typeof t.teammate.agentId === 'string' && typeof t.teammate.ownerId === 'string'
    && !!t.route && typeof t.route === 'object' && (t.route.provider === 'slack' || t.route.provider === 'teams');
}

/** The answer a watch / follow run gives when it has nothing worth posting. */
export const NO_REPLY_TOKEN = 'NO_REPLY';

/** Does the run's final text mean "stay quiet"? Pure. */
export function isNoReply(text: string): boolean {
  const t = String(text ?? '').trim().replace(/[.!*_`"'\s]+$/g, '').replace(/^[*_`"'\s]+/g, '');
  return t === '' || t.toUpperCase() === NO_REPLY_TOKEN || /^\(?no[_ ]reply\)?$/i.test(t);
}

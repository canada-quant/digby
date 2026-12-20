/**
 * SUP-3 — Teams (Bot Framework) activities → the teammate pipeline.
 *
 * An AUTHENTICATED activity (bot-framework-auth.ts) is one of:
 *   - a channel MESSAGE (conversationType 'channel') — a mention of the bot
 *     (Teams sends a bot every channel message that @mentions it), or, when
 *     the app's manifest grants the ChannelMessage.Read.Group RSC permission,
 *     any channel message (thread follow-ups and watch);
 *   - an OFFER CLICK — the Adaptive Card's Action.Submit arrives as a message
 *     activity whose `value` is our card data ({ digbyOffer, decision, task });
 *     an `invoke` named adaptiveCard/action (Action.Execute) is read the same
 *     way;
 *   - anything else (conversationUpdate, reactions, personal or group chats) —
 *     ignored. Talking to your own Digby from Teams 1:1 is not part of SUP-3.
 *
 * Recorded shapes (Bot Framework v3 activity schema, msteams channel):
 *   conversation.id    19:<id>@thread.tacv2;messageid=<thread root id>
 *   channelData        { teamsChannelId, teamsTeamId, channel: { id }, team: { id }, tenant: { id } }
 *   from               { id: '29:…', name, aadObjectId }
 *   recipient          { id: '28:<app id>', name }  — the bot
 *   entities           [{ type: 'mention', mentioned: { id, name }, text: '<at>Name</at>' }]
 *
 * Pure: no I/O.
 */

import type { ChannelEvent } from '../channel-events';
import { CHANNEL_LIMITS } from '../channel-binding';

export interface TeamsOfferClick {
  decision: 'accept' | 'decline';
  offerId: string;
  task: string;
  tenantId: string;
  /** The clicker's Entra object id (lower-case), else their 29:… id. */
  userId: string;
  userLabel: string;
  channelId: string;
  serviceUrl: string;
  conversationId: string;
  /** The card's activity id (to replace it). */
  cardActivityId: string;
}

export type TeamsParse =
  | { kind: 'event'; event: ChannelEvent }
  | { kind: 'offer'; click: TeamsOfferClick; invoke: boolean }
  | { kind: 'ignore'; why: string };

const ENTITY: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", apos: "'", nbsp: ' ' };

/** Teams message HTML → plain text: <at> tags become @Name (the bot's own removed), tags stripped, entities decoded. Pure. */
export function teamsTextToPlain(text: string, botMentionTexts: readonly string[] = []): string {
  let s = String(text ?? '');
  for (const m of botMentionTexts) if (m) s = s.split(m).join(' ');
  return s
    .replace(/<at[^>]*>([\s\S]*?)<\/at>/gi, (_m, name: string) => `@${name.replace(/<[^>]+>/g, '').trim()}`)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&(amp|lt|gt|quot|#39|apos|nbsp);/g, (_m, e: string) => ENTITY[e] ?? _m)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function offerData(activity: any): { data: any; invoke: boolean } | null {
  if (activity?.type === 'message' && activity.value && typeof activity.value === 'object' && typeof activity.value.digbyOffer === 'string') {
    return { data: activity.value, invoke: false };
  }
  if (activity?.type === 'invoke' && activity.name === 'adaptiveCard/action') {
    const data = activity.value?.action?.data;
    if (data && typeof data === 'object' && typeof data.digbyOffer === 'string') return { data, invoke: true };
  }
  return null;
}

/** An authenticated activity → what the teammate pipeline does with it. Pure. */
export function parseTeamsActivity(activity: any, opts: { now?: Date } = {}): TeamsParse {
  if (!activity || typeof activity !== 'object') return { kind: 'ignore', why: 'not an object' };
  const conversation = activity.conversation ?? {};
  const cd = activity.channelData ?? {};
  const tenantId = (str(conversation.tenantId) || str(cd.tenant?.id)).toLowerCase();
  const channelId = str(cd.channel?.id) || str(cd.teamsChannelId);
  const serviceUrl = str(activity.serviceUrl);
  const conversationId = str(conversation.id);
  const from = activity.from ?? {};
  const userId = (str(from.aadObjectId) || str(from.id)).toLowerCase();

  const offer = offerData(activity);
  if (offer) {
    const d = offer.data;
    if (!/^[0-9a-f-]{8,40}$/.test(String(d.digbyOffer))) return { kind: 'ignore', why: 'bad offer id' };
    if (!tenantId || !channelId || !serviceUrl || !conversationId || !userId) return { kind: 'ignore', why: 'offer without ids' };
    return {
      kind: 'offer',
      invoke: offer.invoke,
      click: {
        decision: d.decision === 'accept' ? 'accept' : 'decline',
        offerId: String(d.digbyOffer),
        task: typeof d.task === 'string' ? d.task.slice(0, CHANNEL_LIMITS.offerTaskMax) : '',
        tenantId,
        userId,
        userLabel: str(from.name).slice(0, 80),
        channelId,
        serviceUrl,
        conversationId,
        cardActivityId: str(activity.replyToId),
      },
    };
  }

  if (activity.type !== 'message') return { kind: 'ignore', why: `type ${String(activity.type)}` };
  if (str(conversation.conversationType) !== 'channel') return { kind: 'ignore', why: `conversation ${String(conversation.conversationType ?? '')}` };
  const botId = str(activity.recipient?.id);
  if (str(from.role) === 'bot' || /^28:/.test(str(from.id)) || (botId && str(from.id) === botId)) return { kind: 'ignore', why: 'bot message' };
  const id = str(activity.id);
  if (!id || !tenantId || !channelId || !serviceUrl || !conversationId || !userId) return { kind: 'ignore', why: 'missing ids' };

  const entities: any[] = Array.isArray(activity.entities) ? activity.entities : [];
  const mentions = entities.filter((e) => e?.type === 'mention' && e.mentioned && typeof e.mentioned.id === 'string');
  const botMentions = mentions.filter((e) => botId && e.mentioned.id === botId);
  const mentionsBot = botMentions.length > 0;
  const mentionsOthers = mentions.some((e) => !botId || e.mentioned.id !== botId);
  const text = teamsTextToPlain(str(activity.text), botMentions.map((e) => str(e.text)).filter(Boolean));
  const rootMatch = /;messageid=(\d+)/.exec(conversationId);
  const threadKey = rootMatch ? rootMatch[1] : id;
  const attachments: any[] = Array.isArray(activity.attachments) ? activity.attachments : [];
  const files = attachments.filter((a) => a && a.contentType && a.contentType !== 'text/html');
  return {
    kind: 'event',
    event: {
      provider: 'teams',
      workspaceId: tenantId,
      channelId,
      messageId: id,
      threadKey,
      isThreadReply: threadKey !== id,
      senderId: userId,
      senderLabel: str(from.name).slice(0, 80) || 'a Teams member',
      text,
      mentionsBot,
      mentionsOthers,
      receivedAt: opts.now ?? new Date(),
      ...(str(cd.channel?.name) ? { channelLabel: `#${str(cd.channel.name).slice(0, 80)}` } : {}),
      ...(files.length ? {
        attachments: files.slice(0, 10).map((a) => ({ filename: str(a.name) || 'file', contentType: str(a.contentType).slice(0, 100) })),
      } : {}),
      reply: { provider: 'teams', serviceUrl, conversationId, replyToId: id, tenantId, channelId },
    },
  };
}

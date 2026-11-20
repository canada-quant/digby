/**
 * SUP-3 — the Slack side of the teammate pipeline, on the AGT-2 bot.
 *
 * SAME APP, SAME ENDPOINT: the Events API request is verified by
 * inbound.controller slackEvents (signing secret, 5-minute window, raw body)
 * exactly as before; it then offers the verified body here first
 * (parseSlackChannelEvent → channel-router.ts). A channel no agent is bound to
 * falls straight back to the AGT-2 path (a paired person's own Digby).
 *
 * Events the teammate features need (add to the app's manifest):
 *   app_mention       @Digby in a channel (as AGT-2);
 *   message.channels  public-channel messages — thread follow-ups and watch;
 *   message.groups    the same for private channels.
 * A mention arrives as BOTH app_mention and message.channels; both parse to
 * the same event (a message naming the bot is a mention whichever way it
 * came) with the same dedupe key `<team>:<channel>:<ts>`, so it is handled
 * once.
 *
 * OFFERS use Block Kit buttons (Take it / Not now). Clicks arrive at
 *   POST /inbound/slack/interactivity
 * (`payload=<json>`, form-encoded), verified with the SAME signing secret over
 * the raw body (inbound.controller slackInteractivity). The button `value`
 * carries the offer id and the offered message's text (≤ 1,500 characters):
 * Slack keeps it with our own message, so Digby stores no message text.
 *
 * Replies: chat.postMessage in the thread, signed with the agent's name
 * (`username`, needs the chat:write.customize scope — without it Slack posts
 * as the bot), text escaped so a model answer can never @channel or forge a
 * link. response_url updates (the offer's buttons are replaced) go only to
 * https://hooks.slack.com.
 */

import axios from 'axios';
import logger from '../../../utils/logger';
import { SLACK_API, SLACK_CHUNK, escapeSlackText, slackInboundConfig, slackMarkupToText, splitForChannel, stripLeadingMentions } from '../inbound/channels/slack';
import { CHANNEL_LIMITS } from './channel-binding';
import type { ChannelEvent } from './channel-events';

/** Subtypes that are still a person's message (others — edits, joins, bots — are ignored). */
const PERSON_SUBTYPES = new Set(['thread_broadcast', 'file_share']);

/**
 * A verified Events API body → a channel event, or null (not a channel
 * message a teammate could act on: DMs, bots, edits, joins, the bot itself).
 * Pure.
 */
export function parseSlackChannelEvent(body: any, now = new Date()): ChannelEvent | null {
  if (!body || typeof body !== 'object' || body.type !== 'event_callback') return null;
  const ev = body.event;
  if (!ev || typeof ev !== 'object') return null;
  if (ev.type !== 'app_mention' && ev.type !== 'message') return null;
  if (ev.bot_id || ev.bot_profile) return null;
  if (ev.subtype && !PERSON_SUBTYPES.has(String(ev.subtype))) return null;
  const teamId = String(body.team_id ?? ev.team ?? '');
  const botUserId = String(body.authorizations?.[0]?.user_id ?? '');
  if (!ev.user || (botUserId && ev.user === botUserId)) return null;
  const channelId = String(ev.channel ?? '');
  const ts = String(ev.ts ?? '');
  if (!teamId || !channelId || !ts) return null;
  // DMs and group DMs stay with AGT-2 (a person's own Digby).
  const ct = String(ev.channel_type ?? '');
  if (ct === 'im' || ct === 'mpim' || /^D/.test(channelId)) return null;
  if (!/^[CG]/.test(channelId)) return null;

  const raw = String(ev.text ?? '');
  const mentioned = [...raw.matchAll(/<@([A-Z0-9]+)(?:\|[^>]*)?>/g)].map((m) => m[1]);
  const mentionsBot = ev.type === 'app_mention' || (!!botUserId && mentioned.includes(botUserId));
  const mentionsOthers = mentioned.some((id) => id !== botUserId);
  // The text an agent reads: the leading bot mention(s) removed, Slack markup made plain.
  const text = slackMarkupToText(mentionsBot ? stripLeadingMentions(raw) : raw)
    .replace(botUserId ? new RegExp(`@${botUserId}\\b`, 'g') : /$^/, '')
    .trim();
  const threadRoot = ev.thread_ts ? String(ev.thread_ts) : null;
  const threadKey = threadRoot ?? ts;
  const files: any[] = Array.isArray(ev.files) ? ev.files : [];
  return {
    provider: 'slack',
    workspaceId: teamId,
    channelId,
    messageId: ts,
    threadKey,
    isThreadReply: !!threadRoot && threadRoot !== ts,
    senderId: String(ev.user),
    senderLabel: `<@${String(ev.user)}>`,
    text,
    mentionsBot,
    mentionsOthers,
    receivedAt: now,
    ...(files.length ? {
      attachments: files.slice(0, 10).map((f) => ({
        filename: String(f?.name ?? f?.title ?? 'file'),
        contentType: String(f?.mimetype ?? 'application/octet-stream'),
        ...(typeof f?.size === 'number' ? { size: f.size } : {}),
      })),
    } : {}),
    reply: { provider: 'slack', teamId, channelId, threadTs: threadKey },
  };
}

/** The ledger dedupe key AGT-2 uses for the same message (so both paths dedupe each other). */
export function slackProviderMessageId(ev: Pick<ChannelEvent, 'workspaceId' | 'channelId' | 'messageId'>): string {
  return `${ev.workspaceId}:${ev.channelId}:${ev.messageId}`;
}

/** A link to a Slack message that opens in the workspace for a signed-in member. Pure. */
export function slackMessageLink(channelId: string, ts: string): string {
  return `https://slack.com/archives/${encodeURIComponent(channelId)}/p${String(ts).replace('.', '')}`;
}

export interface SlackPostOptions {
  /** Sign the message with the agent's name (chat:write.customize). */
  username?: string;
  /** Block Kit blocks (single message; `text` is the notification fallback). */
  blocks?: unknown[];
}

/** chat.postMessage into a thread. Returns the first posted message's ts, or null on any failure. */
export async function slackPostTeammate(target: { channelId: string; threadTs: string }, text: string, opts: SlackPostOptions = {}): Promise<string | null> {
  const { botToken } = slackInboundConfig();
  if (!botToken) return null;
  const chunks = opts.blocks ? [escapeSlackText(text).slice(0, 2_900)] : splitForChannel(escapeSlackText(text), SLACK_CHUNK);
  let first: string | null = null;
  let username = opts.username ? opts.username.slice(0, 80) : '';
  const post = (chunk: string) => axios.post(
    `${SLACK_API}/chat.postMessage`,
    {
      channel: target.channelId,
      text: chunk,
      ...(target.threadTs ? { thread_ts: target.threadTs } : {}),
      ...(username ? { username } : {}),
      ...(opts.blocks ? { blocks: opts.blocks } : {}),
      unfurl_links: false,
      unfurl_media: false,
    },
    { headers: { Authorization: `Bearer ${botToken}`, 'Content-Type': 'application/json; charset=utf-8' }, timeout: 15_000 },
  );
  for (const chunk of chunks) {
    try {
      let res = await post(chunk);
      // An app installed without chat:write.customize cannot sign as the agent: post as the bot instead.
      if (!res.data?.ok && username && res.data?.error === 'missing_scope') {
        username = '';
        res = await post(chunk);
      }
      if (!res.data?.ok) {
        logger.warn(`channel-agents slack: chat.postMessage refused (${String(res.data?.error ?? 'unknown')})`);
        return first;
      }
      if (!first) first = String(res.data?.ts ?? '') || 'ok';
    } catch (err: any) {
      logger.warn(`channel-agents slack: chat.postMessage failed: ${err?.message ?? err}`);
      return first;
    }
  }
  return first;
}

// ── Offers (Block Kit) ───────────────────────────────────────────────────────

export const SLACK_OFFER_ACCEPT = 'digby_offer_accept';
export const SLACK_OFFER_DECLINE = 'digby_offer_decline';

/** The button value: the offer id and the offered text (bounded). Pure. */
export function encodeOfferValue(offerId: string, task: string): string {
  // Slack caps a button value at 2,000 characters; JSON escaping can grow the text, so trim until it fits.
  let t = String(task ?? '').slice(0, CHANNEL_LIMITS.offerTaskMax);
  let v = JSON.stringify({ o: offerId, t });
  while (v.length > 1_990 && t.length > 0) {
    t = t.slice(0, Math.max(0, t.length - 100));
    v = JSON.stringify({ o: offerId, t });
  }
  return v;
}

export function decodeOfferValue(raw: unknown): { offerId: string; task: string } | null {
  if (typeof raw !== 'string' || raw.length > 2_000) return null;
  try {
    const v = JSON.parse(raw);
    if (typeof v?.o !== 'string' || !/^[0-9a-f-]{8,40}$/.test(v.o)) return null;
    return { offerId: v.o, task: typeof v.t === 'string' ? v.t.slice(0, CHANNEL_LIMITS.offerTaskMax) : '' };
  } catch {
    return null;
  }
}

/** The offer message's blocks. `line` is already gated (SUP-1) and is escaped here. Pure. */
export function slackOfferBlocks(input: { offerId: string; line: string; task: string; agentName: string }): unknown[] {
  const value = encodeOfferValue(input.offerId, input.task);
  return [
    { type: 'section', text: { type: 'mrkdwn', text: escapeSlackText(input.line).slice(0, 2_900) } },
    {
      type: 'actions',
      block_id: 'digby_offer',
      elements: [
        { type: 'button', action_id: SLACK_OFFER_ACCEPT, style: 'primary', text: { type: 'plain_text', text: 'Take it' }, value },
        { type: 'button', action_id: SLACK_OFFER_DECLINE, text: { type: 'plain_text', text: 'Not now' }, value: JSON.stringify({ o: input.offerId }) },
      ],
    },
    {
      type: 'context',
      elements: [{ type: 'mrkdwn', text: escapeSlackText(`Only ${input.agentName.slice(0, 80)}'s owner, or people they chose, can hand it this.`) }],
    },
  ];
}

export interface SlackOfferClick {
  decision: 'accept' | 'decline';
  offerId: string;
  task: string;
  teamId: string;
  userId: string;
  channelId: string;
  /** The offer message's ts. */
  messageTs: string;
  responseUrl: string | null;
}

/** A verified interactivity body (form-encoded `payload=`) → an offer click, or null. Pure. */
export function parseSlackInteractivity(raw: Buffer | string): SlackOfferClick | null {
  let payload: any;
  try {
    const form = new URLSearchParams(Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw ?? ''));
    payload = JSON.parse(form.get('payload') ?? '');
  } catch {
    return null;
  }
  if (!payload || payload.type !== 'block_actions' || !Array.isArray(payload.actions)) return null;
  const action = payload.actions.find((a: any) => a?.action_id === SLACK_OFFER_ACCEPT || a?.action_id === SLACK_OFFER_DECLINE);
  if (!action) return null;
  const decoded = decodeOfferValue(action.value);
  if (!decoded) return null;
  const teamId = String(payload.team?.id ?? payload.user?.team_id ?? '');
  const userId = String(payload.user?.id ?? '');
  const channelId = String(payload.channel?.id ?? payload.container?.channel_id ?? '');
  const messageTs = String(payload.container?.message_ts ?? payload.message?.ts ?? '');
  if (!teamId || !userId || !channelId) return null;
  const responseUrl = typeof payload.response_url === 'string' && /^https:\/\/hooks\.slack\.com\//.test(payload.response_url) ? payload.response_url : null;
  return {
    decision: action.action_id === SLACK_OFFER_ACCEPT ? 'accept' : 'decline',
    offerId: decoded.offerId,
    task: decoded.task,
    teamId,
    userId,
    channelId,
    messageTs,
    responseUrl,
  };
}

/** Answer a click through its response_url (replace the offer, or tell only the clicker). Best-effort. */
export async function slackRespond(responseUrl: string | null, body: { text: string; replaceOriginal: boolean; mentionUserId?: string }): Promise<boolean> {
  if (!responseUrl || !/^https:\/\/hooks\.slack\.com\//.test(responseUrl)) return false;
  // The clicker's `<@U…>` (a validated member id) is the only markup let through; everything else is escaped.
  const mention = body.mentionUserId && /^[UW][A-Z0-9]{2,30}$/.test(body.mentionUserId) ? `<@${body.mentionUserId}>` : '';
  const text = mention ? escapeSlackText(body.text).split(escapeSlackText(mention)).join(mention) : escapeSlackText(body.text);
  try {
    const res = await axios.post(
      responseUrl,
      body.replaceOriginal
        ? { replace_original: true, text }
        : { response_type: 'ephemeral', replace_original: false, text },
      { headers: { 'Content-Type': 'application/json; charset=utf-8' }, timeout: 10_000 },
    );
    return res.status >= 200 && res.status < 300;
  } catch (err: any) {
    logger.warn(`channel-agents slack: response_url post failed: ${err?.message ?? err}`);
    return false;
  }
}

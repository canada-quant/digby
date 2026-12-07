/**
 * AGT-2 — Slack bot, Events API (inbound) + chat.postMessage (reply).
 *
 * A single shared Slack app with a bot user (SLACK_BOT_TOKEN, `xoxb-…`) and its
 * signing secret (SLACK_SIGNING_SECRET). Distinct from the per-user Slack OAuth
 * integration (digby/slack/*), which reads a person's own workspace
 * through slack-mcp; this bot is the inbound channel.
 *
 * Events handled (subscribe the app to these bot events):
 *   - url_verification  → echo the challenge (after the signature check);
 *   - app_mention       → a public/private channel mention; the reply is
 *                         threaded under the mention (thread_ts = the
 *                         mention's thread, else its ts) and goes through the
 *                         SUP-1 public_post content check first;
 *   - message.im        → a DM with the bot; the reply lands in the same place
 *                         (in-thread when the DM message was in a thread).
 * Ignored: anything with a bot_id, any subtype (edits, deletes, joins,
 * bot_message, …), and the bot's own user id.
 *
 * Dedupe key: `<team>:<channel>:<ts>` — the same message delivered as both
 * app_mention and message.im (a mention inside a DM), or retried by Slack
 * (X-Slack-Retry-Num), is processed once.
 */

import axios from 'axios';
import logger from '../../../../utils/logger';
import type { InboundMessage } from '../inbound.types';

export const SLACK_API = 'https://slack.com/api';
/** Slack accepts ~40k characters but recommends ≤ 4000 per message. */
export const SLACK_CHUNK = 3500;

export function slackInboundConfig(env: NodeJS.ProcessEnv = process.env): { botToken: string; signingSecret: string; missing: string[] } {
  const botToken = (env.SLACK_BOT_TOKEN ?? '').trim();
  const signingSecret = (env.SLACK_SIGNING_SECRET ?? '').trim();
  const missing = [...(botToken ? [] : ['SLACK_BOT_TOKEN']), ...(signingSecret ? [] : ['SLACK_SIGNING_SECRET'])];
  return { botToken, signingSecret, missing };
}

export type SlackParse =
  | { kind: 'challenge'; challenge: string }
  | { kind: 'message'; message: InboundMessage }
  | { kind: 'ignore'; why: string };

/** Strip the leading bot mention(s) (`<@U123>` / `<@U123|digby>`) off an app_mention's text. */
export function stripLeadingMentions(text: string): string {
  return String(text ?? '').replace(/^(\s*<@[A-Z0-9]+(?:\|[^>]*)?>[\s,:]*)+/i, '').trim();
}

/** Turn Slack's `<https://x|label>` / `<#C1|general>` / `<@U1>` markup into plain text the model can read. */
export function slackMarkupToText(text: string): string {
  return String(text ?? '')
    .replace(/<(https?:[^|>]+)\|([^>]+)>/g, '$2 ($1)')
    .replace(/<(https?:[^>]+)>/g, '$1')
    .replace(/<#[A-Z0-9]+\|([^>]+)>/g, '#$1')
    .replace(/<@([A-Z0-9]+)(?:\|[^>]*)?>/g, '@$1')
    .replace(/<!(here|channel|everyone)(?:\|[^>]*)?>/g, '@$1')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

/** Parse a VERIFIED Events API body. Pure. */
export function parseSlackEvent(body: any, now = new Date()): SlackParse {
  if (!body || typeof body !== 'object') return { kind: 'ignore', why: 'not an object' };
  if (body.type === 'url_verification' && typeof body.challenge === 'string') return { kind: 'challenge', challenge: body.challenge };
  if (body.type !== 'event_callback' || !body.event || typeof body.event !== 'object') return { kind: 'ignore', why: `type ${String(body.type)}` };
  const ev = body.event;
  const teamId = String(body.team_id ?? ev.team ?? '');
  const botUserId = String(body.authorizations?.[0]?.user_id ?? '');
  if (ev.bot_id || ev.bot_profile) return { kind: 'ignore', why: 'bot message' };
  if (ev.subtype) return { kind: 'ignore', why: `subtype ${String(ev.subtype)}` };
  if (!ev.user || (botUserId && ev.user === botUserId)) return { kind: 'ignore', why: 'own or userless message' };
  if (!teamId || !ev.channel || !ev.ts) return { kind: 'ignore', why: 'missing ids' };

  const isMention = ev.type === 'app_mention';
  const isDm = ev.type === 'message' && ev.channel_type === 'im';
  if (!isMention && !isDm) return { kind: 'ignore', why: `event ${String(ev.type)}/${String(ev.channel_type ?? '')}` };

  const channelId = String(ev.channel);
  const ts = String(ev.ts);
  const threadRoot = ev.thread_ts ? String(ev.thread_ts) : null;
  const text = slackMarkupToText(isMention ? stripLeadingMentions(ev.text) : String(ev.text ?? '')).trim();
  // A mention always gets a threaded reply; a DM answers where it was asked.
  const replyThread = isMention ? (threadRoot ?? ts) : (threadRoot ?? '');
  const externalThreadId = isMention
    ? `${teamId}:${channelId}:${threadRoot ?? ts}`
    : threadRoot ? `${teamId}:${channelId}:${threadRoot}` : `${teamId}:${channelId}`;
  const files: any[] = Array.isArray(ev.files) ? ev.files : [];
  return {
    kind: 'message',
    message: {
      channel: 'slack',
      providerMessageId: `${teamId}:${channelId}:${ts}`,
      externalThreadId,
      externalUserId: `${teamId}:${String(ev.user)}`,
      senderLabel: `<@${String(ev.user)}>`,
      text,
      ...(files.length ? {
        attachments: files.slice(0, 10).map((f) => ({
          filename: String(f?.name ?? f?.title ?? 'file'),
          contentType: String(f?.mimetype ?? 'application/octet-stream'),
          ...(typeof f?.size === 'number' ? { size: f.size } : {}),
        })),
      } : {}),
      receivedAt: now,
      replyTarget: { channel: 'slack', teamId, channelId, threadTs: replyThread, isDm },
      threadLabel: isDm ? 'Direct message' : `#${channelId}`,
      isPublic: !isDm,
      ...(!isDm ? { isGroup: true, groupId: channelId, platformMentioned: isMention } : {}),
      unknownSenderPolicy: isDm ? 'hint' : 'ignore',
    },
  };
}

/** Escape the three characters Slack treats as markup, so model output can never @channel or forge links. */
export function escapeSlackText(text: string): string {
  return String(text ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function splitForChannel(text: string, limit: number): string[] {
  const t = String(text ?? '');
  if (t.length <= limit) return [t];
  const out: string[] = [];
  let rest = t;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n', limit);
    if (cut < limit * 0.5) cut = rest.lastIndexOf(' ', limit);
    if (cut < limit * 0.5) cut = limit;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\s+/, '');
  }
  if (rest) out.push(rest);
  return out;
}

/** chat.postMessage (threaded when threadTs is set). True only when Slack accepted every chunk. */
export async function slackPostMessage(target: { channelId: string; threadTs?: string }, text: string): Promise<boolean> {
  const { botToken } = slackInboundConfig();
  if (!botToken) return false;
  for (const chunk of splitForChannel(escapeSlackText(text), SLACK_CHUNK)) {
    try {
      const res = await axios.post(
        `${SLACK_API}/chat.postMessage`,
        { channel: target.channelId, text: chunk, ...(target.threadTs ? { thread_ts: target.threadTs } : {}), unfurl_links: false, unfurl_media: false },
        { headers: { Authorization: `Bearer ${botToken}`, 'Content-Type': 'application/json; charset=utf-8' }, timeout: 15_000 },
      );
      if (!res.data?.ok) {
        logger.warn(`inbound slack: chat.postMessage refused (${String(res.data?.error ?? 'unknown')})`);
        return false;
      }
    } catch (err: any) {
      logger.warn(`inbound slack: chat.postMessage failed: ${err?.message ?? err}`);
      return false;
    }
  }
  return true;
}

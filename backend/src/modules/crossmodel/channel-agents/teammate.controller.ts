/**
 * SUP-3 — the provider-facing handlers of the teammate pipeline. The routes
 * live on the AGT-2 inbound router (public by session, authenticated by the
 * provider: inbound.routes.ts → inbound.controller delegates here), and their
 * raw bounded bodies come from inbound/raw-body.ts.
 *
 *   Slack events          inbound.controller slackEvents verifies the request
 *                         and calls routeSlackEventBody first; 'fallback' hands
 *                         the event back to the AGT-2 pipeline.
 *   Slack interactivity   POST /inbound/slack/interactivity — the offer
 *                         buttons. Same signing secret, same 5-minute window,
 *                         the same uniform 401; ACK at once (Slack's 3-second
 *                         window), answer through response_url.
 *   Teams activities      POST /inbound/teams/messages — Bot Framework JWT
 *                         (bot-framework-auth.ts), uniform 401; tenant-pinned
 *                         when TEAMS_BOT_TENANT_ID is set; ACK at once, work
 *                         after.
 *
 * Unconfigured providers answer 503 (the AGT-2 convention).
 */

import type { Request, Response } from 'express';
import logger from '../../../utils/logger';
import { rawBodyOf } from '../inbound/raw-body';
import { slackInboundConfig } from '../inbound/channels/slack';
import { verifySlackSignature } from '../inbound/signatures';
import { teamsBotConfig } from './channel-config';
import { routeChannelEventSafe } from './channel-router';
import { handleOfferClick } from './channel-offers';
import { parseSlackChannelEvent, parseSlackInteractivity, slackRespond } from './slack-teammate';
import { authenticateBotFrameworkRequest } from './teams/bot-framework-auth';
import { parseTeamsActivity } from './teams/teams-activity';
import { teamsUpdateActivity } from './teams/teams-connector';

const INVALID_SIGNATURE = { error: 'invalid request signature' };
const NOT_CONFIGURED = { error: 'not configured' };

/** A VERIFIED Events API body: the teammate pipeline's, or 'fallback' to AGT-2. Never throws. */
export async function routeSlackEventBody(body: unknown): Promise<'handled' | 'fallback'> {
  const ev = parseSlackChannelEvent(body);
  if (!ev) return 'fallback';
  const out = await routeChannelEventSafe(ev);
  return out.status === 'fallback' ? 'fallback' : 'handled';
}

export async function slackInteractivity(req: Request, res: Response) {
  const cfg = slackInboundConfig();
  if (cfg.missing.length) return res.status(503).json(NOT_CONFIGURED);
  const raw = rawBodyOf(req);
  if (!verifySlackSignature({ signingSecret: cfg.signingSecret, timestamp: req.headers['x-slack-request-timestamp'], signature: req.headers['x-slack-signature'], rawBody: raw })) {
    return res.status(401).json(INVALID_SIGNATURE);
  }
  const click = parseSlackInteractivity(raw);
  // ACK inside Slack's 3-second window; an interaction that is not an offer button is simply acknowledged.
  res.status(200).send('');
  if (!click) return;
  void (async () => {
    const out = await handleOfferClick({
      provider: 'slack', offerId: click.offerId, decision: click.decision, task: click.task,
      workspaceId: click.teamId, channelId: click.channelId, userId: click.userId, userLabel: `<@${click.userId}>`,
    });
    const replace = out.status === 'accepted' || out.status === 'declined';
    await slackRespond(click.responseUrl, { text: out.message, replaceOriginal: replace, mentionUserId: click.userId });
  })().catch((err) => logger.warn(`channel-agents slack: offer click failed: ${err?.message ?? err}`));
}

export async function teamsMessages(req: Request, res: Response) {
  const cfg = teamsBotConfig();
  if (cfg.missing.length) return res.status(503).json(NOT_CONFIGURED);
  const raw = rawBodyOf(req);
  let activity: any;
  try {
    activity = JSON.parse(raw.toString('utf8'));
  } catch {
    return res.status(400).json({ error: 'invalid JSON' });
  }
  const auth = await authenticateBotFrameworkRequest({ authorization: req.headers.authorization, activity: activity ?? {}, appId: cfg.appId });
  if (!auth.ok) return res.status(401).json(INVALID_SIGNATURE);
  const parsed = parseTeamsActivity(activity);
  const tenant = parsed.kind === 'event' ? parsed.event.workspaceId : parsed.kind === 'offer' ? parsed.click.tenantId : null;
  // A single-tenant bot only takes its own tenant's traffic.
  if (cfg.tenantId && tenant && tenant !== cfg.tenantId) return res.status(401).json(INVALID_SIGNATURE);
  if (parsed.kind === 'ignore') return res.status(200).json({});
  if (parsed.kind === 'event') {
    res.status(200).json({});
    void routeChannelEventSafe(parsed.event);
    return;
  }
  const click = parsed.click;
  const work = handleOfferClick({
    provider: 'teams', offerId: click.offerId, decision: click.decision, task: click.task,
    workspaceId: click.tenantId, channelId: click.channelId, userId: click.userId, userLabel: click.userLabel,
  });
  if (parsed.invoke) {
    // Action.Execute: the invoke answer is shown to the clicker.
    const out = await work.catch(() => ({ status: 'failed' as const, message: 'That did not work. Try again.' }));
    if (out.status === 'accepted' || out.status === 'declined') {
      await teamsUpdateActivity({ serviceUrl: click.serviceUrl, conversationId: click.conversationId }, click.cardActivityId, out.message).catch(() => false);
    }
    return res.status(200).json({ statusCode: 200, type: 'application/vnd.microsoft.activity.message', value: out.message });
  }
  res.status(200).json({});
  void work
    .then(async (out) => {
      // Action.Submit has no private answer in a channel: a decision replaces the card; a refusal changes nothing.
      if (out.status === 'accepted' || out.status === 'declined') {
        await teamsUpdateActivity({ serviceUrl: click.serviceUrl, conversationId: click.conversationId }, click.cardActivityId, out.message);
      } else {
        logger.info(`channel-agents teams: offer click not applied (${out.status})`);
      }
    })
    .catch((err) => logger.warn(`channel-agents teams: offer click failed: ${err?.message ?? err}`));
}

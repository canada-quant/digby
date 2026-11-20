/**
 * SUP-3 — post into an external thread, whichever provider it is. Callers
 * have ALREADY gated model-written text through SUP-1 (channel-reply.ts,
 * channel-offers.ts); fixed lines (held, on it, not now) carry no model text.
 *
 * Slack signs each message with the agent's name (username override); Teams
 * has one bot identity for every agent, so the agent's name leads the text.
 */

import { slackPostTeammate, slackOfferBlocks } from './slack-teammate';
import { teamsOfferCard, teamsReply } from './teams/teams-connector';
import type { ChannelReplyRoute } from './channel-events';

export interface Persona {
  name: string;
  emoji: string | null;
}

function signature(p: Persona): string {
  return `${p.emoji ? `${p.emoji} ` : ''}${p.name}`.replace(/\s+/g, ' ').trim().slice(0, 80);
}

/** Post text in the route's thread. Returns the posted message id ('ok' / '' when the provider gave none), or null. */
export async function postInThread(route: ChannelReplyRoute, text: string, persona?: Persona | null): Promise<string | null> {
  if (route.provider === 'slack') {
    return slackPostTeammate({ channelId: route.channelId, threadTs: route.threadTs }, text, persona ? { username: `${signature(persona)} (Digby)` } : {});
  }
  return teamsReply(route, { text: persona ? `**${signature(persona)}:** ${text}` : text });
}

/** Post an offer (buttons / an Adaptive Card) in the route's thread. `line` is already gated. */
export async function postOffer(route: ChannelReplyRoute, input: { offerId: string; line: string; task: string; persona: Persona }): Promise<string | null> {
  const agentName = signature(input.persona);
  if (route.provider === 'slack') {
    return slackPostTeammate(
      { channelId: route.channelId, threadTs: route.threadTs },
      input.line,
      { username: `${agentName} (Digby)`, blocks: slackOfferBlocks({ offerId: input.offerId, line: input.line, task: input.task, agentName }) },
    );
  }
  return teamsReply(route, { card: teamsOfferCard({ offerId: input.offerId, line: input.line, task: input.task, agentName }), summary: `${agentName} can take this` });
}

/**
 * AGT-2 — the short fixed lines a channel sends back without running Digby
 * (pairing, refusals, limits). Fixed copy only: none of these ever quotes the
 * inbound text back, and none names another account.
 */

import { instanceSiteLabel } from '../../digby/platform/instance-setup';
import { CHANNEL_LABEL, type InboundChannel } from './inbound.types';

const site = () => instanceSiteLabel();
const where = (channel: InboundChannel) => `${site()} → Account → Integrations → ${CHANNEL_LABEL[channel] === 'email' ? 'Email' : CHANNEL_LABEL[channel]}`;

/** How to send the code on each channel. */
function pairHow(channel: InboundChannel): string {
  if (channel === 'discord') return 'run /digby pair:<code>';
  if (channel === 'email') return 'email this address with the subject "pair <code>"';
  return 'send "pair <code>" here';
}

export const notices = {
  pairingInstruction: (channel: InboundChannel) =>
    `Hi — I'm Digby. To talk to me here, link this ${CHANNEL_LABEL[channel]} account first: open ${where(channel)}, get a pairing code, then ${pairHow(channel)}.`,
  paired: (channel: InboundChannel) =>
    `✅ Paired. This ${CHANNEL_LABEL[channel]} account now talks to your Digby — each conversation here gets its own chat in Digby, and my answers come back here.`,
  pairFailed: (channel: InboundChannel) =>
    `That pairing code is not valid or has expired. Get a fresh one at ${where(channel)} (codes last 10 minutes and work once).`,
  pairThrottled: () => 'Too many pairing attempts — wait ten minutes, then try again with a fresh code.',
  disabled: (channel: InboundChannel) =>
    `Messages from ${CHANNEL_LABEL[channel]} are turned off for your Digby account. Turn them back on at ${where(channel)}.`,
  kid: (channel: InboundChannel) =>
    `Digby Kids works in the Digby app, not over ${CHANNEL_LABEL[channel]} — open ${site()} and sign in with your kids account to keep going.`,
  unlinked: (channel: InboundChannel) =>
    `This ${CHANNEL_LABEL[channel]} account is no longer connected to a Digby account — pair it again at ${where(channel)}.`,
  unavailable: (channel: InboundChannel) =>
    `Digby is temporarily unavailable over ${CHANNEL_LABEL[channel]} — please try again in a moment.`,
  ghost: (channel: InboundChannel) =>
    `This conversation is linked to a private (ghost) chat in Digby, so I won't take ${CHANNEL_LABEL[channel]} messages into it. Continue in the Digby app.`,
  rateLimited: () => 'You are sending messages faster than I can take them — give me a few minutes, then try again.',
  busy: () => 'This conversation already has a long queue in Digby — try again in a few minutes.',
  failed: () => 'Sorry, I could not take that message just now. Please try again in a moment.',
  coding: (url: string) => `That turned into a coding session — follow it in Digby: ${url}`,
  held: () => 'I drafted an answer, but it needs your review before I post it here. Open Digby to see it and post it yourself.',
  noAnswer: () => 'Sorry, I could not put an answer together just now. Please try again in a moment.',
};

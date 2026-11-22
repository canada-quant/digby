/**
 * SUP-7 telephony — the run's answer to an inbound text goes back by text.
 *
 * The chat-agent finalize calls deliverPhoneReplyForRun for a run whose
 * message was framed with `[PHONE ref=<id>]` (webhook origin). It claims its
 * own telephony_messages row ONCE (status queued → replying, the row's owner
 * and chat must match the run's), then:
 *
 *   - the answer is turned into a text: markdown stripped, whitespace folded,
 *     cut to TELEPHONY_LIMITS.smsReplyMaxChars at a sentence or word boundary;
 *     NO_REPLY (or nothing) sends nothing;
 *   - the sender must not have opted out (STOP), and the line's owner must be
 *     under the monthly text cap;
 *   - SUP-1 decides with the built-in 'allow' (answering someone who texted
 *     the line is what the line is set up to do) in category sms_send: an
 *     owner rule "Text messages → Ask" holds the reply as a card
 *     (`sms_reply`, sent on Confirm by sendHeldReply); "Hand off" posts the
 *     draft in the chat for the owner to send themself.
 *
 * Never throws; logs carry ids and masked numbers only.
 */

import logger from '../../../utils/logger';
import prisma from '../../../config/database';
import { isNoReply } from '../channel-agents/channel-events';
import { phoneRefOf } from './phone-frame';
import { formatPhone, maskPhone } from './phone-numbers';
import { telephonyProvider } from './providers';
import { TELEPHONY_LIMITS } from './telephony-limits';
import { ops } from './telephony-ops';
import { capRefusal, checkCaps, isOptedOut, loadSettings, resolveLineByNumber, smsCostMicros, smsSegments } from './telephony.service';

const db = prisma as any;

/** A run's answer as a text message. Pure. */
export function smsReplyText(finalText: string, max = TELEPHONY_LIMITS.smsReplyMaxChars): string {
  let t = String(finalText ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, '$1 ($2)')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/(\*\*|__|\*|_|~~|`)/g, '')
    .replace(/^\s*[-*+]\s+/gm, '• ')
    .replace(/\s+/g, ' ')
    .trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  const sentence = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('? '), cut.lastIndexOf('! '));
  const word = cut.lastIndexOf(' ');
  t = sentence > max * 0.5 ? cut.slice(0, sentence + 1) : `${cut.slice(0, word > max * 0.5 ? word : cut.length)}…`;
  return t;
}

async function sendReply(row: any, text: string, opts: { confirmationId?: string } = {}): Promise<{ ok: boolean; message: string }> {
  const provider = telephonyProvider();
  if (!provider) return { ok: false, message: 'Phone texts are not set up on this Digby any more.' };
  const resolved = row.numberId ? await db.telephonyNumber.findUnique({ where: { id: row.numberId } }) : null;
  const lineRes = resolved ? await resolveLineByNumber(resolved.e164) : null;
  const line = lineRes?.line;
  if (!line || line.ownerId !== row.ownerId) return { ok: false, message: 'That Digby number is no longer assigned here.' };
  if (await isOptedOut(row.remoteE164)) return { ok: false, message: 'The sender texted STOP, so no reply can be sent.' };
  const segments = smsSegments(text);
  const caps = await checkCaps(row.ownerId, { sms: segments });
  if (!caps.ok) return { ok: false, message: capRefusal(caps, 'texts') };
  const settings = await loadSettings();
  try {
    const sent = await provider.sendSms({ from: line.number.e164, to: row.remoteE164, text });
    await db.telephonyMessage.create({
      data: {
        numberId: row.numberId, provider: provider.id, providerMessageId: sent.providerMessageId, direction: 'outbound', ownerId: row.ownerId,
        agentId: row.agentId ?? null, orgId: row.orgId ?? null, chatId: row.chatId ?? null, remoteE164: row.remoteE164, senderKind: 'agent',
        status: 'sent', body: text, segments, costEstimateMicros: smsCostMicros(segments, settings), replyToId: row.id, confirmationId: opts.confirmationId ?? null,
      },
    });
    await db.telephonyMessage.update({ where: { id: row.id }, data: { status: 'replied' } });
    logger.info(`telephony: reply sent to ${maskPhone(row.remoteE164)} (${segments} segment(s))`);
    return { ok: true, message: `Sent to ${formatPhone(row.remoteE164)}.` };
  } catch (err: any) {
    await db.telephonyMessage.update({ where: { id: row.id }, data: { status: 'failed', error: String(err?.code ?? err?.status ?? 'error').slice(0, 40) } }).catch(() => undefined);
    logger.warn(`telephony: reply to ${maskPhone(row.remoteE164)} failed (${err?.status ?? err?.name ?? 'error'})`);
    return { ok: false, message: 'The reply did not go through.' };
  }
}

export async function deliverPhoneReplyForRun(input: { chatId: string; userId: string | null; message: string; finalText: string }): Promise<void> {
  try {
    const ref = phoneRefOf(input.message);
    if (!ref || !input.userId) return;
    const row = await db.telephonyMessage.findFirst({ where: { id: ref, ownerId: input.userId, chatId: input.chatId, direction: 'inbound' } });
    if (!row) return;
    const claimed = await db.telephonyMessage.updateMany({ where: { id: ref, status: 'queued' }, data: { status: 'replying' } });
    if (!claimed.count) return;
    const text = isNoReply(input.finalText) ? '' : smsReplyText(input.finalText);
    if (!text || isNoReply(text)) {
      await db.telephonyMessage.update({ where: { id: ref }, data: { status: 'no_reply' } });
      return;
    }
    const ownerId = input.userId;
    const ctx = { userId: ownerId, sessionId: input.chatId, machineTriggered: true };
    const ev = await ops().evaluate(ctx, 'sms_reply', { to: row.remoteE164, text }, 'allow');
    if (ev.decision === 'ask') {
      await ops().stage(ctx, 'sms_reply', { messageId: row.id, text }, `Reply by text to ${formatPhone(row.remoteE164)}: "${text}"`, ev.triggeredBy);
      await db.telephonyMessage.update({ where: { id: ref }, data: { status: 'held' } });
      return;
    }
    if (ev.decision === 'handoff' || ev.decision === 'deny') {
      await ops().postNote({
        ownerId, chatId: input.chatId, kind: 'phone_notice',
        content: `Your approval rules hand texts to you, so nothing was sent. To answer ${formatPhone(row.remoteE164)} yourself:\n\n> ${text}`,
      });
      await db.telephonyMessage.update({ where: { id: ref }, data: { status: 'handoff' } });
      return;
    }
    const r = await sendReply(row, text);
    if (!r.ok) {
      await db.telephonyMessage.update({ where: { id: ref }, data: { status: 'blocked', error: r.message.slice(0, 120) } }).catch(() => undefined);
      await ops().postNote({ ownerId, chatId: input.chatId, kind: 'phone_notice', content: `The reply by text was not sent: ${r.message}` });
    }
  } catch (err: any) {
    logger.warn(`telephony: reply delivery failed: ${err?.name ?? 'error'}`);
  }
}

/** The owner confirmed a held reply card: send the STAGED text to the row's sender. */
export async function sendHeldReply(userId: string, args: { messageId?: string; text?: string }): Promise<string> {
  const row = args?.messageId ? await db.telephonyMessage.findFirst({ where: { id: String(args.messageId), ownerId: userId, direction: 'inbound' } }) : null;
  if (!row) return JSON.stringify({ ok: false, message: 'That text is no longer here.' });
  const text = smsReplyText(String(args.text ?? ''));
  if (!text) return JSON.stringify({ ok: false, message: 'Nothing to send.' });
  const r = await sendReply(row, text);
  return JSON.stringify({ ok: r.ok, message: r.message });
}

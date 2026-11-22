/**
 * SUP-7 telephony — an INBOUND TEXT to one of this instance's numbers.
 *
 * The webhook has already verified the provider's signature and the replay
 * guard. Then, in order:
 *
 *   1. NUMBER    the `To` number must be one of ours — else 404 (after the
 *                signature check, so nobody can probe which numbers exist).
 *   2. DEDUPE    the provider message id is inserted once (telephony_messages
 *                unique key): a provider retry is a no-op.
 *   3. LINE      the number's live line (an agent's, or a person's own Digby);
 *                unassigned, an archived agent, or an inactive or CHILD owner →
 *                nothing runs (recorded 'unrouted').
 *   4. KEYWORDS  STOP / START / HELP (and the French ARRÊT / AIDE carriers
 *                use): STOP stores an opt-out that blocks every send to that
 *                number until START. The carrier usually answers these itself
 *                (Twilio, Telnyx); Digby replies only when it did not.
 *   5. SENDER    the owner's VERIFIED phone (Account → Phone) → a normal
 *                hand-off to the agent's home conversation (or the person's
 *                Phone chat), as an UNATTENDED run: the text is framed as
 *                untrusted, can approve nothing, and anything consequential
 *                stages a card; a number on the line's allowed-texters list → a
 *                REQUESTER turn in its own thread chat, phone-safe (the SUP-3
 *                posture: web only, no owner memory or connected apps unless the
 *                owner widened it); anyone else → ignored, or a "message from an
 *                unknown number" inbox card (the owner's choice). An unknown
 *                sender NEVER starts a run and never reaches a tool.
 *   6. LIMITS    per sender per line (20 texts / 10 minutes) — over it, the
 *                text is recorded and dropped.
 *
 * The run's answer goes back by text through sms-reply.ts. Logs carry masked
 * numbers and ids only — never message text.
 */

import logger from '../../../utils/logger';
import prisma from '../../../config/database';
import { framePhoneMessage, neutralisePhoneText } from './phone-frame';
import { formatPhone, maskPhone, maskPhoneForDisplay, normalizeE164 } from './phone-numbers';
import { ownerThreadChat, requesterThreadChat } from './phone-threads';
import type { InboundSms, TelephonyProviderAdapter } from './providers/types';
import { takeSlot } from './rate';
import { TELEPHONY_LIMITS } from './telephony-limits';
import { ops } from './telephony-ops';
import {
  clearOptOut,
  isOptedOut,
  loadSettings,
  orgOf,
  recordOptOut,
  resolveLineByNumber,
  smsCostMicros,
  smsSegments,
  verifiedPhoneOf,
  type ResolvedLine,
} from './telephony.service';

const db = prisma as any;

export type ComplianceKeyword = 'STOP' | 'START' | 'HELP';

const STOP_WORDS = new Set(['STOP', 'STOPALL', 'STOP ALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT', 'REVOKE', 'OPTOUT', 'OPT OUT', 'ARRET', 'ARRETER']);
const START_WORDS = new Set(['START', 'UNSTOP', 'YES', 'RESUME', 'DEBUT']);
const HELP_WORDS = new Set(['HELP', 'INFO', 'AIDE']);

/** A whole-message compliance keyword (case, accents and trailing punctuation ignored), else null. Pure. */
export function complianceKeyword(text: string): ComplianceKeyword | null {
  const t = String(text ?? '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toUpperCase().replace(/[^A-Z ]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!t || t.length > 16) return null;
  if (STOP_WORDS.has(t)) return 'STOP';
  if (START_WORDS.has(t)) return 'START';
  if (HELP_WORDS.has(t)) return 'HELP';
  return null;
}

export function keywordReply(k: ComplianceKeyword, line: ResolvedLine): string {
  const who = line.agent ? `${line.agent.name}, an AI assistant on Digby` : 'Digby, an AI assistant';
  if (k === 'STOP') return `You will get no more texts from this number. Reply START to receive them again.`;
  if (k === 'START') return `You will receive texts from this number again. Reply STOP to opt out, HELP for help.`;
  return `This is ${who}. Texts may be answered by AI. Reply STOP to opt out. Msg & data rates may apply.`;
}

export type SenderKind = 'owner' | 'allowed' | 'unknown';

/** Who is calling / texting this line. */
export async function classifySender(line: ResolvedLine, fromE164: string, channel: 'text' | 'call'): Promise<SenderKind> {
  const verified = await verifiedPhoneOf(line.ownerId);
  if (verified && verified === fromE164) return 'owner';
  const list = channel === 'text' ? line.settings.allowedTexters : line.settings.allowedCallers;
  return list.includes(fromE164) ? 'allowed' : 'unknown';
}

export type InboundSmsOutcome =
  | 'unknown_number' | 'duplicate' | 'unrouted' | 'keyword' | 'rate_limited' | 'ignored' | 'noted' | 'queued' | 'refused' | 'failed';

/** Send a compliance / system reply (never capped: carrier rules come first). Never throws. */
async function sendSystemText(provider: TelephonyProviderAdapter, line: ResolvedLine, to: string, text: string, replyToId: string, numberId: string): Promise<void> {
  try {
    const settings = await loadSettings();
    const sent = await provider.sendSms({ from: line.number.e164, to, text });
    const segments = smsSegments(text);
    await db.telephonyMessage.create({
      data: {
        numberId, provider: provider.id, providerMessageId: sent.providerMessageId, direction: 'outbound', ownerId: line.ownerId, agentId: line.agent?.id ?? null,
        orgId: await orgOf(line.ownerId), remoteE164: to, senderKind: 'system', status: 'sent', body: text, segments, costEstimateMicros: smsCostMicros(segments, settings), replyToId,
      },
    });
  } catch (err: any) {
    logger.warn(`telephony: system text to ${maskPhone(to)} failed (${err?.status ?? err?.name ?? 'error'})`);
  }
}

export async function handleInboundSms(sms: InboundSms, provider: TelephonyProviderAdapter): Promise<InboundSmsOutcome> {
  const to = normalizeE164(sms.to);
  const from = normalizeE164(sms.from) ?? String(sms.from ?? '').replace(/[^\d+]/g, '').slice(0, 20);
  const resolved = to ? await resolveLineByNumber(to) : null;
  if (!resolved) return 'unknown_number';
  const { line, numberId } = resolved;

  // Dedupe on the provider's message id (a retry inserts nothing).
  let row: { id: string };
  try {
    row = await db.telephonyMessage.create({
      data: {
        numberId, provider: provider.id, providerMessageId: String(sms.providerMessageId).slice(0, 120), direction: 'inbound',
        ownerId: line?.ownerId ?? null, agentId: line?.agent?.id ?? null, orgId: line ? await orgOf(line.ownerId) : null,
        remoteE164: from, status: 'received', body: String(sms.text ?? '').slice(0, TELEPHONY_LIMITS.smsInboundMaxChars), segments: sms.segments,
      },
      select: { id: true },
    });
  } catch (err: any) {
    if (err?.code === 'P2002') return 'duplicate';
    logger.warn(`telephony: inbound text ledger failed: ${err?.name ?? 'error'}`);
    return 'failed';
  }
  const set = (data: Record<string, unknown>) => db.telephonyMessage.update({ where: { id: row.id }, data }).catch(() => undefined);

  if (!line) {
    await set({ status: 'unrouted' });
    logger.info(`telephony: text to an unassigned or inactive line from ${maskPhone(from)} — not routed`);
    return 'unrouted';
  }

  // Compliance keywords: honoured before anything else, whoever sent them.
  const keyword = complianceKeyword(sms.text);
  if (keyword) {
    const underLimit = await takeSlot(`kw:${numberId}:${from}`, 5, 3_600);
    if (keyword === 'STOP') await recordOptOut(from, 'STOP', numberId);
    if (keyword === 'START') await clearOptOut(from);
    await set({ status: keyword === 'STOP' ? 'opt_out' : keyword === 'START' ? 'opt_in' : 'help', keyword, senderKind: 'system' });
    if (!sms.providerHandledKeyword && underLimit) await sendSystemText(provider, line, from, keywordReply(keyword, line), row.id, numberId);
    logger.info(`telephony: ${keyword} from ${maskPhone(from)} on line ${line.number.id.slice(0, 8)}${sms.providerHandledKeyword ? ' (the carrier replied)' : ''}`);
    return 'keyword';
  }

  if (!(await takeSlot(`sms:${numberId}:${from}`, TELEPHONY_LIMITS.senderPerWindow, TELEPHONY_LIMITS.senderWindowSec))) {
    await set({ status: 'ignored', error: 'rate_limited' });
    return 'rate_limited';
  }

  const sender = await classifySender(line, from, 'text');
  await set({ senderKind: sender });

  if (sender === 'unknown') {
    if (line.settings.unknownSenderPolicy !== 'inbox') {
      await set({ status: 'ignored' });
      return 'ignored';
    }
    if (!(await takeSlot(`note:${line.lineKey}`, TELEPHONY_LIMITS.unknownNotesPerHour, 3_600))) {
      await set({ status: 'ignored', error: 'note_limit' });
      return 'ignored';
    }
    // An inbox NOTE: the words are shown to the owner as a quote. No run starts; no tool is reachable.
    const chatId = await ownerThreadChat(line);
    const quote = neutralisePhoneText(sms.text).replace(/\s+/g, ' ').trim().slice(0, 500);
    const r = await ops().flagInbox({
      ownerId: line.ownerId,
      chatId,
      question: `A text from an unknown number (${maskPhoneForDisplay(from)}) to ${line.agent ? `${line.agent.name}'s number` : 'your Digby number'}`,
      context: `They wrote: «${quote}»\n\nNothing was done and no one answered. To let this number get answers, add ${formatPhone(from)} to the line's allowed texters (Agent → Phone, or Account → Phone).`,
    });
    await set({ status: r.ok ? 'noted' : 'ignored', chatId });
    return r.ok ? 'noted' : 'ignored';
  }

  if (await isOptedOut(from)) {
    // They texted after STOP (without START): record it; no reply can go back.
    logger.info(`telephony: text from opted-out ${maskPhone(from)} — routed, but no reply can be sent`);
  }

  const lineLabel = `${line.agent ? `${line.agent.name}'s` : 'the owner\'s'} Digby number`;
  let chatId: string;
  try {
    chatId = sender === 'owner' ? await ownerThreadChat(line) : await requesterThreadChat(line, from);
  } catch (err: any) {
    await set({ status: 'failed', error: 'chat' });
    logger.warn(`telephony: thread chat for line ${line.number.id.slice(0, 8)} failed: ${err?.name ?? 'error'}`);
    return 'failed';
  }
  const content = framePhoneMessage({ messageId: row.id, text: sms.text, senderKind: sender, fromE164: from, lineLabel });
  // 'queued' BEFORE the run can finish (a fast run's finalize claims the reply off status 'queued').
  await set({ status: 'queued', chatId });
  const res = await ops().queueRun({ ownerId: line.ownerId, chatId, content });
  if (res === 'refused') {
    await set({ status: 'refused' });
    return 'refused';
  }
  logger.info(`telephony: text from ${maskPhone(from)} (${sender}) → chat ${chatId.slice(0, 8)} (${res})`);
  return 'queued';
}

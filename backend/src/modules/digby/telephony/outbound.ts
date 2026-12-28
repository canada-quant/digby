/**
 * SUP-7 telephony — OUTBOUND calls and texts, only through SUP-1.
 *
 * A run asks with send_sms / place_phone_call (telephony-tools.ts). Nothing
 * dials or texts unless every step below passes; the first ones are HARD
 * refusals no rule, admin or approval can lift:
 *
 *   1. telephony on (a provider set up, not air-gapped); the owner an adult;
 *   2. ONE recipient (no bulk sending: a list, "a and b", two numbers → refused);
 *   3. never an emergency / N11 / premium / toll / short number
 *      (phone-numbers.ts blockedReason) and never one of Digby's own numbers;
 *   4. NANP by default, other country codes only when an admin allowlisted them;
 *   5. not opted out (STOP);
 *   6. inside the outbound window (quiet-hours.ts — the recipient's zone
 *      where known, else the owner's);
 *   7. under the monthly caps (person and org) and the lifetime spend cap;
 *
 * then the SUP-1 decision with the BUILT-IN decision 'ask' (category
 * sms_send / phone_call):
 *
 *   ask      a confirm card (stageRuleConfirmation). An unattended run
 *            (schedule, hook, agent wake, inbound webhook) can only stage it:
 *            consumeRuleConfirmation refuses a run with no person's turn, and
 *            the owner's click on the card executes it (confirmations
 *            controller → executeConfirmedTelephonyTool);
 *   handoff  the text / the number to call, for the owner to send themself;
 *   allow    only when the owner wrote an Allow rule, on their own turn, AND
 *            the number was contacted successfully before — a FIRST contact is
 *            never auto-approved, whatever the rules say.
 *
 * Every hard check runs AGAIN when a staged card executes (the window may
 * have closed, the person may have texted STOP, the cap may be spent).
 */

import logger from '../../../utils/logger';
import type { RuleGateContext } from '../action-rules/action-gate';
import { callTokenSecret, mintCallToken } from './call-token';
import {
  BLOCKED_REASON_TEXT,
  blockedReason,
  countryAllowed,
  formatPhone,
  looksLikeSeveralRecipients,
  maskPhone,
  normalizeE164,
} from './phone-numbers';
import { mediaUrlFor, telephonyProvider, telephonyUrls } from './providers';
import { checkOutboundWindow } from './quiet-hours';
import { telephonyConfig } from './telephony-config';
import { TELEPHONY_LIMITS } from './telephony-limits';
import { ops } from './telephony-ops';
import {
  capRefusal,
  checkCaps,
  everContacted,
  isInstanceNumber,
  isOptedOut,
  lineForRun,
  loadSettings,
  orgOf,
  smsCostMicros,
  smsSegments,
  type ResolvedLine,
} from './telephony.service';
import prisma from '../../../config/database';

const db = prisma as any;

export type OutboundKind = 'sms' | 'call';
export const OUTBOUND_TOOL: Record<OutboundKind, 'send_sms' | 'place_phone_call'> = { sms: 'send_sms', call: 'place_phone_call' };

export type RefusalCode =
  | 'off' | 'child' | 'several' | 'blocked' | 'invalid' | 'no_line' | 'own_number' | 'country' | 'opted_out'
  | 'quiet_hours' | 'cap' | 'spend_cap' | 'empty' | 'too_long' | 'voice_not_ready' | 'provider';

export interface OutboundInput {
  kind: OutboundKind;
  ownerId: string;
  chatId: string;
  agentId: string | null;
  to: unknown;
  text: string;
  now?: Date;
}

export type Checked =
  | { ok: true; line: ResolvedLine; to: string; text: string }
  | { ok: false; code: RefusalCode; message: string };

const refuse = (code: RefusalCode, message: string): Checked => ({ ok: false, code, message });

/** The hard checks (1–7 in the header). Never throws. */
export async function checkOutbound(input: OutboundInput): Promise<Checked> {
  const now = input.now ?? new Date();
  const cfg = telephonyConfig();
  if (!cfg.enabled) return refuse('off', 'Phone calls and texts are not set up on this Digby.');
  if (input.kind === 'call' && !cfg.voiceReady) return refuse('voice_not_ready', 'Calls need a public https address for this Digby (TELEPHONY_PUBLIC_URL). Ask your admin.');
  try {
    const user = await db.user.findUnique({ where: { id: input.ownerId }, select: { isChild: true, isActive: true, deletedAt: true } });
    if (!user || user.isChild || user.isActive === false || user.deletedAt) return refuse('child', 'Phone calls and texts are not available on this account.');
    if (looksLikeSeveralRecipients(input.to)) return refuse('several', 'One recipient per call or text — Digby never sends to several numbers at once. Ask for each one separately.');
    const raw = String(input.to ?? '');
    const blocked = blockedReason(raw);
    if (blocked) return refuse(blocked === 'invalid' ? 'invalid' : 'blocked', BLOCKED_REASON_TEXT[blocked]);
    const to = normalizeE164(raw);
    if (!to) return refuse('invalid', BLOCKED_REASON_TEXT.invalid);
    const text = String(input.text ?? '').replace(/\r\n/g, '\n').trim();
    if (!text) return refuse('empty', input.kind === 'sms' ? 'Write the text to send.' : 'Write what the call should say.');
    const max = input.kind === 'sms' ? TELEPHONY_LIMITS.smsSendMaxChars : TELEPHONY_LIMITS.callMessageMaxChars;
    if (text.length > max) return refuse('too_long', `Keep it under ${max} characters.`);
    const line = await lineForRun(input.ownerId, input.agentId);
    if (!line) return refuse('no_line', 'There is no Digby number to send from. An admin assigns numbers in Admin → Phone.');
    if (to === line.number.e164 || await isInstanceNumber(to)) return refuse('own_number', 'That is one of this Digby\'s own numbers.');
    const settings = await loadSettings();
    if (!countryAllowed(to, settings.countryAllowlist)) return refuse('country', 'Digby calls and texts Canada and the US (+1) only. An admin can allow other country codes in Admin → Phone.');
    if (await isOptedOut(to)) return refuse('opted_out', 'That number texted STOP, so Digby sends it nothing until it texts START.');
    const window = checkOutboundWindow(now, to, await ops().ownerTimeZone(input.ownerId).catch(() => 'UTC'));
    if (!window.allowed) {
      const when = window.nextAllowedAt ? ` The next window opens ${window.nextAllowedAt.toISOString().replace(/:\d\d\.\d{3}Z$/, 'Z')}.` : '';
      return refuse('quiet_hours', `Not now: Digby only calls and texts between 9:00 and 21:30 on weekdays and 10:00 and 18:00 on weekends, in the ${window.basis === 'recipient' ? 'recipient\'s' : 'your'} time.${when}`);
    }
    const caps = await checkCaps(input.ownerId, input.kind === 'sms' ? { sms: smsSegments(text) } : { minutes: 1 }, now);
    if (!caps.ok) return refuse('cap', capRefusal(caps, input.kind === 'sms' ? 'texts' : 'minutes'));
    if (!(await ops().spendCapOk(input.ownerId))) return refuse('spend_cap', 'This account has reached its usage limit.');
    return { ok: true, line, to, text };
  } catch (err: any) {
    logger.warn(`telephony: outbound check failed: ${err?.name ?? 'error'}`);
    return refuse('provider', 'Digby could not check this call or text right now. Try again.');
  }
}

/** The card summary — exactly what executes on Confirm. */
export function outboundSummary(kind: OutboundKind, line: ResolvedLine, to: string, text: string): string {
  const from = `${line.agent ? `${line.agent.name}'s` : 'your'} Digby number ${formatPhone(line.number.e164)}`;
  const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
  return kind === 'sms'
    ? `Text ${formatPhone(to)} from ${from}: "${clip(text, 480)}"`
    : `Call ${formatPhone(to)} from ${from}. It opens: "I'm an AI assistant and this call is transcribed", then says: "${clip(text, 400)}"`;
}

const envelope = (o: Record<string, unknown>) => JSON.stringify(o, null, 1);

export interface ToolRunContext {
  ownerId: string;
  chatId: string;
  agentId: string | null;
  userTurnAt?: Date;
  machineTriggered?: boolean;
  permissionMode?: string;
}

/** A send_sms / place_phone_call call from a run. Returns the tool's string result. Never throws. */
export async function runOutboundTool(kind: OutboundKind, args: any, run: ToolRunContext, now = new Date()): Promise<string> {
  const tool = OUTBOUND_TOOL[kind];
  const ctx: RuleGateContext = { userId: run.ownerId, sessionId: run.chatId, userTurnAt: run.userTurnAt, machineTriggered: run.machineTriggered, permissionMode: run.permissionMode };
  try {
    const a = args && typeof args === 'object' ? args : {};
    // Re-call with a confirmation: the STAGED arguments execute (one-shot), after the hard checks again.
    if (typeof a.confirmationId === 'string' && a.confirmationId.trim()) {
      const c = await ops().consume(ctx, tool, a.confirmationId.trim());
      if (!c.ok) return envelope({ ok: false, message: c.message });
      return executeOutbound(kind, { ownerId: run.ownerId, chatId: run.chatId, agentId: c.args?.agentId ?? run.agentId, to: c.args?.to, text: c.args?.text }, now);
    }
    const text = kind === 'sms' ? String(a.text ?? '') : String(a.message ?? a.text ?? '');
    const checked = await checkOutbound({ kind, ownerId: run.ownerId, chatId: run.chatId, agentId: run.agentId, to: a.to, text, now });
    if (!checked.ok) return envelope({ ok: false, refused: checked.code, message: checked.message });
    const staged = { to: checked.to, text: checked.text, agentId: run.agentId };
    const ev = await ops().evaluate(ctx, tool, staged, 'ask');
    if (ev.decision === 'deny') return envelope({ ok: false, refused: 'rule', message: 'Your approval rules do not allow this.' });
    if (ev.decision === 'handoff') {
      const link = kind === 'sms' ? `sms:${checked.to}?body=${encodeURIComponent(checked.text)}` : `tel:${checked.to}`;
      return envelope({
        ok: false, handoff: true, ...(ev.triggeredBy ? { rule: ev.triggeredBy } : {}),
        message: kind === 'sms' ? 'Your rules hand texts to you: send it yourself.' : 'Your rules hand calls to you: place it yourself.',
        to: formatPhone(checked.to), text: checked.text, links: { [kind === 'sms' ? 'sms' : 'tel']: link },
      });
    }
    let decision = ev.decision;
    let triggeredBy = ev.triggeredBy;
    if (decision === 'allow' && !(await everContacted(run.ownerId, checked.to))) {
      decision = 'ask';
      triggeredBy = `Digby never auto-approves a first ${kind === 'sms' ? 'text' : 'call'} to a number you have not contacted before`;
    }
    if (decision === 'allow') return executeOutbound(kind, { ownerId: run.ownerId, chatId: run.chatId, agentId: run.agentId, to: checked.to, text: checked.text }, now);
    return await ops().stage(ctx, tool, staged, outboundSummary(kind, checked.line, checked.to, checked.text), triggeredBy);
  } catch (err: any) {
    logger.warn(`telephony: ${tool} failed: ${err?.name ?? 'error'}`);
    return envelope({ ok: false, message: 'The call or text did not go through. Nothing was sent.' });
  }
}

/** Execute an APPROVED outbound (the hard checks run again first). */
export async function executeOutbound(
  kind: OutboundKind,
  input: { ownerId: string; chatId: string; agentId: string | null; to: unknown; text: unknown; confirmationId?: string },
  now = new Date(),
): Promise<string> {
  const checked = await checkOutbound({ kind, ownerId: input.ownerId, chatId: input.chatId, agentId: input.agentId, to: input.to, text: String(input.text ?? ''), now });
  if (!checked.ok) return envelope({ ok: false, refused: checked.code, message: checked.message });
  const provider = telephonyProvider();
  if (!provider) return envelope({ ok: false, refused: 'off', message: 'Phone calls and texts are not set up on this Digby.' });
  const cfg = telephonyConfig();
  const urls = telephonyUrls(cfg.publicBaseUrl);
  const settings = await loadSettings();
  const orgId = await orgOf(input.ownerId);
  const base = { numberId: checked.line.number.id, provider: provider.id, ownerId: input.ownerId, agentId: checked.line.agent?.id ?? null, orgId, chatId: input.chatId, remoteE164: checked.to, confirmationId: input.confirmationId ?? null };
  if (kind === 'sms') {
    const segments = smsSegments(checked.text);
    try {
      const sent = await provider.sendSms({ from: checked.line.number.e164, to: checked.to, text: checked.text, statusCallbackUrl: provider.id === 'twilio' ? urls?.twilioSmsStatus ?? null : urls?.telnyx ?? null });
      await db.telephonyMessage.create({ data: { ...base, providerMessageId: sent.providerMessageId, direction: 'outbound', senderKind: 'recipient', status: 'sent', body: checked.text, segments, costEstimateMicros: smsCostMicros(segments, settings) } });
      logger.info(`telephony: text sent to ${maskPhone(checked.to)} (${segments} segment(s))`);
      return envelope({ ok: true, sent: true, to: formatPhone(checked.to), segments });
    } catch (err: any) {
      await db.telephonyMessage.create({ data: { ...base, direction: 'outbound', senderKind: 'recipient', status: 'failed', body: checked.text, segments, error: String(err?.code ?? err?.status ?? 'error').slice(0, 40) } }).catch(() => undefined);
      logger.warn(`telephony: text to ${maskPhone(checked.to)} failed (${err?.status ?? err?.name ?? 'error'})`);
      return envelope({ ok: false, refused: 'provider', message: 'The text did not go through. Nothing was sent.' });
    }
  }
  // A call: the voice session opens with the disclosure, then the approved message.
  const call = await db.telephonyCall.create({ data: { ...base, direction: 'outbound', callerKind: 'recipient', status: 'ringing', mode: 'agent', openingText: checked.text } });
  const token = mintCallToken(callTokenSecret(cfg), call.id, now.getTime());
  const mediaUrl = mediaUrlFor(cfg, token);
  if (!mediaUrl || !urls) {
    await db.telephonyCall.update({ where: { id: call.id }, data: { status: 'failed', endReason: 'voice_not_ready' } });
    return envelope({ ok: false, refused: 'voice_not_ready', message: 'Calls need a public https address for this Digby.' });
  }
  try {
    const placed = await provider.placeCall({
      from: checked.line.number.e164, to: checked.to, callToken: token, callRowId: call.id, mediaUrl,
      statusCallbackUrl: provider.id === 'twilio' ? urls.twilioStatus : urls.telnyx, timeoutSec: 30,
    });
    await db.telephonyCall.update({ where: { id: call.id }, data: { providerCallId: placed.providerCallId } });
    logger.info(`telephony: call placed to ${maskPhone(checked.to)} (call ${call.id.slice(0, 8)})`);
    return envelope({ ok: true, calling: true, to: formatPhone(checked.to), callId: call.id, note: 'The call is ringing. Its transcript will appear in this conversation when it ends.' });
  } catch (err: any) {
    await db.telephonyCall.update({ where: { id: call.id }, data: { status: 'failed', endReason: 'provider' } }).catch(() => undefined);
    logger.warn(`telephony: call to ${maskPhone(checked.to)} failed (${err?.status ?? err?.name ?? 'error'})`);
    return envelope({ ok: false, refused: 'provider', message: 'The call did not go through.' });
  }
}

/** Card tool ids the confirmations controller hands here. */
export const TELEPHONY_CARD_TOOLS: ReadonlySet<string> = new Set(['send_sms', 'place_phone_call', 'sms_reply']);

/** The owner clicked Confirm on a telephony card: execute the STORED args. */
export async function executeConfirmedTelephonyTool(userId: string, tool: string, args: any, chatId: string, confirmationId?: string, now = new Date()): Promise<string> {
  const a = args && typeof args === 'object' ? args : {};
  if (tool === 'sms_reply') {
    const { sendHeldReply } = await import('./sms-reply');
    return sendHeldReply(userId, a);
  }
  const kind: OutboundKind = tool === 'place_phone_call' ? 'call' : 'sms';
  return executeOutbound(kind, { ownerId: userId, chatId, agentId: typeof a.agentId === 'string' ? a.agentId : null, to: a.to, text: a.text, confirmationId }, now);
}

// Phase 5B Mode B — Outbound Concierge Call Scaffolding (re-exported for callers importing from outbound.ts).
export {
  buildConciergeCallPlan,
  validateConciergeCallRequest,
  conciergeDisclosureLine,
  containsSensitiveConciergeData,
  hasAiDisclosureBypass,
  CONCIERGE_CALL_MAX_DURATION_SEC,
  CONCIERGE_CALL_MIN_DURATION_SEC,
  type ConciergeCallPlan,
  type ConciergeCallRequest,
  type ConciergePlanResult,
  type ConciergeValidationErrorCode,
  type ConciergeValidationResult,
} from './voice-tools';

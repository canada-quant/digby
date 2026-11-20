/**
 * AGT-2 — inbound email: a provider-agnostic `POST /inbound/email` that takes
 * ONE raw RFC 822 message as the request body (any content type; use
 * `message/rfc822`). The relay in front of it (Postfix pipe, an SES →
 * Lambda, a Mailgun route → small forwarder — docs/INBOUND_CHANNELS.md)
 * signs the exact bytes it posts:
 *
 *   X-Digby-Timestamp: <unix seconds>
 *   X-Digby-Signature: v1=<hex HMAC-SHA256(INBOUND_EMAIL_SECRET, "<ts>.<raw body>")>
 *
 * Senders: an address pairs like any channel (email the instance with the
 * subject `pair <code>`); INBOUND_EMAIL_ALLOWED_SENDERS (optional, comma list
 * of addresses and/or `@domain`s) is an extra gate in front of pairing.
 * The From header is what the relay says it is — the docs require the
 * receiving MTA to enforce DMARC before relaying, and the reply ALWAYS goes to
 * the paired address (never to a Reply-To), so a forged From can at worst
 * inject framed, untrusted text into the owner's chat; the answer still lands
 * in the real owner's inbox.
 *
 * Mail loops: auto-replies (Auto-Submitted ≠ no, Precedence bulk/junk/list,
 * X-Autoreply / X-Autorespond, List-Id), bounces (empty Return-Path /
 * MAILER-DAEMON) and mail From Digby's own SMTP address are dropped.
 *
 * Threading: the thread key is the ROOT of References (else In-Reply-To, else
 * this Message-ID), so the whole back-and-forth stays one Digby chat; the
 * reply carries In-Reply-To + References and goes out through the existing
 * Digby SMTP sender (crossmodel/email/digby-email.service).
 */

import crypto from 'crypto';
import type { InboundMessage } from '../inbound.types';
import { parseEmail, stripQuotedReply, type ParsedEmail } from '../mime';
import { parsePairCommand } from '../pair-code';

/** Raw message cap (bounded body): 10 MB covers a long thread with small attachments. */
export const INBOUND_EMAIL_MAX_BYTES = 10 * 1024 * 1024;

export function emailInboundConfig(env: NodeJS.ProcessEnv = process.env): {
  secret: string; allowedSenders: string[]; replyConfigured: boolean; missing: string[];
} {
  const secret = (env.INBOUND_EMAIL_SECRET ?? '').trim();
  const allowedSenders = String(env.INBOUND_EMAIL_ALLOWED_SENDERS ?? '')
    .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const replyConfigured = !!(env.DIGBY_SMTP_USER?.trim() && env.DIGBY_SMTP_PASS?.trim());
  return { secret, allowedSenders, replyConfigured, missing: secret ? [] : ['INBOUND_EMAIL_SECRET'] };
}

/** Allowlist check: empty list = everyone may try to pair; else an exact address or an `@domain` entry. */
export function senderAllowed(address: string, allowed: string[]): boolean {
  if (!allowed.length) return true;
  const a = address.toLowerCase();
  const domain = a.slice(a.lastIndexOf('@'));
  return allowed.some((e) => (e.startsWith('@') ? domain === e : a === e));
}

/** Auto-replies, bounces, mailing lists and our own outbound mail — never answered. */
export function isAutomatedMail(parsed: ParsedEmail, ownAddresses: string[]): boolean {
  const h = (n: string) => (parsed.headers.get(n)?.[0] ?? '').trim().toLowerCase();
  const autoSubmitted = h('auto-submitted');
  if (autoSubmitted && autoSubmitted !== 'no') return true;
  if (/^(bulk|junk|list|auto_reply)$/.test(h('precedence'))) return true;
  if (h('x-autoreply') || h('x-autorespond') || h('list-id') || h('list-unsubscribe')) return true;
  const returnPath = h('return-path');
  if (returnPath === '<>') return true;
  const from = parsed.from?.address ?? '';
  if (!from || /^(mailer-daemon|postmaster|no-?reply)@/.test(from)) return true;
  return ownAddresses.map((x) => x.toLowerCase()).includes(from);
}

const reSubject = (s: string) => (/^re:/i.test(s.trim()) ? s.trim() : `Re: ${s.trim() || '(no subject)'}`).slice(0, 200);

export type EmailParse =
  | { kind: 'message'; message: InboundMessage }
  | { kind: 'ignore'; why: string };

/** Turn a VERIFIED raw message into an InboundMessage (or why not). Pure. */
export function parseInboundEmail(raw: Buffer, opts: { allowedSenders: string[]; ownAddresses: string[]; now?: Date }): EmailParse {
  const parsed = parseEmail(raw);
  const from = parsed.from?.address ?? '';
  if (!from) return { kind: 'ignore', why: 'no sender' };
  if (isAutomatedMail(parsed, opts.ownAddresses)) return { kind: 'ignore', why: 'automated' };
  if (!senderAllowed(from, opts.allowedSenders)) return { kind: 'ignore', why: 'sender not allowed' };
  const messageId = parsed.messageId ?? `<sha256-${crypto.createHash('sha256').update(raw).digest('hex').slice(0, 40)}@inbound>`;
  const root = parsed.references[0] ?? parsed.inReplyTo ?? messageId;
  const pair = parsePairCommand(parsed.subject);
  const text = pair ? `pair ${pair}` : stripQuotedReply(parsed.text);
  const subject = parsed.subject;
  return {
    kind: 'message',
    message: {
      channel: 'email',
      providerMessageId: messageId,
      externalThreadId: root,
      externalUserId: from,
      senderLabel: parsed.from?.name ? `${parsed.from.name} <${from}>` : from,
      text: subject && !pair ? `Subject: ${subject}\n\n${text}` : text,
      ...(parsed.attachments.length ? {
        attachments: parsed.attachments.slice(0, 20).map((a) => ({ filename: a.filename, contentType: a.contentType, size: a.size, ...(a.text ? { text: a.text } : {}) })),
      } : {}),
      receivedAt: opts.now ?? new Date(),
      replyTarget: {
        channel: 'email',
        to: from,
        subject: reSubject(subject),
        inReplyTo: messageId,
        references: [...parsed.references, messageId].slice(-20),
      },
      threadLabel: subject.slice(0, 80) || from,
      isPublic: false,
      unknownSenderPolicy: 'ignore',
    },
  };
}

/** Reply through Digby's own SMTP sender, threaded. */
export async function emailReply(target: { to: string; subject: string; inReplyTo: string; references: string[] }, text: string, sessionId?: string): Promise<boolean> {
  const { sendDigbyEmail } = await import('../../email/digby-email.service');
  const r = await sendDigbyEmail(
    { to: target.to, subject: target.subject, text: String(text ?? '').slice(0, 100_000), inReplyTo: target.inReplyTo, references: target.references },
    { sessionId },
  );
  return r.ok;
}

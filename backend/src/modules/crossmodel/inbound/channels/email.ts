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
 * Digby SMTP sender (digby/email/digby-email.service).
 */

import crypto from 'crypto';
import type { InboundMessage } from '../inbound.types';
import { parseEmail, stripQuotedReply, type ParsedEmail } from '../mime';
import { parsePairCommand } from '../pair-code';
import { extractForwardedEmailSignals, formatForwardedEmailSignalsBlock, isForwardedEmail } from './email-extract';

/** Raw message cap (bounded body): 10 MB covers a long thread with small attachments. */
export const INBOUND_EMAIL_MAX_BYTES = 10 * 1024 * 1024;

export function emailInboundConfig(env: NodeJS.ProcessEnv = process.env): {
  secret: string;
  allowedSenders: string[];
  trustedAuthServers: string[];
  replyConfigured: boolean;
  imap: { host: string; port: number; user: string; pass: string; mailbox: string } | null;
  imapConfigured: boolean;
  missing: string[];
} {
  const secret = (env.INBOUND_EMAIL_SECRET ?? '').trim();
  const allowedSenders = String(env.INBOUND_EMAIL_ALLOWED_SENDERS ?? '')
    .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const trustedAuthServers = String(env.INBOUND_EMAIL_TRUSTED_AUTH_SERVERS ?? '')
    .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const smtpUser = (env.DIGBY_SMTP_USER ?? '').trim();
  const smtpPass = (env.DIGBY_SMTP_PASS ?? '').trim();
  const replyConfigured = !!(smtpUser && smtpPass);
  const imapHost = (env.DIGBY_IMAP_HOST ?? '').trim();
  const imapPortRaw = parseInt(String(env.DIGBY_IMAP_PORT ?? '').trim(), 10);
  const imapPort = Number.isFinite(imapPortRaw) && imapPortRaw > 0 && imapPortRaw <= 65535 ? imapPortRaw : 993;
  const imapUser = (env.DIGBY_IMAP_USER ?? '').trim() || smtpUser;
  const imapPass = (env.DIGBY_IMAP_PASS ?? '').trim() || smtpPass;
  const imapMailbox = (env.DIGBY_IMAP_MAILBOX ?? '').trim() || 'INBOX';
  const imapConfigured = !!(imapHost && imapUser && imapPass);
  const imap = imapConfigured ? { host: imapHost, port: imapPort, user: imapUser, pass: imapPass, mailbox: imapMailbox } : null;
  const missing: string[] = [];
  if (!secret && !imapConfigured) {
    if (imapHost) {
      if (!imapUser) missing.push('DIGBY_SMTP_USER');
      if (!imapPass) missing.push('DIGBY_SMTP_PASS');
    } else {
      missing.push('INBOUND_EMAIL_SECRET');
    }
  }
  return { secret, allowedSenders, trustedAuthServers, replyConfigured, imap, imapConfigured, missing };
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

function domainOfAddress(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/^<|>$/g, '').replace(/^@/, '');
  const at = cleaned.lastIndexOf('@');
  return at >= 0 ? cleaned.slice(at + 1) : cleaned;
}

function domainsAligned(a: string, b: string): boolean {
  const d1 = a.trim().toLowerCase().replace(/\.$/, '');
  const d2 = b.trim().toLowerCase().replace(/\.$/, '');
  if (!d1 || !d2 || !d1.includes('.') || !d2.includes('.')) return false;
  return d1 === d2 || d1.endsWith(`.${d2}`) || d2.endsWith(`.${d1}`);
}

/**
 * Verify sender authentication using ONLY the topmost (receiving-MTA-prepended)
 * `Authentication-Results` header (RFC 8601). Prevents RFC-822 `From:` spoofing
 * on direct IMAP mailbox polling where there is no signing inbound relay.
 *
 * Fail-closed: missing header, untrusted authserv-id (when allowlist is set),
 * `dmarc=fail`, or unaligned DKIM/SPF verdicts are rejected.
 */
export function verifyInboundEmailAuthHeaders(
  parsed: ParsedEmail,
  from: string,
  opts?: { trustedAuthServers?: string[] },
): { ok: true } | { ok: false; reason: string } {
  const rawTop = parsed.headers.get('authentication-results')?.[0];
  if (!rawTop || !rawTop.trim()) {
    return { ok: false, reason: 'missing authentication-results header' };
  }
  const fromDomain = domainOfAddress(from);
  if (!fromDomain) return { ok: false, reason: 'missing from domain' };

  const normalized = rawTop.replace(/\s+/g, ' ').trim().toLowerCase();
  const semi = normalized.indexOf(';');
  if (semi <= 0) return { ok: false, reason: 'malformed authentication-results header' };

  const authServId = normalized.slice(0, semi).trim().split(/\s+/)[0] || '';
  const trusted = (opts?.trustedAuthServers ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (trusted.length === 0) {
    return { ok: false, reason: 'no trusted authserv-id configured (set INBOUND_EMAIL_TRUSTED_AUTH_SERVERS)' };
  }
  if (!trusted.includes(authServId)) {
    return { ok: false, reason: `untrusted authserv-id: ${authServId}` };
  }

  const clauses = normalized.slice(semi + 1).split(';').map((c) => c.trim()).filter(Boolean);

  // Explicit DMARC failure always fails closed regardless of lower/other clauses.
  if (clauses.some((c) => /^dmarc\s*=\s*(?:fail|permerror|temperror)\b/.test(c))) {
    return { ok: false, reason: 'dmarc failed' };
  }

  // 1. DMARC pass (aligned by definition; verify header.from if present).
  for (const c of clauses) {
    if (/^dmarc\s*=\s*pass\b/.test(c)) {
      const hf = c.match(/\bheader\.from\s*=\s*([^\s;()]+)/);
      if (!hf || domainsAligned(domainOfAddress(hf[1]), fromDomain)) {
        return { ok: true };
      }
    }
  }

  // 2. Aligned DKIM pass (header.d must align with From domain).
  for (const c of clauses) {
    if (/^dkim\s*=\s*pass\b/.test(c)) {
      const hd = c.match(/\bheader\.d\s*=\s*([^\s;()]+)/);
      if (hd && domainsAligned(domainOfAddress(hd[1]), fromDomain)) {
        return { ok: true };
      }
    }
  }

  // 3. Aligned SPF pass (smtp.mailfrom must align with From domain).
  for (const c of clauses) {
    if (/^spf\s*=\s*pass\b/.test(c)) {
      const mf = c.match(/\bsmtp\.mailfrom\s*=\s*([^\s;()]+)/);
      if (mf && domainsAligned(domainOfAddress(mf[1]), fromDomain)) {
        return { ok: true };
      }
    }
  }

  return { ok: false, reason: 'no aligned dmarc/dkim/spf pass' };
}

/** Turn a VERIFIED raw message into an InboundMessage (or why not). Pure. */
export function parseInboundEmail(
  raw: Buffer,
  opts: {
    allowedSenders: string[];
    ownAddresses: string[];
    now?: Date;
    /** Require a passing topmost `Authentication-Results` header aligned with `From:` (true for IMAP). */
    requireAuthResults?: boolean;
    trustedAuthServers?: string[];
  },
): EmailParse {
  const parsed = parseEmail(raw);
  const from = parsed.from?.address ?? '';
  if (!from) return { kind: 'ignore', why: 'no sender' };
  if (isAutomatedMail(parsed, opts.ownAddresses)) return { kind: 'ignore', why: 'automated' };
  if (opts.requireAuthResults) {
    const authCheck = verifyInboundEmailAuthHeaders(parsed, from, { trustedAuthServers: opts.trustedAuthServers });
    if (!authCheck.ok) return { kind: 'ignore', why: `unauthenticated sender: ${authCheck.reason}` };
  }
  if (!senderAllowed(from, opts.allowedSenders)) return { kind: 'ignore', why: 'sender not allowed' };
  const messageId = parsed.messageId ?? `<sha256-${crypto.createHash('sha256').update(raw).digest('hex').slice(0, 40)}@inbound>`;
  const root = parsed.references[0] ?? parsed.inReplyTo ?? messageId;
  const pair = parsePairCommand(parsed.subject);
  const subject = parsed.subject;
  const forwardedSignals = pair
    ? null
    : extractForwardedEmailSignals({
        subject,
        body: parsed.text,
        rawHeaders: parsed.headers,
        attachments: parsed.attachments,
      });
  const forwardedHint = formatForwardedEmailSignalsBlock(forwardedSignals);
  // Preserve full body on forwarded messages so `stripQuotedReply` does not cut
  // off the forwarded confirmation/itinerary block at its inner `From:/Date:` header.
  const keepFullBody = !pair && (Boolean(forwardedSignals) || isForwardedEmail(subject, parsed.text, parsed.headers));
  const bodyText = pair ? `pair ${pair}` : keepFullBody ? parsed.text.trim() : stripQuotedReply(parsed.text);
  const baseText = subject && !pair ? `Subject: ${subject}\n\n${bodyText}` : bodyText;
  const finalText = forwardedHint ? `${baseText}\n\n${forwardedHint}` : baseText;
  return {
    kind: 'message',
    message: {
      channel: 'email',
      providerMessageId: messageId,
      externalThreadId: root,
      externalUserId: from,
      senderLabel: parsed.from?.name ? `${parsed.from.name} <${from}>` : from,
      text: finalText,
      ...(forwardedHint ? { forwardedHint } : {}),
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

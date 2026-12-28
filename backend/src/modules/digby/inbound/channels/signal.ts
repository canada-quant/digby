/**
 * Signal inbound/outbound channel adapter for self-hosted Digby via `signal-cli-rest-api`.
 *
 * Supports both:
 *  - Push webhook (`POST /api/digby/inbound/signal/webhook`), authenticated with
 *    constant-time `SIGNAL_WEBHOOK_SECRET` (Bearer token or HMAC-SHA256 `X-Signal-Signature`);
 *  - Zero-ingress polling (`pollSignalMessages` → `GET {SIGNAL_API_URL}/v1/receive/{SIGNAL_NUMBER}`).
 *
 * Replies go via `POST {SIGNAL_API_URL}/v2/send`, chunked cleanly to 4,000 chars.
 */

import crypto from 'crypto';
import logger from '../../../../utils/logger';
import type { InboundMessage } from '../inbound.types';
import { splitForChannel } from './slack';

export const SIGNAL_CHUNK = 4000;
const E164_RE = /^\+[1-9]\d{6,15}$/;

export interface SignalInboundConfig {
  apiUrl: string;
  number: string;
  webhookSecret: string;
  groupAllowlist: string[];
  missing: string[];
}

function normalizeSignalUrl(raw: string | undefined): string {
  const s = String(raw ?? '').trim().replace(/\/+$/, '');
  if (!s) return '';
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    if (u.username || u.password) return '';
    return u.toString().replace(/\/+$/, '');
  } catch {
    return '';
  }
}

export function signalInboundConfig(env: NodeJS.ProcessEnv = process.env): SignalInboundConfig {
  const apiUrl = normalizeSignalUrl(env.SIGNAL_API_URL);
  const rawNum = String(env.SIGNAL_NUMBER ?? '').trim().replace(/[\s()-]/g, '');
  const number = E164_RE.test(rawNum) ? rawNum : '';
  const webhookSecret = String(env.SIGNAL_WEBHOOK_SECRET ?? '').trim();
  const groupAllowlist = String(env.SIGNAL_GROUP_ALLOWLIST ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const missing: string[] = [];
  if (!apiUrl) missing.push('SIGNAL_API_URL');
  if (!number) missing.push('SIGNAL_NUMBER');
  return { apiUrl, number, webhookSecret, groupAllowlist, missing };
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

/** Verify `Authorization: Bearer <secret>` or `X-Signal-Signature: sha256=<hex>` in constant time. Pure. */
export function verifySignalWebhookAuth(opts: {
  secret: string;
  authorization?: string | string[];
  signature?: string | string[];
  rawBody: Buffer;
}): boolean {
  if (!opts.secret) return false;
  const auth = Array.isArray(opts.authorization) ? opts.authorization[0] : opts.authorization;
  if (typeof auth === 'string') {
    const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (m && timingSafeEqualStr(m[1].trim(), opts.secret)) return true;
  }
  const sig = Array.isArray(opts.signature) ? opts.signature[0] : opts.signature;
  if (typeof sig === 'string' && sig.trim()) {
    const clean = sig.trim().replace(/^sha256=/i, '');
    const expected = crypto.createHmac('sha256', opts.secret).update(opts.rawBody).digest('hex');
    if (timingSafeEqualStr(clean.toLowerCase(), expected)) return true;
  }
  return false;
}

export type SignalParse =
  | { kind: 'message'; message: InboundMessage }
  | { kind: 'ignore'; why: string };

const SIGNAL_WAKE_RE = /^(?:@?digby[:,]?\s+|hey\s+digby[:,]?\s+)/i;

/** Parse one `signal-cli-rest-api` envelope (or `{ envelope: ... }` wrapper). Pure. */
export function parseSignalEnvelope(
  raw: any,
  botNumber: string,
  now = new Date(),
  opts: { groupAllowlist?: readonly string[] } = {},
): SignalParse {
  if (!raw || typeof raw !== 'object') return { kind: 'ignore', why: 'not an object' };
  const env = raw.envelope && typeof raw.envelope === 'object' ? raw.envelope : raw;
  const dataMsg = env.dataMessage;
  if (!dataMsg || typeof dataMsg !== 'object') return { kind: 'ignore', why: 'no dataMessage' };

  const rawText = String(dataMsg.message ?? '').trim();
  if (!rawText) return { kind: 'ignore', why: 'empty text' };

  const senderRaw = String(env.sourceNumber || env.source || '').trim();
  const sender = senderRaw.replace(/[\s()-]/g, '');
  if (!sender) return { kind: 'ignore', why: 'no sender' };
  if (botNumber && sender === botNumber) return { kind: 'ignore', why: 'self message' };

  const ts = Number(dataMsg.timestamp || env.timestamp) || now.getTime();
  const groupId = typeof dataMsg.groupInfo?.groupId === 'string' && dataMsg.groupInfo.groupId.trim()
    ? dataMsg.groupInfo.groupId.trim()
    : undefined;
  const isGroup = !!groupId;
  let text = rawText;
  if (isGroup) {
    if (opts.groupAllowlist?.length && !opts.groupAllowlist.includes(groupId!)) {
      return { kind: 'ignore', why: 'group not in allowlist' };
    }
    const isPair = /^pair\s+[A-Za-z0-9-]{6,12}$/i.test(rawText);
    const wakeMatch = SIGNAL_WAKE_RE.exec(rawText);
    if (!isPair && !wakeMatch && !/\B@digby\b/i.test(rawText)) {
      return { kind: 'ignore', why: 'group message without mention' };
    }
    if (wakeMatch) text = rawText.slice(wakeMatch[0].length).trim();
    if (!text) return { kind: 'ignore', why: 'empty text after mention' };
  }
  const senderName = typeof env.sourceName === 'string' && env.sourceName.trim() ? env.sourceName.trim() : undefined;

  return {
    kind: 'message',
    message: {
      channel: 'signal',
      providerMessageId: `sig:${sender}:${ts}`,
      externalThreadId: isGroup ? `group:${groupId}` : `dm:${sender}`,
      externalUserId: sender,
      senderLabel: senderName ? `${senderName} (${sender})` : sender,
      text,
      receivedAt: new Date(ts),
      replyTarget: {
        channel: 'signal',
        recipient: isGroup ? '' : sender,
        ...(groupId ? { groupId } : {}),
      },
      threadLabel: isGroup ? `Signal group` : (senderName || sender),
      isPublic: isGroup,
      unknownSenderPolicy: isGroup ? 'ignore' : 'hint',
    },
  };
}

/** Send a reply via `signal-cli-rest-api` (`POST /v2/send`). */
export async function signalSendMessage(
  target: { recipient: string; groupId?: string },
  text: string,
  opts: { env?: NodeJS.ProcessEnv; fetch?: typeof fetch } = {},
): Promise<boolean> {
  const cfg = signalInboundConfig(opts.env);
  if (cfg.missing.length) return false;
  const dest = target.groupId ? `group.${target.groupId}` : target.recipient;
  if (!dest) return false;
  const fetchImpl = opts.fetch ?? fetch;
  const chunks = splitForChannel(String(text ?? ''), SIGNAL_CHUNK);
  let allOk = true;
  for (const chunk of chunks) {
    try {
      const res = await fetchImpl(`${cfg.apiUrl}/v2/send`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          message: chunk,
          number: cfg.number,
          recipients: [dest],
        }),
      });
      if (!res.ok) {
        logger.warn(`inbound signal: send failed (HTTP ${res.status})`);
        allOk = false;
      }
    } catch (err: any) {
      logger.warn(`inbound signal: send error: ${err?.message ?? err}`);
      allOk = false;
    }
  }
  return allOk;
}

/** Poll `GET /v1/receive/{number}` once for zero-ingress self-hosted Signal setups. */
export async function pollSignalMessages(
  opts: { env?: NodeJS.ProcessEnv; fetch?: typeof fetch } = {},
): Promise<InboundMessage[]> {
  const cfg = signalInboundConfig(opts.env);
  if (cfg.missing.length) return [];
  const fetchImpl = opts.fetch ?? fetch;
  try {
    const res = await fetchImpl(`${cfg.apiUrl}/v1/receive/${encodeURIComponent(cfg.number)}`, {
      method: 'GET',
      headers: { accept: 'application/json' },
    });
    if (!res.ok) return [];
    const items = await res.json();
    if (!Array.isArray(items)) return [];
    const out: InboundMessage[] = [];
    for (const item of items.slice(0, 50)) {
      const parsed = parseSignalEnvelope(item, cfg.number, new Date(), { groupAllowlist: cfg.groupAllowlist });
      if (parsed.kind === 'message') out.push(parsed.message);
    }
    return out;
  } catch (err: any) {
    logger.warn(`inbound signal: poll error: ${err?.message ?? err}`);
    return [];
  }
}

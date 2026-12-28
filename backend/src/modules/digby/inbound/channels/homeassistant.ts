/**
 * Home Assistant bidirectional adapter for self-hosted Digby.
 *
 *  - Inbound webhook (`POST /api/digby/inbound/homeassistant/webhook`): receives
 *    Home Assistant Assist / automation prompts authenticated by constant-time
 *    `HOME_ASSISTANT_WEBHOOK_TOKEN` (Bearer or `X-Digby-HA-Token`), routes them
 *    through Digby's unified pairing & untrusted-framing inbound pipeline.
 *  - Outbound REST client: sends persistent notifications or calls allowlisted
 *    Home Assistant services / reads entity states via `HOME_ASSISTANT_URL` +
 *    `HOME_ASSISTANT_TOKEN` (Long-Lived Access Token).
 */

import crypto from 'crypto';
import logger from '../../../../utils/logger';
import type { InboundMessage } from '../inbound.types';

const HA_DOMAIN_RE = /^[a-z0-9_]{1,64}$/;
const HA_SERVICE_RE = /^[a-z0-9_]{1,64}$/;
const HA_ENTITY_ID_RE = /^[a-z0-9_]{1,64}\.[a-z0-9_]{1,128}$/;

export interface HomeAssistantConfig {
  url: string;
  token: string;
  webhookToken: string;
  missing: string[];
}

function normalizeHaUrl(raw: string | undefined): string {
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

export function homeassistantInboundConfig(env: NodeJS.ProcessEnv = process.env): HomeAssistantConfig {
  const url = normalizeHaUrl(env.HOME_ASSISTANT_URL);
  const token = String(env.HOME_ASSISTANT_TOKEN ?? '').trim();
  const webhookToken = String(env.HOME_ASSISTANT_WEBHOOK_TOKEN ?? '').trim();
  const missing: string[] = [];
  if (!url) missing.push('HOME_ASSISTANT_URL');
  if (!token) missing.push('HOME_ASSISTANT_TOKEN');
  if (!webhookToken) missing.push('HOME_ASSISTANT_WEBHOOK_TOKEN');
  return { url, token, webhookToken, missing };
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

/** Verify Home Assistant webhook bearer or `X-Digby-HA-Token` in constant time. Pure. */
export function verifyHomeAssistantWebhookAuth(opts: {
  expectedToken: string;
  authorization?: string | string[];
  headerToken?: string | string[];
}): boolean {
  if (!opts.expectedToken) return false;
  const auth = Array.isArray(opts.authorization) ? opts.authorization[0] : opts.authorization;
  if (typeof auth === 'string') {
    const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (m && timingSafeEqualStr(m[1].trim(), opts.expectedToken)) return true;
  }
  const hdr = Array.isArray(opts.headerToken) ? opts.headerToken[0] : opts.headerToken;
  if (typeof hdr === 'string' && hdr.trim() && timingSafeEqualStr(hdr.trim(), opts.expectedToken)) {
    return true;
  }
  return false;
}

export type HomeAssistantParse =
  | { kind: 'message'; message: InboundMessage }
  | { kind: 'ignore'; why: string };

/** Parse a Home Assistant Assist / automation webhook JSON body. Pure. */
export function parseHomeAssistantWebhook(body: any, now = new Date()): HomeAssistantParse {
  if (!body || typeof body !== 'object') return { kind: 'ignore', why: 'not an object' };
  const text = String(body.text ?? body.prompt ?? body.message ?? '').trim();
  if (!text) return { kind: 'ignore', why: 'empty text' };

  const userId = String(body.user_id ?? body.sender ?? body.device_id ?? 'ha-default').trim().slice(0, 128);
  const conversationId = String(body.conversation_id ?? body.thread_id ?? `ha:${userId}`).trim().slice(0, 160);
  const eventId = String(
    body.id ?? body.event_id ?? `${conversationId}:${now.getTime()}:${crypto.createHash('sha1').update(text).digest('hex').slice(0, 8)}`,
  ).trim().slice(0, 128);
  const deviceLabel = typeof body.device_name === 'string' && body.device_name.trim()
    ? body.device_name.trim().slice(0, 80)
    : undefined;

  return {
    kind: 'message',
    message: {
      channel: 'homeassistant',
      providerMessageId: `ha:${eventId}`,
      externalThreadId: conversationId,
      externalUserId: userId,
      senderLabel: deviceLabel ? `Home Assistant (${deviceLabel})` : `Home Assistant (${userId})`,
      text,
      receivedAt: now,
      replyTarget: {
        channel: 'homeassistant',
        conversationId,
      },
      threadLabel: deviceLabel ? `HA · ${deviceLabel}` : 'Home Assistant',
      isPublic: false,
      unknownSenderPolicy: 'always',
    },
  };
}

/** Post a reply back to Home Assistant via `persistent_notification.create`. */
export async function homeassistantReply(
  target: { conversationId: string },
  text: string,
  opts: { env?: NodeJS.ProcessEnv; fetch?: typeof fetch } = {},
): Promise<boolean> {
  return homeassistantCallService(
    'persistent_notification',
    'create',
    {
      title: 'Digby',
      message: String(text ?? '').slice(0, 8000),
      notification_id: `digby_${String(target.conversationId || 'reply').replace(/[^A-Za-z0-9_]/g, '_').slice(0, 48)}`,
    },
    opts,
  ).then((r) => r.ok);
}

/** Read entity state(s) from Home Assistant (`GET /api/states` or `/api/states/{entity_id}`). */
export async function homeassistantGetStates(
  entityId?: string,
  opts: { env?: NodeJS.ProcessEnv; fetch?: typeof fetch } = {},
): Promise<{ ok: boolean; data?: any; error?: string }> {
  const cfg = homeassistantInboundConfig(opts.env);
  if (!cfg.url || !cfg.token) return { ok: false, error: 'HOME_ASSISTANT_URL and HOME_ASSISTANT_TOKEN are required.' };
  if (entityId && !HA_ENTITY_ID_RE.test(entityId)) {
    return { ok: false, error: `Invalid Home Assistant entity_id "${entityId}".` };
  }
  const fetchImpl = opts.fetch ?? fetch;
  try {
    const endpoint = entityId ? `${cfg.url}/api/states/${encodeURIComponent(entityId)}` : `${cfg.url}/api/states`;
    const res = await fetchImpl(endpoint, {
      method: 'GET',
      headers: { authorization: `Bearer ${cfg.token}`, accept: 'application/json' },
    });
    if (!res.ok) return { ok: false, error: `Home Assistant HTTP ${res.status}` };
    return { ok: true, data: await res.json() };
  } catch (err: any) {
    logger.warn(`homeassistant getStates failed: ${err?.message ?? err}`);
    return { ok: false, error: String(err?.message ?? err) };
  }
}

/** Call a Home Assistant service (`POST /api/services/{domain}/{service}`). */
export async function homeassistantCallService(
  domain: string,
  service: string,
  serviceData: Record<string, unknown>,
  opts: { env?: NodeJS.ProcessEnv; fetch?: typeof fetch } = {},
): Promise<{ ok: boolean; data?: any; error?: string }> {
  const cfg = homeassistantInboundConfig(opts.env);
  if (!cfg.url || !cfg.token) return { ok: false, error: 'HOME_ASSISTANT_URL and HOME_ASSISTANT_TOKEN are required.' };
  if (!HA_DOMAIN_RE.test(domain) || !HA_SERVICE_RE.test(service)) {
    return { ok: false, error: `Invalid Home Assistant service "${domain}.${service}".` };
  }
  const fetchImpl = opts.fetch ?? fetch;
  try {
    const res = await fetchImpl(`${cfg.url}/api/services/${domain}/${service}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${cfg.token}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(serviceData ?? {}),
    });
    if (!res.ok) return { ok: false, error: `Home Assistant HTTP ${res.status}` };
    const text = await res.text();
    return { ok: true, data: text ? JSON.parse(text) : {} };
  } catch (err: any) {
    logger.warn(`homeassistant callService ${domain}.${service} failed: ${err?.message ?? err}`);
    return { ok: false, error: String(err?.message ?? err) };
  }
}

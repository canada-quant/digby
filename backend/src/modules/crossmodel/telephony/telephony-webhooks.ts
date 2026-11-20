/**
 * SUP-7 telephony — the PUBLIC, SIGNATURE-GATED provider webhooks.
 *
 *   POST /telephony/webhooks/twilio/sms          inbound text
 *   POST /telephony/webhooks/twilio/voice        incoming call (answers TwiML)
 *   POST /telephony/webhooks/twilio/status       call status (also <Record action>)
 *   POST /telephony/webhooks/twilio/recording    voicemail recording ready
 *   POST /telephony/webhooks/twilio/sms-status   outbound text delivery status
 *   POST /telephony/webhooks/telnyx              every Telnyx event (messages + Call Control)
 *
 * Public by SESSION (providers carry no JWT), so each request must, in order:
 *   1. reach a configured provider — telephony off → 503; air-gapped, or the
 *      other provider's path → 404;
 *   2. carry a valid signature over its RAW bytes (raw body read before
 *      express.json, bounded at 256 KB) — missing → 401, wrong → 403;
 *   3. not be a replay (the verified signature is claimed once) → 409;
 *   4. name one of this instance's numbers — else 404.
 * A per-IP limiter sits in front (app.ts, `rl:telephony:`), and per-sender /
 * per-caller limits behind (sms-inbound.ts, voice-calls.ts).
 *
 * The URL a signature covers is rebuilt from the configured public origin
 * (TELEPHONY_PUBLIC_URL / SELFHOST_PUBLIC_URL) plus the request path, so it
 * is right behind the Caddy entrypoint; without one, from X-Forwarded-Proto
 * and Host.
 */

import express, { type NextFunction, type Request, type Response } from 'express';
import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import { telephonyProvider } from './providers';
import type { TelephonyProviderAdapter, VerifyResult } from './providers/types';
import { claimReplay } from './signatures';
import { handleInboundSms } from './sms-inbound';
import { telephonyConfig, type TelephonyConfig } from './telephony-config';
import { handleCallEvent } from './voice-calls';

const db = prisma as any;

/** The signed webhook paths, relative to an API prefix (case-insensitive, trailing-slash tolerant — the limiter must cover what the router matches). */
export const TELEPHONY_WEBHOOK_PATH_RE = /^\/telephony\/webhooks\/(?:twilio\/(?:sms|voice|status|recording|sms-status)|telnyx)\/?$/i;

const rawParser = express.raw({ type: () => true, limit: 256 * 1024 });

/** app.ts mounts this at /api/{crossmodel,digby}/telephony/webhooks BEFORE express.json(). */
export function telephonyRawBody(req: Request, res: Response, next: NextFunction): void {
  if (req.method !== 'POST' || !/^\/(?:twilio\/(?:sms|voice|status|recording|sms-status)|telnyx)\/?$/i.test(req.path)) { next(); return; }
  rawParser(req, res, (err?: any) => {
    if (err) {
      const tooLarge = err?.status === 413 || err?.type === 'entity.too.large';
      res.status(tooLarge ? 413 : 400).json({ error: tooLarge ? 'Payload too large' : 'Unreadable body' });
      return;
    }
    (req as any).rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    next();
  });
}

function rawBodyOf(req: Request): Buffer {
  const raw = (req as any).rawBody;
  if (Buffer.isBuffer(raw)) return raw;
  if (Buffer.isBuffer(req.body)) return req.body;
  return Buffer.alloc(0);
}

/** The public URL the provider requested (what its signature covers). */
export function publicRequestUrl(req: Request, cfg: TelephonyConfig): string {
  const path = req.originalUrl || req.url;
  if (cfg.publicBaseUrl) return `${cfg.publicBaseUrl}${path}`;
  const proto = String(req.headers['x-forwarded-proto'] ?? req.protocol ?? 'https').split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? '').split(',')[0].trim();
  return `${proto}://${host}${path}`;
}

type Kind = 'twilio-sms' | 'twilio-voice' | 'twilio-status' | 'twilio-recording' | 'twilio-sms-status' | 'telnyx';

async function gate(req: Request, res: Response, expected: 'twilio' | 'telnyx'): Promise<{ provider: TelephonyProviderAdapter; v: Extract<VerifyResult, { ok: true }> } | null> {
  const cfg = telephonyConfig();
  if (cfg.state === 'airgap') { res.status(404).json({ error: 'Not found' }); return null; }
  const provider = telephonyProvider(cfg);
  if (!provider) { res.status(503).json({ error: 'Phone calls and texts are not set up on this Digby.' }); return null; }
  if (provider.id !== expected) { res.status(404).json({ error: 'Not found' }); return null; }
  const url = publicRequestUrl(req, cfg);
  const v = provider.verifyWebhook({ url, method: req.method, headers: req.headers as any, rawBody: rawBodyOf(req) });
  if (!v.ok) {
    logger.warn(`telephony: ${provider.id} webhook refused (${v.reason})`);
    res.status(v.status).json({ error: 'Invalid signature' });
    return null;
  }
  if (!(await claimReplay(provider.id, v.replayKey, url))) {
    logger.warn(`telephony: ${provider.id} webhook replay refused`);
    res.status(409).json({ error: 'Replayed request' });
    return null;
  }
  return { provider, v };
}

function send(res: Response, reply: { status: number; contentType: string; body: string }): void {
  res.status(reply.status).type(reply.contentType).send(reply.body);
}

async function updateSmsStatus(provider: TelephonyProviderAdapter, v: Extract<VerifyResult, { ok: true }>): Promise<boolean> {
  const st = provider.parseSmsStatus(v);
  if (!st) return false;
  await db.telephonyMessage.updateMany({
    where: { providerMessageId: st.providerMessageId, direction: 'outbound' },
    data: { status: st.status === 'delivered' ? 'delivered' : st.status === 'sent' ? 'sent' : 'failed', ...(st.errorCode ? { error: String(st.errorCode).slice(0, 40) } : {}) },
  }).catch(() => undefined);
  return true;
}

export function telephonyWebhook(kind: Kind) {
  return async (req: Request, res: Response) => {
    try {
      const g = await gate(req, res, kind === 'telnyx' ? 'telnyx' : 'twilio');
      if (!g) return;
      const { provider, v } = g;
      // <Record action>: the caller finished the voicemail — hang up (the recording callback does the work).
      if (kind === 'twilio-status' && req.query?.step === 'after-record') {
        return send(res, { status: 200, contentType: 'text/xml', body: '<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>' });
      }
      if (kind === 'twilio-sms' || (kind === 'telnyx' && v.json?.data?.event_type === 'message.received')) {
        const sms = provider.parseSms(v);
        if (!sms) return send(res, provider.ack());
        const outcome = await handleInboundSms(sms, provider);
        if (outcome === 'unknown_number') { res.status(404).json({ error: 'Not found' }); return; }
        return send(res, provider.ack());
      }
      if (kind === 'twilio-sms-status' || (kind === 'telnyx' && /^message\./.test(String(v.json?.data?.event_type ?? '')))) {
        await updateSmsStatus(provider, v);
        return send(res, provider.ack());
      }
      const event = provider.parseCallEvent(v);
      if (!event) return send(res, provider.ack());
      return send(res, await handleCallEvent(event, provider));
    } catch (err: any) {
      logger.warn(`telephony: webhook ${kind} failed: ${err?.name ?? 'error'}`);
      if (!res.headersSent) res.status(500).json({ error: 'Internal error' });
    }
  };
}

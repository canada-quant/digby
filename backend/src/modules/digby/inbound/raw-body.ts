/**
 * AGT-2 — raw request bytes for the signed inbound webhooks, with a bounded
 * size per route.
 *
 * Every provider signs the EXACT bytes it sent (Slack, Discord, Meta, and our
 * own email scheme), so the handlers need the raw body — the global
 * express.json() would consume the stream and a JSON re-serialisation never
 * reproduces the signed bytes. app.ts mounts this middleware at
 * /api/{crossmodel,digby}/inbound BEFORE express.json(): for the four webhook
 * POST routes it reads the body as a Buffer (req.rawBody, also left on
 * req.body), the stream is then finished, and body-parser's later parsers skip
 * the request ("body already parsed"). Every other request passes untouched.
 *
 * Limits (a 75 MB global JSON cap is far too generous for an anonymous
 * webhook): Slack / Discord 1 MB, WhatsApp 3 MB, email 10 MB. Over the limit
 * → 413 before any handler or signature work.
 */

import express, { type NextFunction, type Request, type Response } from 'express';
import { INBOUND_EMAIL_MAX_BYTES } from './channels/email';

const parsers = {
  small: express.raw({ type: () => true, limit: 1024 * 1024 }),
  whatsapp: express.raw({ type: () => true, limit: 3 * 1024 * 1024 }),
  email: express.raw({ type: () => true, limit: INBOUND_EMAIL_MAX_BYTES }),
};

/** Which bounded parser a path (relative to the /inbound mount) takes, or null for "not a signed webhook". */
export function rawBodyParserFor(method: string, path: string): keyof typeof parsers | null {
  if (method !== 'POST') return null;
  const p = String(path || '').toLowerCase().replace(/\/+$/, '');
  if (p === '/slack/events' || p === '/discord/interactions') return 'small';
  // SUP-3: Slack offer buttons (signed like events) and Teams activities (JWT; the bounded raw body is parsed by the handler).
  if (p === '/slack/interactivity' || p === '/teams/messages') return 'small';
  // Self-host messaging gateways (Signal, Matrix Appservice/bridge, Home Assistant Assist/automation).
  if (p === '/signal/webhook' || p === '/matrix/events' || p === '/homeassistant/webhook') return 'small';
  if (p === '/whatsapp/webhook') return 'whatsapp';
  if (p === '/email') return 'email';
  return null;
}

export function inboundRawBody(req: Request, res: Response, next: NextFunction): void {
  const which = rawBodyParserFor(req.method, req.path);
  if (!which) { next(); return; }
  parsers[which](req, res, (err?: any) => {
    if (err) {
      const tooLarge = err?.status === 413 || err?.type === 'entity.too.large';
      res.status(tooLarge ? 413 : 400).json({ error: tooLarge ? 'Payload too large' : 'Unreadable body' });
      return;
    }
    (req as any).rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    next();
  });
}

/** The raw bytes a handler verifies (empty when the middleware did not run). */
export function rawBodyOf(req: Request): Buffer {
  const raw = (req as any).rawBody;
  if (Buffer.isBuffer(raw)) return raw;
  if (Buffer.isBuffer(req.body)) return req.body;
  return Buffer.alloc(0);
}

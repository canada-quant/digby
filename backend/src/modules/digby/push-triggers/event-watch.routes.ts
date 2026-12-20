/**
 * Real-Time Push Event Triggers — Express routers (Phase 4B / G17).
 *
 * Two routers, two auth postures (mirrors `webhook.routes.ts` and
 * `drive-watch.routes.ts`):
 *
 *  - `eventWatchWebhookRoutes` (OPEN — mounted BEFORE the app-level
 *    `authenticate` guard in `app.ts`):
 *      POST /webhooks/google/push    — Gmail Pub/Sub + Google Calendar push
 *      POST /webhooks/microsoft/push — Microsoft Graph validation handshake + notifications
 *    ORDERING CONTRACT: no bare `router.use(middleware)` and no `authenticate`.
 *    Every notification is fail-closed verified inside the service (`401` on
 *    invalid token / `clientState`).
 *
 *  - `eventWatchAuthedRoutes` (AUTHED — mounted AFTER the app-level
 *    `authenticate` guard in `app.ts`, per-route `rejectChild`):
 *      GET    /event-watches                         — list caller's active push watches
 *      POST   /event-watches                         — register a push watch (Gmail / Calendar / Graph)
 *      POST   /event-watches/:provider/:channelId/renew — renew a push watch
 *      DELETE /event-watches/:provider/:channelId    — stop and remove a push watch
 *
 * Lazy-imports `event-watch.service` inside handlers so route-posture tests
 * mount this router without triggering DB/Redis/env initialization.
 */

import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { rejectChild, type AuthRequest } from '../../../middleware/auth';
import { validate } from '../../../middleware/validate';
import { uuidString } from '../../../utils/zod-uuid';
import logger from '../../../utils/logger';

const svc = () => import('./event-watch.service');

const providerEnum = z.enum(['gmail', 'google_calendar', 'microsoft_graph']);

const registerEventWatchSchema = z.object({
  body: z.object({
    provider: providerEnum,
    targetChatId: uuidString(),
    name: z.string().max(120).nullable().optional(),
    label: z.string().max(120).nullable().optional(),
    topicName: z.string().max(512).optional(),
    labelIds: z.array(z.string().max(128)).max(20).optional(),
    accountEmail: z.string().email().max(320).nullable().optional(),
    calendarId: z.string().max(320).optional(),
    ttlSeconds: z.number().int().min(300).max(30 * 24 * 3600).optional(),
    resource: z.string().max(256).optional(),
    changeType: z.string().max(128).optional(),
    expirationMinutes: z.number().int().min(15).max(4230).optional(),
    verificationToken: z.string().min(16).max(256).optional(),
    promptTemplate: z.string().max(4000).optional(),
    debounceMs: z.number().int().min(5000).max(300000).optional(),
  }).strict(),
});

const eventWatchParamSchema = z.object({
  params: z.object({
    provider: providerEnum,
    channelId: z.string().min(1).max(256),
  }),
});

function userIdOf(req: AuthRequest, res: Response): string | null {
  const id = req.user?.id || req.user?.userId;
  if (!id) { res.status(401).json({ error: 'Unauthorized' }); return null; }
  return id;
}

// ── OPEN Webhook Receivers (mounted before app-level authenticate guard) ─────

export const eventWatchWebhookRoutes = Router();

/**
 * POST /webhooks/google/push — Receive Gmail Pub/Sub and Google Calendar push notifications.
 * Fail-closed verification against stored SHA-256 channel secret (401 on mismatch; 200 on sync; 202 on accepted change).
 */
eventWatchWebhookRoutes.post('/webhooks/google/push', async (req: Request, res: Response): Promise<void> => {
  try {
    const { handleGooglePushWebhook } = await svc();
    const out = await handleGooglePushWebhook({
      headers: req.headers,
      query: req.query as Record<string, unknown>,
      body: req.body,
    });
    res.status(out.status).json(out.body ?? { ok: out.status < 400 });
  } catch (err: any) {
    // Never log headers/tokens (they carry verification secrets).
    logger.warn(`event-watch google webhook error: ${err?.message ?? err}`, { source: 'event-watch' });
    res.status(500).json({ error: 'Internal push notification error' });
  }
});

/**
 * POST /webhooks/microsoft/push — Receive Microsoft Graph validation handshake (`?validationToken=...` as text/plain) and change notifications.
 * Verifies every notification's `clientState` timing-safely (fail-closed 401 on invalid secret; 202 on accepted batch).
 */
eventWatchWebhookRoutes.post('/webhooks/microsoft/push', async (req: Request, res: Response): Promise<void> => {
  try {
    const { handleMicrosoftPushWebhook } = await svc();
    const out = await handleMicrosoftPushWebhook({
      query: req.query as Record<string, unknown>,
      body: req.body,
    });
    if (out.contentType && typeof out.body === 'string') {
      res.status(out.status).type(out.contentType).send(out.body);
      return;
    }
    res.status(out.status).json(out.body ?? { ok: out.status < 400 });
  } catch (err: any) {
    logger.warn(`event-watch microsoft webhook error: ${err?.message ?? err}`, { source: 'event-watch' });
    res.status(500).json({ error: 'Internal push notification error' });
  }
});

// ── AUTHED Watch Management Routes (mounted after app-level authenticate guard) ─

export const eventWatchAuthedRoutes = Router();

/** GET /event-watches — List the caller's active real-time push event watches. */
eventWatchAuthedRoutes.get('/event-watches', rejectChild, async (req: AuthRequest, res: Response, next: NextFunction) => {
  const userId = userIdOf(req, res); if (!userId) return;
  try {
    const { listEventWatches } = await svc();
    res.json({ success: true, data: { watches: await listEventWatches(userId) } });
  } catch (err) { next(err); }
});

/** POST /event-watches — Register a Gmail, Google Calendar, or Microsoft Graph push watch channel. */
eventWatchAuthedRoutes.post(
  '/event-watches',
  rejectChild,
  validate(registerEventWatchSchema),
  async (req: AuthRequest, res: Response, next: NextFunction) => {
    const userId = userIdOf(req, res); if (!userId) return;
    try {
      const { registerEventWatch } = await svc();
      const result = await registerEventWatch({ ...req.body, userId });
      res.status(201).json({ success: true, data: result });
    } catch (err) { next(err); }
  },
);

/** POST /event-watches/:provider/:channelId/renew — Renew an active push watch channel. */
eventWatchAuthedRoutes.post(
  '/event-watches/:provider/:channelId/renew',
  rejectChild,
  validate(eventWatchParamSchema),
  async (req: AuthRequest, res: Response, next: NextFunction) => {
    const userId = userIdOf(req, res); if (!userId) return;
    try {
      const { renewEventWatch } = await svc();
      const updated = await renewEventWatch(
        req.params.provider as 'gmail' | 'google_calendar' | 'microsoft_graph',
        String(req.params.channelId),
        { userId },
      );
      if (!updated) { res.status(404).json({ error: 'Event watch not found' }); return; }
      res.json({ success: true, data: { watch: updated } });
    } catch (err) { next(err); }
  },
);

/** DELETE /event-watches/:provider/:channelId — Stop and delete a push watch channel. */
eventWatchAuthedRoutes.delete(
  '/event-watches/:provider/:channelId',
  rejectChild,
  validate(eventWatchParamSchema),
  async (req: AuthRequest, res: Response, next: NextFunction) => {
    const userId = userIdOf(req, res); if (!userId) return;
    try {
      const { stopEventWatch } = await svc();
      const ok = await stopEventWatch(
        userId,
        req.params.provider as 'gmail' | 'google_calendar' | 'microsoft_graph',
        String(req.params.channelId),
      );
      if (!ok) { res.status(404).json({ error: 'Event watch not found' }); return; }
      res.json({ success: true });
    } catch (err) { next(err); }
  },
);

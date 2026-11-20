/**
 * Mobile push-token registration (M1 — roadmap §3.2 item 2) and browser Web
 * Push subscriptions (AGT-1, the /web/* routes).
 *
 * Mounted in app.ts BEHIND the single app-level `authenticate` guard (an
 * authed surface — a device token is per-user). rejectChild: Digby Kids
 * never receives push (child accounts are confined to the kid pipeline).
 */

import { Router } from 'express';
import { rejectChild } from '../../../middleware/auth';
import { validate } from '../../../middleware/validate';
import { z } from 'zod';
import { registerPushToken, unregisterPushToken, pushTransportsConfigured } from './push.service';
import { AGENT_PUSH_CATEGORIES, MOBILE_PUSH_CATEGORIES, MOBILE_PUSH_LIMITS, loadMobilePushPrefs, saveMobilePushPrefs } from './mobile-push';
import {
  getWebPushConfig,
  listWebPushSubscriptions,
  notifyWebPush,
  removeWebPushSubscriptionByEndpoint,
  removeWebPushSubscriptionById,
  saveWebPushSubscription,
  validateSubscriptionInput,
} from './web-push.service';

export const pushRoutes = Router();
pushRoutes.use(rejectChild);

const registerPushSchema = z.object({
  body: z.object({
    token: z.string().min(16, 'Device token is required').max(512),
    provider: z.enum(['expo', 'apns', 'fcm']).optional(),
    platform: z.enum(['ios', 'android']).optional(),
    deviceId: z.string().max(128).optional(),
    appVersion: z.string().max(32).optional(),
  }),
});

pushRoutes.post('/register', validate(registerPushSchema), async (req, res, next) => {
  try {
    const user = (req as any).user;
    if (!user?.id) return res.status(401).json({ error: 'Authentication required' });
    const { token, provider, platform, deviceId, appVersion } = req.body;
    await registerPushToken({ userId: user.id, token, provider, platform, deviceId, appVersion });
    return res.json({ success: true, data: { registered: true, transports: pushTransportsConfigured() } });
  } catch (error) {
    return next(error);
  }
});

pushRoutes.delete('/:token', async (req, res, next) => {
  try {
    const user = (req as any).user;
    if (!user?.id) return res.status(401).json({ error: 'Authentication required' });
    await unregisterPushToken(user.id, String(req.params.token || ''));
    return res.json({ success: true, data: { unregistered: true } });
  } catch (error) {
    return next(error);
  }
});

// ── Mobile push preferences (SUP-8) ─────────────────────────────────────────
// The caller's own row only (userId from the token). The backend applies
// these before it sends anything (push/mobile-push.ts decideMobilePush).

const hourField = z.number().int().min(0).max(23);
const categorySwitches = <K extends string>(keys: readonly K[]) =>
  z.object(Object.fromEntries(keys.map((k) => [k, z.boolean().optional()])) as Record<K, z.ZodOptional<z.ZodBoolean>>).strict();

const mobilePrefsSchema = z.object({
  body: z.object({
    showPreviews: z.boolean().optional(),
    categories: categorySwitches(MOBILE_PUSH_CATEGORIES).optional(),
    agents: z
      .record(z.string().regex(/^[A-Za-z0-9_-]{1,128}$/, 'Invalid agent ID'), categorySwitches(AGENT_PUSH_CATEGORIES).nullable())
      .refine((m) => Object.keys(m).length <= MOBILE_PUSH_LIMITS.agentsMax, `Up to ${MOBILE_PUSH_LIMITS.agentsMax} agents`)
      .optional(),
    quietHours: z.object({ startHour: hourField, endHour: hourField }).strict().nullable().optional(),
    timeZone: z.string().trim().max(64).nullable().optional(),
  }).strict(),
});

/** GET /mobile/prefs — The caller's mobile notification settings: per-agent categories, quiet hours, previews (defaults when never saved). */
pushRoutes.get('/mobile/prefs', async (req, res, next) => {
  try {
    const user = (req as any).user;
    if (!user?.id) return res.status(401).json({ error: 'Authentication required' });
    return res.json({ success: true, data: await loadMobilePushPrefs(user.id) });
  } catch (error) {
    return next(error);
  }
});

/** PUT /mobile/prefs — Change the caller's mobile notification settings (agent overrides are kept for the caller's own agents only). */
pushRoutes.put('/mobile/prefs', validate(mobilePrefsSchema), async (req, res, next) => {
  try {
    const user = (req as any).user;
    if (!user?.id) return res.status(401).json({ error: 'Authentication required' });
    return res.json({ success: true, data: await saveMobilePushPrefs(user.id, req.body) });
  } catch (error) {
    return next(error);
  }
});

/** Transport availability (client diagnostics: is push configured server-side?). */
pushRoutes.get('/status', (_req, res) => {
  return res.json({ success: true, data: pushTransportsConfigured() });
});

// ── Browser Web Push (AGT-1) ────────────────────────────────────────────────
// Same router, so the same app-level guard + rejectChild apply. Every handler
// acts on the CALLER's own subscriptions only (userId from the token, never
// from the request).

/** GET /web/config — Browser push config: the VAPID public key (generated on first use) and the sovereign flag. */
pushRoutes.get('/web/config', async (req, res, next) => {
  try {
    const user = (req as any).user;
    if (!user?.id) return res.status(401).json({ error: 'Authentication required' });
    return res.json({ success: true, data: await getWebPushConfig() });
  } catch (error) {
    return next(error);
  }
});

/** GET /web/subscriptions — List the caller's browsers that have notifications on (no endpoints or keys). */
pushRoutes.get('/web/subscriptions', async (req, res, next) => {
  try {
    const user = (req as any).user;
    if (!user?.id) return res.status(401).json({ error: 'Authentication required' });
    return res.json({ success: true, data: await listWebPushSubscriptions(user.id) });
  } catch (error) {
    return next(error);
  }
});

const webPushSubscribeSchema = z.object({
  body: z.object({
    endpoint: z.string().url().max(2048),
    keys: z.object({
      p256dh: z.string().min(16).max(200),
      auth: z.string().min(8).max(64),
    }),
    userAgent: z.string().max(1000).optional(),
  }),
});

/** POST /web/subscriptions — Save this browser's push subscription for the caller (idempotent per endpoint). */
pushRoutes.post('/web/subscriptions', validate(webPushSubscribeSchema), async (req, res, next) => {
  try {
    const user = (req as any).user;
    if (!user?.id) return res.status(401).json({ error: 'Authentication required' });
    const { endpoint, keys, userAgent } = req.body;
    const check = validateSubscriptionInput({ endpoint, p256dh: keys.p256dh, auth: keys.auth });
    if (!check.ok) return res.status(400).json({ error: check.error });
    const saved = await saveWebPushSubscription(user.id, { endpoint, p256dh: keys.p256dh, auth: keys.auth, userAgent });
    return res.json({ success: true, data: saved });
  } catch (error) {
    return next(error);
  }
});

const webPushRemoveSchema = z.object({
  body: z.object({ endpoint: z.string().min(1).max(2048) }),
});

/** POST /web/subscriptions/remove — Turn notifications off for this browser (by endpoint; caller's own row only). */
pushRoutes.post('/web/subscriptions/remove', validate(webPushRemoveSchema), async (req, res, next) => {
  try {
    const user = (req as any).user;
    if (!user?.id) return res.status(401).json({ error: 'Authentication required' });
    const removed = await removeWebPushSubscriptionByEndpoint(user.id, req.body.endpoint);
    return res.json({ success: true, data: { removed } });
  } catch (error) {
    return next(error);
  }
});

/** DELETE /web/subscriptions/:id — Remove one of the caller's browsers from the device list. */
pushRoutes.delete('/web/subscriptions/:id', async (req, res, next) => {
  try {
    const user = (req as any).user;
    if (!user?.id) return res.status(401).json({ error: 'Authentication required' });
    const removed = await removeWebPushSubscriptionById(user.id, String(req.params.id || ''));
    if (!removed) return res.status(404).json({ error: 'Subscription not found' });
    return res.json({ success: true, data: { removed: true } });
  } catch (error) {
    return next(error);
  }
});

/** Per-process spacing for the test button (a click, not a loop, is what it is for). */
const WEB_PUSH_TEST_MIN_GAP_MS = 10_000;
const lastWebPushTestAt = new Map<string, number>();

/** POST /web/test — Send a test notification to the caller's browsers (spaced: one per 10 s). */
pushRoutes.post('/web/test', async (req, res, next) => {
  try {
    const user = (req as any).user;
    if (!user?.id) return res.status(401).json({ error: 'Authentication required' });
    const now = Date.now();
    const last = lastWebPushTestAt.get(user.id);
    if (last !== undefined && now - last < WEB_PUSH_TEST_MIN_GAP_MS) {
      return res.status(429).json({ error: 'Wait a few seconds before sending another test.' });
    }
    lastWebPushTestAt.set(user.id, now);
    if (lastWebPushTestAt.size > 10_000) lastWebPushTestAt.clear();
    return res.json({ success: true, data: await notifyWebPush(user.id, { kind: 'test' }) });
  } catch (error) {
    return next(error);
  }
});

/**
 * OpenAPI scanner — auth classification pins.
 *
 * Regression (2026-11): the push router is mounted as
 * `mountApi(app, '/push', pushRoutes)` AFTER the single app-level guard
 * `mountApi(app, '', authenticate)`. The scanner compared the router's mount
 * prefix (/api/crossmodel/push) with the guard's (/api/crossmodel) for
 * EQUALITY, so every push + reports operation was published as public
 * (`security: []`) although route-posture.test.ts proves they 401 without a
 * token. One push route (POST /push/web/subscriptions) still came out
 * authenticated — by accident: its inline handler body says
 * `auth: keys.auth`, and whole-word middleware matching took that for the
 * `auth` alias of `authenticate`.
 *
 * The fixture backend below pins both halves in isolation; the last block
 * pins the real app.ts mount graph.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { scanBackendRoutes, type ScannedOperation } from './openapi-scanner';

const AUTHED = [{ bearerAuth: [] }, { cookieAuth: [] }];

function writeFixture(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
}

function byKey(ops: ScannedOperation[]): Map<string, ScannedOperation> {
  return new Map(ops.map((o) => [`${o.method.toUpperCase()} ${o.path}`, o]));
}

describe('openapi-scanner — guard inheritance + per-route middleware (fixture app)', () => {
  let root: string;
  let ops: Map<string, ScannedOperation>;

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'openapi-scanner-'));
    writeFixture(root, {
      'src/app.ts': [
        "import { authenticate } from './middleware/auth';",
        "import { mountApi } from './api-prefixes';",
        "import openRoutes from './modules/demo/open.routes';",
        "import { earlyRoutes } from './modules/demo/early.routes';",
        "import authedRoutes from './modules/demo/authed.routes';",
        "import { pushRoutes } from './modules/demo/push.routes';",
        "import { legacyRoutes } from './modules/demo/legacy.routes';",
        '',
        "mountApi(app, '', openRoutes); // open, unprefixed",
        "mountApi(app, '/early', earlyRoutes); // open, prefixed — BEFORE the guard",
        "mountApi(app, '', authenticate); // ── THE single guard ──",
        "mountApi(app, '', authedRoutes); // authed, unprefixed",
        "mountApi(app, '/push', pushRoutes); // authed, prefixed",
        "app.use('/api/crossmodel-legacy', legacyRoutes); // after the guard but NOT beneath its path",
      ].join('\n'),
      'src/modules/demo/open.routes.ts': [
        "import { Router } from 'express';",
        'const router = Router();',
        "router.get('/shared/:token', (req, res) => controller.getShared(req, res));",
        "router.get('/me', auth, controller.me); // explicit per-route middleware still counts",
        'export default router;',
      ].join('\n'),
      'src/modules/demo/early.routes.ts': [
        "import { Router } from 'express';",
        'export const earlyRoutes = Router();',
        '// Public, and its handler body mentions `auth` — must NOT read as middleware.',
        "earlyRoutes.post('/subscribe', validate(schema), async (req, res) => {",
        '  const { keys } = req.body;',
        '  await save({ p256dh: keys.p256dh, auth: keys.auth });',
        '  return res.json({ ok: true });',
        '});',
        "earlyRoutes.get('/concise', (req, res) => res.json({ authenticate: false }));",
      ].join('\n'),
      'src/modules/demo/authed.routes.ts': [
        "import { Router } from 'express';",
        'const router = Router();',
        "router.get('/chats', controller.listChats);",
        'export default router;',
      ].join('\n'),
      // Mirrors push.routes.ts: router-level rejectChild, inline handlers, and
      // exactly one handler whose body contains `auth: keys.auth`.
      'src/modules/demo/push.routes.ts': [
        "import { Router } from 'express';",
        'export const pushRoutes = Router();',
        'pushRoutes.use(rejectChild);',
        "pushRoutes.post('/register', validate(registerSchema), async (req, res, next) => {",
        '  return res.json({ registered: true });',
        '});',
        "pushRoutes.delete('/:token', async (req, res) => res.json({}));",
        "pushRoutes.get('/web/config', async (req, res) => res.json({}));",
        "pushRoutes.post('/web/subscriptions', validate(subscribeSchema), async (req, res) => {",
        '  const { endpoint, keys } = req.body;',
        '  return res.json(await save({ endpoint, p256dh: keys.p256dh, auth: keys.auth }));',
        '});',
      ].join('\n'),
      'src/modules/demo/legacy.routes.ts': [
        "import { Router } from 'express';",
        'export const legacyRoutes = Router();',
        "legacyRoutes.get('/ping', (req, res) => res.json({ pong: true }));",
      ].join('\n'),
    });
    ops = byKey(scanBackendRoutes(root));
  });

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('classifies a PREFIXED router mounted after the guard as authenticated (mountApi(app, "/push", …))', () => {
    for (const key of [
      'POST /api/crossmodel/push/register',
      'DELETE /api/crossmodel/push/{token}',
      'GET /api/crossmodel/push/web/config',
      'POST /api/crossmodel/push/web/subscriptions',
    ]) {
      expect({ key, security: ops.get(key)?.security }).toEqual({ key, security: AUTHED });
    }
  });

  it('classifies a prefixed router the same as an unprefixed one behind the guard', () => {
    expect(ops.get('GET /api/crossmodel/chats')?.security).toEqual(AUTHED);
    expect(ops.get('GET /api/crossmodel/push/web/config')?.security).toEqual(
      ops.get('GET /api/crossmodel/chats')?.security
    );
  });

  it('gives every route in one router the same posture (no route authed only by its handler body)', () => {
    const push = [...ops.values()].filter((o) => o.path.startsWith('/api/crossmodel/push/'));
    expect(push).toHaveLength(4);
    expect(new Set(push.map((o) => JSON.stringify(o.security)))).toEqual(new Set([JSON.stringify(AUTHED)]));
    // `authenticate` comes from the guard exactly once — not a second time
    // from the `auth: keys.auth` handler body.
    const sub = ops.get('POST /api/crossmodel/push/web/subscriptions')!;
    expect(sub.middleware.filter((m) => m === 'authenticate')).toHaveLength(1);
  });

  it('keeps a prefixed router mounted BEFORE the guard public, even when a handler body mentions auth', () => {
    expect(ops.get('POST /api/crossmodel/early/subscribe')?.security).toEqual([]);
    expect(ops.get('POST /api/crossmodel/early/subscribe')?.middleware).toEqual([]);
    expect(ops.get('GET /api/crossmodel/early/concise')?.security).toEqual([]);
  });

  it('keeps unprefixed pre-guard routes public, while explicit argument-list middleware still counts', () => {
    expect(ops.get('GET /api/crossmodel/shared/{token}')?.security).toEqual([]);
    expect(ops.get('GET /api/crossmodel/me')?.security).toEqual(AUTHED);
  });

  it('does not extend the guard to a sibling path that merely shares its string prefix', () => {
    // /api/crossmodel-legacy is not at or beneath /api/crossmodel in Express terms.
    expect(ops.get('GET /api/crossmodel-legacy/ping')?.security).toEqual([]);
  });

  it('keeps router-level middleware (rejectChild) on prefixed routes', () => {
    expect(ops.get('GET /api/crossmodel/push/web/config')?.middleware).toEqual(['authenticate', 'rejectChild']);
  });
});

describe('openapi-scanner — the real app.ts mount graph', () => {
  const backendRoot = path.resolve(__dirname, '..', '..', '..');
  const ops = byKey(scanBackendRoutes(backendRoot));

  it.each([
    'POST /api/crossmodel/push/register',
    'DELETE /api/crossmodel/push/{token}',
    'GET /api/crossmodel/push/status',
    'GET /api/crossmodel/push/web/config',
    'GET /api/crossmodel/push/web/subscriptions',
    'POST /api/crossmodel/push/web/subscriptions',
    'POST /api/crossmodel/push/web/subscriptions/remove',
    'DELETE /api/crossmodel/push/web/subscriptions/{id}',
    'POST /api/crossmodel/push/web/test',
    'POST /api/crossmodel/reports',
    'GET /api/crossmodel/reports',
    'POST /api/crossmodel/reports/{id}/review',
  ])('documents %s as authenticated (prefixed mount behind the guard)', (key) => {
    expect(ops.get(key)?.security).toEqual(AUTHED);
  });

  it.each([
    'POST /api/auth/login',
    'POST /api/auth/register',
    'POST /api/auth/refresh',
    'GET /api/health',
    'GET /health',
    'GET /api/crossmodel/shared/chat/{token}',
    'POST /api/crossmodel/telegram/webhook',
    'POST /api/crossmodel/instances/pair/complete',
  ])('keeps %s public (mounted before the guard)', (key) => {
    expect(ops.get(key)?.security).toEqual([]);
  });

  it.each([
    'POST /api/crossmodel/inbound/slack/events',
    'POST /api/crossmodel/inbound/discord/interactions',
    'GET /api/crossmodel/inbound/whatsapp/webhook',
    'POST /api/crossmodel/inbound/whatsapp/webhook',
    'POST /api/crossmodel/inbound/email',
  ])('documents %s as a provider-signed webhook (AGT-2 — no session, signature-verified)', (key) => {
    expect(ops.get(key)?.security).toEqual([{ providerSignature: [] }]);
  });

  it.each([
    'GET /api/crossmodel/inbound/channels',
    'POST /api/crossmodel/inbound/{channel}/pairing-code',
    'PATCH /api/crossmodel/inbound/{channel}',
    'DELETE /api/crossmodel/inbound/{channel}/link',
  ])('documents %s as authenticated (per-route authenticate in the open router)', (key) => {
    expect(ops.get(key)?.security).toEqual(AUTHED);
  });

  it.each([
    'GET /api/crossmodel/imessage/agent/inbound-config',
    'POST /api/crossmodel/imessage/agent/inbound',
  ])('documents %s as bridge-agent-token authenticated', (key) => {
    expect(ops.get(key)?.security).toEqual([{ agentToken: [] }]);
  });
});

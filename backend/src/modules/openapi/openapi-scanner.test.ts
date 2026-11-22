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

/**
 * Regression (2026-11): app.ts mounts SCIM as
 * `mountApi(app, '/scim/v2', scimRateLimit, scimRoutes)`. The scanner read
 * only the FIRST handler after the path as the router — here the rate
 * limiter, which resolves to no route file — so scimRoutes was never scanned
 * and the whole SCIM v2 API was missing from openapi.json.
 */
describe('openapi-scanner — multi-argument mounts (fixture app)', () => {
  let root: string;
  let ops: Map<string, ScannedOperation>;
  const SCIM = [{ scimToken: [] }];

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'openapi-scanner-multi-'));
    writeFixture(root, {
      'src/app.ts': [
        "import rateLimit from 'express-rate-limit';",
        "import { authenticate } from './middleware/auth';",
        "import { mountApi } from './api-prefixes';",
        "import { importedLimiter } from './middleware/limiter';",
        "import { scimRoutes } from './modules/demo/scim.routes';",
        "import { limitedRoutes } from './modules/demo/limited.routes';",
        "import { inlineRoutes } from './modules/demo/inline.routes';",
        "import { childRoutes } from './modules/demo/child.routes';",
        "import { trailingRoutes } from './modules/demo/trailing.routes';",
        "import { pairARoutes } from './modules/demo/pair-a.routes';",
        "import { pairBRoutes } from './modules/demo/pair-b.routes';",
        "import { gatedRoutes } from './modules/demo/gated.routes';",
        "import { gatedExtraRoutes } from './modules/demo/gated-extra.routes';",
        "import { siblingRoutes } from './modules/demo/sibling.routes';",
        "import authedRoutes from './modules/demo/authed.routes';",
        '',
        'const scimRateLimit = rateLimit({',
        '  windowMs: 60 * 1000,',
        '  max: 600,',
        "  message: { detail: 'Too many provisioning requests', status: '429' },",
        '});',
        'const aLimiter = rateLimit({ windowMs: 1000, max: 1 });',
        'const bLimiter = rateLimit({ windowMs: 1000, max: 1 });',
        "mountApi(app, '', aLimiter, bLimiter); // middleware-only multi-argument mount: no router, no guard",
        "mountApi(app, '/scim/v2', scimRateLimit, scimRoutes); // the app.ts shape",
        "mountApi(app, '/limited', importedLimiter, limitedRoutes); // IMPORTED middleware is still middleware",
        'mountApi(',
        '  app,',
        "  '/inline',",
        '  rateLimit({ windowMs: 1000, max: 5 }), // multi-line call, inline expression',
        '  inlineRoutes,',
        ');',
        "mountApi(app, '/child', rejectChild, childRoutes); // known middleware ahead of a router",
        "mountApi(app, '/trailing', trailingRoutes, trailingLimiter); // AFTER the router: never runs ahead of its routes",
        "mountApi(app, '/pair', pairLimiter, pairARoutes, pairOnlyB, pairBRoutes); // each router gets only what precedes it",
        "mountApi(app, '/gated', authenticate, gatedRoutes); // a mount-level authenticate guards its own router …",
        "mountApi(app, '/gated/extra', gatedExtraRoutes); // … and later mounts beneath its path",
        "mountApi(app, '/sibling', siblingRoutes); // … but not a sibling path",
        "mountApi(app, '', authenticate); // ── THE single guard ──",
        "mountApi(app, '', authedRoutes);",
      ].join('\n'),
      'src/middleware/limiter.ts': [
        "import rateLimit from 'express-rate-limit';",
        'export const importedLimiter = rateLimit({ windowMs: 1000, max: 5 });',
      ].join('\n'),
      // Mirrors scim.routes.ts: router-level body parser + per-route
      // authenticateScim / requireScimScope, inline handlers.
      'src/modules/demo/scim.routes.ts': [
        "import { Router, json } from 'express';",
        "import { authenticateScim, requireScimScope } from './scim-auth';",
        'export const scimRoutes = Router();',
        "scimRoutes.use(json({ type: ['application/scim+json', 'application/json'] }));",
        '// GET /ServiceProviderConfig — Capability discovery.',
        "scimRoutes.get('/ServiceProviderConfig', authenticateScim, (_req, res) => res.json({}));",
        '// GET /Users — List users.',
        "scimRoutes.get('/Users', authenticateScim, requireScimScope('users:read'), async (req, res) => res.json([]));",
        '// PATCH /Users/:id — Patch a user.',
        "scimRoutes.patch('/Users/:id', authenticateScim, requireScimScope('users:write'), async (req, res) => res.json({}));",
      ].join('\n'),
      'src/modules/demo/limited.routes.ts': [
        "import { Router } from 'express';",
        'export const limitedRoutes = Router();',
        "limitedRoutes.get('/ping', (req, res) => res.json({}));",
      ].join('\n'),
      'src/modules/demo/inline.routes.ts': [
        "import { Router } from 'express';",
        'export const inlineRoutes = Router();',
        "inlineRoutes.get('/ping', (req, res) => res.json({}));",
      ].join('\n'),
      'src/modules/demo/child.routes.ts': [
        "import { Router } from 'express';",
        'export const childRoutes = Router();',
        "childRoutes.get('/ping', (req, res) => res.json({}));",
      ].join('\n'),
      'src/modules/demo/trailing.routes.ts': [
        "import { Router } from 'express';",
        'export const trailingRoutes = Router();',
        "trailingRoutes.get('/ping', (req, res) => res.json({}));",
      ].join('\n'),
      'src/modules/demo/pair-a.routes.ts': [
        "import { Router } from 'express';",
        'export const pairARoutes = Router();',
        "pairARoutes.get('/a', (req, res) => res.json({}));",
      ].join('\n'),
      'src/modules/demo/pair-b.routes.ts': [
        "import { Router } from 'express';",
        'export const pairBRoutes = Router();',
        "pairBRoutes.get('/b', (req, res) => res.json({}));",
      ].join('\n'),
      'src/modules/demo/gated.routes.ts': [
        "import { Router } from 'express';",
        'export const gatedRoutes = Router();',
        "gatedRoutes.get('/ping', (req, res) => res.json({}));",
      ].join('\n'),
      'src/modules/demo/gated-extra.routes.ts': [
        "import { Router } from 'express';",
        'export const gatedExtraRoutes = Router();',
        "gatedExtraRoutes.get('/ping', (req, res) => res.json({}));",
      ].join('\n'),
      'src/modules/demo/sibling.routes.ts': [
        "import { Router } from 'express';",
        'export const siblingRoutes = Router();',
        "siblingRoutes.get('/ping', (req, res) => res.json({}));",
      ].join('\n'),
      'src/modules/demo/authed.routes.ts': [
        "import { Router } from 'express';",
        'const router = Router();',
        "router.get('/chats', controller.listChats);",
        'export default router;',
      ].join('\n'),
    });
    ops = byKey(scanBackendRoutes(root));
  });

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('scans the router that follows middleware in a mount (mountApi(app, path, limiter, router))', () => {
    expect([...ops.keys()].filter((k) => k.includes('/scim/v2/')).sort()).toEqual([
      'GET /api/crossmodel/scim/v2/ServiceProviderConfig',
      'GET /api/crossmodel/scim/v2/Users',
      'PATCH /api/crossmodel/scim/v2/Users/{id}',
    ]);
  });

  it('records the leading mount middleware on every operation of that router, ahead of route middleware', () => {
    expect(ops.get('GET /api/crossmodel/scim/v2/ServiceProviderConfig')?.middleware).toEqual([
      'scimRateLimit',
      'authenticateScim',
    ]);
    expect(ops.get('GET /api/crossmodel/scim/v2/Users')?.middleware).toEqual([
      'scimRateLimit',
      'authenticateScim',
      'requireScimScope:users:read',
    ]);
    for (const key of [...ops.keys()].filter((k) => k.includes('/scim/v2/'))) {
      expect(ops.get(key)?.description).toContain(
        'Mount-level middleware (app.ts, runs before every route of this router): `scimRateLimit`.'
      );
    }
  });

  it('documents SCIM routes with the SCIM bearer scheme, not the session guard (mounted before it)', () => {
    for (const key of [...ops.keys()].filter((k) => k.includes('/scim/v2/'))) {
      expect({ key, security: ops.get(key)?.security }).toEqual({ key, security: SCIM });
      expect(ops.get(key)?.middleware).not.toContain('authenticate');
    }
    expect(ops.get('GET /api/crossmodel/scim/v2/Users')?.description).toContain(
      'SCIM token scope required: `users:read`'
    );
    expect(ops.get('PATCH /api/crossmodel/scim/v2/Users/{id}')?.description).toContain(
      'SCIM token scope required: `users:write`'
    );
    expect(ops.get('GET /api/crossmodel/scim/v2/ServiceProviderConfig')?.description).not.toContain('scope required');
  });

  it('keeps the route summary from the leading comment, not the mount middleware', () => {
    expect(ops.get('GET /api/crossmodel/scim/v2/Users')?.summary).toBe('List users.');
  });

  it('treats an IMPORTED non-router handler as middleware, not as a router', () => {
    expect(ops.get('GET /api/crossmodel/limited/ping')?.middleware).toEqual(['importedLimiter']);
    expect(ops.get('GET /api/crossmodel/limited/ping')?.security).toEqual([]);
  });

  it('parses a mount call that spans lines, naming an inline middleware expression by its callee', () => {
    expect(ops.get('GET /api/crossmodel/inline/ping')?.middleware).toEqual(['rateLimit']);
  });

  it('applies known middleware passed at the mount (rejectChild) like router-level middleware', () => {
    const op = ops.get('GET /api/crossmodel/child/ping');
    expect(op?.middleware).toEqual(['rejectChild']);
    expect(op?.description).toContain('Child sub-accounts are rejected (Digby Kids).');
    expect(op?.description).not.toContain('Mount-level middleware');
  });

  it('does not apply middleware that FOLLOWS the router in the mount', () => {
    expect(ops.get('GET /api/crossmodel/trailing/ping')?.middleware).toEqual([]);
    expect(ops.get('GET /api/crossmodel/trailing/ping')?.description).toBeUndefined();
  });

  it('gives each of several routers in one mount only the handlers that precede it', () => {
    expect(ops.get('GET /api/crossmodel/pair/a')?.middleware).toEqual(['pairLimiter']);
    expect(ops.get('GET /api/crossmodel/pair/b')?.middleware).toEqual(['pairLimiter', 'pairOnlyB']);
  });

  it('treats a mount-level authenticate as a guard for its router and for later mounts beneath its path', () => {
    expect(ops.get('GET /api/crossmodel/gated/ping')?.security).toEqual(AUTHED);
    expect(ops.get('GET /api/crossmodel/gated/extra/ping')?.security).toEqual(AUTHED);
    expect(ops.get('GET /api/crossmodel/sibling/ping')?.security).toEqual([]);
    expect(ops.get('GET /api/crossmodel/gated/ping')?.middleware.filter((m) => m === 'authenticate')).toHaveLength(1);
  });

  it('leaves the single guard and the routers after it unchanged', () => {
    expect(ops.get('GET /api/crossmodel/chats')?.security).toEqual(AUTHED);
    expect(ops.get('GET /api/crossmodel/chats')?.middleware).toEqual(['authenticate']);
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

  // mountApi(app, '/scim/v2', scimRateLimit, scimRoutes) sits BEFORE the single
  // guard: the per-org scim_ token (authenticateScim) is the only credential.
  const SCIM_OPERATIONS: Array<[string, string | null]> = [
    ['GET /api/crossmodel/scim/v2/ServiceProviderConfig', null],
    ['GET /api/crossmodel/scim/v2/Users', 'users:read'],
    ['POST /api/crossmodel/scim/v2/Users', 'users:write'],
    ['GET /api/crossmodel/scim/v2/Users/{id}', 'users:read'],
    ['PUT /api/crossmodel/scim/v2/Users/{id}', 'users:write'],
    ['PATCH /api/crossmodel/scim/v2/Users/{id}', 'users:write'],
    ['DELETE /api/crossmodel/scim/v2/Users/{id}', 'users:write'],
    ['GET /api/crossmodel/scim/v2/Groups', 'groups:read'],
    ['POST /api/crossmodel/scim/v2/Groups', 'groups:write'],
    ['GET /api/crossmodel/scim/v2/Groups/{id}', 'groups:read'],
    ['PUT /api/crossmodel/scim/v2/Groups/{id}', 'groups:write'],
    ['PATCH /api/crossmodel/scim/v2/Groups/{id}', 'groups:write'],
    ['DELETE /api/crossmodel/scim/v2/Groups/{id}', 'groups:write'],
  ];

  it('documents exactly the SCIM v2 operations scim.routes.ts defines', () => {
    expect([...ops.keys()].filter((k) => k.includes('/scim/v2/')).sort()).toEqual(
      SCIM_OPERATIONS.map(([k]) => k).sort()
    );
  });

  it.each(SCIM_OPERATIONS)('documents %s as SCIM-token authenticated (scope %s), rate-limited at the mount', (key, scope) => {
    const op = ops.get(key);
    expect(op?.security).toEqual([{ scimToken: [] }]);
    expect(op?.middleware).toEqual([
      'scimRateLimit',
      'authenticateScim',
      ...(scope ? [`requireScimScope:${scope}`] : []),
    ]);
    expect(op?.description).toContain('`scimRateLimit`');
  });
});

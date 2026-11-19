/**
 * The API must never be heuristically cached (hardening, 2026-11-18).
 *
 * Measured on the live instance before this: `GET /api/crossmodel/chats` and
 * `GET /api/auth/me` returned 200 with NO `Cache-Control`. Without an explicit
 * directive, browsers and shared proxies may reuse the response — per-user
 * JSON, so that means stale-after-logout and cross-user behind a proxy that
 * keys on the URL alone.
 *
 * Pinned here:
 *   1. the middleware sets `no-store` on an /api response,
 *   2. a handler that sets its own header still wins (branding/me sends
 *      `private, max-age=60, must-revalidate`),
 *   3. app.ts actually mounts it (structural — app.ts cannot be imported in a
 *      hermetic test: config/env exits without a full key set).
 */

import express from 'express';
import { Server } from 'http';
import { AddressInfo } from 'net';
import { readFileSync } from 'fs';
import { join } from 'path';
import { apiNoStore } from './api-no-store';

async function withServer(
  build: (app: express.Express) => void,
  fn: (base: string) => Promise<void>
): Promise<void> {
  const app = express();
  build(app);
  const server = new Server(app);
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>(r => server.close(() => r()));
  }
}

describe('apiNoStore', () => {
  it('sets no-store on an API response', async () => {
    await withServer(
      app => {
        app.use('/api', apiNoStore);
        app.get('/api/thing', (_req, res) => res.json({ ok: true }));
      },
      async base => {
        const r = await fetch(base + '/api/thing');
        expect(r.status).toBe(200);
        expect(r.headers.get('cache-control')).toBe('no-store');
      }
    );
  });

  it('lets a handler override it (the branding cache)', async () => {
    await withServer(
      app => {
        app.use('/api', apiNoStore);
        app.get('/api/branding', (_req, res) => {
          res.setHeader('Cache-Control', 'private, max-age=60, must-revalidate');
          res.json({ ok: true });
        });
      },
      async base => {
        const r = await fetch(base + '/api/branding');
        expect(r.headers.get('cache-control')).toBe('private, max-age=60, must-revalidate');
      }
    );
  });

  it('is mounted in app.ts before the routers', () => {
    const src = readFileSync(join(__dirname, '..', 'app.ts'), 'utf8');
    const mount = src.indexOf("app.use('/api', apiNoStore)");
    expect(mount).toBeGreaterThan(-1);
    // The first ROUTER mount (a comment higher up also mentions `mountApi(`).
    const firstRouter = src.indexOf("mountApi(app, '', streamRateLimit)");
    expect(firstRouter).toBeGreaterThan(-1);
    expect(mount).toBeLessThan(firstRouter);
  });
});

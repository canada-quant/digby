/**
 * API prefix & single-source mount tests (`backend/src/api-prefixes.ts`).
 */
import express, { Express, Router } from 'express';
import { Server } from 'http';
import { AddressInfo } from 'net';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  API_PREFIXES,
  CANONICAL_API_PREFIX,
  EXTERNAL_API_PREFIX,
  mountApi,
} from './api-prefixes';

const withServer = async <T>(app: Express, fn: (base: string) => Promise<T>): Promise<T> => {
  const server: Server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
};

const echoRoutes = (): Router => {
  const r = Router();
  r.get('/things/:id', (req, res) => {
    res.json({ id: req.params.id, query: req.query, baseUrl: req.baseUrl });
  });
  r.post('/things', (req, res) => {
    res.status(201).json({ received: req.body });
  });
  return r;
};

describe('api-prefixes — canonical /api/digby mount contract', () => {
  it('exposes /api/digby as the canonical and external prefix', () => {
    expect(CANONICAL_API_PREFIX).toBe('/api/digby');
    expect(EXTERNAL_API_PREFIX).toBe('/api/digby');
    expect(API_PREFIXES).toEqual(['/api/digby']);
  });

  it('mounts root and sub-path routers cleanly with guard ordering preserved', async () => {
    const order: string[] = [];
    const app = express();
    app.use(express.json());
    const tag = (name: string) => (_req: unknown, _res: unknown, next: () => void) => {
      order.push(name);
      next();
    };
    mountApi(app, '', tag('open'));
    mountApi(app, '', tag('guard'));
    mountApi(app, '', echoRoutes());
    const sub = Router();
    sub.get('/ping', (_req, res) => {
      res.json({ pong: true });
    });
    mountApi(app, '/platform', sub);
    app.use((_req, res) => {
      res.status(404).json({ error: 'not found' });
    });

    await withServer(app, async (base) => {
      const getRes = await fetch(`${base}/api/digby/things/abc-123?x=1&y=two`);
      expect(getRes.status).toBe(200);
      expect(await getRes.json()).toEqual({
        id: 'abc-123',
        query: { x: '1', y: 'two' },
        baseUrl: '/api/digby',
      });
      expect(order).toEqual(['open', 'guard']);

      const postRes = await fetch(`${base}/api/digby/things`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ hello: 'world', n: 3 }),
      });
      expect(postRes.status).toBe(201);
      expect(await postRes.json()).toEqual({ received: { hello: 'world', n: 3 } });

      const subRes = await fetch(`${base}/api/digby/platform/ping`);
      expect(subRes.status).toBe(200);
      expect(await subRes.json()).toEqual({ pong: true });

      const legacyRes = await fetch(`${base}/api/crossmodel/things/abc-123`);
      expect(legacyRes.status).toBe(404);
    });
  });

  describe('no-divergence — app.ts routes every Digby mount through mountApi', () => {
    const rawSource = readFileSync(join(__dirname, 'app.ts'), 'utf8');
    const source = rawSource
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|\s)\/\/[^\n]*/g, '$1');

    it('contains NO raw /api/crossmodel or /api/digby app.use mounts', () => {
      expect(source.match(/app\.use\(\s*['"]\/api\/crossmodel/g) ?? []).toEqual([]);
      expect(source.match(/['"]\/api\/digby/g) ?? []).toEqual([]);
      expect(source.match(/app\.(get|post|put|patch|delete)\(\s*['"]\/api\/(?:crossmodel|digby)/g) ?? []).toEqual([]);
    });

    it('routes every mount site through mountApi', () => {
      const sites = source.match(/mountApi\(app,/g) ?? [];
      expect(sites.length).toBeGreaterThanOrEqual(30);
    });
  });
});

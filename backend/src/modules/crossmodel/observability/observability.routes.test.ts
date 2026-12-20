/**
 * Roadmap SEC-6 — GET /admin/observability/status (Admin → Jobs → Observability).
 *
 * Pins: the route is REGISTERED at the documented path; it is ADMIN-ONLY (no
 * user / a plain user / an ADMIN-role child account → 403 before anything is
 * read); and the admin answer is the read-only status shape with the endpoint
 * HOST only — never the URL path, credentials, header values or keys.
 *
 * Hermetic: the real express router; the admin predicate is the REAL
 * isAdminViewer with only its env-dependent instance check stubbed (the
 * org-admin.routes.test.ts idiom); a bare express app + listen(0).
 */
jest.mock('../../digby/platform/instance-targets', () => ({
  __esModule: true,
  isProdInstance: () => false, // self-host posture: the ADMIN role is the only authority
}));
// view-mode → memory/context-store pulls config/database → config/env, which exits without env vars.
jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

import express, { Express } from 'express';
import { Server } from 'http';
import { AddressInfo } from 'net';
import { observabilityAdminRoutes } from './observability.routes';
import { __resetTelemetryForTests } from '../../../utils/telemetry/telemetry';

function buildApp(): Express {
  const app = express();
  app.use((req, _res, next) => {
    const raw = req.header('x-test-user');
    if (raw) (req as any).user = JSON.parse(raw);
    next();
  });
  app.use('/api/crossmodel', observabilityAdminRoutes);
  return app;
}

let server: Server;
let base: string;
const ENV_KEYS = ['OTEL_EXPORTER_OTLP_ENDPOINT', 'OTEL_EXPORTER_OTLP_HEADERS', 'LANGFUSE_HOST', 'LANGFUSE_PUBLIC_KEY', 'LANGFUSE_SECRET_KEY', 'LANGFUSE_CAPTURE_CONTENT'];
const saved: Record<string, string | undefined> = {};

beforeAll(async () => {
  server = buildApp().listen(0);
  await new Promise<void>((r) => server.once('listening', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/crossmodel`;
});
afterAll(async () => { await new Promise<void>((r) => server.close(() => r())); });
beforeEach(() => {
  __resetTelemetryForTests();
  for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
});
afterEach(() => {
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});

const get = (user?: Record<string, unknown>) => fetch(`${base}/admin/observability/status`, { headers: user ? { 'x-test-user': JSON.stringify(user) } : {} });

describe('GET /admin/observability/status', () => {
  it('is admin-only: no user, a plain user and an ADMIN-role child account are all refused', async () => {
    expect((await get()).status).toBe(403);
    expect((await get({ id: 'u1', role: 'USER', email: 'a@x.test' })).status).toBe(403);
    expect((await get({ id: 'k1', role: 'ADMIN', email: 'k@x.test', isChild: true })).status).toBe(403);
    const body = await (await get({ id: 'u1', role: 'USER' })).json();
    expect(body).toEqual({ error: 'Forbidden: admin access required' });
  });

  it('admin, nothing configured: the empty state (configured false everywhere)', async () => {
    const res = await get({ id: 'a1', role: 'ADMIN', email: 'admin@x.test' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.otlp).toMatchObject({ configured: false, enabled: false, endpointHost: null, queueDepth: 0, dropped: 0, lastExportOkAt: null, lastExportErrorAt: null });
    expect(body.langfuse).toMatchObject({ configured: false, enabled: false, captureContent: false });
    expect(body.serviceName).toBe('digby-backend');
  });

  it('admin, configured: endpoint HOST only — no path, credentials, header values or keys', async () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'https://collector-user:collector-pass@otel.monitoring.internal:4318/tenant/abc';
    process.env.OTEL_EXPORTER_OTLP_HEADERS = 'x-scope-orgid=tenant-header-value';
    process.env.LANGFUSE_HOST = 'http://langfuse-web:3000';
    process.env.LANGFUSE_PUBLIC_KEY = 'pk-lf-test';
    process.env.LANGFUSE_SECRET_KEY = 'sk-lf-test';
    process.env.LANGFUSE_CAPTURE_CONTENT = 'true';
    const res = await get({ id: 'a1', role: 'ADMIN', email: 'admin@x.test' });
    const text = await res.text();
    const body = JSON.parse(text);
    expect(body.otlp).toMatchObject({ configured: true, endpointHost: 'otel.monitoring.internal:4318' });
    expect(body.langfuse).toMatchObject({ configured: true, host: 'langfuse-web:3000', captureContent: true });
    for (const leak of ['collector-pass', 'collector-user', '/tenant/abc', 'tenant-header-value', 'pk-lf-test', 'sk-lf-test']) {
      expect([leak, text.includes(leak)]).toEqual([leak, false]);
    }
  });
});

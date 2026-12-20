/**
 * Phase 3 — GET /api/crossmodel/coding/cron-status (supervision endpoint).
 *
 * Drives the REAL middleware chain (authenticate, from utils/jwt mocked) in
 * front of the REAL coding.routes → coding.controller over real HTTP (the
 * route-posture harness pattern: app.listen(0) + fetch). Postgres is mocked at
 * config/database; the 401 comes from the guard, the 200 shape from
 * cron_jobs + agent_runs rows/counts.
 */

import express, { Express } from 'express';
import cookieParser from 'cookie-parser';
import { Server } from 'http';
import { AddressInfo } from 'net';

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../utils/jwt', () => ({ verifyAccessToken: jest.fn() }));

const mockPrisma: any = {
  cronJob: { findMany: jest.fn() },
  agentRun: { groupBy: jest.fn(), count: jest.fn() },
};
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));

// error-handler imports config/env, which calls process.exit(1) without env vars
// and kills the whole jest worker at import time (via coding.controller) —
// mock AppError (same shape).
jest.mock('../../../middleware/error-handler', () => ({
  __esModule: true,
  AppError: class AppError extends Error {
    constructor(
      public statusCode: number,
      public message: string,
      public isOperational = true,
    ) {
      super(message);
      Object.setPrototypeOf(this, AppError.prototype);
    }
  },
}));
// coding-stream.controller (same routes file) imports session-run-lock → config/redis.
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: {
    set: jest.fn(async () => 'OK'),
    get: jest.fn(async () => null),
    del: jest.fn(async () => 1),
    exists: jest.fn(async () => 0),
  },
}));

import { authenticate } from '../../../middleware/auth';
import { verifyAccessToken } from '../../../utils/jwt';
import codingRoutes from './coding.routes';

const mockedVerify = verifyAccessToken as jest.Mock;

let server: Server;
let base: string;

beforeAll(async () => {
  const app: Express = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/crossmodel', authenticate); // the single app-level guard (app.ts posture)
  app.use('/api/crossmodel', codingRoutes);
  server = app.listen(0, '127.0.0.1'); // explicit host: the fetch targets 127.0.0.1 (port-0 wildcard binds can collide across jest workers)
  await new Promise<void>((resolve) => server.on('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  jest.clearAllMocks();
  mockedVerify.mockImplementation((token: string) => {
    // TICKET d3d2ac90: /coding/cron-status is an ADMIN-only framework-ops
    // surface, so the "allowed" fixture must be an admin; the non-admin case is
    // asserted explicitly below.
    if (token === 'good-token') return { userId: 'u1', email: 'a@b.c', role: 'ADMIN' };
    if (token === 'user-token') return { userId: 'u2', email: 'u@b.c', role: 'USER' };
    if (token === 'child-token') return { userId: 'u3', email: 'c@b.c', role: 'USER', isChild: true };
    throw new Error('bad token');
  });
});

describe('GET /api/crossmodel/coding/cron-status', () => {
  it('401s without a token (the app-level guard)', async () => {
    const res = await fetch(`${base}/api/crossmodel/coding/cron-status`);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'No token provided' });
    expect(mockPrisma.cronJob.findMany).not.toHaveBeenCalled();
  });

  it('returns the cron_jobs rows + agent_runs counts shape when authenticated', async () => {
    const jobs = [
      { id: 'feed-refresh', intervalSec: 120, nextRunAt: new Date(), lastFiredAt: new Date(), lastStatus: 'ok', leaseExpiresAt: null, workerId: null, enabled: true, createdAt: new Date(), updatedAt: new Date() },
      { id: 'news-prefetch', intervalSec: 900, nextRunAt: new Date(), lastFiredAt: null, lastStatus: null, leaseExpiresAt: null, workerId: null, enabled: true, createdAt: new Date(), updatedAt: new Date() },
    ];
    mockPrisma.cronJob.findMany.mockResolvedValue(jobs);
    mockPrisma.agentRun.groupBy.mockResolvedValue([
      { status: 'queued', _count: { _all: 2 } },
      { status: 'running', _count: { _all: 1 } },
    ]);
    mockPrisma.agentRun.count
      .mockResolvedValueOnce(3)  // failed last 24h
      .mockResolvedValueOnce(7); // completed last 24h

    const res = await fetch(`${base}/api/crossmodel/coding/cron-status`, {
      headers: { authorization: 'Bearer good-token' },
    });
    expect(res.status).toBe(200);
    const body: any = await res.json();

    expect(body.success).toBe(true);
    expect(body.data.jobs).toHaveLength(2);
    expect(body.data.jobs.map((j: any) => j.id)).toEqual(['feed-refresh', 'news-prefetch']);
    expect(body.data.jobs[0].intervalSec).toBe(120);
    expect(body.data.runs).toEqual({
      queued: 2, running: 1, interrupted: 0, failedLast24h: 3, completedLast24h: 7,
    });

    // The live-status groupBy is restricted to the claimable statuses.
    const [groupArgs] = mockPrisma.agentRun.groupBy.mock.calls[0];
    expect(groupArgs.where.status).toEqual({ in: ['queued', 'running', 'interrupted'] });
  });

  it('a missing status group reads as zero', async () => {
    mockPrisma.cronJob.findMany.mockResolvedValue([]);
    mockPrisma.agentRun.groupBy.mockResolvedValue([]);
    mockPrisma.agentRun.count.mockResolvedValue(0);

    const res = await fetch(`${base}/api/crossmodel/coding/cron-status`, {
      headers: { authorization: 'Bearer good-token' },
    });
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body.data).toEqual({
      jobs: [],
      runs: { queued: 0, running: 0, interrupted: 0, failedLast24h: 0, completedLast24h: 0 },
    });
  });

  // ── TICKET d3d2ac90 (owner directive 2026-11-09) ──────────────────────────
  // "only ADMINS should ever have access to the Framework tab and acess to see
  // anything related to the acutal framework". cron-status is pure framework
  // bookkeeping (job inventory + global queue depth) with no owner-scoping of
  // its own, so it is the sharpest probe of the gate.
  it('d3d2ac90: 403s a signed-in USER before a single jobs/queue row is read', async () => {
    const res = await fetch(`${base}/api/crossmodel/coding/cron-status`, {
      headers: { authorization: 'Bearer user-token' },
    });
    expect(res.status).toBe(403);
    const body: any = await res.json();
    expect(body.code).toBe('FRAMEWORK_ADMIN_ONLY');
    // No framework internals in the refusal — not even a count.
    expect(JSON.stringify(body)).not.toMatch(/cron_jobs|queued|running|jobs/);
    expect(mockPrisma.cronJob.findMany).not.toHaveBeenCalled();
    expect(mockPrisma.agentRun.groupBy).not.toHaveBeenCalled();
    expect(mockPrisma.agentRun.count).not.toHaveBeenCalled();
  });

  it('d3d2ac90: 403s a CHILD account with no framework data (router child gate)', async () => {
    const res = await fetch(`${base}/api/crossmodel/coding/cron-status`, {
      headers: { authorization: 'Bearer child-token' },
    });
    expect(res.status).toBe(403);
    // Either refusal arm satisfies the directive: a child is refused 403 and
    // nothing about the platform's jobs/queue is read or serialized.
    const body: any = await res.json();
    expect(body.code).toBe('CHILD_ACCOUNT_FORBIDDEN');
    expect(mockPrisma.cronJob.findMany).not.toHaveBeenCalled();
    expect(mockPrisma.agentRun.groupBy).not.toHaveBeenCalled();
  });

  it('d3d2ac90: the ADMIN caller still gets the full supervision payload', async () => {
    mockPrisma.cronJob.findMany.mockResolvedValue([]);
    mockPrisma.agentRun.groupBy.mockResolvedValue([]);
    mockPrisma.agentRun.count.mockResolvedValue(0);
    const res = await fetch(`${base}/api/crossmodel/coding/cron-status`, {
      headers: { authorization: 'Bearer good-token' },
    });
    expect(res.status).toBe(200);
  });
});

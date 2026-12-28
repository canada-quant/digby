/**
 * HTTP route tests for G10 State-Only User Task Board & 1-Tap Finding Action.
 */

import express, { Express, NextFunction, Request, Response } from 'express';
import cookieParser from 'cookie-parser';
import { Server } from 'http';
import { AddressInfo } from 'net';

jest.mock('../../../utils/jwt', () => ({ verifyAccessToken: jest.fn() }));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));
jest.mock('./task-board.service', () => ({
  __esModule: true,
  getTaskBoard: jest.fn(),
  actOnTaskBoardFinding: jest.fn(),
}));
jest.mock('./finding-chat.service', () => ({
  __esModule: true,
  openOrCreateFindingChat: jest.fn(),
  getTaskBoardFindingStatus: jest.fn(),
}));
jest.mock('../view/view-mode', () => ({
  __esModule: true,
  isAdminViewer: jest.fn((u: any) => String(u?.role || '').toUpperCase() === 'ADMIN'),
}));

import { mountApi } from '../../../api-prefixes';
import { authenticate } from '../../../middleware/auth';
import { AppError } from '../../../middleware/app-error';
import { ZodError } from 'zod';
import { verifyAccessToken } from '../../../utils/jwt';
import { actOnTaskBoardFinding, getTaskBoard } from './task-board.service';
import taskBoardRoutes from './task-board.routes';

const mockedVerify = verifyAccessToken as jest.Mock;
const mockedGetTaskBoard = getTaskBoard as jest.Mock;
const mockedActOnFinding = actOnTaskBoardFinding as jest.Mock;

const FINDING_ID = '123e4567-e89b-12d3-a456-426614174099';

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  mountApi(app, '', authenticate);
  mountApi(app, '', taskBoardRoutes);
  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof ZodError) {
      res.status(400).json({ error: err.issues[0]?.message ?? 'Validation error' });
      return;
    }
    if (err instanceof AppError) {
      res.status(err.statusCode).json({ error: err.message });
      return;
    }
    res.status(500).json({ error: err?.message ?? 'Internal error' });
  });
  return app;
}

let server: Server;
let base: string;

beforeAll(async () => {
  server = buildApp().listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.on('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  jest.clearAllMocks();
  mockedVerify.mockImplementation((token: string) => {
    if (token === 'adult-token') return { userId: 'u-adult', email: 'adult@example.com', role: 'USER' };
    if (token === 'admin-token') return { userId: 'u-admin', email: 'admin@example.com', role: 'ADMIN' };
    if (token === 'child-token') return { userId: 'u-child', email: 'kid@example.com', role: 'USER', isChild: true };
    throw new Error('bad token');
  });
  mockedGetTaskBoard.mockResolvedValue({
    running: [],
    waitingOnYou: [],
    scheduled: [],
    done: [],
    counts: { running: 0, waitingOnYou: 0, scheduled: 0, done: 0 },
    generatedAt: '2026-12-02T15:00:00.000Z',
  });
  mockedActOnFinding.mockResolvedValue({
    id: FINDING_ID,
    agentId: 'a-1',
    status: 'done',
    snoozedUntil: null,
    resolvedAt: '2026-12-02T15:00:00.000Z',
  });
});

describe('GET /api/digby/task-board', () => {
  it('returns 401 without a token', async () => {
    const res = await fetch(`${base}/api/digby/task-board`);
    expect(res.status).toBe(401);
  });

  it('returns 403 for child accounts', async () => {
    const res = await fetch(`${base}/api/digby/task-board`, {
      headers: { authorization: 'Bearer child-token' },
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'CHILD_ACCOUNT_FORBIDDEN' });
  });

  it('serves adult viewer scoped to req.user.id with isAdmin=false on both prefixes', async () => {
    for (const prefix of ['/api/digby/task-board', '/api/digby/task-board']) {
      const res = await fetch(`${base}${prefix}`, {
        headers: { authorization: 'Bearer adult-token' },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { success?: boolean; data?: { counts?: Record<string, number> } };
      expect(body.success).toBe(true);
      expect(body.data?.counts).toEqual({ running: 0, waitingOnYou: 0, scheduled: 0, done: 0 });
    }
    expect(mockedGetTaskBoard).toHaveBeenCalledWith({ userId: 'u-adult', isAdmin: false });
  });

  it('passes isAdmin=true for admin callers', async () => {
    const res = await fetch(`${base}/api/digby/task-board`, {
      headers: { authorization: 'Bearer admin-token' },
    });
    expect(res.status).toBe(200);
    expect(mockedGetTaskBoard).toHaveBeenCalledWith({ userId: 'u-admin', isAdmin: true });
  });
});

describe('POST /api/digby/task-board/findings/:id/action', () => {
  const postAction = (id: string, body: unknown, token?: string) =>
    fetch(`${base}/api/digby/task-board/findings/${id}/action`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    });

  it('returns 401 without auth and 403 for child accounts', async () => {
    expect((await postAction(FINDING_ID, { action: 'done' })).status).toBe(401);
    const childRes = await postAction(FINDING_ID, { action: 'done' }, 'child-token');
    expect(childRes.status).toBe(403);
    expect(await childRes.json()).toMatchObject({ code: 'CHILD_ACCOUNT_FORBIDDEN' });
  });

  it('validates finding UUID, action enum, snoozeHours bounds, and strict keys', async () => {
    expect((await postAction('not-a-uuid', { action: 'done' }, 'adult-token')).status).toBe(400);
    expect((await postAction(FINDING_ID, { action: 'delete' }, 'adult-token')).status).toBe(400);
    expect((await postAction(FINDING_ID, { action: 'snooze', snoozeHours: 0 }, 'adult-token')).status).toBe(400);
    expect((await postAction(FINDING_ID, { action: 'snooze', snoozeHours: 500 }, 'adult-token')).status).toBe(400);
    expect((await postAction(FINDING_ID, { action: 'done', extra: true }, 'adult-token')).status).toBe(400);
  });

  it('dispatches valid done / snooze actions scoped to req.user.id', async () => {
    const res = await postAction(FINDING_ID, { action: 'snooze', snoozeHours: 24 }, 'adult-token');
    expect(res.status).toBe(200);
    expect(mockedActOnFinding).toHaveBeenCalledWith('u-adult', FINDING_ID, {
      action: 'snooze',
      snoozeHours: 24,
    });
  });

  it('surfaces 404 when finding is not owned by the caller', async () => {
    mockedActOnFinding.mockRejectedValueOnce(new AppError(404, 'Finding not found'));
    const res = await postAction(FINDING_ID, { action: 'dismiss' }, 'adult-token');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Finding not found' });
  });
});

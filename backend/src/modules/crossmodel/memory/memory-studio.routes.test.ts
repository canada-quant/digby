/**
 * HTTP route & tenancy tests for Phase 3B (G14) Memory, Knowledge Graph & Style Studio.
 */

import express, { Express, NextFunction, Request, Response } from 'express';
import cookieParser from 'cookie-parser';
import { Server } from 'http';
import { AddressInfo } from 'net';
import { ZodError } from 'zod';

const storeMap = new Map<string, any>();
const nsKey = (ns: string[], key: string) => `${ns.join(':')}::${key}`;

const executeRawMock = jest.fn<any, any[]>(async () => 0);
const queryRawMock = jest.fn<any, any[]>(async () => []);
const projectFindManyMock = jest.fn<any, any[]>(async () => []);
const factVersionFindManyMock = jest.fn<any, any[]>(async () => []);

jest.mock('../../../utils/jwt', () => ({ verifyAccessToken: jest.fn() }));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    $executeRawUnsafe: executeRawMock,
    $queryRawUnsafe: queryRawMock,
    crossModelProject: {
      findMany: projectFindManyMock,
    },
    userMemoryFactVersion: {
      findMany: factVersionFindManyMock,
    },
  },
}));
jest.mock('./context-store', () => ({
  __esModule: true,
  storeGet: jest.fn(async (ns: string[], key: string) => storeMap.get(nsKey(ns, key)) ?? null),
  storePut: jest.fn(async (ns: string[], key: string, value: any) => {
    storeMap.set(nsKey(ns, key), value);
  }),
  storeListNamespace: jest.fn(async (ns: string[]) => {
    const prefix = `${ns.join(':')}::`;
    const out: Array<{ key: string; value: any; createdAt: Date; updatedAt: Date }> = [];
    for (const [k, v] of storeMap.entries()) {
      if (k.startsWith(prefix)) {
        out.push({ key: k.slice(prefix.length), value: v, createdAt: new Date(), updatedAt: new Date() });
      }
    }
    return out;
  }),
}));

import { mountApi } from '../../../api-prefixes';
import { authenticate } from '../../../middleware/auth';
import { AppError } from '../../../middleware/app-error';
import { verifyAccessToken } from '../../../utils/jwt';
import { __resetGraphTablesForTests } from './knowledge-graph.service';
import { clearProceduralLearningsCache, upsertProceduralLearning } from './procedural-learnings.service';
import { clearWritingStyleCache, recordDraftEditStyle } from './writing-style-calibration';
import memoryStudioRoutes from './memory-studio.routes';

const mockedVerify = verifyAccessToken as jest.Mock;

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  mountApi(app, '', authenticate);
  mountApi(app, '', memoryStudioRoutes);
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
  storeMap.clear();
  __resetGraphTablesForTests();
  clearProceduralLearningsCache();
  clearWritingStyleCache();
  projectFindManyMock.mockResolvedValue([]);
  factVersionFindManyMock.mockResolvedValue([]);
  queryRawMock.mockResolvedValue([]);
  executeRawMock.mockResolvedValue(0);

  mockedVerify.mockImplementation((token: string) => {
    if (token === 'alice-token') return { userId: 'u-alice', email: 'alice@example.com', role: 'USER' };
    if (token === 'bob-token') return { userId: 'u-bob', email: 'bob@example.com', role: 'USER' };
    if (token === 'child-token') return { userId: 'u-child', email: 'kid@example.com', role: 'USER', isChild: true };
    throw new Error('bad token');
  });
});

const api = (method: string, path: string, opts: { token?: string; body?: unknown } = {}) =>
  fetch(`${base}${path}`, {
    method,
    headers: {
      ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
    },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });

describe('Memory Studio — Auth & Child Guard', () => {
  it('returns 401 without token and 403 for child accounts on all endpoints', async () => {
    const cases: Array<[string, string, unknown?]> = [
      ['GET', '/api/crossmodel/memory-studio/knowledge-graph'],
      ['DELETE', '/api/crossmodel/memory-studio/knowledge-graph/edges/edg_12345678'],
      ['GET', '/api/crossmodel/memory-studio/learnings'],
      ['PATCH', '/api/crossmodel/memory-studio/learnings/lrn_12345678', { status: 'active' }],
      ['GET', '/api/crossmodel/memory-studio/style'],
      ['PUT', '/api/crossmodel/memory-studio/style', { tone: 'direct' }],
      ['GET', '/api/crossmodel/memory-studio/facts/history?key=location'],
    ];
    for (const [method, path, body] of cases) {
      expect((await api(method, path, { body })).status).toBe(401);
      const child = await api(method, path, { token: 'child-token', body });
      expect(child.status).toBe(403);
      expect(await child.json()).toMatchObject({ code: 'CHILD_ACCOUNT_FORBIDDEN' });
    }
  });
});

describe('Memory Studio — Knowledge Graph endpoints', () => {
  it('lists active bi-temporal entities & edges scoped to req.user.id with search filter', async () => {
    queryRawMock
      .mockResolvedValueOnce([
        {
          id: 'edg_1001',
          subject_id: 'ent_1001',
          subject_name: 'Canada Quant',
          subject_type: 'company',
          predicate: 'pricing',
          object_id: null,
          object_name: null,
          object_literal: '$29/mo',
          fact_text: 'Canada Quant pricing is $29/mo',
          confidence: 0.92,
          valid_from: new Date('2026-11-01T10:00:00Z'),
          valid_to: null,
          scope_type: 'project',
          scope_id: 'proj_1',
          source_chat_id: 'chat_1',
        },
      ])
      .mockResolvedValueOnce([
        {
          id: 'ent_1001',
          canonical_name: 'Canada Quant',
          entity_type: 'company',
          scope_type: 'project',
          scope_id: 'proj_1',
          aliases: ['cql'],
          summary: null,
          updated_at: new Date('2026-11-02T10:00:00Z'),
          active_edge_count: 1,
        },
      ]);

    const res = await api('GET', '/api/crossmodel/memory-studio/knowledge-graph?q=Canada', {
      token: 'alice-token',
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.success).toBe(true);
    expect(body.data.entities).toHaveLength(1);
    expect(body.data.edges).toEqual([
      expect.objectContaining({
        id: 'edg_1001',
        subjectName: 'Canada Quant',
        predicate: 'pricing',
        objectName: '$29/mo',
        confidence: 0.92,
        validFrom: '2026-11-01T10:00:00.000Z',
        validUntil: null,
      }),
    ]);

    // Verify SQL bound userId strictly to u-alice
    expect(queryRawMock.mock.calls[0][1]).toBe('u-alice');
    expect(queryRawMock.mock.calls[0][2]).toBe('%Canada%');
  });

  it('expires an owned KG edge and returns 404 when edge is absent or belongs to another user', async () => {
    queryRawMock.mockResolvedValueOnce([{ id: 'edg_1001', valid_to: new Date('2026-12-02T15:00:00Z') }]);
    const okRes = await api('DELETE', '/api/digby/memory-studio/knowledge-graph/edges/edg_1001', {
      token: 'alice-token',
    });
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as any;
    expect(okBody.data).toEqual({
      edgeId: 'edg_1001',
      validUntil: '2026-12-02T15:00:00.000Z',
    });
    expect(queryRawMock.mock.calls[0][1]).toBe('edg_1001');
    expect(queryRawMock.mock.calls[0][2]).toBe('u-alice');

    // Bob tries to delete Alice's edge -> SQL WHERE user_id = $2 returns [] -> 404
    queryRawMock.mockResolvedValueOnce([]);
    const denied = await api('DELETE', '/api/crossmodel/memory-studio/knowledge-graph/edges/edg_1001', {
      token: 'bob-token',
    });
    expect(denied.status).toBe(404);

    // Invalid edge ID fails validation with 400
    const badId = await api('DELETE', '/api/crossmodel/memory-studio/knowledge-graph/edges/bad!id', {
      token: 'alice-token',
    });
    expect(badId.status).toBe(400);
  });
});

describe('Memory Studio — Procedural Learnings endpoints', () => {
  it('lists user + owned-project learnings mapped to proposed/active/archived and isolates across users', async () => {
    projectFindManyMock.mockImplementation(async (args: any) =>
      args?.where?.userId === 'u-alice' ? [{ id: 'proj-a', name: 'Alpha' }] : [],
    );

    const proposed = await upsertProceduralLearning({
      scopeType: 'user',
      scopeId: 'u-alice',
      key: 'cad_default',
      trigger: 'pricing tables',
      rule: 'Always report financial figures in CAD',
      source: 'correction_auto',
      autoApprove: false,
    });
    const active = await upsertProceduralLearning({
      scopeType: 'project',
      scopeId: 'proj-a',
      key: 'brief_layout',
      trigger: 'executive briefs',
      rule: 'Lead every brief with a 3-bullet executive summary',
      source: 'user',
      autoApprove: true,
    });
    // Bob's learning must never leak to Alice
    await upsertProceduralLearning({
      scopeType: 'user',
      scopeId: 'u-bob',
      key: 'bob_rule',
      trigger: 'all',
      rule: 'Bob private workflow preference text',
      source: 'user',
      autoApprove: true,
    });

    expect(proposed.ok && active.ok).toBe(true);

    const listRes = await api('GET', '/api/crossmodel/memory-studio/learnings', { token: 'alice-token' });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as any;
    expect(listBody.data.counts).toEqual({ proposed: 1, active: 1, archived: 0 });
    expect(listBody.data.items).toHaveLength(2);
    expect(listBody.data.items.some((i: any) => i.rule.includes('Bob private'))).toBe(false);

    // Approve Alice's proposed learning
    const propId = proposed.ok ? proposed.learning.id : '';
    const approveRes = await api('PATCH', `/api/crossmodel/memory-studio/learnings/${propId}`, {
      token: 'alice-token',
      body: { status: 'active' },
    });
    expect(approveRes.status).toBe(200);
    const approveBody = (await approveRes.json()) as any;
    expect(approveBody.data.learning.status).toBe('active');

    // Edit rule text inline
    const editRes = await api('PATCH', `/api/crossmodel/memory-studio/learnings/${propId}`, {
      token: 'alice-token',
      body: { rule: 'Always default financial models to CAD currency', trigger: 'finance' },
    });
    expect(editRes.status).toBe(200);
    expect(((await editRes.json()) as any).data.learning.rule).toBe(
      'Always default financial models to CAD currency',
    );

    // Bob cannot patch Alice's learning -> 404
    const bobPatch = await api('PATCH', `/api/crossmodel/memory-studio/learnings/${propId}`, {
      token: 'bob-token',
      body: { status: 'archived' },
    });
    expect(bobPatch.status).toBe(404);

    // Secret-bearing rule edit rejected -> 400
    const secretEdit = await api('PATCH', `/api/crossmodel/memory-studio/learnings/${propId}`, {
      token: 'alice-token',
      body: { rule: 'Authenticate using sk-live-abcdef1234567890abcdef1234567890' },
    });
    expect(secretEdit.status).toBe(400);

    // Archive learning
    const archiveRes = await api('PATCH', `/api/crossmodel/memory-studio/learnings/${propId}`, {
      token: 'alice-token',
      body: { status: 'archived' },
    });
    expect(archiveRes.status).toBe(200);
    expect(((await archiveRes.json()) as any).data.learning.status).toBe('archived');
  });
});

describe('Memory Studio — Writing Style endpoints', () => {
  it('reads, updates, promotes/dismisses signals, and blocks secrets', async () => {
    await recordDraftEditStyle(
      'u-alice',
      'Dear Colleague,\n\nI would like to follow up.\n\nBest regards,\nAlice',
      "Hi,\n\nQuick note — let's connect.\n\nThanks,\nAlice",
    );

    const getRes = await api('GET', '/api/crossmodel/memory-studio/style', { token: 'alice-token' });
    expect(getRes.status).toBe(200);
    const initial = ((await getRes.json()) as any).data;
    expect(initial.learnedSignals.some((s: any) => s.id === 'sign_off:thanks')).toBe(true);

    // Save tone + promote sign_off:thanks + dismiss greeting:casual
    const putRes = await api('PUT', '/api/crossmodel/memory-studio/style', {
      token: 'alice-token',
      body: {
        tone: 'direct',
        conciseness: 'concise',
        customNotes: 'Prefer short bullet points.',
        promoteSignalId: 'sign_off:thanks',
        dismissSignalIds: ['greeting:casual'],
      },
    });
    expect(putRes.status).toBe(200);
    const updated = ((await putRes.json()) as any).data;
    expect(updated.tone).toBe('direct');
    expect(updated.conciseness).toBe('concise');
    expect(updated.signOff).toBe('Thanks,');
    expect(updated.customNotes).toBe('Prefer short bullet points.');
    expect(updated.learnedSignals.some((s: any) => s.id === 'sign_off:thanks')).toBe(false);
    expect(updated.learnedSignals.some((s: any) => s.id === 'greeting:casual')).toBe(false);

    // Secret rejected with 400
    const badSecret = await api('PUT', '/api/crossmodel/memory-studio/style', {
      token: 'alice-token',
      body: { signOff: 'sk-proj-1234567890abcdef1234567890abcdef' },
    });
    expect(badSecret.status).toBe(400);

    // Unknown field rejected by strict zod schema
    const badField = await api('PUT', '/api/crossmodel/memory-studio/style', {
      token: 'alice-token',
      body: { tone: 'direct', unexpected: true },
    });
    expect(badField.status).toBe(400);
  });
});

describe('Memory Studio — Bi-temporal Fact History endpoint', () => {
  it('returns serialized fact version history scoped to req.user.id and hides internal bookkeeping keys', async () => {
    factVersionFindManyMock.mockResolvedValueOnce([
      {
        id: 'fv_2',
        key: 'location',
        value: 'Victoria, BC',
        source: 'turn',
        sourceChatId: 'chat_2',
        validFrom: new Date('2026-12-01T12:00:00Z'),
        validTo: null,
        endedReason: null,
        replacedBy: null,
        createdAt: new Date('2026-12-01T12:00:00Z'),
      },
      {
        id: 'fv_1',
        key: 'location',
        value: 'Toronto, ON',
        source: 'api',
        sourceChatId: null,
        validFrom: new Date('2026-06-01T10:00:00Z'),
        validTo: new Date('2026-12-01T12:00:00Z'),
        endedReason: 'replaced',
        replacedBy: 'Victoria, BC',
        createdAt: new Date('2026-06-01T10:00:00Z'),
      },
    ]);

    const res = await api('GET', '/api/crossmodel/memory-studio/facts/history?key=location&limit=10', {
      token: 'alice-token',
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.success).toBe(true);
    expect(body.data.key).toBe('location');
    expect(body.data.versions).toHaveLength(2);
    expect(body.data.versions[0]).toMatchObject({ id: 'fv_2', value: 'Victoria, BC', validTo: null });
    expect(body.data.versions[1]).toMatchObject({ id: 'fv_1', value: 'Toronto, ON', endedReason: 'replaced' });
    expect(factVersionFindManyMock).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: 'u-alice', key: 'location' }, take: 10 }),
    );

    factVersionFindManyMock.mockClear();
    const hiddenRes = await api('GET', '/api/crossmodel/memory-studio/facts/history?key=__rejections', {
      token: 'alice-token',
    });
    expect(hiddenRes.status).toBe(200);
    expect(((await hiddenRes.json()) as any).data.versions).toEqual([]);
    expect(factVersionFindManyMock).not.toHaveBeenCalled();
  });
});

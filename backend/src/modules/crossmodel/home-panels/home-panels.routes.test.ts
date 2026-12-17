/**
 * HTTP route & service tests for G20 Live Refreshable Home Panels & G18 Demo Compiler.
 *
 * Drives the real Express router, Zod schemas, auth middleware, controller,
 * service (against an in-memory context-store & mocked Prisma delegates), and
 * real browser demo compiler over real HTTP (`app.listen(0)` + `fetch`).
 */

import express, { Express, NextFunction, Request, Response } from 'express';
import cookieParser from 'cookie-parser';
import { Server } from 'http';
import { AddressInfo } from 'net';
import { ZodError } from 'zod';

// In-memory store backing context-store (namespaced by ['home-panels', 'user', userId])
const memoryStore = new Map<string, Record<string, unknown>>();
const storeKey = (ns: string[], key: string) => `${ns.join(':')}::${key}`;

const mockFindingsFindMany = jest.fn();
const mockSchedulesFindMany = jest.fn();
const mockChatsFindMany = jest.fn();

jest.mock('../../../utils/jwt', () => ({ verifyAccessToken: jest.fn() }));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    namedAgentFinding: { findMany: (...args: any[]) => mockFindingsFindMany(...args) },
    chatSchedule: { findMany: (...args: any[]) => mockSchedulesFindMany(...args) },
    crossModelChat: { findMany: (...args: any[]) => mockChatsFindMany(...args) },
  },
}));
jest.mock('../memory/context-store', () => ({
  __esModule: true,
  storeGet: jest.fn(async (ns: string[], key: string) => memoryStore.get(storeKey(ns, key)) ?? null),
  storePut: jest.fn(async (ns: string[], key: string, value: Record<string, unknown>) => {
    memoryStore.set(storeKey(ns, key), JSON.parse(JSON.stringify(value)));
  }),
}));
jest.mock('../view/view-mode', () => ({
  __esModule: true,
  isAdminViewer: jest.fn((u: any) => String(u?.role || '').toUpperCase() === 'ADMIN'),
}));

import { mountApi } from '../../../api-prefixes';
import { authenticate } from '../../../middleware/auth';
import { AppError } from '../../../middleware/app-error';
import { verifyAccessToken } from '../../../utils/jwt';
import { storePut } from '../memory/context-store';
import {
  homePanelsNamespace,
  HOME_PANELS_STORE_KEY,
  isSafeReadOnlyMcpTool,
  pinHomePanel,
  refreshHomePanel,
  scrubPlaidSensitiveText,
} from './home-panels.service';
import homePanelsRoutes from './home-panels.routes';
import { STOP_AT_CONFIRM_MARKER } from '../browser-agent/demo-compiler';

const mockedVerify = verifyAccessToken as jest.Mock;
const mockedStorePut = storePut as jest.Mock;

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  mountApi(app, '', authenticate);
  mountApi(app, '', homePanelsRoutes);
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
  memoryStore.clear();
  mockedVerify.mockImplementation((token: string) => {
    if (token === 'alice-token') return { userId: 'u-alice', email: 'alice@example.com', role: 'USER' };
    if (token === 'bob-token') return { userId: 'u-bob', email: 'bob@example.com', role: 'USER' };
    if (token === 'child-token') return { userId: 'u-kid', email: 'kid@example.com', role: 'USER', isChild: true };
    throw new Error('bad token');
  });
  mockFindingsFindMany.mockResolvedValue([]);
  mockSchedulesFindMany.mockResolvedValue([]);
  mockChatsFindMany.mockResolvedValue([]);
});

const apiFetch = (method: string, path: string, body?: unknown, token?: string) =>
  fetch(`${base}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

describe('Home Panels routes — auth posture & strict user tenancy', () => {
  const FAKE_ID = '123e4567-e89b-12d3-a456-426614174011';

  it('401s unauthenticated callers and 403s child accounts on every endpoint', async () => {
    const routes: Array<[string, string, unknown?]> = [
      ['GET', '/api/crossmodel/home-panels'],
      ['POST', '/api/crossmodel/home-panels', { kind: 'commitments' }],
      ['DELETE', `/api/crossmodel/home-panels/${FAKE_ID}`],
      ['POST', `/api/crossmodel/home-panels/${FAKE_ID}/refresh`],
      [
        'POST',
        '/api/crossmodel/home-panels/compile-demo',
        { name: 'Demo', startUrl: 'https://example.com', steps: [{ type: 'click', label: 'Open' }] },
      ],
    ];

    for (const [method, path, body] of routes) {
      expect((await apiFetch(method, path, body)).status).toBe(401);
      const child = await apiFetch(method, path, body, 'child-token');
      expect(child.status).toBe(403);
      expect(await child.json()).toMatchObject({ code: 'CHILD_ACCOUNT_FORBIDDEN' });
    }
  });

  it('stores panels strictly under [home-panels, user, userId] and isolates Alice from Bob', async () => {
    const pinRes = await apiFetch(
      'POST',
      '/api/crossmodel/home-panels',
      { kind: 'commitments', title: 'My Commitments', refreshIntervalMin: 15 },
      'alice-token',
    );
    expect(pinRes.status).toBe(201);
    const pinBody = (await pinRes.json()) as { success: boolean; data: { panel: any } };
    expect(pinBody.success).toBe(true);
    const panelId = pinBody.data.panel.id;

    expect(mockedStorePut).toHaveBeenCalledWith(
      ['home-panels', 'user', 'u-alice'],
      HOME_PANELS_STORE_KEY,
      expect.objectContaining({ version: 1 }),
    );

    // Alice sees it on both /api/crossmodel and /api/digby prefixes
    for (const prefix of ['/api/crossmodel/home-panels', '/api/digby/home-panels']) {
      const listAlice = await apiFetch('GET', prefix, undefined, 'alice-token');
      expect(listAlice.status).toBe(200);
      const body = (await listAlice.json()) as { data: { panels: any[] } };
      expect(body.data.panels).toHaveLength(1);
      expect(body.data.panels[0].id).toBe(panelId);
    }

    // Bob sees an empty list and gets 404 attempting to refresh or delete Alice's panel
    const listBob = await apiFetch('GET', '/api/crossmodel/home-panels', undefined, 'bob-token');
    expect(((await listBob.json()) as { data: { panels: any[] } }).data.panels).toEqual([]);

    expect((await apiFetch('POST', `/api/crossmodel/home-panels/${panelId}/refresh`, undefined, 'bob-token')).status).toBe(404);
    expect((await apiFetch('DELETE', `/api/crossmodel/home-panels/${panelId}`, undefined, 'bob-token')).status).toBe(404);

    // Alice can unpin her own panel
    const delRes = await apiFetch('DELETE', `/api/crossmodel/home-panels/${panelId}`, undefined, 'alice-token');
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ success: true, data: { deleted: true, id: panelId } });
  });

  it('enforces max 6 pinned panels per user and validates input strictly', async () => {
    // Reject bad inputs
    expect((await apiFetch('POST', '/api/crossmodel/home-panels', { kind: 'unknown' }, 'alice-token')).status).toBe(400);
    expect((await apiFetch('POST', '/api/crossmodel/home-panels', { kind: 'custom_prompt' }, 'alice-token')).status).toBe(400);
    expect((await apiFetch('POST', '/api/crossmodel/home-panels', { kind: 'commitments', extra: 1 }, 'alice-token')).status).toBe(400);
    expect((await apiFetch('DELETE', '/api/crossmodel/home-panels/not-a-uuid', undefined, 'alice-token')).status).toBe(400);

    // Pin 6 panels cleanly
    for (let i = 0; i < 6; i++) {
      const res = await apiFetch(
        'POST',
        '/api/crossmodel/home-panels',
        { kind: 'custom_prompt', title: `Panel ${i + 1}`, prompt: `Track project ${i + 1}` },
        'alice-token',
      );
      expect(res.status).toBe(201);
    }

    // 7th panel returns 409
    const overflow = await apiFetch(
      'POST',
      '/api/crossmodel/home-panels',
      { kind: 'commitments' },
      'alice-token',
    );
    expect(overflow.status).toBe(409);
  });
});

describe('Home Panels live refresh — all 4 panel kinds', () => {
  it('refreshes commitments from open NamedAgentFinding rows (scrubbing raw UUIDs)', async () => {
    mockFindingsFindMany.mockResolvedValue([
      {
        id: 'f-1',
        kind: 'deadline',
        source: 'gmail',
        title: 'Reply to Sarah about Q4 renewal 123e4567-e89b-12d3-a456-426614174000',
        summary: 'Waiting 3 days for pricing sign-off.',
        dueAt: new Date('2026-12-04T15:00:00.000Z'),
        createdAt: new Date('2026-12-02T12:00:00.000Z'),
        agent: { name: 'Executive Assistant', homeChatId: 'chat-ea-1' },
      },
    ]);

    const pinRes = await apiFetch('POST', '/api/crossmodel/home-panels', { kind: 'commitments' }, 'alice-token');
    expect(pinRes.status).toBe(201);
    const panel = ((await pinRes.json()) as { data: { panel: any } }).data.panel;

    const refRes = await apiFetch('POST', `/api/crossmodel/home-panels/${panel.id}/refresh`, undefined, 'alice-token');
    expect(refRes.status).toBe(200);
    const updated = ((await refRes.json()) as { data: { panel: any } }).data.panel;

    expect(updated.lastRefreshedAt).toBeTruthy();
    expect(updated.items).toHaveLength(1);
    expect(updated.items[0].title).toBe('Reply to Sarah about Q4 renewal');
    expect(updated.items[0].title).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/i);
    expect(updated.items[0].chatId).toBe('chat-ea-1');
    expect(updated.cachedSummary).toContain('1 open commitment');
  });

  it('refreshes routines from enabled ChatSchedule rows with cronHuman', async () => {
    mockSchedulesFindMany.mockResolvedValue([
      {
        id: 'sched-1',
        sessionId: 'chat-morning-1',
        name: 'Morning Brief',
        prompt: 'Summarize my morning inbox and calendar.',
        kind: 'recurring',
        intervalSec: null,
        cronExpr: '0 8 * * 1-5',
        timezone: 'America/Toronto',
        nextRunAt: new Date('2026-12-03T13:00:00.000Z'),
        lastStatus: 'ok',
        chat: { title: 'Morning Brief' },
      },
    ]);

    const pinRes = await apiFetch('POST', '/api/crossmodel/home-panels', { kind: 'routines' }, 'alice-token');
    const panel = ((await pinRes.json()) as { data: { panel: any } }).data.panel;

    const refRes = await apiFetch('POST', `/api/crossmodel/home-panels/${panel.id}/refresh`, undefined, 'alice-token');
    expect(refRes.status).toBe(200);
    const updated = ((await refRes.json()) as { data: { panel: any } }).data.panel;

    expect(updated.items).toHaveLength(1);
    expect(updated.items[0].title).toBe('Morning Brief');
    expect(updated.items[0].subtitle).toMatch(/8:00|Mon|Weekday/i);
    expect(updated.cachedSummary).toContain('1 active routine');
    // Non-admin queries filter out supervisor chats
    expect(mockSchedulesFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          userId: 'u-alice',
          enabled: true,
          chat: expect.objectContaining({ isSupervisor: false, isProjectSupervisor: false }),
        }),
      }),
    );
  });

  it('refreshes calendar cleanly when disconnected or connected without blocking', async () => {
    const pinRes = await apiFetch('POST', '/api/crossmodel/home-panels', { kind: 'calendar' }, 'alice-token');
    const panel = ((await pinRes.json()) as { data: { panel: any } }).data.panel;
    expect(panel.cachedSummary).toContain('Calendar');
    expect(panel.items).toEqual([]);

    // With an injected connected calendar snapshot
    const refreshed = await refreshHomePanel(
      { userId: 'u-alice', isAdmin: false },
      panel.id,
      {
        loadCalendar: async () => ({
          connected: true,
          events: [
            { id: 'ev-1', title: 'Product Sync', startTime: '10:00 AM', location: 'Meet', source: 'google' },
          ],
        }),
      },
    );
    expect(refreshed.items).toHaveLength(1);
    expect(refreshed.items?.[0].title).toBe('Product Sync');
    expect(refreshed.cachedSummary).toContain('1 event today');
  });

  it('refreshes custom_prompt panels without heavy LLM calls using matching recent threads', async () => {
    mockChatsFindMany.mockResolvedValue([
      {
        id: 'chat-vendor-1',
        title: 'Vendor Renewal Pricing Comparison',
        titleStep: 'Drafted counter-offer table',
        updatedAt: new Date('2026-12-02T14:00:00.000Z'),
      },
      {
        id: 'chat-unrelated',
        title: 'Weekend Hiking Trail',
        titleStep: 'Checked weather',
        updatedAt: new Date('2026-12-02T13:00:00.000Z'),
      },
    ]);

    const pinRes = await apiFetch(
      'POST',
      '/api/crossmodel/home-panels',
      {
        kind: 'custom_prompt',
        title: 'Vendor renewals',
        prompt: 'Track open vendor renewal pricing negotiations',
      },
      'alice-token',
    );
    expect(pinRes.status).toBe(201);
    const panel = ((await pinRes.json()) as { data: { panel: any } }).data.panel;
    expect(panel.items).toHaveLength(1);
    expect(panel.items[0].title).toBe('Vendor Renewal Pricing Comparison');
    expect(panel.cachedSummary).toContain('1 matching thread');
  });
});

describe('POST /api/crossmodel/home-panels/compile-demo (G18)', () => {
  it('compiles a recorded sidebar browser demo into a scrubbed, stop-at-confirm SKILL.md', async () => {
    const res = await apiFetch(
      'POST',
      '/api/crossmodel/home-panels/compile-demo',
      {
        name: 'Pay Utility Bill',
        startUrl: 'https://billing.hydro.test/login',
        steps: [
          { type: 'fill', selector: '#pw', label: 'Password', value: 'MyUltraSecretPass!42', fieldType: 'password' },
          { type: 'fill', selector: '#otp', label: 'One-time code', value: '739104', fieldType: 'otp' },
          { type: 'click', selector: '#pay-btn', label: 'Pay now' },
        ],
      },
      'alice-token',
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { success: boolean; data: any };
    expect(body.success).toBe(true);
    expect(body.data.slug).toBe('pay-utility-bill');
    expect(body.data.domain).toBe('billing.hydro.test');
    expect(body.data.scrubbedFieldsCount).toBe(2);
    expect(body.data.stopAtConfirmCount).toBe(1);
    expect(body.data.skillMarkdown).toContain('{{saved_login:billing.hydro.test}}');
    expect(body.data.skillMarkdown).toContain(STOP_AT_CONFIRM_MARKER);
    expect(body.data.skillMarkdown).not.toContain('MyUltraSecretPass!42');
    expect(body.data.skillMarkdown).not.toContain('739104');
  });

  it('returns 400 on invalid URLs or empty steps', async () => {
    const badUrl = await apiFetch(
      'POST',
      '/api/crossmodel/home-panels/compile-demo',
      {
        name: 'Bad URL',
        startUrl: 'javascript:alert(1)',
        steps: [{ type: 'click', label: 'Go' }],
      },
      'alice-token',
    );
    expect(badUrl.status).toBe(400);

    const emptySteps = await apiFetch(
      'POST',
      '/api/crossmodel/home-panels/compile-demo',
      {
        name: 'Empty',
        startUrl: 'https://example.com',
        steps: [],
      },
      'alice-token',
    );
    expect(emptySteps.status).toBe(400);
  });
});

describe('homePanelsNamespace helper', () => {
  it('uses the exact [home-panels, user, userId] namespace', () => {
    expect(homePanelsNamespace('u-123')).toEqual(['home-panels', 'user', 'u-123']);
  });
});

describe('B8 — Plaid & MCP live home panel kinds (read-only, scrubbed, tenant-isolated)', () => {
  it('pins and refreshes plaid panels with graceful disconnected state and zero account-number or token leaks', async () => {
    // Disconnected default via HTTP route
    const pinRes = await apiFetch('POST', '/api/crossmodel/home-panels', { kind: 'plaid' }, 'alice-token');
    expect(pinRes.status).toBe(201);
    const panel = ((await pinRes.json()) as { data: { panel: any } }).data.panel;
    expect(panel.kind).toBe('plaid');
    expect(panel.title).toBe('Bank & spending');
    expect(panel.cachedSummary).toContain('Connect Plaid in Account → Integrations');
    expect(panel.items).toEqual([]);

    // Connected snapshot containing sensitive tokens & account numbers — ALL scrubbed!
    const refreshed = await refreshHomePanel(
      { userId: 'u-alice', isAdmin: false },
      panel.id,
      {
        loadPlaid: async () => ({
          connected: true,
          institutions: ['TD Canada Trust'],
          accounts: [
            {
              id: 'a-1',
              institution: 'TD Canada Trust',
              name: 'Everyday Chequing (****4829) account 9876543210',
              subtype: 'checking',
              balance: 'CAD 4,210.50',
            },
          ],
          recentSpendingSummary: 'Spent CAD 642.00 this week token access-production-a1b2c3d4-e5f6 item_987654321',
          recentTransactions: [
            { id: 't-1', merchant: 'Whole Foods Market', amount: 'CAD 89.40', date: 'Dec 2, 2026' },
          ],
        }),
      },
    );

    expect(refreshed.items).toHaveLength(2);
    const blob = JSON.stringify(refreshed);
    expect(blob).toContain('Everyday Chequing');
    expect(blob).toContain('CAD 4,210.50');
    expect(blob).toContain('Whole Foods Market');
    expect(blob).not.toContain('****4829');
    expect(blob).not.toContain('9876543210');
    expect(blob).not.toContain('access-production-a1b2c3d4-e5f6');
    expect(blob).not.toContain('item_987654321');
    expect(scrubPlaidSensitiveText('Chequing Routing 021000021 access-sandbox-12345678')).toBe('Chequing');
  });

  it('pins and refreshes mcp panels strictly read-only — NEVER executes mutating or destructive tools', async () => {
    expect(isSafeReadOnlyMcpTool({ name: 'list_issues', readOnly: true, destructive: false })).toBe(true);
    expect(isSafeReadOnlyMcpTool({ name: 'create_issue', readOnly: true, destructive: false })).toBe(false);
    expect(isSafeReadOnlyMcpTool({ name: 'delete_record', readOnly: true, destructive: true })).toBe(false);
    expect(isSafeReadOnlyMcpTool({ name: 'get_metrics', readOnly: false, destructive: false })).toBe(false);

    // Pin via HTTP route with mcpServerId
    const pinRes = await apiFetch(
      'POST',
      '/api/crossmodel/home-panels',
      { kind: 'mcp', title: 'Linear Backlog', mcpServerId: 'srv-linear' },
      'alice-token',
    );
    expect(pinRes.status).toBe(201);
    const panel = ((await pinRes.json()) as { data: { panel: any } }).data.panel;
    expect(panel.kind).toBe('mcp');
    expect(panel.mcpServerId).toBe('srv-linear');
    expect(panel.cachedSummary).toContain('not connected');

    // Refresh with a bound server that has ONLY mutating tools → executeReadOnlyMcpTool MUST NOT run!
    const execTool = jest.fn(async () => 'should not run');
    const mutatingOnly = await refreshHomePanel(
      { userId: 'u-alice', isAdmin: false },
      panel.id,
      {
        loadMcp: async () => ({
          servers: [
            {
              id: 'srv-linear',
              name: 'Linear',
              slug: 'linear',
              enabled: true,
              status: 'healthy',
              lastOkAt: '2026-12-03T14:55:00.000Z',
              tools: [
                { name: 'create_issue', description: 'Creates an issue', readOnly: false, destructive: false },
                { name: 'delete_issue', description: 'Deletes an issue', readOnly: true, destructive: true },
                { name: 'update_status', description: 'Mislabeled readOnly', readOnly: true, destructive: false },
              ],
            },
          ],
        }),
        executeReadOnlyMcpTool: execTool,
      },
    );
    expect(execTool).not.toHaveBeenCalled();
    expect(mutatingOnly.cachedSummary).toContain('0 read-only tools');
    expect(JSON.stringify(mutatingOnly.items)).not.toContain('create_issue');
    expect(JSON.stringify(mutatingOnly.items)).not.toContain('delete_issue');

    // Refresh with a legitimate read-only tool → executes ONLY the safe read-only tool!
    execTool.mockResolvedValueOnce('4 active high-priority issues in Q4 Sprint');
    const withReadOnly = await refreshHomePanel(
      { userId: 'u-alice', isAdmin: false },
      panel.id,
      {
        loadMcp: async () => ({
          servers: [
            {
              id: 'srv-linear',
              name: 'Linear',
              slug: 'linear',
              enabled: true,
              status: 'healthy',
              lastOkAt: '2026-12-03T14:55:00.000Z',
              tools: [
                { name: 'delete_issue', description: 'Deletes an issue', readOnly: false, destructive: true },
                { name: 'list_open_issues', description: 'Lists open issues', readOnly: true, destructive: false },
              ],
            },
          ],
        }),
        executeReadOnlyMcpTool: execTool,
      },
    );
    expect(execTool).toHaveBeenCalledTimes(1);
    expect(execTool).toHaveBeenCalledWith('u-alice', 'srv-linear', 'list_open_issues');
    expect(withReadOnly.cachedSummary).toContain('4 active high-priority issues');
  });

  it('enforces strict tenant isolation for MCP and Plaid panels across users', async () => {
    const aliceServers = [
      {
        id: 'srv-alice-only',
        name: 'Alice Private CRM',
        slug: 'alice-crm',
        enabled: true,
        status: 'healthy' as const,
        tools: [{ name: 'list_deals', readOnly: true, destructive: false }],
      },
    ];
    const loadMcpByTenant = async (userId: string) => ({
      servers: userId === 'u-alice' ? aliceServers : [],
    });

    const bobPanel = await pinHomePanel(
      { userId: 'u-bob', isAdmin: false },
      { kind: 'mcp', title: 'Stolen CRM', mcpServerId: 'srv-alice-only' },
      { loadMcp: loadMcpByTenant },
    );
    expect(bobPanel.cachedSummary).toContain('not connected');
    expect(bobPanel.items).toEqual([]);
    expect(JSON.stringify(bobPanel)).not.toContain('Alice Private CRM');

    // Bob cannot refresh Alice's plaid panel either
    const alicePlaid = await apiFetch('POST', '/api/crossmodel/home-panels', { kind: 'plaid' }, 'alice-token');
    const alicePanelId = ((await alicePlaid.json()) as { data: { panel: any } }).data.panel.id;
    expect((await apiFetch('POST', `/api/crossmodel/home-panels/${alicePanelId}/refresh`, undefined, 'bob-token')).status).toBe(404);
  });
});

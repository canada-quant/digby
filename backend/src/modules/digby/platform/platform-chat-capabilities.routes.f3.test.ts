/**
 * Lane F3 (2026-11-22) — chat capabilities on the platform API
 * (platform-chat-capabilities.routes.ts), over real HTTP with the REAL
 * agent-token middleware (authenticatePlatform + requireScope), the F2 pattern.
 *
 * Pins:
 *  - auth + scope: no token → 401; reads need chats:read, writes chats:write;
 *  - off / on with chats:write go through to the SAME service the app uses;
 *  - letting OTHER people in (reach.connect, team.publish, template.share) is
 *    the owner's own session only — every agent token is refused with 403
 *    owner_session_required (audited), whatever its scopes; a JWT passes;
 *  - templates: list (chats:read) and start (chats:write, 201);
 *  - the ONE change schema (an unknown kind / a bad id is a 400 before any
 *    service call); kids refused (token and JWT); every write audited with the
 *    caller type; the service's refusals (a stranger's chat = 404) pass through.
 */

import express from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';

jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../config/redis', () => ({ __esModule: true, default: {} }));
jest.mock('../../../utils/jwt', () => ({
  verifyAccessToken: jest.fn((t: string) => {
    if (t === 'jwt-owner') return { userId: 'u1', email: 'owner@example.com', role: 'USER' };
    if (t === 'jwt-kid') return { userId: 'kid', email: 'kid@example.com', role: 'USER', isChild: true };
    const e = new Error('bad'); e.name = 'JsonWebTokenError'; throw e;
  }),
}));
jest.mock('../../auth/password-change-cutoff', () => ({ isRevokedByPasswordChange: jest.fn(async () => false) }));
jest.mock('../../../middleware/auth-signal', () => ({ buildInvalidTokenSample: jest.fn(), recordInvalidTokenSignal: jest.fn(), isDeadTokenShape: jest.fn(() => false) }));

const TOKENS: Record<string, { userId: string; scopes: string[] }> = {};
const USERS: Record<string, { id: string; email: string; role: string; isChild: boolean; parentId: string | null; isActive: boolean }> = {
  u1: { id: 'u1', email: 'owner@example.com', role: 'USER', isChild: false, parentId: null, isActive: true },
  kid: { id: 'kid', email: 'kid@example.com', role: 'USER', isChild: true, parentId: 'u1', isActive: true },
};
const mockActivity = jest.fn(async (_a: any) => ({}));
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    agentToken: {
      findUnique: jest.fn(async ({ where }: any) => {
        const hit = Object.entries(TOKENS).find(([raw]) => require('crypto').createHash('sha256').update(raw).digest('hex') === where.tokenHash);
        return hit ? { id: `tok-${hit[0]}`, userId: hit[1].userId, scopes: hit[1].scopes, revokedAt: null, expiresAt: null, lastUsedAt: new Date() } : null;
      }),
      update: jest.fn(async () => ({})),
    },
    user: { findUnique: jest.fn(async ({ where }: any) => USERS[where.id] ?? null) },
    activity: { create: (a: any) => mockActivity(a) },
  },
}));

const svc = { getChatCapabilities: jest.fn(), setChatCapability: jest.fn(), listTemplates: jest.fn(), startFromTemplate: jest.fn() };
jest.mock('../chat-capabilities/chat-capabilities.service', () => ({ __esModule: true, ...svc }));

import { authenticatePlatform } from '../../../middleware/agent-auth';
import routes from './platform-chat-capabilities.routes';
import { AppError } from '../../../middleware/app-error';
import { CHAT_CAPABILITY_EXTERNAL_KINDS } from '../chat-capabilities/chat-capabilities.types';

const CHAT = '11111111-1111-4111-8111-111111111111';
const TEMPLATE = '22222222-2222-4222-8222-222222222222';
const TEAM = '33333333-3333-4333-8333-333333333333';
const CAPS = { chatId: CHAT, eligible: true };

let server: Server;
let base: string;
beforeAll(async () => {
  const platform = express.Router();
  platform.use(authenticatePlatform as any);
  platform.use(routes);
  const app = express();
  app.use(express.json());
  app.use('/api/digby/platform', platform);
  app.use((err: any, _req: any, res: any, _next: any) => {
    if (err?.name === 'ZodError') { res.status(400).json({ error: 'Validation error' }); return; }
    res.status(500).json({ error: 'unhandled' });
  });
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.on('listening', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/digby/platform`;
});
afterAll(async () => { await new Promise((r) => server.close(r)); });
beforeEach(() => {
  jest.clearAllMocks();
  for (const k of Object.keys(TOKENS)) delete TOKENS[k];
  TOKENS.dgt_read = { userId: 'u1', scopes: ['chats:read'] };
  TOKENS.dgt_rw = { userId: 'u1', scopes: ['chats:read', 'chats:write', 'account:read', 'account:write', 'folders:write'] };
  TOKENS.dgt_kid = { userId: 'kid', scopes: ['chats:read', 'chats:write'] };
  svc.getChatCapabilities.mockResolvedValue(CAPS);
  svc.setChatCapability.mockResolvedValue(CAPS);
  svc.listTemplates.mockResolvedValue({ mine: [], shared: [], gallery: [], team: [], limit: 50 });
  svc.startFromTemplate.mockResolvedValue({ chatId: CHAT, kind: 'template', template: { name: 'Writer', emoji: null, description: '', starters: [] } });
});

const call = async (method: string, path: string, token?: string, body?: unknown) => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
};
const change = (token: string, body: unknown) => call('POST', `/chats/${CHAT}/capabilities`, token, body);
const lastAudit = () => mockActivity.mock.calls.at(-1)?.[0]?.data;

describe('auth + scope', () => {
  it('401 with no token; reads need chats:read, writes chats:write', async () => {
    expect((await call('GET', `/chats/${CHAT}/capabilities`)).status).toBe(401);
    expect((await call('GET', `/chats/${CHAT}/capabilities`, 'dgt_read')).body).toEqual(CAPS);
    expect((await change('dgt_read', { kind: 'background.pause' })).body).toEqual({ error: 'insufficient_scope', required: ['chats:write'] });
    expect((await call('POST', `/chats/from-template/${TEMPLATE}`, 'dgt_read')).status).toBe(403);
    expect(svc.setChatCapability).not.toHaveBeenCalled();
    expect(svc.startFromTemplate).not.toHaveBeenCalled();
  });

  it('kids are refused on every route — by token AND by JWT', async () => {
    for (const [m, p] of [['GET', `/chats/${CHAT}/capabilities`], ['GET', '/templates'], ['POST', `/chats/from-template/${TEMPLATE}`]] as const) {
      expect((await call(m, p, 'dgt_kid')).status).toBe(403);
    }
    expect((await change('jwt-kid', { kind: 'background.pause' })).status).toBe(403);
    expect(svc.getChatCapabilities).not.toHaveBeenCalled();
  });
});

describe('changes', () => {
  it.each(['background.pause', 'reach.disconnect', 'inbox_watch.disable', 'team.unpublish', 'template.save', 'inbox_watch.enable', 'background.resume'])('%s with chats:write reaches the service, audited as agent_token', async (kind) => {
    const body = kind === 'reach.disconnect' ? { kind, provider: 'slack' } : { kind };
    const r = await change('dgt_rw', body);
    expect(r).toEqual({ status: 200, body: CAPS });
    expect(svc.setChatCapability).toHaveBeenCalledWith(expect.objectContaining({ id: 'u1', isChild: false }), CHAT, expect.objectContaining({ kind }));
    expect(lastAudit()).toMatchObject({ userId: 'u1', action: 'platform.chat_capability', metadata: { chatId: CHAT, kind, via: 'agent_token' } });
  });

  it('letting OTHER people in is the owner\'s own session only: every agent token gets 403 owner_session_required (audited), a JWT passes', async () => {
    const bodies: Record<string, unknown> = {
      'reach.connect': { kind: 'reach.connect', provider: 'slack', workspaceId: 'T0123', channelId: 'C0456' },
      'team.publish': { kind: 'team.publish', organizationId: TEAM },
      'template.share': { kind: 'template.share', email: 'ann@acme.ca' },
      'meeting.join': { kind: 'meeting.join', url: 'https://meet.google.com/abc-defg-hij' },
    };
    expect(Object.keys(bodies).sort()).toEqual([...CHAT_CAPABILITY_EXTERNAL_KINDS].sort());
    for (const [kind, body] of Object.entries(bodies)) {
      const r = await change('dgt_rw', body);
      expect({ kind, status: r.status, code: r.body?.code }).toEqual({ kind, status: 403, code: 'owner_session_required' });
      expect(r.body.error).not.toMatch(/\b(agent|assistant)s?\b(?! token)/i);
      expect(lastAudit()).toMatchObject({ action: 'platform.chat_capability_refused', metadata: { kind, reason: 'owner_session_required', via: 'agent_token' } });
    }
    expect(svc.setChatCapability).not.toHaveBeenCalled();
    const jwt = await change('jwt-owner', bodies['reach.connect']);
    expect(jwt.status).toBe(200);
    expect(lastAudit()).toMatchObject({ metadata: { kind: 'reach.connect', direction: 'external', provider: 'slack', via: 'jwt' } });
    const jwtMeeting = await change('jwt-owner', bodies['meeting.join']);
    expect(jwtMeeting.status).toBe(200);
    expect(svc.setChatCapability).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'u1', isChild: false }),
      CHAT,
      expect.objectContaining({ kind: 'meeting.join', url: 'https://meet.google.com/abc-defg-hij' }),
    );
    expect(lastAudit()).toMatchObject({ metadata: { kind: 'meeting.join', direction: 'external', via: 'jwt' } });
  });

  it('the ONE change schema: an unknown kind or a bad id is a 400 before any service call', async () => {
    expect((await change('dgt_rw', { kind: 'agent.create' })).status).toBe(400);
    expect((await change('dgt_rw', { kind: 'template.share', email: 'nope' })).status).toBe(400);
    expect((await call('GET', '/chats/not-a-uuid/capabilities', 'dgt_rw')).status).toBe(400);
    expect(svc.setChatCapability).not.toHaveBeenCalled();
  });

  it('the service\'s refusals pass through (a stranger\'s chat is a 404)', async () => {
    svc.getChatCapabilities.mockRejectedValueOnce(new AppError(404, 'Chat not found'));
    expect(await call('GET', `/chats/${CHAT}/capabilities`, 'dgt_rw')).toEqual({ status: 404, body: { error: 'Chat not found' } });
    svc.setChatCapability.mockRejectedValueOnce(new AppError(409, 'Ghost chats stay private: nobody else can reach them. Turn ghost mode off first.'));
    expect((await change('dgt_rw', { kind: 'inbox_watch.enable' })).status).toBe(409);
  });
});

describe('templates', () => {
  it('GET /templates (chats:read) and POST /chats/from-template/:id (chats:write → 201, audited)', async () => {
    expect((await call('GET', '/templates', 'dgt_read')).body).toEqual({ mine: [], shared: [], gallery: [], team: [], limit: 50 });
    const r = await call('POST', `/chats/from-template/${TEMPLATE}`, 'dgt_rw');
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ chatId: CHAT, kind: 'template' });
    expect(svc.startFromTemplate).toHaveBeenCalledWith(expect.objectContaining({ id: 'u1' }), TEMPLATE);
    expect(lastAudit()).toMatchObject({ action: 'platform.chat_from_template', metadata: { chatId: CHAT, kind: 'template', via: 'agent_token' } });
    svc.startFromTemplate.mockRejectedValueOnce(new AppError(404, 'Template not found'));
    expect((await call('POST', `/chats/from-template/${TEMPLATE}`, 'dgt_rw')).status).toBe(404);
  });
});

/**
 * AGT-7 — the MCP-server ROUTES carry the viewer (only an instance ADMIN may
 * add or change a LOCAL server) and the templates route answers the air-gap
 * view + the automation-bridge providers. Real router, zod schemas and
 * controller over HTTP; the service is mocked to capture what it is handed.
 */

const mockCreate = jest.fn(async (..._a: any[]) => ({ server: { id: 's1' }, probe: null }));
const mockTestDraft = jest.fn(async (..._a: any[]) => ({ ok: true }));
const mockUpdate = jest.fn(async (..._a: any[]) => ({ server: { id: 's1' }, probe: null }));
jest.mock('./user-mcp.service', () => ({
  __esModule: true,
  createServer: (...a: any[]) => mockCreate(...a),
  testDraft: (...a: any[]) => mockTestDraft(...a),
  updateServer: (...a: any[]) => mockUpdate(...a),
}));
jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../../../middleware/auth', () => ({
  rejectChild: (req: any, res: any, next: any) => (req.user?.isChild ? res.status(403).json({ error: 'child' }) : next()),
}));

import express from 'express';
import { Server } from 'http';
import { AddressInfo } from 'net';
import { ZodError } from 'zod';
import router from './user-mcp.routes';

let server: Server;
let base: string;
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => { req.user = { id: 'u1', userId: 'u1', email: 'u1@x.test', role: req.header('x-test-role') || 'USER' }; next(); });
  app.use('/mcp-servers', router);
  app.use((err: any, _req: any, res: any, _next: any) => res.status(err instanceof ZodError ? 400 : err?.statusCode ?? 500).json({ error: String(err?.message ?? err) }));
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp-servers`;
});
afterAll(async () => { await new Promise<void>((r) => server.close(() => r())); });
const ENV = { ...process.env };
beforeEach(() => { jest.clearAllMocks(); process.env = { ...ENV }; delete process.env.DIGBY_AIRGAP; delete process.env.USER_MCP_DISABLED; });

const post = (path: string, body: unknown, admin = false) => fetch(`${base}${path}`, {
  method: 'POST', headers: { 'content-type': 'application/json', ...(admin ? { 'x-test-role': 'ADMIN' } : {}) }, body: JSON.stringify(body),
});

describe('the viewer reaches the service', () => {
  it('create / test / update pass { admin } from the caller\'s role', async () => {
    await post('', { name: 'Docs', url: '', templateId: 'filesystem', placeholders: { folder: '/srv' } });
    expect(mockCreate.mock.calls[0][2]).toEqual({ admin: false });
    await post('', { name: 'Docs', url: '', templateId: 'filesystem', placeholders: { folder: '/srv' } }, true);
    expect(mockCreate.mock.calls[1][2]).toEqual({ admin: true });
    await post('/test', { transport: 'stdio', command: 'node' }, true);
    expect(mockTestDraft.mock.calls[0][2]).toEqual({ admin: true });
    await fetch(`${base}/11111111-1111-4111-8111-111111111111`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ env: { A: '1' } }) });
    expect(mockUpdate.mock.calls[0][3]).toEqual({ admin: false });
  });

  it('the bridge and env shapes are validated', async () => {
    expect((await post('', { name: 'x', url: '', bridge: { provider: 'n8n', baseUrl: 'https://n8n.example.com', path: 'digby' } })).status).toBe(201);
    expect(mockCreate.mock.calls[0][1].bridge).toEqual({ provider: 'n8n', baseUrl: 'https://n8n.example.com', path: 'digby' });
    expect((await post('', { name: 'x', url: '', bridge: { provider: 'make', baseUrl: 'https://x' } })).status).toBe(400);
    expect((await post('', { name: 'x', url: '', bridge: { provider: 'n8n', baseUrl: 'https://x', token: 'leak' } })).status).toBe(400);
  });
});

describe('GET /templates', () => {
  it('serves the templates + bridge providers; air-gap mode drops the ones that need egress', async () => {
    const all = await (await fetch(`${base}/templates`)).json() as any;
    expect(all.data.airgap).toBe(false);
    expect(all.data.bridges.map((b: any) => b.id)).toEqual(['n8n', 'node_red', 'activepieces']);
    process.env.DIGBY_AIRGAP = '1';
    const gapped = await (await fetch(`${base}/templates`)).json() as any;
    expect(gapped.data.airgap).toBe(true);
    expect(gapped.data.templates.length).toBeLessThan(all.data.templates.length);
    expect(gapped.data.templates.every((t: any) => t.airgap)).toBe(true);
  });
});

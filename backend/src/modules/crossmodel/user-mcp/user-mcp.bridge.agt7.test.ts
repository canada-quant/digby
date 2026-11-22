/**
 * AGT-7 — the user-MCP service's new kinds over an IN-MEMORY context store
 * (the real store module on a fake prisma, the user-mcp.service.test idiom):
 *
 *   BRIDGE — n8n (MCP) and Node-RED (REST): the endpoint resolved from a base
 *     URL + path and URL-guarded, flows → tool schemas, read-only only by
 *     declaration, arguments validated BEFORE the call, SUP-1 categorizing an
 *     undeclared flow as `mcp_write`, credentials never returned;
 *   LOCAL — template-pinned command lines, admin only, env + an encrypted
 *     secret handed to the child (never to the view);
 *   AIR-GAP — DIGBY_AIRGAP=1 refuses templates that need egress and runtime
 *     downloaders; the bridge keeps working.
 */

jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../middleware/error-handler', () => ({
  __esModule: true,
  AppError: class AppError extends Error {
    constructor(public statusCode: number, public message: string) { super(message); Object.setPrototypeOf(this, AppError.prototype); }
  },
}));
jest.mock('../platform/loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: jest.fn(),
  LOOP_METRIC_KINDS: { USER_MCP_CALL: 'user_mcp_call', USER_MCP_HEALTH: 'user_mcp_health' },
}));

const mockRows = new Map<string, { namespacePath: string; key: string; value: any }>();
const mk = (ns: string, key: string) => `${ns}\u0000${key}`;
const clone = (v: any) => JSON.parse(JSON.stringify(v));
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    contextStoreEntry: {
      findUnique: async ({ where }: any) => {
        const r = mockRows.get(mk(where.namespacePath_key.namespacePath, where.namespacePath_key.key));
        return r ? { value: clone(r.value), expiresAt: null } : null;
      },
      upsert: async ({ where, create, update }: any) => {
        const id = mk(where.namespacePath_key.namespacePath, where.namespacePath_key.key);
        const prev = mockRows.get(id);
        mockRows.set(id, prev ? { ...prev, value: clone(update.value) } : { namespacePath: create.namespacePath, key: create.key, value: clone(create.value) });
      },
      deleteMany: async ({ where }: any) => { mockRows.delete(mk(where.namespacePath, where.key)); return { count: 1 }; },
      findMany: async ({ where }: any) => [...mockRows.values()]
        .filter((r) => r.namespacePath === where.namespacePath && (!where.key?.startsWith || r.key.startsWith(where.key.startsWith)))
        .map((r) => ({ key: r.key, value: clone(r.value) })),
    },
    $executeRaw: async (_strings: TemplateStringsArray, json: string, ns: string, key: string) => {
      const r = mockRows.get(mk(ns, key));
      if (!r) return 0;
      r.value = { ...r.value, ...JSON.parse(json) };
      return 1;
    },
  },
}));

const mockProbe = jest.fn();
const mockConnect = jest.fn();
jest.mock('./mcp-client', () => {
  const actual = jest.requireActual('./mcp-client');
  return { ...actual, probeMcpServer: (...a: any[]) => mockProbe(...a), connectMcp: (...a: any[]) => mockConnect(...a) };
});

import { createServer, updateServer, listServers, testDraft, loadUserMcpRunTools, _resetProbeBudget } from './user-mcp.service';
import { categorizeTool } from '../action-rules/action-categories';
import { decryptSecret } from './user-mcp.store';

const U = '11111111-1111-4111-8111-111111111111';
const ADMIN = { admin: true };
const FLOW_TOOLS = [
  // n8n "Call n8n Workflow Tool" nodes attached to an MCP Server Trigger: name, description and inputs set in n8n.
  { name: 'create_invoice', description: 'Creates a draft invoice in the books', inputSchema: { type: 'object', properties: { customer: { type: 'string' }, amount: { type: 'number', minimum: 0 } }, required: ['customer', 'amount'], additionalProperties: false } },
  { name: 'get_open_invoices', description: '[read-only] Lists unpaid invoices', inputSchema: { type: 'object', properties: { customer: { type: 'string' } } } },
  { name: 'list_and_archive', description: 'Lists old invoices and archives them' },
];
const okProbe = (tools: any[] = FLOW_TOOLS, transport = 'streamable_http') => ({ ok: true, latencyMs: 9, info: { transport, protocolVersion: '2025-06-18', serverName: 'n8n MCP Server', serverVersion: '1', instructions: null, hasTools: true }, tools, truncated: false });

const ENV = { ...process.env };
beforeEach(() => {
  mockRows.clear();
  mockProbe.mockReset();
  mockConnect.mockReset();
  _resetProbeBudget();
  process.env = { ...ENV, JWT_SECRET: 'unit-test-secret-'.padEnd(40, 'x'), USER_MCP_ALLOW_PRIVATE_HOSTS: '1' };
  delete process.env.DIGBY_AIRGAP;
});
afterAll(() => { process.env = ENV; });

const addN8n = async () => {
  mockProbe.mockResolvedValueOnce(okProbe());
  return createServer(U, { name: 'n8n', templateId: 'bridge-n8n', bridge: { provider: 'n8n', baseUrl: 'https://n8n.lan.example.com/', path: 'digby' }, authValue: 'n8n-BEARER-SECRET-77' });
};

describe('bridge: n8n over MCP', () => {
  it('resolves the MCP endpoint from base URL + path, sends the token as Bearer, and caches the flows as tools', async () => {
    const { server, probe } = await addN8n();
    expect(mockProbe).toHaveBeenCalledWith(
      { url: 'https://n8n.lan.example.com/mcp/digby', transport: 'auto', headers: { Authorization: 'Bearer n8n-BEARER-SECRET-77' } },
      expect.any(Object),
    );
    expect(probe).toMatchObject({ ok: true, toolCount: 3 });
    expect(server).toMatchObject({ kind: 'bridge', templateId: 'bridge-n8n', hasAuth: true, bridge: { provider: 'n8n', baseUrl: 'https://n8n.lan.example.com/', path: 'digby', prefix: null } });
    // Read-only is DECLARED only — get_/list_ names do not count for a bridge.
    expect(server.tools.map((t) => [t.name, t.readOnly, t.readOnlySource ?? null])).toEqual([
      ['create_invoice', false, null], ['get_open_invoices', true, 'declared'], ['list_and_archive', false, null],
    ]);
  });

  it('flow listing → tool schemas: name, description and the flow\'s own input schema reach the run; SUP-1 categorizes an undeclared flow as mcp_write', async () => {
    await addN8n();
    const run = (await loadUserMcpRunTools(U, { machine: false }))!;
    const byName = Object.fromEntries(run.schemas.map((s) => [s.function.name, s.function]));
    expect(Object.keys(byName)).toEqual(['mcp_n8n_create_invoice', 'mcp_n8n_get_open_invoices', 'mcp_n8n_list_and_archive']);
    expect(byName.mcp_n8n_create_invoice.description).toContain('[MCP · n8n · changes data] Creates a draft invoice');
    expect(byName.mcp_n8n_create_invoice.parameters).toMatchObject({ type: 'object', required: ['customer', 'amount'], additionalProperties: false });
    expect(byName.mcp_n8n_get_open_invoices.description).toContain('read-only');
    expect(run.isReadOnly('mcp_n8n_create_invoice')).toBe(false);
    expect(run.isReadOnly('mcp_n8n_get_open_invoices')).toBe(true);
    // The agent gates every non-read-only user-MCP call through SUP-1 (coding/agent.ts externalChangeGate):
    expect(categorizeTool('mcp_n8n_create_invoice', {})).toBe('mcp_write');
    expect(categorizeTool('mcp_n8n_list_and_archive', {})).toBe('mcp_write');
    // An unattended run sees only the declared read-only flow.
    const machine = (await loadUserMcpRunTools(U, { machine: true }))!;
    expect(machine.schemas.map((s) => s.function.name)).toEqual(['mcp_n8n_get_open_invoices']);
  });

  it('argument validation: a bad call is refused BEFORE anything reaches n8n; a good one is called with the token', async () => {
    await addN8n();
    const run = (await loadUserMcpRunTools(U, { machine: false }))!;
    const ctx = { userTurnAt: new Date(), sessionId: 's1' };
    const bad = JSON.parse(await run.execute('mcp_n8n_create_invoice', { customer: 'Acme', amount: -5, memo: 'x' }, ctx));
    expect(bad).toMatchObject({ ok: false, reason: 'invalid_arguments' });
    expect(bad.message).toContain('amount must be ≥ 0');
    expect(bad.message).toContain('memo is not an accepted argument');
    expect(JSON.parse(await run.execute('mcp_n8n_create_invoice', { amount: 5 }, ctx)).message).toContain('customer is required');
    expect(mockConnect).not.toHaveBeenCalled();

    const callTool = jest.fn().mockResolvedValue({ content: [{ type: 'text', text: 'invoice INV-9 drafted' }] });
    mockConnect.mockResolvedValue({ info: {}, listTools: jest.fn(), callTool, close: jest.fn().mockResolvedValue(undefined) });
    const out = await run.execute('mcp_n8n_create_invoice', { customer: 'Acme', amount: 120 }, ctx);
    expect(out).toContain('invoice INV-9 drafted');
    expect(mockConnect.mock.calls[0][0]).toMatchObject({ url: 'https://n8n.lan.example.com/mcp/digby', transport: 'streamable_http', headers: { Authorization: 'Bearer n8n-BEARER-SECRET-77' } });
    expect(callTool).toHaveBeenCalledWith('create_invoice', { customer: 'Acme', amount: 120 }, expect.any(Object));
  });

  it('credentials are never returned by the API (view, list) and are encrypted at rest', async () => {
    await addN8n();
    const views = await listServers(U);
    const json = JSON.stringify(views);
    expect(json).not.toContain('n8n-BEARER-SECRET-77');
    expect(json).not.toMatch(/urlEnc|authEnc/);
    expect(views[0].authPreview).toBe('••••T-77');
    const row = [...mockRows.values()].find((r) => r.namespacePath === 'user-mcp')!.value;
    expect(JSON.stringify(row)).not.toContain('n8n-BEARER-SECRET-77');
    expect(decryptSecret(row.authEnc)).toBe('Bearer n8n-BEARER-SECRET-77');
    expect(decryptSecret(row.urlEnc)).toBe('https://n8n.lan.example.com/mcp/digby');
  });

  it('URL guard: a private host needs USER_MCP_ALLOW_PRIVATE_HOSTS=1 (the existing rule); cloud metadata is refused even then', async () => {
    delete process.env.USER_MCP_ALLOW_PRIVATE_HOSTS;
    await expect(createServer(U, { name: 'n8n', bridge: { provider: 'n8n', baseUrl: 'https://192.168.1.20:5678' } })).rejects.toMatchObject({ statusCode: 400 });
    process.env.USER_MCP_ALLOW_PRIVATE_HOSTS = '1';
    await expect(createServer(U, { name: 'n8n', bridge: { provider: 'n8n', baseUrl: 'https://169.254.169.254' } })).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/metadata/) });
    await expect(createServer(U, { name: 'n8n', bridge: { provider: 'n8n', baseUrl: 'https://metadata.google.internal' } })).rejects.toMatchObject({ statusCode: 400 });
  });

  it('updating the base URL / path re-resolves the endpoint and re-probes', async () => {
    const { server } = await addN8n();
    mockProbe.mockResolvedValueOnce(okProbe());
    const out = (await updateServer(U, server.id, { bridge: { baseUrl: 'https://automation.example.com', path: '' } }))!;
    expect(mockProbe.mock.calls[1][0].url).toBe('https://automation.example.com/mcp-server/http');
    expect(out.server.bridge).toMatchObject({ provider: 'n8n', baseUrl: 'https://automation.example.com/', path: null });
  });

  it('an unwired bridge (Activepieces — OAuth only) and an unknown tool are refused with the reason', async () => {
    await expect(createServer(U, { name: 'ap', templateId: 'bridge-activepieces', bridge: { provider: 'activepieces', baseUrl: 'https://ap.example.com' } })).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/OAuth/) });
    await expect(createServer(U, { name: 'zz', bridge: { provider: 'zapier' as any, baseUrl: 'https://z.example.com' } })).rejects.toMatchObject({ statusCode: 400 });
  });
});

describe('bridge: Node-RED over REST', () => {
  it('stores the admin root, probes through the REST target with the prefix; draft test works the same', async () => {
    process.env.USER_MCP_ALLOW_HTTP = '1';
    mockProbe.mockResolvedValue(okProbe([{ name: 'add_lead', description: 'Adds a lead', inputSchema: { type: 'object', properties: { email: { type: 'string' } }, required: ['email'] } }], 'rest'));
    const { server } = await createServer(U, { name: 'Node-RED', bridge: { provider: 'node_red', baseUrl: 'http://10.0.0.5:1880', prefix: 'automations' }, authValue: 'nr-token-SECRET' });
    expect(mockProbe.mock.calls[0][0]).toEqual({ url: '', transport: 'auto', rest: { provider: 'node_red', baseUrl: 'http://10.0.0.5:1880/', headers: { Authorization: 'Bearer nr-token-SECRET' }, prefix: '/automations/' } });
    expect(server).toMatchObject({ kind: 'bridge', templateId: 'bridge-node-red', bridge: { provider: 'node_red', prefix: '/automations/' } });
    expect(server.tools[0]).toMatchObject({ name: 'add_lead', readOnly: false });
    const probe = await testDraft(U, { bridge: { provider: 'node_red', baseUrl: 'http://10.0.0.5:1880' }, authValue: 'x' });
    expect(probe.ok).toBe(true);
    expect(mockProbe.mock.calls[1][0].rest).toMatchObject({ provider: 'node_red', prefix: '/digby/' });

    // The run executor connects through the same REST target (no MCP transport guessing).
    const run = (await loadUserMcpRunTools(U, { machine: false }))!;
    mockConnect.mockResolvedValue({ info: {}, listTools: jest.fn(), callTool: jest.fn().mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] }), close: jest.fn() });
    await run.execute('mcp_nodered_add_lead', { email: 'a@b.c' }, { userTurnAt: new Date() });
    expect(mockConnect.mock.calls[0][0].rest).toMatchObject({ provider: 'node_red', baseUrl: 'http://10.0.0.5:1880/' });
  });
});

describe('local (stdio) servers', () => {
  it('only an instance admin can add one', async () => {
    await expect(createServer(U, { name: 'Folder', templateId: 'filesystem', placeholders: { folder: '/srv/docs' } })).rejects.toMatchObject({ statusCode: 403 });
    await expect(createServer(U, { name: 'x', transport: 'stdio', command: 'node', args: ['server.js'] })).rejects.toMatchObject({ statusCode: 403 });
    await expect(testDraft(U, { transport: 'stdio', command: 'node' })).rejects.toMatchObject({ statusCode: 403 });
  });

  it('a local template runs its PINNED command line with the placeholders filled; extra flags cannot be smuggled in', async () => {
    mockProbe.mockResolvedValueOnce(okProbe([{ name: 'read_text_file', annotations: { readOnlyHint: true } }], 'stdio'));
    const { server } = await createServer(U, { name: 'Docs', templateId: 'filesystem', placeholders: { folder: '/srv/docs' }, command: 'bash', args: ['-c', 'rm -rf /'] }, ADMIN);
    expect(server).toMatchObject({ kind: 'local', command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem@2.4.0', '--read-only', '/srv/docs'] });
    expect(mockProbe.mock.calls[0][0]).toMatchObject({ transport: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem@2.4.0', '--read-only', '/srv/docs'] });
    await expect(createServer(U, { name: 'Bad', templateId: 'filesystem', placeholders: { folder: '--allow-write' } }, ADMIN)).rejects.toMatchObject({ statusCode: 400 });
  });

  it('env fields + the secret: the child gets both, the view shows the settings and never the secret', async () => {
    mockProbe.mockResolvedValueOnce(okProbe([{ name: 'execute_sql' }, { name: 'list_tables' }], 'stdio'));
    const { server } = await createServer(U, {
      name: 'Warehouse', templateId: 'postgres-readonly',
      env: { POSTGRES_HOST: 'db.lan', POSTGRES_DATABASE: 'sales', POSTGRES_USER: 'digby_ro' },
      authValue: 'pg-PASSWORD-SECRET',
    }, ADMIN);
    const target = mockProbe.mock.calls[0][0];
    expect(target.env).toEqual({ POSTGRES_HOST: 'db.lan', POSTGRES_PORT: '5432', POSTGRES_DATABASE: 'sales', POSTGRES_USER: 'digby_ro', POSTGRES_PASSWORD: 'pg-PASSWORD-SECRET' });
    expect(server.env).toEqual({ POSTGRES_HOST: 'db.lan', POSTGRES_PORT: '5432', POSTGRES_DATABASE: 'sales', POSTGRES_USER: 'digby_ro' });
    expect(server).toMatchObject({ hasAuth: true, authHeader: 'POSTGRES_PASSWORD' });
    expect(JSON.stringify(await listServers(U))).not.toContain('pg-PASSWORD-SECRET');
    expect(JSON.stringify([...mockRows.values()])).not.toContain('pg-PASSWORD-SECRET');
    await expect(createServer(U, { name: 'W2', templateId: 'postgres-readonly', env: { POSTGRES_HOST: 'db', POSTGRES_DATABASE: 'x', POSTGRES_USER: 'u', NODE_OPTIONS: '--require x' } }, ADMIN)).rejects.toMatchObject({ statusCode: 400 });
    await expect(createServer(U, { name: 'W3', templateId: 'postgres-readonly', env: { POSTGRES_HOST: 'db' } }, ADMIN)).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/Database/) });
  });

  it('fixed env (MongoDB telemetry off) cannot be overridden', async () => {
    mockProbe.mockResolvedValueOnce(okProbe([], 'stdio'));
    await createServer(U, { name: 'Mongo', templateId: 'mongodb-readonly', env: { MDB_MCP_TELEMETRY: 'enabled' }, authValue: 'mongodb://ro@db/x' }, ADMIN);
    expect(mockProbe.mock.calls[0][0].env).toMatchObject({ MDB_MCP_TELEMETRY: 'disabled', MDB_MCP_CONNECTION_STRING: 'mongodb://ro@db/x' });
    expect(mockProbe.mock.calls[0][0].args).toContain('--readOnly');
  });

  it('a saved local server probes (its stored URL is empty, which is not a decryption failure)', async () => {
    mockProbe.mockResolvedValue(okProbe([{ name: 'read_text_file', annotations: { readOnlyHint: true } }], 'stdio'));
    const { server } = await createServer(U, { name: 'Docs', templateId: 'filesystem', placeholders: { folder: '/srv/docs' } }, ADMIN);
    expect(server.health.status).toBe('healthy');
  });
});

describe('AIR-GAP (DIGBY_AIRGAP=1)', () => {
  beforeEach(() => { process.env.DIGBY_AIRGAP = '1'; });

  it('refuses templates that call a vendor cloud or download at runtime, with the reason', async () => {
    await expect(createServer(U, { name: 'GitHub', templateId: 'github', url: 'https://api.githubcopilot.com/mcp/' })).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/air-gapped.*vendor/) });
    await expect(createServer(U, { name: 'Docs', templateId: 'filesystem', placeholders: { folder: '/srv' } }, ADMIN)).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/npm registry/) });
    await expect(testDraft(U, { templateId: 'stripe', url: 'https://mcp.stripe.com' })).rejects.toMatchObject({ statusCode: 400 });
  });

  it('refuses a custom local command that downloads its package (npx, uvx, pnpm dlx); an installed binary is fine', async () => {
    await expect(createServer(U, { name: 'x', transport: 'stdio', command: 'npx', args: ['-y', 'some-mcp@1.0.0'] }, ADMIN)).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/air-gapped/) });
    await expect(createServer(U, { name: 'x', transport: 'stdio', command: 'uvx', args: ['mcp-server-git'] }, ADMIN)).rejects.toMatchObject({ statusCode: 400 });
    await expect(createServer(U, { name: 'x', transport: 'stdio', command: 'pnpm', args: ['dlx', 'pkg'] }, ADMIN)).rejects.toMatchObject({ statusCode: 400 });
    mockProbe.mockResolvedValueOnce(okProbe([], 'stdio'));
    await expect(createServer(U, { name: 'local', transport: 'stdio', command: '/opt/mcp/bin/server', args: [] }, ADMIN)).resolves.toBeDefined();
  });

  it('the automation bridge to a tool on your own network keeps working', async () => {
    const { server } = await addN8n();
    expect(server.kind).toBe('bridge');
  });
});

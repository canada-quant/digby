/**
 * The user-MCP service's AUTOMATION BRIDGE (ported from the public repo
 * 2c1308d / #129, AGT-7) over an IN-MEMORY context store (the real store
 * module on a fake prisma, the user-mcp.service.test idiom):
 *
 *   n8n (MCP) and Node-RED (REST): the endpoint resolved from a base URL +
 *   path and URL-guarded, flows → tool schemas, read-only only by
 *   declaration, arguments validated BEFORE the call, an undeclared flow is a
 *   write (withheld from unattended runs), credentials never returned.
 *
 * Production keeps user MCP servers REMOTE ONLY: there is no stdio / local
 * path — the last case pins that a command-shaped input is never spawned.
 */

jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../middleware/error-handler', () => ({
  __esModule: true,
  AppError: class AppError extends Error {
    constructor(public statusCode: number, public message: string) { super(message); Object.setPrototypeOf(this, AppError.prototype); }
  },
}));
jest.mock('../../digby/platform/loop-metrics.service', () => ({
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
import { decryptSecret } from './user-mcp.store';

const U = '11111111-1111-4111-8111-111111111111';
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
  process.env = { ...ENV, JWT_SECRET: 'unit-test-secret-'.padEnd(40, 'x') };
  delete process.env.USER_MCP_ALLOW_PRIVATE_HOSTS;
  delete process.env.USER_MCP_ALLOW_HTTP;
});
afterAll(() => { process.env = ENV; });

const addN8n = async () => {
  mockProbe.mockResolvedValueOnce(okProbe());
  return createServer(U, { name: 'n8n', templateId: 'bridge-n8n', bridge: { provider: 'n8n', baseUrl: 'https://n8n.example.com/', path: 'digby' }, authValue: 'n8n-BEARER-SECRET-77' });
};

describe('bridge: n8n over MCP', () => {
  it('resolves the MCP endpoint from base URL + path, sends the token as Bearer, and caches the flows as tools', async () => {
    const { server, probe } = await addN8n();
    expect(mockProbe).toHaveBeenCalledWith(
      { url: 'https://n8n.example.com/mcp/digby', transport: 'auto', headers: { Authorization: 'Bearer n8n-BEARER-SECRET-77' } },
      expect.any(Object),
    );
    expect(probe).toMatchObject({ ok: true, toolCount: 3 });
    expect(server).toMatchObject({ kind: 'bridge', templateId: 'bridge-n8n', hasAuth: true, bridge: { provider: 'n8n', baseUrl: 'https://n8n.example.com/', path: 'digby', prefix: null } });
    // Read-only is DECLARED only — get_/list_ names do not count for a bridge.
    expect(server.tools.map((t) => [t.name, t.readOnly, t.readOnlySource ?? null])).toEqual([
      ['create_invoice', false, null], ['get_open_invoices', true, 'declared'], ['list_and_archive', false, null],
    ]);
  });

  it('flow listing → tool schemas: name, description and the flow\'s own input schema reach the run; an undeclared flow is a write, withheld from unattended runs', async () => {
    await addN8n();
    const run = (await loadUserMcpRunTools(U, { machine: false }))!;
    const byName = Object.fromEntries(run.schemas.map((s) => [s.function.name, s.function]));
    expect(Object.keys(byName)).toEqual(['mcp_n8n_create_invoice', 'mcp_n8n_get_open_invoices', 'mcp_n8n_list_and_archive']);
    expect(byName.mcp_n8n_create_invoice.description).toContain('[MCP · n8n · changes data] Creates a draft invoice');
    expect(byName.mcp_n8n_create_invoice.parameters).toMatchObject({ type: 'object', required: ['customer', 'amount'], additionalProperties: false });
    expect(byName.mcp_n8n_get_open_invoices.description).toContain('read-only');
    expect(run.isReadOnly('mcp_n8n_create_invoice')).toBe(false);
    expect(run.isReadOnly('mcp_n8n_get_open_invoices')).toBe(true);
    expect(run.isReadOnly('mcp_n8n_list_and_archive')).toBe(false);
    // An unattended run sees only the declared read-only flow (the existing machine-run rule).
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
    expect(mockConnect.mock.calls[0][0]).toMatchObject({ url: 'https://n8n.example.com/mcp/digby', transport: 'streamable_http', headers: { Authorization: 'Bearer n8n-BEARER-SECRET-77' } });
    expect(callTool).toHaveBeenCalledWith('create_invoice', { customer: 'Acme', amount: 120 }, expect.any(Object));
  });

  it('an unattended run cannot call an undeclared flow even by name', async () => {
    await addN8n();
    const run = (await loadUserMcpRunTools(U, { machine: false }))!;
    const out = JSON.parse(await run.execute('mcp_n8n_list_and_archive', {}, { machineTriggered: true }));
    expect(out).toMatchObject({ ok: false, reason: 'machine_run' });
    expect(mockConnect).not.toHaveBeenCalled();
  });

  it('credentials are never returned by the API (view, list) and are encrypted at rest', async () => {
    await addN8n();
    const views = await listServers(U);
    const json = JSON.stringify(views);
    expect(json).not.toContain('n8n-BEARER-SECRET-77');
    expect(json).not.toMatch(/urlEnc|authEnc|baseEnc/);
    expect(views[0].authPreview).toBe('••••T-77');
    const row = [...mockRows.values()].find((r) => r.namespacePath === 'user-mcp')!.value;
    expect(JSON.stringify(row)).not.toContain('n8n-BEARER-SECRET-77');
    expect(decryptSecret(row.authEnc)).toBe('Bearer n8n-BEARER-SECRET-77');
    expect(decryptSecret(row.urlEnc)).toBe('https://n8n.example.com/mcp/digby');
  });

  it('URL guard (the existing SSRF fence): a private host or plain http is refused in production; cloud metadata is refused even when private hosts are allowed', async () => {
    await expect(createServer(U, { name: 'n8n', bridge: { provider: 'n8n', baseUrl: 'https://192.168.1.20:5678' } })).rejects.toMatchObject({ statusCode: 400 });
    await expect(createServer(U, { name: 'n8n', bridge: { provider: 'n8n', baseUrl: 'https://n8n.lan' } })).rejects.toMatchObject({ statusCode: 400 });
    await expect(createServer(U, { name: 'n8n', bridge: { provider: 'n8n', baseUrl: 'http://n8n.example.com' } })).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/https/) });
    await expect(testDraft(U, { bridge: { provider: 'node_red', baseUrl: 'https://10.0.0.5:1880' } })).rejects.toMatchObject({ statusCode: 400 });
    process.env.USER_MCP_ALLOW_PRIVATE_HOSTS = '1';
    await expect(createServer(U, { name: 'n8n', bridge: { provider: 'n8n', baseUrl: 'https://169.254.169.254' } })).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/metadata/) });
    await expect(createServer(U, { name: 'n8n', bridge: { provider: 'n8n', baseUrl: 'https://metadata.google.internal' } })).rejects.toMatchObject({ statusCode: 400 });
    expect(mockProbe).not.toHaveBeenCalled();
  });

  it('updating the base URL / path re-resolves the endpoint and re-probes', async () => {
    const { server } = await addN8n();
    mockProbe.mockResolvedValueOnce(okProbe());
    const out = (await updateServer(U, server.id, { bridge: { baseUrl: 'https://automation.example.com', path: '' } }))!;
    expect(mockProbe.mock.calls[1][0].url).toBe('https://automation.example.com/mcp-server/http');
    expect(out.server.bridge).toMatchObject({ provider: 'n8n', baseUrl: 'https://automation.example.com/', path: null });
    // A path-only edit keeps the stored base URL.
    mockProbe.mockResolvedValueOnce(okProbe());
    await updateServer(U, server.id, { bridge: { path: 'flows' } });
    expect(mockProbe.mock.calls[2][0].url).toBe('https://automation.example.com/mcp/flows');
  });

  it('Activepieces OAuth bridge is accepted without an immediate unauthenticated probe; unknown tools are refused', async () => {
    const out = await createServer(U, { name: 'Activepieces', templateId: 'bridge-activepieces', bridge: { provider: 'activepieces', baseUrl: 'https://ap.example.com' } });
    expect(out.server).toMatchObject({ kind: 'bridge', templateId: 'bridge-activepieces', url: 'https://ap.example.com/mcp', bridge: { provider: 'activepieces', baseUrl: 'https://ap.example.com/' } });
    expect(out.probe).toBeNull();
    expect(mockProbe).not.toHaveBeenCalled();
    await expect(createServer(U, { name: 'zz', bridge: { provider: 'zapier' as any, baseUrl: 'https://z.example.com' } })).rejects.toMatchObject({ statusCode: 400 });
  });
});

describe('bridge: Node-RED over REST', () => {
  it('stores the admin root, probes through the REST target with the prefix; draft test works the same; the run connects through the same REST target', async () => {
    mockProbe.mockResolvedValue(okProbe([{ name: 'add_lead', description: 'Adds a lead', inputSchema: { type: 'object', properties: { email: { type: 'string' } }, required: ['email'] } }], 'rest'));
    const { server } = await createServer(U, { name: 'Node-RED', bridge: { provider: 'node_red', baseUrl: 'https://nodered.example.com:1880', prefix: 'automations' }, authValue: 'nr-token-SECRET' });
    expect(mockProbe.mock.calls[0][0]).toEqual({ url: '', transport: 'auto', rest: { provider: 'node_red', baseUrl: 'https://nodered.example.com:1880/', headers: { Authorization: 'Bearer nr-token-SECRET' }, prefix: '/automations/' } });
    expect(server).toMatchObject({ kind: 'bridge', templateId: 'bridge-node-red', bridge: { provider: 'node_red', prefix: '/automations/' } });
    expect(server.tools[0]).toMatchObject({ name: 'add_lead', readOnly: false });
    const probe = await testDraft(U, { bridge: { provider: 'node_red', baseUrl: 'https://nodered.example.com:1880' }, authValue: 'x' });
    expect(probe.ok).toBe(true);
    expect(mockProbe.mock.calls[1][0].rest).toMatchObject({ provider: 'node_red', prefix: '/digby/' });

    const run = (await loadUserMcpRunTools(U, { machine: false }))!;
    mockConnect.mockResolvedValue({ info: {}, listTools: jest.fn(), callTool: jest.fn().mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] }), close: jest.fn() });
    await run.execute('mcp_nodered_add_lead', { email: 'a@b.c' }, { userTurnAt: new Date() });
    expect(mockConnect.mock.calls[0][0].rest).toMatchObject({ provider: 'node_red', baseUrl: 'https://nodered.example.com:1880/' });
  });
});

describe('local stdio gate — non-admins cannot spawn a local process', () => {
  it('a plain remote server is unchanged (kind remote, no bridge) and a command-shaped body is refused for non-admins', async () => {
    mockProbe.mockResolvedValueOnce(okProbe([{ name: 'list_issues', annotations: { readOnlyHint: true } }]));
    const { server } = await createServer(U, { name: 'Linear', url: 'https://mcp.linear.app/mcp', templateId: 'linear', command: 'npx', args: ['-y', 'x'] } as any);
    expect(server).toMatchObject({ kind: 'remote', bridge: null });
    expect(mockProbe.mock.calls[0][0]).toEqual({ url: 'https://mcp.linear.app/mcp', transport: 'auto', headers: {} });
    // Non-admin stdio request ⇒ refused with 403 (AGT-7 admin gate).
    await expect(createServer(U, { name: 'x', url: '', command: 'node', args: ['server.js'] } as any)).rejects.toMatchObject({ statusCode: 403 });
    await expect(testDraft(U, { command: 'node' } as any)).rejects.toMatchObject({ statusCode: 403 });
  });
});

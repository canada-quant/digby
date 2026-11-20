/**
 * AGT-7 — the self-hosted automation bridge (automation-bridge.ts): endpoint
 * resolution per tool, read-only BY DECLARATION only, Node-RED flows → tool
 * schemas, and the REST adapter end to end against a REAL local HTTP server
 * that answers like the Node-RED admin API (the URL guard's private / http
 * refusals lifted for the loopback fixture through the documented switches; a
 * separate case pins the guard ON and the metadata block ALWAYS on).
 */

import http from 'http';
import { AddressInfo } from 'net';
import {
  AUTOMATION_PROVIDERS, automationProvider, bridgeCachedTool, connectRestBridge, nodeRedFlowsToTools, normalizeNodeRedPrefix,
  resolveBridgeEndpoint, schemaFromInfo,
} from './automation-bridge';
import { connectMcp, McpClientError } from './mcp-client';

describe('providers', () => {
  it('n8n (MCP) and Node-RED (REST) are wired; Activepieces is designed and says why it is not yet', () => {
    expect(automationProvider('n8n')).toMatchObject({ strategy: 'mcp', supported: true });
    expect(automationProvider('node_red')).toMatchObject({ strategy: 'rest', supported: true });
    expect(automationProvider('activepieces')).toMatchObject({ supported: false });
    expect(automationProvider('activepieces')!.unsupportedReason).toMatch(/OAuth/);
    expect(automationProvider('zapier')).toBeNull();
    for (const p of AUTOMATION_PROVIDERS) {
      expect(p.docsUrl).toMatch(/^https:\/\//);
      expect(p.readOnlyConvention).toMatch(/read-only/i);
    }
  });
});

describe('resolveBridgeEndpoint', () => {
  it('n8n: base + MCP path → /mcp/<path>; empty path → the instance-level /mcp-server/http; a pasted full MCP URL is kept', () => {
    expect(resolveBridgeEndpoint('n8n', 'https://n8n.example.com/', 'digby')).toBe('https://n8n.example.com/mcp/digby');
    expect(resolveBridgeEndpoint('n8n', 'https://n8n.example.com', '/digby/')).toBe('https://n8n.example.com/mcp/digby');
    expect(resolveBridgeEndpoint('n8n', 'https://n8n.example.com', '')).toBe('https://n8n.example.com/mcp-server/http');
    expect(resolveBridgeEndpoint('n8n', 'https://n8n.example.com', 'mcp-test/abc')).toBe('https://n8n.example.com/mcp-test/abc');
    expect(resolveBridgeEndpoint('n8n', 'https://n8n.example.com/mcp/3f2a-uuid', null)).toBe('https://n8n.example.com/mcp/3f2a-uuid');
    expect(resolveBridgeEndpoint('n8n', 'https://n8n.example.com/mcp-server/http', null)).toBe('https://n8n.example.com/mcp-server/http');
    expect(() => resolveBridgeEndpoint('n8n', '', 'x')).toThrow(/address/);
    expect(() => resolveBridgeEndpoint('n8n', 'not a url', 'x')).toThrow(/valid URL/);
    expect(() => resolveBridgeEndpoint('n8n', 'https://n8n.example.com', 'a b"c')).toThrow(/path/);
  });

  it('Node-RED: the admin root itself; the prefix is normalized', () => {
    expect(resolveBridgeEndpoint('node_red', 'http://10.0.0.5:1880/', null)).toBe('http://10.0.0.5:1880');
    expect(normalizeNodeRedPrefix(null)).toBe('/digby/');
    expect(normalizeNodeRedPrefix('automations')).toBe('/automations/');
    expect(() => normalizeNodeRedPrefix('/a b/')).toThrow(/prefix/);
  });
});

describe('read-only is DECLARED, never guessed (SUP-1: everything else is mcp_write)', () => {
  it('a read-verb NAME does not make a bridged flow read-only (it would for a plain MCP tool)', () => {
    const t = bridgeCachedTool({ name: 'get_report', description: 'Builds and emails the report' });
    expect(t.readOnly).toBe(false);
    expect(t.readOnlySource).toBeUndefined();
  });
  it('the MCP readOnlyHint annotation or the [read-only] tag declares it; destructive never counts as read-only', () => {
    expect(bridgeCachedTool({ name: 'x', annotations: { readOnlyHint: true } })).toMatchObject({ readOnly: true, readOnlySource: 'annotation' });
    expect(bridgeCachedTool({ name: 'lookup_customer', description: '[read-only] Finds a customer by email' })).toMatchObject({ readOnly: true, readOnlySource: 'declared' });
    expect(bridgeCachedTool({ name: 'y', description: '[Read Only] stats' }).readOnly).toBe(true);
    expect(bridgeCachedTool({ name: 'z', description: '[read-only] wipe', annotations: { destructiveHint: true } }).readOnly).toBe(false);
  });
});

const FLOWS = {
  rev: 'abc',
  flows: [
    { id: 't1', type: 'tab', label: 'CRM', disabled: false },
    { id: 't2', type: 'tab', label: 'Old', disabled: true },
    { id: 'n1', type: 'http in', z: 't1', name: 'Add lead', url: '/digby/add-lead', method: 'post',
      info: 'Adds a lead to the CRM.\n\n```json\n{"type":"object","properties":{"email":{"type":"string"},"name":{"type":"string"}},"required":["email"],"additionalProperties":false}\n```' },
    { id: 'n2', type: 'http in', z: 't1', name: 'Lead stats', url: '/digby/stats', method: 'get', info: '[read-only] Counts leads per stage.' },
    { id: 'n3', type: 'http in', z: 't1', name: 'Internal webhook', url: '/hooks/stripe', method: 'post' },
    { id: 'n4', type: 'http in', z: 't2', name: 'Disabled tab', url: '/digby/old', method: 'post' },
    { id: 'n5', type: 'http in', z: 't1', name: 'Disabled node', url: '/digby/off', method: 'post', d: true },
    { id: 'n6', type: 'http in', z: 't1', name: 'By id', url: '/digby/lead/:id', method: 'get' },
    { id: 'n7', type: 'http response', z: 't1' },
  ],
};

describe('nodeRedFlowsToTools', () => {
  it('only enabled HTTP In nodes under the prefix become tools — name, description and schema from the node', () => {
    const routes = nodeRedFlowsToTools(FLOWS, { prefix: '/digby/' });
    expect(routes.map((r) => r.tool.name)).toEqual(['add_lead', 'lead_stats']);
    const add = routes[0];
    expect(add.method).toBe('post');
    expect(add.url).toBe('/digby/add-lead');
    expect(add.tool.description).toBe('Adds a lead to the CRM.');
    expect(add.tool.inputSchema).toMatchObject({ type: 'object', required: ['email'], additionalProperties: false });
    expect(routes[1].tool.inputSchema).toEqual({ type: 'object', properties: {}, additionalProperties: true });
    expect(bridgeCachedTool(routes[1].tool).readOnly).toBe(true);
    expect(bridgeCachedTool(add.tool).readOnly).toBe(false);
  });
  it('accepts the v1 flat array too; a malformed doc yields no tools', () => {
    expect(nodeRedFlowsToTools(FLOWS.flows, { prefix: '/digby/' })).toHaveLength(2);
    expect(nodeRedFlowsToTools({ nope: true }, { prefix: '/digby/' })).toEqual([]);
    expect(nodeRedFlowsToTools(null, { prefix: '/digby/' })).toEqual([]);
  });
  it('schemaFromInfo reads a fenced JSON object schema, ignores anything else', () => {
    expect(schemaFromInfo('x\n```json\n{"properties":{"a":{"type":"number"}}}\n```')).toEqual({ type: 'object', properties: { a: { type: 'number' } } });
    expect(schemaFromInfo('```json\n[1,2]\n```')).toBeNull();
    expect(schemaFromInfo('no block')).toBeNull();
  });
});

// ── The REST adapter against a fake Node-RED on 127.0.0.1 ───────────────────

interface Req { method: string; path: string; headers: http.IncomingHttpHeaders; body: any }

async function fakeNodeRed(opts: { token?: string; httpNodeRoot?: string } = {}) {
  const requests: Req[] = [];
  const sockets = new Set<import('net').Socket>();
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let body: any = null;
      try { body = raw ? JSON.parse(raw) : null; } catch { body = raw; }
      requests.push({ method: req.method || '', path: req.url || '', headers: req.headers, body });
      const authed = !opts.token || req.headers.authorization === `Bearer ${opts.token}`;
      const root = opts.httpNodeRoot ?? '/';
      if (req.url === '/settings') {
        if (!authed) { res.writeHead(401).end('Unauthorized'); return; }
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ httpNodeRoot: root, version: '4.0.9' }));
        return;
      }
      if (req.url === '/flows') {
        if (!authed) { res.writeHead(401).end(); return; }
        if (req.headers['node-red-api-version'] !== 'v2') { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(FLOWS.flows)); return; }
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(FLOWS));
        return;
      }
      const base = root.replace(/\/+$/, '');
      if (req.method === 'POST' && req.url === `${base}/digby/add-lead`) {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, id: 'lead-7', got: body }));
        return;
      }
      if (req.method === 'GET' && req.url?.startsWith(`${base}/digby/stats`)) {
        res.writeHead(200, { 'content-type': 'text/plain' }).end(`new=3 won=1 (${req.url})`);
        return;
      }
      res.writeHead(404).end('no such flow');
    });
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); }),
  };
}

const ENV = { ...process.env };
afterEach(() => { process.env = { ...ENV }; });

describe('connectRestBridge (Node-RED) — mocked HTTP', () => {
  beforeEach(() => { process.env.USER_MCP_ALLOW_PRIVATE_HOSTS = '1'; process.env.USER_MCP_ALLOW_HTTP = '1'; });

  it('lists flows as tools with the admin token + API v2 header, then runs one with the arguments as a JSON body', async () => {
    const fx = await fakeNodeRed({ token: 'tok-123', httpNodeRoot: '/api' });
    try {
      const conn = await connectMcp({ url: '', transport: 'auto', rest: { provider: 'node_red', baseUrl: fx.url, headers: { Authorization: 'Bearer tok-123' }, prefix: '/digby/' } }, { timeoutMs: 5_000 });
      expect(conn.info).toMatchObject({ transport: 'rest', serverName: 'Node-RED', serverVersion: '4.0.9' });
      const { tools } = await conn.listTools();
      expect(tools.map((t) => t.name)).toEqual(['add_lead', 'lead_stats']);
      const listReq = fx.requests.find((r) => r.path === '/flows')!;
      expect(listReq.headers.authorization).toBe('Bearer tok-123');
      expect(listReq.headers['node-red-api-version']).toBe('v2');

      const out = await conn.callTool('add_lead', { email: 'a@example.com', name: 'Ada' });
      expect(out.isError).toBeFalsy();
      expect(out.content?.[0].text).toContain('"id": "lead-7"');
      const call = fx.requests.find((r) => r.path === '/api/digby/add-lead')!;
      expect(call.method).toBe('POST');
      expect(call.body).toEqual({ email: 'a@example.com', name: 'Ada' });

      const stats = await conn.callTool('lead_stats', { stage: 'won' });
      expect(stats.content?.[0].text).toContain('/api/digby/stats?stage=won');
      await conn.close();
    } finally { await fx.close(); }
  });

  it('a wrong token is an honest auth error; an unknown flow is an rpc error (the server answered)', async () => {
    const fx = await fakeNodeRed({ token: 'right' });
    try {
      await expect(connectRestBridge({ provider: 'node_red', baseUrl: fx.url, headers: { Authorization: 'Bearer wrong' } }, { timeoutMs: 5_000 }))
        .rejects.toMatchObject({ kind: 'auth' });
      const conn = await connectRestBridge({ provider: 'node_red', baseUrl: fx.url, headers: { Authorization: 'Bearer right' } }, { timeoutMs: 5_000 });
      await expect(conn.callTool('nope', {})).rejects.toMatchObject({ kind: 'rpc' });
    } finally { await fx.close(); }
  });

  it('something that is not the Node-RED admin API is refused as a protocol error', async () => {
    const server = http.createServer((_req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end('<html>hi</html>'));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const { port } = server.address() as AddressInfo;
    try {
      await expect(connectRestBridge({ provider: 'node_red', baseUrl: `http://127.0.0.1:${port}`, headers: {} }, { timeoutMs: 5_000 }))
        .rejects.toMatchObject({ kind: 'protocol' });
    } finally { await new Promise<void>((r) => server.close(() => r())); }
  });

  it('only the node_red provider speaks REST', async () => {
    await expect(connectRestBridge({ provider: 'n8n', baseUrl: 'https://n8n.example.com', headers: {} }, { timeoutMs: 1_000 })).rejects.toBeInstanceOf(McpClientError);
  });
});

describe('the URL guard applies to every bridge request', () => {
  it('private hosts are refused unless USER_MCP_ALLOW_PRIVATE_HOSTS=1 (the existing user-mcp rule)', async () => {
    delete process.env.USER_MCP_ALLOW_PRIVATE_HOSTS;
    process.env.USER_MCP_ALLOW_HTTP = '1';
    await expect(connectRestBridge({ provider: 'node_red', baseUrl: 'http://10.0.0.5:1880', headers: {} }, { timeoutMs: 1_000 }))
      .rejects.toMatchObject({ kind: 'blocked_url' });
  });
  it('cloud metadata is refused ALWAYS — even with private hosts allowed', async () => {
    process.env.USER_MCP_ALLOW_PRIVATE_HOSTS = '1';
    process.env.USER_MCP_ALLOW_HTTP = '1';
    for (const base of ['http://169.254.169.254', 'http://169.254.170.2:80', 'http://metadata.google.internal', 'http://[fd00:ec2::254]']) {
      await expect(connectRestBridge({ provider: 'node_red', baseUrl: base, headers: {} }, { timeoutMs: 1_000 })).rejects.toMatchObject({ kind: 'blocked_url' });
    }
  });
});

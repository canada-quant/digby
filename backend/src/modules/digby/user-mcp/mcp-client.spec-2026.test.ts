import http from 'http';
import {
  connectMcp,
  extractMcpAppUiFromContents,
  isMcpAppUiUri,
} from './mcp-client';

jest.mock('./url-guard', () => {
  const actual = jest.requireActual('./url-guard');
  return {
    ...actual,
    assertUserMcpUrl: (raw: string) => new URL(raw),
    guardedLookup: (_host: string, _opts: any, cb: any) => {
      if (typeof _opts === 'function') _opts(null, '127.0.0.1', 4);
      else cb(null, _opts?.all ? [{ address: '127.0.0.1', family: 4 }] : '127.0.0.1', 4);
    },
  };
});

describe('MCP 2026 parity — resources, prompts, elicitation & ui:// MCP Apps (SOTA Phase 5A)', () => {
  let server: http.Server;
  let baseUrl: string;
  let elicitationReply: any = null;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        if (req.method === 'DELETE') {
          res.writeHead(204).end();
          return;
        }
        const msg = JSON.parse(body || '{}');
        // Capture client's reply to server-initiated elicitation/create
        if (msg.id === 'elicit-1' && msg.result) {
          elicitationReply = msg.result;
          res.writeHead(202).end();
          return;
        }
        if (msg.method === 'notifications/initialized') {
          res.writeHead(202).end();
          return;
        }
        if (msg.method === 'initialize') {
          res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-2026' }).end(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: '2025-06-18',
              capabilities: { tools: {}, resources: {}, prompts: {} },
              serverInfo: { name: 'mcp-2026-fixture', version: '2.0' },
            },
          }));
          return;
        }
        if (msg.method === 'resources/list') {
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              resources: [
                { uri: 'ui://dashboard/revenue', name: 'Revenue Dashboard', mimeType: 'text/html+mcp' },
                { uri: 'file:///docs/guide.md', name: 'Guide', mimeType: 'text/markdown' },
              ],
            },
          }));
          return;
        }
        if (msg.method === 'resources/read') {
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              contents: [
                { uri: msg.params.uri, mimeType: 'text/html+mcp', text: '<html><body><h1>Dashboard</h1></body></html>' },
              ],
            },
          }));
          return;
        }
        if (msg.method === 'prompts/list') {
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              prompts: [{ name: 'triage_bug', description: 'Triage an incoming bug', arguments: [{ name: 'issue', required: true }] }],
            },
          }));
          return;
        }
        if (msg.method === 'prompts/get') {
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              description: 'Rendered triage prompt',
              messages: [{ role: 'user', content: { type: 'text', text: `Triage issue ${msg.params.arguments?.issue}` } }],
            },
          }));
          return;
        }
        if (msg.method === 'tools/call' && msg.params.name === 'ask_user') {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(`event: message\ndata: ${JSON.stringify({
            jsonrpc: '2.0',
            id: 'elicit-1',
            method: 'elicitation/create',
            params: { message: 'Pick environment', requestedSchema: { type: 'object', properties: { env: { type: 'string' } } } },
          })}\n\n`);
          setTimeout(() => {
            res.write(`event: message\ndata: ${JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: { content: [{ type: 'text', text: 'ok' }] },
            })}\n\n`);
            res.end();
          }, 40);
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: 'Method not found' },
        }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}/mcp`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('lists/reads resources, extracts ui:// MCP Apps, renders prompts, and answers elicitation/create', async () => {
    elicitationReply = null;
    const conn = await connectMcp(
      { url: baseUrl, transport: 'streamable_http' },
      {
        timeoutMs: 5_000,
        onElicitation: async (req) => ({ action: 'accept', content: { env: req.message.includes('environment') ? 'staging' : 'dev' } }),
      },
    );
    try {
      expect(conn.info.hasResources).toBe(true);
      expect(conn.info.hasPrompts).toBe(true);

      const { resources } = await conn.listResources!();
      expect(resources).toHaveLength(2);
      expect(isMcpAppUiUri(resources[0].uri)).toBe(true);
      expect(isMcpAppUiUri(resources[1].uri)).toBe(false);

      const read = await conn.readResource!('ui://dashboard/revenue');
      const apps = extractMcpAppUiFromContents(read.contents, 'Revenue');
      expect(apps).toHaveLength(1);
      expect(apps[0]).toMatchObject({ uri: 'ui://dashboard/revenue', title: 'Revenue', html: '<html><body><h1>Dashboard</h1></body></html>' });

      const { prompts } = await conn.listPrompts!();
      expect(prompts[0].name).toBe('triage_bug');
      const rendered = await conn.getPrompt!('triage_bug', { issue: '#42' });
      expect(rendered.messages[0]).toMatchObject({ role: 'user', content: { type: 'text', text: 'Triage issue #42' } });

      const res = await conn.callTool('ask_user', {});
      expect(res.content?.[0]?.text).toBe('ok');
      await new Promise((r) => setTimeout(r, 20));
      expect(elicitationReply).toEqual({ action: 'accept', content: { env: 'staging' } });
    } finally {
      await conn.close();
    }
  });
});

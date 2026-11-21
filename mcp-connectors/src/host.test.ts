/**
 * mcp-connectors routing, with fake connector routers (no network, no builds).
 * The real connectors are exercised in connectors.e2e.test.ts.
 */
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, describe, test } from 'node:test';
import express, { type RequestHandler } from 'express';

import { apiKeyGuard, connectorForHost, CONNECTORS, createHost, enabledConnectors, type ConnectorName } from './host.js';

/** A stand-in connector: echoes which connector answered and the path it saw. */
function fake(name: string): RequestHandler {
  const r = express.Router();
  r.get('/health', (_req, res) => res.send('ok'));
  r.post('/mcp', (req, res) => res.json({ connector: name, path: req.path, url: req.url }));
  return r;
}

async function serve(routers: Partial<Record<ConnectorName, RequestHandler>>, env: Record<string, string> = {}) {
  const server = createHost({ routers, env }).listen(0);
  await new Promise<void>((r) => server.once('listening', () => r()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { server, base };
}

describe('enabledConnectors', () => {
  test('unset: a connector runs when its key is set', () => {
    assert.deepEqual(enabledConnectors({ SLACK_MCP_API_KEY: 'k', GITHUB_MCP_API_KEY: 'k', X_MCP_API_KEY: '  ' }), ['github', 'slack']);
    assert.deepEqual(enabledConnectors({}), []);
  });
  test('"all", and an explicit list (case and spaces ignored), in a stable order', () => {
    assert.deepEqual(enabledConnectors({ MCP_CONNECTORS: 'all' }), [...CONNECTORS]);
    assert.deepEqual(enabledConnectors({ MCP_CONNECTORS: ' Slack , github ' }), ['github', 'slack']);
  });
  test('an explicit list wins over keys', () => {
    assert.deepEqual(enabledConnectors({ MCP_CONNECTORS: 'asana', SLACK_MCP_API_KEY: 'k' }), ['asana']);
  });
  test('an unknown name fails loudly instead of silently running less', () => {
    assert.throws(() => enabledConnectors({ MCP_CONNECTORS: 'github,gihub' }), /unknown connector\(s\) gihub/);
  });
});

describe('connectorForHost', () => {
  test('maps the old service names, with or without -prod and a port', () => {
    assert.equal(connectorForHost('github-mcp'), 'github');
    assert.equal(connectorForHost('google-mcp-prod:8000'), 'google');
    assert.equal(connectorForHost('X-MCP:8000'), 'x');
  });
  test('anything else is not a legacy host', () => {
    for (const h of [undefined, '', 'mcp-connectors:8000', 'digby-mcp', 'brightdata-mcp', 'evil-github-mcp', 'github-mcp.example.com']) {
      assert.equal(connectorForHost(h), null, String(h));
    }
  });
});

describe('createHost', () => {
  let base = '';
  let close: () => void = () => undefined;
  before(async () => {
    const s = await serve({ github: fake('github'), slack: fake('slack'), google: fake('google') }, { GOOGLE_MCP_API_KEY: 'gk' });
    base = s.base;
    close = () => s.server.close();
  });
  after(() => close());

  const post = (path: string, headers: Record<string, string> = {}) =>
    fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{}' });

  test('/health reports the enabled connectors', async () => {
    const r = await fetch(`${base}/health`);
    assert.deepEqual(await r.json(), { ok: true, connectors: ['github', 'google', 'slack'] });
  });

  test('/<name>/mcp reaches that connector with the prefix stripped', async () => {
    const r = await post('/slack/mcp');
    assert.deepEqual(await r.json(), { connector: 'slack', path: '/mcp', url: '/mcp' });
    assert.equal(await (await fetch(`${base}/github/health`)).text(), 'ok');
  });

  test('a disabled connector answers 404 connector_disabled and names how to enable it', async () => {
    const r = await post('/asana/mcp');
    assert.equal(r.status, 404);
    const body = (await r.json()) as { error: string; message: string };
    assert.equal(body.error, 'connector_disabled');
    assert.match(body.message, /ASANA_MCP_API_KEY/);
  });

  test('a legacy hostname reaches its connector at the old paths', async () => {
    // fetch() will not let us set Host, so drive the app with node:http.
    const { request } = await import('node:http');
    const port = new URL(base).port;
    const call = (host: string, path: string, method = 'POST') =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = request({ host: '127.0.0.1', port, path, method, headers: { host, 'content-type': 'application/json' } }, (res) => {
          let body = '';
          res.on('data', (c) => (body += c));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
        });
        req.on('error', reject);
        req.end(method === 'POST' ? '{}' : undefined);
      });
    assert.deepEqual(JSON.parse((await call('github-mcp:8000', '/mcp')).body), { connector: 'github', path: '/mcp', url: '/mcp' });
    assert.deepEqual(JSON.parse((await call('slack-mcp-prod:8000', '/mcp')).body).connector, 'slack');
    assert.equal((await call('slack-mcp:8000', '/health', 'GET')).body, 'ok');
    // A disabled connector's old hostname is refused, not routed elsewhere.
    assert.equal((await call('asana-mcp:8000', '/mcp')).status, 404);
    // The new paths still work from a legacy hostname.
    assert.equal(JSON.parse((await call('github-mcp:8000', '/slack/mcp')).body).connector, 'slack');
    // The host's own name gets the host's routes.
    assert.equal(JSON.parse((await call('mcp-connectors:8000', '/health', 'GET')).body).ok, true);
  });

  test('google: the key check its auth-proxy did (X-API-Key or Bearer), health open', async () => {
    assert.equal((await post('/google/mcp')).status, 401);
    assert.equal((await post('/google/mcp', { 'x-api-key': 'wrong' })).status, 401);
    assert.equal((await post('/google/mcp', { 'x-api-key': 'gk' })).status, 200);
    assert.equal((await post('/google/mcp', { authorization: 'Bearer gk' })).status, 200);
    assert.equal(await (await fetch(`${base}/google/health`)).text(), 'ok');
  });

  test('unknown paths are 404 with a hint', async () => {
    const r = await fetch(`${base}/nope`);
    assert.equal(r.status, 404);
    assert.match(((await r.json()) as { message: string }).message, /\/<connector>\/mcp/);
  });
});

test('apiKeyGuard fails closed when the key is unset', async () => {
  const app = express();
  app.use(apiKeyGuard(undefined));
  app.post('/mcp', (_req, res) => res.send('reached'));
  const server = app.listen(0);
  await new Promise<void>((r) => server.once('listening', () => r()));
  const port = (server.address() as AddressInfo).port;
  const r = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', headers: { 'x-api-key': '' } });
  assert.equal(r.status, 401);
  server.close();
});

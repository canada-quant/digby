/**
 * The real connectors through the real host: build each mcp/servers/<name> (npm run
 * build) and this package first. CI does; locally the test skips any connector
 * whose dist/app.js is missing and says so.
 *
 * For every connector this lists its MCP tools through /<name>/mcp (tools/list
 * needs no provider call, so a fake provider token is enough), proves the
 * connector's own key check still applies, and proves a disabled connector is
 * not loaded.
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, test } from 'node:test';

import { CONNECTORS, KEY_ENV, type ConnectorName } from './host.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const SERVER = path.join(ROOT, 'connectors', 'dist', 'server.js');
const built = (n: ConnectorName) => existsSync(path.join(ROOT, 'servers', n, 'dist', 'app.js'));

/** Each connector's provider-token header, and a tool it must expose. */
const SPEC: Record<ConnectorName, { tokenHeader: string; tool: string }> = {
  github: { tokenHeader: 'x-github-token', tool: 'github_list_repos' },
  google: { tokenHeader: 'x-google-token', tool: 'gmail_list_messages' },
  slack: { tokenHeader: 'x-slack-token', tool: 'slack_list_channels' },
  asana: { tokenHeader: 'x-asana-token', tool: 'asana_get_user' },
  discord: { tokenHeader: 'x-discord-token', tool: 'discord_get_bot_info' },
  x: { tokenHeader: 'x-x-token', tool: 'x_get_user_profile' },
};

const ready = CONNECTORS.filter(built);
const skip = !existsSync(SERVER) || ready.length === 0 ? 'build mcp/connectors and the mcp/servers/<name> packages first' : false;

function start(env: Record<string, string>, port: number): Promise<ChildProcess> {
  const child = spawn(process.execPath, [SERVER], { env: { PATH: process.env.PATH ?? '', MCP_SERVER_PORT: String(port), ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  return new Promise((resolve, reject) => {
    let out = '';
    const onData = (b: Buffer) => {
      out += b.toString();
      if (out.includes('listening on')) resolve(child);
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', (b: Buffer) => (out += b.toString()));
    child.once('exit', (code) => reject(new Error(`host exited ${code}: ${out}`)));
    setTimeout(() => reject(new Error(`host did not start: ${out}`)), 15_000).unref();
  });
}

async function toolsList(base: string, n: ConnectorName, key: string): Promise<{ status: number; names: string[] }> {
  const r = await fetch(`${base}/${n}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-api-key': key, [SPEC[n].tokenHeader]: 'fake-token' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  const text = await r.text();
  return { status: r.status, names: [...text.matchAll(/"name":"([a-z0-9_]+)"/g)].map((m) => m[1]) };
}

describe('mcp-connectors with the real connectors', { skip }, () => {
  const keys = Object.fromEntries(ready.map((n) => [KEY_ENV[n], `key-${n}`])) as Record<string, string>;
  let host: ChildProcess | undefined;
  const PORT = 18_000 + Math.floor(Math.random() * 1000);
  const base = `http://127.0.0.1:${PORT}`;
  before(async () => {
    if (ready.length < CONNECTORS.length) console.log(`(not built, skipped: ${CONNECTORS.filter((n) => !built(n)).join(', ')})`);
    host = await start({ ...keys, MCP_CONNECTORS: ready.join(',') }, PORT);
  });
  after(() => host?.kill());

  test('/health lists every enabled connector', async () => {
    assert.deepEqual(((await (await fetch(`${base}/health`)).json()) as { connectors: string[] }).connectors, ready);
  });

  for (const n of CONNECTORS) {
    test(`${n}: tools/list through /${n}/mcp, and its key check still applies`, { skip: built(n) ? false : 'not built' }, async () => {
      const ok = await toolsList(base, n, `key-${n}`);
      assert.equal(ok.status, 200);
      assert.ok(ok.names.includes(SPEC[n].tool), `${n} tools: ${ok.names.join(', ')}`);
      assert.equal((await toolsList(base, n, 'wrong-key')).status, 401);
    });
  }
});

describe('a disabled connector is not loaded', { skip }, () => {
  test('only the listed connectors run; the rest answer 404', async () => {
    const [first, ...rest] = ready;
    const port = 19_000 + Math.floor(Math.random() * 1000);
    const host = await start({ [KEY_ENV[first]]: 'k', MCP_CONNECTORS: first }, port);
    try {
      const health = (await (await fetch(`http://127.0.0.1:${port}/health`)).json()) as { connectors: string[] };
      assert.deepEqual(health.connectors, [first]);
      for (const n of rest) {
        const r = await fetch(`http://127.0.0.1:${port}/${n}/mcp`, { method: 'POST', body: '{}' });
        assert.equal(r.status, 404, n);
      }
    } finally {
      host.kill();
    }
  });

  test('google enabled without its key refuses to start (fail closed, like auth-proxy)', { skip: built('google') ? false : 'not built' }, async () => {
    await assert.rejects(start({ MCP_CONNECTORS: 'google' }, 19_999), /GOOGLE_MCP_API_KEY is not set/);
  });
});

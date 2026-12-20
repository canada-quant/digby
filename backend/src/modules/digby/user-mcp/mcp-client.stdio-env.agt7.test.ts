/**
 * AGT-7 — a LOCAL (stdio) MCP server no longer inherits the backend's
 * environment. Before, the child saw everything (JWT_SECRET, the database URL,
 * every vendor key) and a third-party package could read it. Now it gets a
 * short allowlist of process basics plus its OWN env (its settings and its
 * decrypted secret); loader-hijack names are dropped even from its own env.
 * Exercised against a REAL child process.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { connectMcp, stdioChildEnv } from './mcp-client';

const SERVER_SCRIPT = `\
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => {
  buf += c;
  let nl;
  while ((nl = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
    if (!line) continue;
    let msg; try { msg = JSON.parse(line); } catch { continue; }
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'env-probe', version: '1' } } }) + '\\n');
    } else if (msg.method === 'tools/call') {
      const pick = ['JWT_SECRET', 'DATABASE_URL', 'MY_SETTING', 'MY_SECRET', 'PATH', 'NODE_OPTIONS'];
      const seen = {}; for (const k of pick) seen[k] = process.env[k] ?? null;
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify(seen) }] } }) + '\\n');
    } else if (msg.id !== undefined) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [] } }) + '\\n');
    }
  }
});
`;

let serverPath: string;
const ENV = { ...process.env };
beforeAll(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-stdio-env-'));
  serverPath = path.join(dir, 'env-probe.js');
  fs.writeFileSync(serverPath, SERVER_SCRIPT);
});
afterAll(() => {
  process.env = { ...ENV };
  try { fs.rmSync(path.dirname(serverPath), { recursive: true, force: true }); } catch { /* tmp */ }
});

describe('stdio child environment (AGT-7)', () => {
  it('the child sees PATH and its own env — never the backend\'s secrets or a loader hijack', async () => {
    process.env.JWT_SECRET = 'backend-jwt-secret';
    process.env.DATABASE_URL = 'postgres://admin:pw@db/admin_db';
    const conn = await connectMcp({
      url: '', transport: 'stdio', command: process.execPath, args: [serverPath],
      env: { MY_SETTING: 'host.example', MY_SECRET: 's3cret', NODE_OPTIONS: '--require /tmp/evil.js' },
    }, { timeoutMs: 15_000 });
    const out = await conn.callTool('whoami', {}, { timeoutMs: 10_000 });
    await conn.close();
    const seen = JSON.parse(String(out.content?.[0]?.text));
    expect(seen.JWT_SECRET).toBeNull();
    expect(seen.DATABASE_URL).toBeNull();
    expect(seen.NODE_OPTIONS).toBeNull();
    expect(seen.MY_SETTING).toBe('host.example');
    expect(seen.MY_SECRET).toBe('s3cret');
    expect(seen.PATH).toBeTruthy();
  });

  it('stdioChildEnv: allowlisted basics + own env; invalid and forbidden names dropped', () => {
    const env = stdioChildEnv(
      { GOOD: '1', 'bad name': 'x', LD_PRELOAD: '/x.so', DYLD_INSERT_LIBRARIES: '/y', monday_token: 't' },
      { PATH: '/usr/bin', HOME: '/root', JWT_SECRET: 'nope', OPENAI_API_KEY: 'nope', HTTPS_PROXY: 'http://proxy:3128' },
    );
    expect(env).toEqual({ PATH: '/usr/bin', HOME: '/root', HTTPS_PROXY: 'http://proxy:3128', GOOD: '1', monday_token: 't' });
  });
});

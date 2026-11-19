/**
 * Owner gap audit #12 (2026-11-18) — LOCAL (stdio) MCP servers.
 *
 * Digby connected to REMOTE MCP servers only (streamable HTTP / legacy SSE);
 * local stdio servers were deliberately excluded. This adds the stdio
 * transport: the command is spawned as a child process and speaks JSON-RPC
 * over stdin/stdout (newline-delimited — the MCP stdio framing), with the SAME
 * request/notify surface the HTTP sessions expose, so the shared handshake and
 * makeConnection work unchanged. Spawned with an args ARRAY (never a shell).
 *
 * The fixture is a REAL stdio MCP server (a node script speaking the framing)
 * — the transport is exercised end-to-end, not mocked.
 */
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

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
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'test-stdio-server', version: '1.0.0' },
      } }) + '\\n');
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\\n');
    } else if (msg.method === 'tools/list') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [
        { name: 'echo', description: 'Echo the input back', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } },
        { name: 'add', description: 'Add two numbers', inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } } } },
      ] } }) + '\\n');
    } else if (msg.method === 'tools/call') {
      const args = msg.params?.arguments ?? {};
      const out = msg.params?.name === 'add' ? String((args.a ?? 0) + (args.b ?? 0)) : String(args.text ?? '');
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: out }] } }) + '\\n');
    } else if (msg.id !== undefined) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found' } }) + '\\n');
    }
  }
});
`;

let serverPath: string;

beforeAll(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-stdio-'));
  serverPath = path.join(dir, 'fake-mcp-server.js');
  fs.writeFileSync(serverPath, SERVER_SCRIPT);
});

afterAll(() => {
  try { fs.rmSync(path.dirname(serverPath), { recursive: true, force: true }); } catch { /* tmp */ }
});

import { connectMcp } from './mcp-client';

const target = () => ({ url: '', transport: 'stdio' as const, command: process.execPath, args: [serverPath] });

describe('stdio MCP transport (owner gap audit #12)', () => {
  it('connects, lists the tools, and CALLS one over stdio', async () => {
    const conn = await connectMcp(target(), { timeoutMs: 15_000 });
    expect(conn.info.transport).toBe('stdio');
    expect(conn.info.serverName).toBe('test-stdio-server');
    expect(conn.info.hasTools).toBe(true);
    const { tools } = await conn.listTools({ timeoutMs: 10_000 });
    expect(tools.map((t) => t.name)).toEqual(['echo', 'add']);
    const call = await conn.callTool('add', { a: 2, b: 3 }, { timeoutMs: 10_000 });
    expect(call.content?.[0]?.text).toBe('5');
    await conn.close();
  });

  it('a server that exits immediately surfaces an honest network error (never a hang)', async () => {
    const bad = { url: '', transport: 'stdio' as const, command: process.execPath, args: ['-e', 'process.exit(0)'] };
    await expect(connectMcp(bad, { timeoutMs: 10_000 })).rejects.toThrow(/exited|failed to start/i);
  });

  it('a missing command fails fast with a clear message', async () => {
    await expect(connectMcp({ url: '', transport: 'stdio' as const, command: '', args: [] }, { timeoutMs: 5_000 }))
      .rejects.toThrow(/needs a command/i);
  });
});

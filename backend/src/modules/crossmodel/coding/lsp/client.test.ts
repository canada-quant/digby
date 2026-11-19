/**
 * ENG-13 — the LSP client (lsp/client.ts) against a FAKE language server (a
 * real node child process speaking the protocol, __fixtures__/fake-lsp-server.js):
 * initialize, the server's own requests answered, diagnostics push + wait,
 * definition / references / rename round trips, a request timeout (with
 * $/cancelRequest), a crash rejecting pending requests, a stdout banner.
 */

import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { LspClient, LspError } from './client';
import { pathToFileUri } from './uri';
import { spawnFakeLsp, exited, type FakeLspEnv } from './__fixtures__/fake-lsp';
import type { ChildProcess } from 'child_process';

let dir = '';
let logFile = '';
const children: ChildProcess[] = [];

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'digby-lsp-client-'));
  logFile = path.join(dir, '..', `${path.basename(dir)}.log`);
  await fs.writeFile(path.join(dir, 'a.ts'), 'export function greet(name: string) {\n  return name;\n}\n', 'utf8');
  await fs.writeFile(path.join(dir, 'b.ts'), 'import { greet } from "./a";\ngreet("x");\ngreet("y");\n', 'utf8');
});
afterEach(async () => {
  for (const c of children.splice(0)) { c.kill('SIGKILL'); await exited(c); }
  await fs.rm(dir, { recursive: true, force: true });
  await fs.rm(logFile, { force: true });
});

function start(env: FakeLspEnv = {}, opts: Partial<ConstructorParameters<typeof LspClient>[1]> = {}): { client: LspClient; child: ChildProcess; protocolErrors: string[] } {
  const child = spawnFakeLsp({ FAKE_LSP_LOG: logFile, ...env });
  children.push(child);
  const protocolErrors: string[] = [];
  const client = new LspClient(child, {
    name: 'fake',
    configuration: (section) => (section === 'python' ? { analysis: { mode: 'test' } } : null),
    onProtocolError: (l) => protocolErrors.push(l),
    ...opts,
  });
  return { client, child, protocolErrors };
}

async function init(client: LspClient): Promise<any> {
  const res = await client.request<any>('initialize', { processId: null, rootUri: pathToFileUri(dir), capabilities: {} }, 5_000);
  client.notify('initialized', {});
  return res;
}

const readLog = async () => (await fs.readFile(logFile, 'utf8').catch(() => '')).split('\n').filter(Boolean);
const until = async (cond: () => Promise<boolean> | boolean, ms = 3_000) => {
  const t0 = Date.now();
  while (!(await cond())) {
    if (Date.now() - t0 > ms) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 20));
  }
};

describe('LspClient against the fake server', () => {
  it('initialize returns the capabilities; the server\'s workspace/configuration request is answered', async () => {
    const { client } = start();
    const res = await init(client);
    expect(res.capabilities).toMatchObject({ definitionProvider: true, referencesProvider: true, renameProvider: { prepareProvider: true } });
    await until(async () => (await readLog()).some((l) => l.startsWith('response cfg-1')));
    expect((await readLog()).find((l) => l.startsWith('response cfg-1'))).toBe('response cfg-1 [{"analysis":{"mode":"test"}},null]');
  });

  it('collects publishDiagnostics pushed after didOpen / didChange, and waitForDiagnostics sees only NEWER publishes', async () => {
    const { client } = start();
    await init(client);
    const uri = pathToFileUri(path.join(dir, 'a.ts'));
    const before = client.publishSeq;
    client.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'typescript', version: 1, text: 'ERROR_HERE:one\nWARN_HERE\n' } });
    const first = await client.waitForDiagnostics(uri, before, 3_000, 1);
    expect(first?.version).toBe(1);
    expect(first?.diagnostics.map((d) => [d.severity, d.message])).toEqual([[1, 'fake error: one'], [2, 'fake warning']]);
    // a wait for something newer than what we hold does not return the stale publish
    const mark = client.publishSeq;
    const none = await client.waitForDiagnostics(uri, mark, 150);
    expect(none).toBeNull();
    client.notify('textDocument/didChange', { textDocument: { uri, version: 2 }, contentChanges: [{ text: 'clean\n' }] });
    const second = await client.waitForDiagnostics(uri, mark, 3_000, 2);
    expect(second).toMatchObject({ version: 2, diagnostics: [] });
    expect(client.diagnosticsFor(uri)?.seq).toBe(second!.seq);
    // the key is the decoded path: a differently-encoded URI for the same file finds it
    expect(client.diagnosticsFor(uri.replace('a.ts', '%61.ts'))?.seq).toBe(second!.seq);
  });

  it('definition / references / prepareRename / rename round trips', async () => {
    const { client } = start();
    await init(client);
    const b = pathToFileUri(path.join(dir, 'b.ts'));
    const def = await client.request<any>('textDocument/definition', { textDocument: { uri: b }, position: { line: 1, character: 1 } });
    expect(def).toEqual({ uri: pathToFileUri(path.join(dir, 'a.ts')), range: { start: { line: 0, character: 16 }, end: { line: 0, character: 21 } } });
    const refs = await client.request<any[]>('textDocument/references', { textDocument: { uri: b }, position: { line: 1, character: 1 }, context: { includeDeclaration: true } });
    expect(refs).toHaveLength(4);
    const prep = await client.request<any>('textDocument/prepareRename', { textDocument: { uri: b }, position: { line: 2, character: 2 } });
    expect(prep.placeholder).toBe('greet');
    const edit = await client.request<any>('textDocument/rename', { textDocument: { uri: b }, position: { line: 2, character: 2 }, newName: 'hello' });
    expect(Object.keys(edit.changes)).toHaveLength(2);
    // an unsupported method comes back as a response error
    await expect(client.request('textDocument/hover', {})).rejects.toMatchObject({ kind: 'response', code: -32601 });
  });

  it('a request the server never answers times out, sends $/cancelRequest, and the client stays usable', async () => {
    const { client } = start({ FAKE_LSP_BEHAVIOR: 'hang-references' });
    await init(client);
    const b = pathToFileUri(path.join(dir, 'b.ts'));
    const err: any = await client.request('textDocument/references', { textDocument: { uri: b }, position: { line: 1, character: 1 }, context: { includeDeclaration: true } }, 200).catch((e) => e);
    expect(err).toBeInstanceOf(LspError);
    expect(err.kind).toBe('timeout');
    expect(err.message).toMatch(/did not answer textDocument\/references within 0\.2s/);
    expect(client.pendingCount).toBe(0);
    await until(async () => (await readLog()).includes('$/cancelRequest'));
    // still alive
    expect((await client.request<any>('textDocument/definition', { textDocument: { uri: b }, position: { line: 1, character: 1 } }))?.uri).toContain('a.ts');
  });

  it('a crash rejects every pending request with the exit code and stderr, and later requests fail fast', async () => {
    const { client, child } = start({ FAKE_LSP_BEHAVIOR: 'crash-on-definition,hang-references' });
    await init(client);
    const b = pathToFileUri(path.join(dir, 'b.ts'));
    const exitSeen = new Promise<{ code: number | null }>((res) => client.onExit(res));
    const hanging = client.request('textDocument/references', { textDocument: { uri: b }, position: { line: 1, character: 1 } }, 10_000).catch((e: any) => e);
    const crashing = client.request('textDocument/definition', { textDocument: { uri: b }, position: { line: 1, character: 1 } }, 10_000).catch((e: any) => e);
    const [e1, e2]: any[] = await Promise.all([hanging, crashing]);
    for (const e of [e1, e2]) {
      expect(e).toBeInstanceOf(LspError);
      expect(e.kind).toBe('exited');
      expect(e.message).toMatch(/fake language server exited with code 3/);
    }
    expect((await exitSeen).code).toBe(3);
    await exited(child);
    expect(client.closed).toBe(true);
    expect(client.stderrTail()).toContain('boom on definition');
    await expect(client.request('shutdown', null)).rejects.toMatchObject({ kind: 'exited' });
  });

  it('tolerates a banner line on stdout before the first frame', async () => {
    const { client, protocolErrors } = start({ FAKE_LSP_BEHAVIOR: 'banner' });
    const res = await init(client);
    expect(res.capabilities.definitionProvider).toBe(true);
    expect(protocolErrors.join(' ')).toMatch(/non-protocol output/);
  });

  it('shutdown + exit end the process cleanly', async () => {
    const { client, child } = start();
    await init(client);
    await expect(client.request('shutdown', null)).resolves.toBeNull();
    client.notify('exit', null);
    await exited(child);
    expect(child.exitCode).toBe(0);
  });
});

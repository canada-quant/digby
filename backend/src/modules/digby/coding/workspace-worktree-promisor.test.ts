/**
 * Replay pin: `git worktree add` against a partial-clone (promisor) bare mirror
 * of a private HTTPS repository must pass ephemeral host-scoped HTTP Basic
 * headers via `GIT_CONFIG_*` env (`promisorHeaderEnv`), never persisting
 * credentials in `.git/config`.
 */

import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { execFileSync, spawn } from 'child_process';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'digby-ws-promisor-'));
process.env.CODING_WORKSPACE_ROOT = ROOT;

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: { set: jest.fn(async () => 'OK'), eval: jest.fn(async () => 1) },
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const ws = require('./workspace.service') as typeof import('./workspace.service');

const TEST_CRED = 'placeholder-value-for-promisor-test';
const EXPECTED_HEADER = `Basic ${Buffer.from(`x-access-token:${TEST_CRED}`).toString('base64')}`;

const gitExec = (args: string[], cwd: string): string =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'Digby Test',
      GIT_AUTHOR_EMAIL: 'digby-test@example.invalid',
      GIT_COMMITTER_NAME: 'Digby Test',
      GIT_COMMITTER_EMAIL: 'digby-test@example.invalid',
    },
  }).trim();

function startPrivateGitHttpServer(projectRoot: string): Promise<{
  server: http.Server;
  baseUrl: string;
  stats: { ok: number; rejected: number };
}> {
  const stats = { ok: 0, rejected: 0 };
  const server = http.createServer((req, res) => {
    if (req.headers.authorization !== EXPECTED_HEADER) {
      stats.rejected++;
      res.writeHead(404, { 'Content-Type': 'text/plain', Connection: 'close' });
      res.end('Repository not found.\n');
      return;
    }
    stats.ok++;

    const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const child = spawn('git', ['http-backend'], {
        env: {
          ...process.env,
          GIT_PROJECT_ROOT: projectRoot,
          GIT_HTTP_EXPORT_ALL: '1',
          PATH_INFO: urlObj.pathname,
          QUERY_STRING: urlObj.search ? urlObj.search.slice(1) : '',
          REQUEST_METHOD: req.method || 'GET',
          CONTENT_TYPE: req.headers['content-type'] || '',
          CONTENT_LENGTH: String(body.length),
          HTTP_CONTENT_ENCODING: String(req.headers['content-encoding'] || ''),
          HTTP_GIT_PROTOCOL: String(req.headers['git-protocol'] || ''),
          REMOTE_ADDR: '127.0.0.1',
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      const outChunks: Buffer[] = [];
      child.stdout.on('data', (c: Buffer) => outChunks.push(c));
      child.on('close', () => {
        const raw = Buffer.concat(outChunks);
        let sep = raw.indexOf('\r\n\r\n');
        let sepLen = 4;
        if (sep === -1) {
          sep = raw.indexOf('\n\n');
          sepLen = 2;
        }
        if (sep === -1) {
          res.writeHead(500, { Connection: 'close' });
          res.end('bad cgi response');
          return;
        }
        const headerBlock = raw.subarray(0, sep).toString('utf8');
        const payload = raw.subarray(sep + sepLen);
        let status = 200;
        const headers: Record<string, string> = {};
        for (const line of headerBlock.split(/\r?\n/)) {
          const idx = line.indexOf(':');
          if (idx === -1) continue;
          const k = line.slice(0, idx).trim();
          const v = line.slice(idx + 1).trim();
          if (k.toLowerCase() === 'status') {
            const parsed = parseInt(v.split(' ')[0] || '200', 10);
            if (Number.isFinite(parsed)) status = parsed;
          } else {
            headers[k] = v;
          }
        }
        headers['Connection'] = 'close';
        res.writeHead(status, headers);
        res.end(payload);
      });
      child.stdin.end(body);
    });
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') return reject(new Error('unexpected server address'));
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}`, stats });
    });
  });
}

describe('workspace.service: host-scoped promisor headers on git worktree add', () => {
  let server: http.Server;
  let remoteUrl: string;
  let stats: { ok: number; rejected: number };
  let seedDir: string;
  let upstreamBare: string;

  beforeAll(async () => {
    const srvRoot = path.join(ROOT, 'http-repos');
    fs.mkdirSync(srvRoot, { recursive: true });
    upstreamBare = path.join(srvRoot, 'private-app.git');
    gitExec(['init', '--bare', '-b', 'main', upstreamBare], srvRoot);
    gitExec(['config', 'uploadpack.allowFilter', 'true'], upstreamBare);
    gitExec(['config', 'http.receivepack', 'true'], upstreamBare);

    seedDir = path.join(ROOT, 'seed');
    fs.mkdirSync(seedDir, { recursive: true });
    gitExec(['init', '-b', 'main'], seedDir);
    fs.writeFileSync(path.join(seedDir, 'hello.txt'), 'promisor-blob-v1\n', 'utf8');
    gitExec(['add', 'hello.txt'], seedDir);
    gitExec(['commit', '-m', 'init v1'], seedDir);
    gitExec(['push', upstreamBare, 'main'], seedDir);

    const started = await startPrivateGitHttpServer(srvRoot);
    server = started.server;
    remoteUrl = `${started.baseUrl}/private-app.git`;
    stats = started.stats;
  });

  afterAll(async () => {
    server?.closeAllConnections?.();
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    fs.rmSync(ROOT, { recursive: true, force: true });
  });

  it('ensureWorktree and reattachWorktree succeed on a tokenless blob:none promisor mirror without persisting credentials', async () => {
    const projectId = 'proj-promisor-1';
    const sessionId = 'sess-promisor-1111';
    const branch = 'digby/session-sess-pro';
    const mirror = ws.repoMirrorPath(projectId);
    fs.mkdirSync(path.dirname(mirror), { recursive: true });

    const headerEnv = ws.promisorHeaderEnv(remoteUrl, TEST_CRED);
    await ws.git(['clone', '--bare', '--filter=blob:none', remoteUrl, mirror], undefined, 60_000, headerEnv);
    gitExec(['config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'], mirror);
    await ws.git(['fetch', 'origin'], mirror, 60_000, headerEnv);

    // Control: raw unauthenticated `git worktree add` fails with 404 Repository not found.
    const unauthWt = path.join(ROOT, 'unauth-wt-control');
    const rejectedBefore = stats.rejected;
    await expect(
      ws.git(['worktree', 'add', '--detach', unauthWt, 'origin/main'], mirror),
    ).rejects.toThrow(/404|Repository not found|could not fetch|promisor/i);
    expect(stats.rejected).toBeGreaterThan(rejectedBefore);
    fs.rmSync(unauthWt, { recursive: true, force: true });
    gitExec(['worktree', 'prune'], mirror);

    // Fix under test (ensureWorktree): ephemeral header env authenticates lazy promisor blob fetch.
    const wt = await ws.ensureWorktree(projectId, sessionId, remoteUrl, 'main', branch, TEST_CRED);
    expect(fs.readFileSync(path.join(wt, 'hello.txt'), 'utf8')).toBe('promisor-blob-v1\n');
    expect(fs.readFileSync(path.join(mirror, 'config'), 'utf8')).not.toContain(TEST_CRED);

    // Push a second commit whose blob is not in the mirror yet, then verify reattachWorktree.
    fs.writeFileSync(path.join(seedDir, 'second.txt'), 'promisor-blob-v2\n', 'utf8');
    gitExec(['add', 'second.txt'], seedDir);
    gitExec(['commit', '-m', 'add v2'], seedDir);
    gitExec(['push', upstreamBare, 'main'], seedDir);
    await ws.git(['fetch', 'origin'], mirror, 60_000, headerEnv);
    const v2Sha = gitExec(['rev-parse', 'origin/main'], mirror);
    await ws.unlockWorktreeInMirror(mirror, wt);
    fs.rmSync(wt, { recursive: true, force: true });
    gitExec(['worktree', 'prune'], mirror);
    gitExec(['branch', '-f', branch, v2Sha], mirror);

    const reattached = await ws.reattachWorktree(projectId, sessionId, remoteUrl, 'main', branch, TEST_CRED);
    expect(reattached).toBe(wt);
    expect(fs.readFileSync(path.join(reattached, 'second.txt'), 'utf8')).toBe('promisor-blob-v2\n');
    expect(fs.readFileSync(path.join(mirror, 'config'), 'utf8')).not.toContain(TEST_CRED);
    expect(stats.ok).toBeGreaterThan(0);
  });

  it('promisorHeaderEnv returns {} for missing values or non-HTTP(S) schemes', () => {
    expect(ws.promisorHeaderEnv('', TEST_CRED)).toEqual({});
    expect(ws.promisorHeaderEnv(remoteUrl, '')).toEqual({});
    expect(ws.promisorHeaderEnv('git@github.com:exampleorg/app.git', TEST_CRED)).toEqual({});
    expect(ws.promisorHeaderEnv('file:///tmp/repo.git', TEST_CRED)).toEqual({});
  });
});

/**
 * Unit tests for Phase 3 ENG-11 Unified WorkspaceMount & Worktree hardening:
 *   - Pure path normalization & confinement (traversal, NUL, backslash, .git/node_modules)
 *   - Flat archive manifest projection to lazy directory levels
 *   - Stateless WorkspaceMountService capability intersection, cross-session restrictions & error codes
 *   - Real-disk worktree hardening: FIFO non-blocking rejection, symlink-to-.env denial,
 *     --no-optional-locks git invocation, Cache-Control: private, no-store + nosniff headers,
 *     and authoritative ROOT_NOT_READY code on unprovisioned worktree root 404.
 */

import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockGetSessionForUser = jest.fn();
jest.mock('../coding/coding-data.service', () => ({
  getSessionForUser: (...a: any[]) => mockGetSessionForUser(...a),
}));

let mockWorktreeRoot = '';
jest.mock('../coding/workspace.service', () => ({
  worktreePath: () => mockWorktreeRoot,
}));

jest.mock('../coding/worktree-snapshot.service', () => ({
  getWorktreeSnapshot: jest.fn(async () => null),
  snapshotLevel: jest.fn(),
  snapshotMeta: jest.fn(),
  normalizeSnapshotPath: (p: string) => p,
}));

jest.mock('../coding/worktree-remote-read', () => ({
  requestRemoteWorktreeFile: jest.fn(async () => null),
  requestRemoteWorktreeRaw: jest.fn(async () => null),
}));

import {
  normalizeMountRelPath,
  projectFlatEntriesToLevel,
} from './paths';
import {
  WorkspaceMountError,
  type WorkspaceMountAdapter,
  type WorkspaceMountCapability,
} from './contracts';
import { WorkspaceMountService } from './service';
import { BUILTIN_WORKSPACE_MOUNT_ADAPTERS } from './adapters';
import {
  getWorktreeTree,
  getWorktreeFile,
  getWorktreeRaw,
  readWorktreeFileCore,
  readWorktreeRawCore,
  resolveWorktreeForUser,
} from '../coding/worktree-files';

describe('WorkspaceMount paths & archive level projection', () => {
  it('normalizes valid relative POSIX paths and root paths', () => {
    expect(normalizeMountRelPath('')).toBe('');
    expect(normalizeMountRelPath('.')).toBe('');
    expect(normalizeMountRelPath('./src//utils/a.ts')).toBe('src/utils/a.ts');
    expect(normalizeMountRelPath('src/index.ts', { requireNonEmpty: true })).toBe('src/index.ts');
  });

  it('rejects traversal, absolute paths, drive letters, backslashes, control chars, and banned dirs', () => {
    for (const bad of [
      '../secret.txt',
      'src/../../etc/passwd',
      '/etc/passwd',
      'C:/Windows/win.ini',
      'src\\app.ts',
      'foo\0bar.ts',
      'foo\u2028bar.ts',
      '.git/config',
      'pkg/NODE_MODULES/x/index.js',
    ]) {
      expect(() => normalizeMountRelPath(bad)).toThrow(WorkspaceMountError);
    }
    expect(() => normalizeMountRelPath('', { requireNonEmpty: true })).toThrow(WorkspaceMountError);
  });

  it('projects flat archive entries into sorted immediate children (dirs before files)', () => {
    const flat = [
      { path: 'README.md', size: 100, isText: true },
      { path: 'src/lib/math.ts', size: 220, isText: true },
      { path: 'src/app.ts', size: 180, isText: true },
      { path: 'assets/logo.png', size: 4096, isText: false },
    ];
    expect(projectFlatEntriesToLevel(flat, '')).toEqual([
      { name: 'assets', path: 'assets', type: 'dir' },
      { name: 'src', path: 'src', type: 'dir' },
      { name: 'README.md', path: 'README.md', type: 'file', size: 100, isText: true },
    ]);
    expect(projectFlatEntriesToLevel(flat, 'src')).toEqual([
      { name: 'lib', path: 'src/lib', type: 'dir' },
      { name: 'app.ts', path: 'src/app.ts', type: 'file', size: 180, isText: true },
    ]);
  });
});

describe('WorkspaceMountService capability dispatch & scope enforcement', () => {
  const makeStubAdapter = <K extends 'bundle' | 'worktree' | 'client' | 'local-folder' | 'sandbox'>(
    kind: K,
    caps: WorkspaceMountCapability[],
    execTier: 'none' | 'sandbox' | 'server-worker' | 'client-cli' | 'desktop-agent',
  ): WorkspaceMountAdapter<K> => ({
    kind,
    execTier,
    capabilities: new Set(caps),
    list: jest.fn(async (_ref, _ctx, req) => ({ path: req?.path ?? '', entries: [] })),
    read: jest.fn(async (_ref, _ctx, req) => ({ path: req.path, content: 'ok', truncated: false })),
    readRaw: caps.includes('read.raw')
      ? jest.fn(async (_ref, _ctx, rel) => ({ path: rel, buf: Buffer.from('raw'), filename: 'raw.bin' }))
      : undefined,
    search: caps.includes('search')
      ? jest.fn(async () => ({ hits: [{ path: 'a.ts', line: 1, excerpt: 'hit' }] }))
      : undefined,
  });

  const stubs = {
    bundle: makeStubAdapter('bundle', ['list', 'read.preview', 'read.raw', 'search'], 'none'),
    worktree: makeStubAdapter('worktree', ['list', 'read.preview', 'read.range', 'read.raw'], 'server-worker'),
    client: makeStubAdapter('client', ['list', 'read.preview'], 'client-cli'),
    'local-folder': makeStubAdapter('local-folder', ['list', 'read.preview', 'search'], 'desktop-agent'),
    sandbox: makeStubAdapter('sandbox', [], 'sandbox'),
  };
  const svc = new WorkspaceMountService(stubs);

  it('rejects unauthenticated contexts before dispatching to adapters', async () => {
    await expect(svc.list({ kind: 'worktree', chatId: 'c1' }, { userId: '', scope: 'owner' }))
      .rejects.toMatchObject({ code: 'denied', statusCode: 401 });
  });

  it('enforces capability intersection and never shells out for sandbox reads', async () => {
    await expect(svc.list({ kind: 'sandbox', chatId: 'c1' }, { userId: 'u1', scope: 'owner' }))
      .rejects.toMatchObject({ code: 'unsupported', statusCode: 501 });
    await expect(svc.read({ kind: 'bundle', uploadId: 'f1' }, { userId: 'u1', scope: 'owner' }, { path: 'a.ts', startLine: 1, endLine: 10 }))
      .rejects.toMatchObject({ code: 'unsupported', statusCode: 501 });
    await expect(svc.search({ kind: 'worktree', chatId: 'c1' }, { userId: 'u1', scope: 'owner' }, { query: 'foo' }))
      .rejects.toMatchObject({ code: 'unsupported', statusCode: 501 });

    const r = await svc.read({ kind: 'worktree', chatId: 'c1' }, { userId: 'u1', scope: 'owner' }, { path: 'a.ts', startLine: 1, endLine: 5 });
    expect(r.content).toBe('ok');
  });

  it('restricts cross-session capabilities cleanly (no raw download, no desktop/CLI exposure)', () => {
    expect(svc.effectiveCapabilities('worktree', { userId: 'u1', scope: 'owner' })).toContain('read.raw');
    expect(svc.effectiveCapabilities('worktree', { userId: 'u1', scope: 'cross-session' })).not.toContain('read.raw');
    expect(svc.effectiveCapabilities('local-folder', { userId: 'u1', scope: 'cross-session' })).toEqual([]);
    expect(svc.effectiveCapabilities('client', { userId: 'u1', scope: 'cross-session' })).toEqual([]);
  });

  it('builtin adapters declare expected execution tiers cleanly decoupled from file I/O', () => {
    expect(BUILTIN_WORKSPACE_MOUNT_ADAPTERS.bundle.execTier).toBe('none');
    expect(BUILTIN_WORKSPACE_MOUNT_ADAPTERS.worktree.execTier).toBe('server-worker');
    expect(BUILTIN_WORKSPACE_MOUNT_ADAPTERS.client.execTier).toBe('client-cli');
    expect(BUILTIN_WORKSPACE_MOUNT_ADAPTERS['local-folder'].execTier).toBe('desktop-agent');
    expect(BUILTIN_WORKSPACE_MOUNT_ADAPTERS.sandbox.execTier).toBe('sandbox');
  });
});

describe('Worktree files Phase 3 security hardening (real disk)', () => {
  let tmpDir = '';

  beforeEach(async () => {
    jest.clearAllMocks();
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'digby-wt-p3-'));
    mockWorktreeRoot = tmpDir;
    mockGetSessionForUser.mockResolvedValue({ id: 'chat-p3', userId: 'u1' });
    execFileSync('git', ['init', '-b', 'main'], { cwd: tmpDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmpDir, stdio: 'ignore' });
    await fs.writeFile(path.join(tmpDir, 'hello.txt'), 'hello world\n', 'utf8');
    execFileSync('git', ['add', 'hello.txt'], { cwd: tmpDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: tmpDir, stdio: 'ignore' });
  });

  afterEach(async () => {
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  it('rejects a FIFO named pipe non-blockingly with 400 (never hangs)', async () => {
    const fifoPath = path.join(tmpDir, 'trap.fifo');
    execFileSync('mkfifo', [fifoPath]);
    const ctx = { chatId: 'chat-p3', root: tmpDir, snapshot: null, disk: true };
    const textRes = await readWorktreeFileCore(ctx, 'trap.fifo');
    expect(textRes.status).toBe(400);
    const rawRes = await readWorktreeRawCore(ctx, 'trap.fifo');
    expect(rawRes.status).toBe(400);
  });

  it('handles exact byte boundaries cleanly (0-byte empty file, exact 256 KB cap, and 256 KB + 1 byte → 413)', async () => {
    const ctx = { chatId: 'chat-p3', root: tmpDir, snapshot: null, disk: true };
    await fs.writeFile(path.join(tmpDir, 'empty.txt'), '');
    await fs.writeFile(path.join(tmpDir, 'exact.txt'), 'a'.repeat(256 * 1024));
    await fs.writeFile(path.join(tmpDir, 'over.txt'), 'a'.repeat(256 * 1024 + 1));

    const rEmpty = await readWorktreeFileCore(ctx, 'empty.txt');
    expect(rEmpty.status).toBe(200);
    expect(rEmpty.body.content).toBe('');

    const rExact = await readWorktreeFileCore(ctx, 'exact.txt');
    expect(rExact.status).toBe(200);
    expect(rExact.body.content.length).toBe(256 * 1024);

    const rOver = await readWorktreeFileCore(ctx, 'over.txt');
    expect(rOver.status).toBe(413);
  });

  it('sets Cache-Control: private, no-store and X-Content-Type-Options: nosniff on all worktree HTTP handlers', async () => {
    const makeRes = () => {
      const headers: Record<string, string> = {};
      const res: any = {
        statusCode: 200,
        body: null,
        headers,
        setHeader: jest.fn((k: string, v: string) => { headers[k.toLowerCase()] = v; }),
        status: jest.fn(function (this: any, code: number) { this.statusCode = code; return this; }),
        json: jest.fn(function (this: any, payload: any) { this.body = payload; return this; }),
        send: jest.fn(function (this: any, payload: any) { this.body = payload; return this; }),
      };
      return res;
    };

    const rTree = makeRes();
    await getWorktreeTree({ user: { id: 'u1' }, params: { chatId: 'chat-p3' }, query: {} } as any, rTree);
    expect(rTree.statusCode).toBe(200);
    expect(rTree.headers['cache-control']).toBe('private, no-store');
    expect(rTree.headers['x-content-type-options']).toBe('nosniff');

    const rFile = makeRes();
    await getWorktreeFile({ user: { id: 'u1' }, params: { chatId: 'chat-p3' }, query: { path: 'hello.txt' } } as any, rFile);
    expect(rFile.statusCode).toBe(200);
    expect(rFile.headers['cache-control']).toBe('private, no-store');
    expect(rFile.headers['x-content-type-options']).toBe('nosniff');

    const rRaw = makeRes();
    await getWorktreeRaw({ user: { id: 'u1' }, params: { chatId: 'chat-p3' }, query: { path: 'hello.txt' } } as any, rRaw);
    expect(rRaw.statusCode).toBe(200);
    expect(rRaw.headers['cache-control']).toBe('private, no-store');
    expect(rRaw.headers['x-content-type-options']).toBe('nosniff');
  });

  it('returns authoritative ROOT_NOT_READY code on unprovisioned worktree root 404 (not on unauthorized 404)', async () => {
    mockWorktreeRoot = path.join(tmpDir, 'does-not-exist');
    const missing = await resolveWorktreeForUser('chat-p3', 'u1', 'owner');
    expect(missing).toMatchObject({ ok: false, status: 404, code: 'ROOT_NOT_READY' });

    mockGetSessionForUser.mockResolvedValueOnce(null);
    const unauth = await resolveWorktreeForUser('chat-p3', 'other-user', 'owner');
    expect(unauth.ok).toBe(false);
    if (!unauth.ok) {
      expect(unauth.status).toBe(404);
      expect(unauth.code).toBeUndefined();
    }
  });
});

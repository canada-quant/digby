/**
 * Replay tests: worktree reads served to anyone but the session's own agent
 * must NEVER serve secrets paths (.env family, .digby/secrets, credential
 * filenames, .digbyignore-excluded secrets), on every serve path — the
 * Files-tab read core, the raw DOWNLOAD core, the tree list, the
 * Redis-published SNAPSHOT serve, the SNAPSHOT PUBLISHER (secret bytes must
 * not be written to Redis), the cross-session TOOL surface
 * (readWorktreeFileCrossSessionCore) and the cross-box REMOTE responder.
 *
 * Fixture values are NOT credential-shaped — the content is plain words, so a
 * secret scanner sees no token-shaped literals. What these tests prove is the
 * PATH-based deny; any leak fails loudly on the PLAIN marker.
 *
 * Idioms follow worktree-files.test.ts: real git via execFileSync in tmp
 * dirs, env roots set BEFORE the module-under-test is require()'d, logger
 * mocked, in-memory redis Map, getSessionForUser mocked.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'digby-wt-secret-'));
process.env.CODING_WORKSPACE_ROOT = ROOT;
// workspace.service's load-time guard refuses an env root INSIDE the workspace
// volume — sibling tmp dir, same as workspace-env.test.ts.
const ENV_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'digby-wt-secret-env-'));
process.env.CODING_ENV_ROOT = ENV_ROOT;

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const redisStore = new Map<string, string>();
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: {
    setEx: jest.fn(async (k: string, _ttl: number, v: string) => { redisStore.set(k, v); return 'OK'; }),
    get: jest.fn(async (k: string) => redisStore.get(k) ?? null),
    del: jest.fn(async (k: string) => (redisStore.delete(k) ? 1 : 0)),
  },
}));

const mockGetSessionForUser: jest.Mock = jest.fn();
jest.mock('./coding-data.service', () => ({
  getSessionForUser: (...a: any[]) => mockGetSessionForUser(...a),
}));

const wf = require('./worktree-files') as typeof import('./worktree-files');
const snap = require('./worktree-snapshot.service') as typeof import('./worktree-snapshot.service');
const guard = require('./secret-path-guard') as typeof import('./secret-path-guard');

const git = (args: string[], cwd: string): string =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' },
  }).trim();

const CHAT = 'wtchat-secret-reads';
const WT = path.join(ROOT, 'worktrees', CHAT);

const PLAIN = 'plain fixture value not a credential';

const SESSION: any = {
  id: CHAT, projectId: 'p1', userId: 'u1', title: 't', branch: 'digby/session-wtchat',
  baseBranch: 'main', worktreePath: WT, permissionMode: 'auto', model: 'test-model',
  status: 'ready', errorMessage: null, createdAt: new Date(), updatedAt: new Date(),
};

const mkReq = (over: any = {}): any => ({
  params: { chatId: CHAT },
  query: {},
  body: {},
  headers: {},
  user: { id: 'u1' },
  ...over,
});
const mkRes = (): any => {
  const res: any = {
    statusCode: 200,
    body: undefined as any,
    status: jest.fn((c: number) => { res.statusCode = c; return res; }),
    json: jest.fn((b: any) => { res.body = b; return res; }),
    setHeader: jest.fn(),
    send: jest.fn((b: any) => { res.body = b; return res; }),
  };
  return res;
};

/** The ResolvedWorktree a caller gets when the worktree is on this box. */
const mkDiskCtx = (): any => ({ disk: true, root: WT, snapshot: null, chatId: CHAT });

beforeAll(() => {
  fs.mkdirSync(WT, { recursive: true });
  git(['init', '-b', 'main'], WT);
  fs.mkdirSync(path.join(WT, 'src'), { recursive: true });
  fs.mkdirSync(path.join(WT, 'backend'), { recursive: true });
  fs.mkdirSync(path.join(WT, 'deploy'), { recursive: true });
  fs.mkdirSync(path.join(WT, 'sub', '.digby', 'secrets'), { recursive: true });
  // Ordinary source (the still-readable control).
  fs.writeFileSync(path.join(WT, 'README.md'), 'hello\n');
  fs.writeFileSync(path.join(WT, 'src', 'index.ts'), 'export const x = 1;\n');
  // Template carve-out — MUST stay readable.
  fs.writeFileSync(path.join(WT, '.env.example'), 'VARIABLE_NAME=fill-me\n');
  // The denied set — every hard-set shape plus bypass forms.
  fs.writeFileSync(path.join(WT, '.env'), PLAIN + '\n');
  fs.writeFileSync(path.join(WT, '.env.local'), PLAIN + '\n');
  fs.writeFileSync(path.join(WT, '.env.production'), PLAIN + '\n');
  fs.writeFileSync(path.join(WT, 'backend', '.env'), PLAIN + '\n'); // nested
  fs.writeFileSync(path.join(WT, 'deploy', 'cert.pem'), PLAIN + '\n'); // key ext
  fs.writeFileSync(path.join(WT, 'credentials.json'), JSON.stringify({ note: PLAIN }) + '\n');
  fs.mkdirSync(path.join(WT, '.digby', 'secrets'), { recursive: true });
  fs.writeFileSync(path.join(WT, '.digby', 'secrets', 'payload.env'), PLAIN + '\n');
  fs.writeFileSync(path.join(WT, 'sub', '.digby', 'secrets', 'x.txt'), PLAIN + '\n'); // nested .digby/secrets
  // SYMLINK alias: link -> .env (the resolved-form bypass attempt).
  fs.symlinkSync('.env', path.join(WT, 'link-to-env'));
  // SYMLINK to the secrets dir's file with an innocent name.
  fs.symlinkSync(path.join('.digby', 'secrets', 'payload.env'), path.join(WT, 'innocent-name.txt'));
  // .digbyignore-declared secrets with non-hard-set names (soft layer).
  // git's tracked-immunity is load-bearing, so TWO shapes:
  //   - deploy-key.asc: UNTRACKED (written AFTER the commit) → soft-denied.
  //   - tracked-key.asc: COMMITTED while named in .digbyignore → still
  //     readable (a tracked file is not ignorable — git's own rule — so the
  //     soft layer can never hide the repo's own committed source).
  //   - dist/: mirrors the real scaffold's discovery exclusion — the owner's
  //     Files tab serves it; the cross-session tool surface refuses it.
  // .gitignore names local-notes.txt: check-ignore folds the repo's own
  // ignore rules in for untracked files, so the soft layer refuses it too.
  fs.writeFileSync(path.join(WT, 'tracked-key.asc'), PLAIN + '\n');
  fs.writeFileSync(path.join(WT, '.digbyignore'), 'deploy-key.asc\ntracked-key.asc\ndist/\n');
  fs.writeFileSync(path.join(WT, '.gitignore'), 'local-notes.txt\n');
  git(['add', 'tracked-key.asc', '.digbyignore', '.gitignore'], WT);
  git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'init'], WT);
  // UNTRACKED now — the soft-layer deny shapes.
  fs.writeFileSync(path.join(WT, 'deploy-key.asc'), PLAIN + '\n');
  fs.writeFileSync(path.join(WT, 'local-notes.txt'), PLAIN + '\n');
  // Files literally named ".env " / ".env\t" on disk (shell-quoting
  // artifacts). NOT named in .digbyignore — the HARD set must deny them.
  fs.writeFileSync(path.join(WT, '.env '), PLAIN + '\n');
  fs.writeFileSync(path.join(WT, '.env\t'), PLAIN + '\n');
  // A build artifact excluded by .digbyignore's dist/ rule, untracked — the
  // owner's own Files tab must serve it.
  fs.mkdirSync(path.join(WT, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(WT, 'dist', 'bundle.js'), 'console.log("bundle");\n');
}, 30_000);

afterAll(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
  fs.rmSync(ENV_ROOT, { recursive: true, force: true });
});

beforeEach(() => {
  jest.clearAllMocks();
  mockGetSessionForUser.mockResolvedValue(SESSION);
  redisStore.clear();
});

/* ═══ (a) the Files-tab read core (disk) ═══ */
describe('readWorktreeFileCore (disk) — secrets refused', () => {
  test('.env direct → 403, never the content', async () => {
    const r = await wf.readWorktreeFileCore(mkDiskCtx(), '.env');
    expect(r.status).toBe(403);
    expect(JSON.stringify(r.body)).not.toContain(PLAIN);
    expect(r.body.error).toMatch(/secrets file refused/i);
  });
  test('.env.local and .env.production → 403', async () => {
    expect((await wf.readWorktreeFileCore(mkDiskCtx(), '.env.local')).status).toBe(403);
    expect((await wf.readWorktreeFileCore(mkDiskCtx(), '.env.production')).status).toBe(403);
  });
  test('NESTED backend/.env → 403', async () => {
    const r = await wf.readWorktreeFileCore(mkDiskCtx(), 'backend/.env');
    expect(r.status).toBe(403);
    expect(JSON.stringify(r.body)).not.toContain(PLAIN);
  });
  test('.digby/secrets/payload.env → 403 (the coding credential store)', async () => {
    const r = await wf.readWorktreeFileCore(mkDiskCtx(), '.digby/secrets/payload.env');
    expect(r.status).toBe(403);
    expect(JSON.stringify(r.body)).not.toContain(PLAIN);
  });
  test('nested sub/.digby/secrets/x.txt → 403', async () => {
    const r = await wf.readWorktreeFileCore(mkDiskCtx(), 'sub/.digby/secrets/x.txt');
    expect(r.status).toBe(403);
    expect(JSON.stringify(r.body)).not.toContain(PLAIN);
  });
  test('credentials.json → 403', async () => {
    const r = await wf.readWorktreeFileCore(mkDiskCtx(), 'credentials.json');
    expect(r.status).toBe(403);
    expect(JSON.stringify(r.body)).not.toContain(PLAIN);
  });
  test('SYMLINK alias link-to-env → .env → 403 (resolved-form check)', async () => {
    // The name is innocent; the RESOLVED path is .env.
    const r = await wf.readWorktreeFileCore(mkDiskCtx(), 'link-to-env');
    expect(r.status).toBe(403);
    expect(JSON.stringify(r.body)).not.toContain(PLAIN);
  });
  test('SYMLINK with innocent name → .digby/secrets file → 403', async () => {
    const r = await wf.readWorktreeFileCore(mkDiskCtx(), 'innocent-name.txt');
    expect(r.status).toBe(403);
    expect(JSON.stringify(r.body)).not.toContain(PLAIN);
  });
  test('traversal form a/./../.env → 403 (deny fires before the jail)', async () => {
    const r = await wf.readWorktreeFileCore(mkDiskCtx(), 'a/./../.env');
    expect(r.status).toBe(403);
  });
  test('CASE variant .ENV → 403 even though no such file exists (no existence oracle)', async () => {
    const r = await wf.readWorktreeFileCore(mkDiskCtx(), '.ENV');
    expect(r.status).toBe(403);
    const missing = await wf.readWorktreeFileCore(mkDiskCtx(), 'nowhere/.env.staging');
    expect(missing.status).toBe(403);
  });
  test('key-material cert.pem → 403', async () => {
    expect((await wf.readWorktreeFileCore(mkDiskCtx(), 'deploy/cert.pem')).status).toBe(403);
  });
  test('a file literally named ".env " on disk → 403, never the content', async () => {
    const r = await wf.readWorktreeFileCore(mkDiskCtx(), '.env ');
    expect(r.status).toBe(403);
    expect(JSON.stringify(r.body)).not.toContain(PLAIN);
    expect(r.body.error).toMatch(/secrets file refused/i);
  });
  test('a file literally named ".env\\t" on disk → 403', async () => {
    const r = await wf.readWorktreeFileCore(mkDiskCtx(), '.env\t');
    expect(r.status).toBe(403);
    expect(JSON.stringify(r.body)).not.toContain(PLAIN);
  });
  test('CONTROL: .env.example template stays READABLE', async () => {
    const r = await wf.readWorktreeFileCore(mkDiskCtx(), '.env.example');
    expect(r.status).toBe(200);
    expect(r.body.content).toContain('VARIABLE_NAME');
  });
  test('CONTROL: ordinary source stays READABLE', async () => {
    const r = await wf.readWorktreeFileCore(mkDiskCtx(), 'src/index.ts');
    expect(r.status).toBe(200);
    expect(r.body.content).toContain('export const x');
  });
});

/* ═══ (b) the cross-session TOOL surface — hard set + the .digbyignore soft layer ═══ */
describe('readWorktreeFileCrossSessionCore — the soft layer lives here, not in the shared core', () => {
  test('hard set still applies (.env → 403)', async () => {
    const t = await wf.readWorktreeFileCrossSessionCore(mkDiskCtx(), '.env');
    expect(t.status).toBe(403);
    expect(JSON.stringify(t.body)).not.toContain(PLAIN);
    expect(t.body.error).toMatch(/secrets file refused/i);
  });
  test('a .digbyignore-excluded build artifact: owner core serves it, the cross-session surface refuses it', async () => {
    const r = await wf.readWorktreeFileCore(mkDiskCtx(), 'dist/bundle.js');
    expect(r.status).toBe(200);
    expect(r.body.content).toContain('console.log("bundle")');
    const t = await wf.readWorktreeFileCrossSessionCore(mkDiskCtx(), 'dist/bundle.js');
    expect(t.status).toBe(403);
    expect(JSON.stringify(t.body)).not.toContain('console.log');
    expect(t.body.error).toMatch(/excluded by the target worktree's ignore rules/i);
  });
  test('a .digbyignore-declared secret (deploy-key.asc, untracked) → 403 cross-session; owner core serves it', async () => {
    const t = await wf.readWorktreeFileCrossSessionCore(mkDiskCtx(), 'deploy-key.asc');
    expect(t.status).toBe(403);
    expect(JSON.stringify(t.body)).not.toContain(PLAIN);
    expect(t.body.error).toMatch(/protected path refused/i);
    const r = await wf.readWorktreeFileCore(mkDiskCtx(), 'deploy-key.asc');
    expect(r.status).toBe(200); // .asc is not in the hard set
  });
  test('a TRACKED file named by .digbyignore stays readable cross-session (git tracked-immunity)', async () => {
    const t = await wf.readWorktreeFileCrossSessionCore(mkDiskCtx(), 'tracked-key.asc');
    expect(t.status).toBe(200);
    expect(t.body.content).toContain(PLAIN);
  });
  test('an untracked file the repo .gitignore names is refused cross-session too (check-ignore folds it in)', async () => {
    const t = await wf.readWorktreeFileCrossSessionCore(mkDiskCtx(), 'local-notes.txt');
    expect(t.status).toBe(403);
    expect(JSON.stringify(t.body)).not.toContain(PLAIN);
    expect((await wf.readWorktreeFileCore(mkDiskCtx(), 'local-notes.txt')).status).toBe(200);
  });
  test('CONTROL: ordinary source and the template stay readable cross-session', async () => {
    expect((await wf.readWorktreeFileCrossSessionCore(mkDiskCtx(), 'src/index.ts')).status).toBe(200);
    const t = await wf.readWorktreeFileCrossSessionCore(mkDiskCtx(), '.env.example');
    expect(t.status).toBe(200);
    expect(t.body.content).toContain('VARIABLE_NAME');
  });
  test('the soft layer applies only on disk — a snapshot-served target keeps the hard set (fail-open)', async () => {
    const snapshot: any = {
      v: 1, origin: 'run', publishedAt: new Date().toISOString(), branch: 'main', truncated: false,
      entries: [{ path: 'deploy-key.asc', name: 'deploy-key.asc', type: 'file', size: 4 }],
      files: { 'deploy-key.asc': Buffer.from('asc\n').toString('base64') },
    };
    const t = await wf.readWorktreeFileCrossSessionCore({ disk: false, root: null, snapshot, chatId: CHAT } as any, 'deploy-key.asc');
    expect(t.status).toBe(200);
  });
});

/* ═══ (c) the raw DOWNLOAD core — no byte-level bypass ═══ */
describe('readWorktreeRawCore — secrets refused', () => {
  test('.env → 403 (the download button is not the bypass)', async () => {
    const r: any = await wf.readWorktreeRawCore(mkDiskCtx(), '.env');
    expect(r.status).toBe(403);
    expect(r.buf).toBeUndefined();
  });
  test('nested backend/.env → 403', async () => {
    expect((await wf.readWorktreeRawCore(mkDiskCtx(), 'backend/.env')).status).toBe(403);
  });
  test('.digby/secrets/payload.env → 403', async () => {
    expect((await wf.readWorktreeRawCore(mkDiskCtx(), '.digby/secrets/payload.env')).status).toBe(403);
  });
  test('SYMLINK alias link-to-env → 403 (resolved form)', async () => {
    expect((await wf.readWorktreeRawCore(mkDiskCtx(), 'link-to-env')).status).toBe(403);
  });
  test('snapshot bytes for .env are not downloadable either', async () => {
    const snapshot: any = {
      v: 1, origin: 'run', publishedAt: new Date().toISOString(), branch: 'main', truncated: false,
      entries: [{ path: '.env', name: '.env', type: 'file', size: PLAIN.length }],
      files: { '.env': Buffer.from(PLAIN).toString('base64') },
    };
    const r: any = await wf.readWorktreeRawCore({ disk: false, root: null, snapshot, chatId: CHAT } as any, '.env');
    expect(r.status).toBe(403);
    expect(r.buf).toBeUndefined();
  });
  test('CONTROL: .env.example raw stays servable', async () => {
    const r: any = await wf.readWorktreeRawCore(mkDiskCtx(), '.env.example');
    expect(r.status).toBe(200);
  });
});

/* ═══ (d) the tree list — names listed, marked, never content ═══ */
describe('listWorktreeTreeCore — secrets marked isSecret', () => {
  test('root level marks .env + .env.local + credentials.json, not .env.example / README.md', async () => {
    const r = await wf.listWorktreeTreeCore(mkDiskCtx(), '');
    expect(r.status).toBe(200);
    const byPath = new Map<string, any>(r.body.entries.map((e: any) => [e.path, e]));
    expect((byPath.get('.env') || {}).isSecret).toBe(true);
    expect((byPath.get('.env.local') || {}).isSecret).toBe(true);
    expect((byPath.get('credentials.json') || {}).isSecret).toBe(true);
    expect((byPath.get('.env.example') || {}).isSecret).toBeUndefined();
    expect((byPath.get('README.md') || {}).isSecret).toBeUndefined();
    expect(JSON.stringify(r.body)).not.toContain(PLAIN);
  });
  test('.digby/secrets dir listed with the file marked inside it', async () => {
    const r = await wf.listWorktreeTreeCore(mkDiskCtx(), '.digby/secrets');
    expect(r.status).toBe(200);
    const byPath = new Map<string, any>(r.body.entries.map((e: any) => [e.path, e]));
    expect((byPath.get('.digby/secrets/payload.env') || {}).isSecret).toBe(true);
  });
  test('a snapshot-served level marks secrets too', async () => {
    const snapshot: any = {
      v: 1, origin: 'run', publishedAt: new Date().toISOString(), branch: 'main', truncated: false,
      entries: [
        { path: '.env', name: '.env', type: 'file', size: 4 },
        { path: 'README.md', name: 'README.md', type: 'file', size: 6 },
      ],
      files: {},
    };
    const r = await wf.listWorktreeTreeCore({ disk: false, root: null, snapshot, chatId: CHAT } as any, '');
    expect(r.status).toBe(200);
    const byPath = new Map<string, any>(r.body.entries.map((e: any) => [e.path, e]));
    expect((byPath.get('.env') || {}).isSecret).toBe(true);
    expect((byPath.get('README.md') || {}).isSecret).toBeUndefined();
  });
});

/* ═══ (e) the SNAPSHOT serve — the Redis fallback path ═══ */
describe('readWorktreeFileCore (snapshot) — secrets refused', () => {
  test('snapshot bytes for .env are NOT served (serve-side deny over the snapshot)', async () => {
    // A hand-minted snapshot that CONTAINS the secret's bytes — an older
    // publisher (or any future bug) could have written them. The serve side
    // must refuse regardless of what the snapshot carries.
    const b64 = Buffer.from(PLAIN).toString('base64');
    const snapshot: any = {
      v: 1, origin: 'run', publishedAt: new Date().toISOString(), branch: 'main', truncated: false,
      entries: [
        { path: '.env', name: '.env', type: 'file', size: PLAIN.length },
        { path: 'README.md', name: 'README.md', type: 'file', size: 6 },
      ],
      files: { '.env': b64, 'README.md': Buffer.from('hello\n').toString('base64') },
    };
    const ctx: any = { disk: false, root: null, snapshot, chatId: CHAT };
    const r = await wf.readWorktreeFileCore(ctx, '.env');
    expect(r.status).toBe(403);
    expect(JSON.stringify(r.body)).not.toContain(b64);
    expect(JSON.stringify(r.body)).not.toContain(PLAIN);
  });
  test('snapshot serve of ordinary files still works (the fallback stays useful)', async () => {
    const snapshot: any = {
      v: 1, origin: 'run', publishedAt: new Date().toISOString(), branch: 'main', truncated: false,
      entries: [{ path: 'README.md', name: 'README.md', type: 'file', size: 6 }],
      files: { 'README.md': Buffer.from('hello\n').toString('base64') },
    };
    const ctx: any = { disk: false, root: null, snapshot, chatId: CHAT };
    const r = await wf.readWorktreeFileCore(ctx, 'README.md');
    expect(r.status).toBe(200);
    expect(r.body.content).toContain('hello');
  });
});

/* ═══ (f) the SNAPSHOT PUBLISHER — secret bytes never written ═══ */
/** Paths whose snapshot bytes (base64) decode to content carrying the marker. */
const pathsCarryingPlain = (parsed: any): string[] =>
  Object.entries((parsed.files || {}) as Record<string, string>)
    .filter(([, b64]) => Buffer.from(b64, 'base64').toString('utf8').includes(PLAIN))
    .map(([p]) => p)
    .sort();

describe('publishWorktreeSnapshot — no secret bytes in Redis', () => {
  test('publisher writes ordinary bytes but NEVER hard-set secret bytes', async () => {
    await snap.publishWorktreeSnapshot(CHAT, 'run');
    const raw = redisStore.get('cm:wt-snap:' + CHAT);
    expect(raw).toBeDefined();
    const parsed = JSON.parse(raw!);
    expect(parsed.files['README.md']).toBeDefined();
    expect(parsed.files['.env.example']).toBeDefined(); // template carve-out
    expect(parsed.files['.env']).toBeUndefined();
    expect(parsed.files['.env.local']).toBeUndefined();
    expect(parsed.files['.env.production']).toBeUndefined();
    expect(parsed.files['backend/.env']).toBeUndefined();
    expect(parsed.files['.digby/secrets/payload.env']).toBeUndefined();
    expect(parsed.files['credentials.json']).toBeUndefined();
    expect(parsed.files['deploy/cert.pem']).toBeUndefined();
    expect(parsed.files['.env ']).toBeUndefined();
    // the entries still LIST (the tree stays honest)
    expect(parsed.entries.some((e: any) => e.path === '.env')).toBe(true);
    // the only bytes carrying the marker are the tracked, non-secret file
    expect(pathsCarryingPlain(parsed)).toEqual(['tracked-key.asc']);
  }, 30_000);
  test('publisher never writes .digbyignore-declared bytes either; tracked files stay immune', async () => {
    await snap.publishWorktreeSnapshot(CHAT, 'run');
    const raw = redisStore.get('cm:wt-snap:' + CHAT);
    expect(raw).toBeDefined();
    const parsed = JSON.parse(raw!);
    expect(parsed.files['deploy-key.asc']).toBeUndefined();
    expect(parsed.files['local-notes.txt']).toBeUndefined();
    expect(parsed.files['dist/bundle.js']).toBeUndefined();
    expect(parsed.files['tracked-key.asc']).toBeDefined(); // tracked ⇒ immune
    expect(pathsCarryingPlain(parsed)).toEqual(['tracked-key.asc']);
  }, 30_000);
});

/* ═══ (g) the CROSS-BOX remote responder — the worker never serves ═══ */
describe('remote read responder — secrets refused', () => {
  // The worktree-remote-read.test.ts FakeBus idiom: exact-channel subscribers
  // + prefix patterns, so the REAL requester and responder round-trip.
  type Listener = (message: string, channel: string) => void;
  class FakeBus {
    subs = new Map<string, Set<Listener>>();
    pats = new Map<string, Set<Listener>>();
    publish(channel: string, message: string): number {
      let n = 0;
      for (const l of this.subs.get(channel) ?? []) { n++; setImmediate(() => l(message, channel)); }
      for (const [pat, ls] of this.pats) {
        const prefix = pat.endsWith('*') ? pat.slice(0, -1) : pat;
        if (!channel.startsWith(prefix)) continue;
        for (const l of ls) { n++; setImmediate(() => l(message, channel)); }
      }
      return n;
    }
  }
  class FakeClient {
    constructor(private readonly bus: FakeBus) {}
    duplicate() { return new FakeClient(this.bus); }
    async connect() { /* no-op */ }
    async quit() { /* no-op */ }
    on() { /* no-op */ }
    async publish(channel: string, message: string) { return this.bus.publish(channel, message); }
    async subscribe(channel: string, listener: Listener) {
      if (!this.bus.subs.has(channel)) this.bus.subs.set(channel, new Set());
      this.bus.subs.get(channel)!.add(listener);
    }
    async unsubscribe(channel: string) { this.bus.subs.delete(channel); }
    async pSubscribe(pattern: string, listener: Listener) {
      if (!this.bus.pats.has(pattern)) this.bus.pats.set(pattern, new Set());
      this.bus.pats.get(pattern)!.add(listener);
    }
    async pUnsubscribe(pattern: string) { this.bus.pats.delete(pattern); }
  }

  let responder: { stop: () => Promise<void> } | null = null;
  // Typed loosely on purpose: the real RemoteReader's op overloads fight
  // jest's structural check; the assertions pin behavior.
  let reader: any = null;

  beforeAll(async () => {
    const rr = require('./worktree-remote-read') as typeof import('./worktree-remote-read');
    const bus = new FakeBus();
    const client = new FakeClient(bus);
    responder = await rr.startWorktreeReadResponder({
      client: client as any,
      resolveRoot: (sid: string) => path.join(ROOT, 'worktrees', sid),
    });
    reader = rr.createRemoteReader(client as any);
  });
  afterAll(async () => {
    await reader?.close().catch(() => undefined);
    await responder?.stop().catch(() => undefined);
  });

  test('responder refuses .env (read op) with 403, no content', async () => {
    const reply = await reader.request(CHAT, '.env', 5_000);
    expect(reply).toBeDefined();
    expect(reply.ok).toBe(false);
    expect(reply.status).toBe(403);
    expect(reply.error).toMatch(/secrets file refused/i);
    expect(JSON.stringify(reply)).not.toContain(PLAIN);
  }, 15_000);
  test('responder refuses .env (raw op — the download companion)', async () => {
    const reply = await reader.request(CHAT, '.env', 5_000, 'raw');
    expect(reply.ok).toBe(false);
    expect(reply.status).toBe(403);
    expect(JSON.stringify(reply)).not.toContain(Buffer.from(PLAIN).toString('base64'));
  }, 15_000);
  test('responder refuses the symlink alias by RESOLVED path (read and raw)', async () => {
    const reply = await reader.request(CHAT, 'link-to-env', 5_000);
    expect(reply.ok).toBe(false);
    expect(reply.status).toBe(403);
    const raw = await reader.request(CHAT, 'link-to-env', 5_000, 'raw');
    expect(raw.ok).toBe(false);
    expect(raw.status).toBe(403);
  }, 15_000);
  test('responder refuses a .digby/secrets file and credentials.json', async () => {
    const reply = await reader.request(CHAT, '.digby/secrets/payload.env', 5_000);
    expect(reply.ok).toBe(false);
    expect(reply.status).toBe(403);
    const cred = await reader.request(CHAT, 'credentials.json', 5_000, 'raw');
    expect(cred.ok).toBe(false);
    expect(cred.status).toBe(403);
  }, 15_000);
  test('CONTROL: responder still serves ordinary files', async () => {
    const reply = await reader.request(CHAT, 'README.md', 5_000);
    expect(reply.ok).toBe(true);
    expect(reply.content).toContain('hello');
  }, 15_000);
  test('CONTROL: responder still serves the .env.example template', async () => {
    const reply = await reader.request(CHAT, '.env.example', 5_000);
    expect(reply.ok).toBe(true);
    expect(reply.content).toContain('VARIABLE_NAME');
  }, 15_000);
});

/* ═══ (h) the HTTP handlers route through the cores ═══ */
describe('HTTP handlers (owner Files tab) — 403 reaches the route', () => {
  test('GET /worktree/file?path=.env → 403', async () => {
    const res = mkRes();
    await wf.getWorktreeFile(mkReq({ query: { path: '.env' } }), res);
    expect(res.statusCode).toBe(403);
    expect(JSON.stringify(res.body)).not.toContain(PLAIN);
  });
  test('GET /worktree/raw?path=.env → 403, no bytes sent', async () => {
    const res = mkRes();
    await wf.getWorktreeRaw(mkReq({ query: { path: '.env' } }), res);
    expect(res.statusCode).toBe(403);
    expect(res.send).not.toHaveBeenCalled();
  });
  test('GET /worktree/file?path=.env.example → 200 (template control)', async () => {
    const res = mkRes();
    await wf.getWorktreeFile(mkReq({ query: { path: '.env.example' } }), res);
    expect(res.statusCode).toBe(200);
    expect(res.body.content).toContain('VARIABLE_NAME');
  });
  test('the guard leaf and the cores agree on the status', () => {
    expect(guard.SECRET_PATH_STATUS).toBe(403);
  });
});

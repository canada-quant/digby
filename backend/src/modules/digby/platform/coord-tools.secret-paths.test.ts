/**
 * read_session_file / list_session_files against a REAL worktree: a project
 * member — viewer role included — resolves another user's session with
 * minAccess 'read'. That seam must never hand over the teammate's secrets
 * (.env family, .digby/secrets, credential files, .digbyignore-excluded
 * paths): the tool answers ok:false, reason 'refused', status 403, with an
 * honest message and no content. Ordinary files and templates stay readable.
 *
 * The coord-tools executor runs unmocked down to the real worktree-files
 * cores; only the session-access seam (getSessionForUser), Redis and the
 * logger are mocked. Fixture values are plain words, never credential-shaped.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'digby-coord-secret-'));
process.env.CODING_WORKSPACE_ROOT = ROOT;
const ENV_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'digby-coord-secret-env-'));
process.env.CODING_ENV_ROOT = ENV_ROOT;

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

// No snapshot and no cross-box responder: Redis answers nothing.
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: {
    setEx: jest.fn(async () => 'OK'),
    get: jest.fn(async () => null),
    del: jest.fn(async () => 0),
  },
}));

const TEAMMATE_CHAT = 'teammate-session-01';
const VIEWER = 'viewer-user-1';
const SESSION: any = {
  id: TEAMMATE_CHAT, projectId: 'shared-project', userId: 'owner-user-1', title: 't', branch: 'digby/session-x',
  baseBranch: 'main', permissionMode: 'auto', status: 'ready', errorMessage: null, createdAt: new Date(), updatedAt: new Date(),
};
// A VIEWER of the teammate's project: 'read' access only, never 'owner'.
const mockGetSessionForUser = jest.fn(async (chatId: string, userId: string, minAccess: string) =>
  (chatId === TEAMMATE_CHAT && userId === VIEWER && minAccess === 'read' ? SESSION : null));
jest.mock('../coding/coding-data.service', () => ({
  getSessionForUser: (...a: any[]) => (mockGetSessionForUser as any)(...a),
}));

const { executeCoordTool } = require('./coord-tools') as typeof import('./coord-tools');

const PLAIN = 'plain fixture value not a credential';
const WT = path.join(ROOT, 'worktrees', TEAMMATE_CHAT);
const git = (args: string[], cwd: string): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' } }).trim();

const run = async (name: 'read_session_file' | 'list_session_files', args: any): Promise<any> =>
  JSON.parse(await executeCoordTool({ sessionId: 'viewer-own-session', userId: VIEWER }, name, args, { platform: {} }));

beforeAll(() => {
  fs.mkdirSync(path.join(WT, 'backend'), { recursive: true });
  git(['init', '-b', 'main'], WT);
  fs.writeFileSync(path.join(WT, 'README.md'), 'hello\n');
  fs.writeFileSync(path.join(WT, '.env.example'), 'VARIABLE_NAME=fill-me\n');
  fs.writeFileSync(path.join(WT, '.env'), PLAIN + '\n');
  fs.writeFileSync(path.join(WT, 'backend', '.env.local'), PLAIN + '\n');
  fs.writeFileSync(path.join(WT, 'credentials.json'), JSON.stringify({ note: PLAIN }) + '\n');
  fs.mkdirSync(path.join(WT, '.digby', 'secrets'), { recursive: true });
  fs.writeFileSync(path.join(WT, '.digby', 'secrets', 'payload.env'), PLAIN + '\n');
  fs.symlinkSync('.env', path.join(WT, 'notes.txt'));
  fs.writeFileSync(path.join(WT, '.digbyignore'), 'private-notes.txt\n');
  git(['add', 'README.md', '.env.example', '.digbyignore'], WT);
  git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'init'], WT);
  fs.writeFileSync(path.join(WT, 'private-notes.txt'), PLAIN + '\n');
}, 30_000);

afterAll(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
  fs.rmSync(ENV_ROOT, { recursive: true, force: true });
});

describe('read_session_file — a viewer-role member never reads a teammate\'s secrets', () => {
  test('the viewer reaches the worktree through the member (read) seam', async () => {
    const r = await run('read_session_file', { chatId: TEAMMATE_CHAT, path: 'README.md' });
    expect(r).toMatchObject({ ok: true, path: 'README.md', content: 'hello\n', source: 'disk' });
    expect(mockGetSessionForUser).toHaveBeenCalledWith(TEAMMATE_CHAT, VIEWER, 'read');
  });

  test.each([
    ['.env'],
    ['backend/.env.local'],
    ['.digby/secrets/payload.env'],
    ['credentials.json'],
    ['notes.txt'], // symlink → .env, judged by the resolved path
    ['.ENV'], // case variant, refused whether or not it exists
  ])('%s → refused 403, no content', async (p) => {
    const r = await run('read_session_file', { chatId: TEAMMATE_CHAT, path: p });
    expect(r).toMatchObject({ ok: false, reason: 'refused', status: 403 });
    expect(r.message).toMatch(/secrets file refused/i);
    expect(r.content).toBeUndefined();
    expect(JSON.stringify(r)).not.toContain(PLAIN);
  });

  test('a path the teammate\'s .digbyignore excludes → refused 403 with the ignore-rules message', async () => {
    const r = await run('read_session_file', { chatId: TEAMMATE_CHAT, path: 'private-notes.txt' });
    expect(r).toMatchObject({ ok: false, reason: 'refused', status: 403 });
    expect(r.message).toMatch(/excluded by the target worktree's ignore rules/i);
    expect(JSON.stringify(r)).not.toContain(PLAIN);
  });

  test('the template stays readable', async () => {
    const r = await run('read_session_file', { chatId: TEAMMATE_CHAT, path: '.env.example' });
    expect(r).toMatchObject({ ok: true, content: 'VARIABLE_NAME=fill-me\n' });
  });
});

describe('list_session_files — names listed and marked, never content', () => {
  test('secrets carry isSecret:true; ordinary entries do not', async () => {
    const r = await run('list_session_files', { chatId: TEAMMATE_CHAT });
    expect(r.ok).toBe(true);
    const byPath = new Map<string, any>(r.entries.map((e: any) => [e.path, e]));
    expect(byPath.get('.env')?.isSecret).toBe(true);
    expect(byPath.get('credentials.json')?.isSecret).toBe(true);
    expect(byPath.get('README.md')?.isSecret).toBeUndefined();
    expect(byPath.get('.env.example')?.isSecret).toBeUndefined();
    expect(JSON.stringify(r)).not.toContain(PLAIN);
  });
});

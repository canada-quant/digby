/**
 * ENG-12 — coding tools on a CLIENT WORKSPACE, through the REAL executor
 * (executeCodingTool → client-workspace-tools.ts → the adapter) bridged to the
 * REAL Digby CLI executor (packages/digby-cli/src/local/executor.ts) on a temp
 * checkout. Pins: the tools act on the user's checkout, never on the server
 * scratch worktree; their envelopes match the server twins; server-only tools
 * are refused without sending an op; Plan / Ask modes gate BEFORE any op
 * leaves the server; the CLI's confinement and policy surface as tool failures.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../../../config/env', () => ({ __esModule: true, env: { NODE_ENV: 'test' } }));
jest.mock('../../../config/redis', () => ({ __esModule: true, default: { quit: jest.fn(), connect: jest.fn() } }));
// Import-time boundary mocks — the same discipline as tools.apply-patch.eng14.test.ts.
jest.mock('../platform/platform.service', () => ({ __esModule: true }));
jest.mock('../../../middleware/agent-auth', () => ({
  __esModule: true,
  AGENT_TOKEN_SCOPES: ['chats:read', 'chats:write', 'folders:read', 'folders:write', 'schedules:write', 'code:run'] as const,
}));
jest.mock('../feedback/feedback.service', () => ({
  __esModule: true,
  FEEDBACK_TYPES: ['feature_request', 'bug_report', 'general_feedback', 'mishap', 'enhancement', 'research_idea'],
}));
jest.mock('../memory/context-store', () => ({ __esModule: true, storeGet: jest.fn(async () => null), storePut: jest.fn(async () => {}) }));
jest.mock('./coding-retrieval.service', () => ({
  __esModule: true,
  searchMemory: jest.fn(async () => []), storeFindings: jest.fn(async () => 0),
  clearSessionMemory: jest.fn(async () => {}), buildSessionMemoryInventory: jest.fn(async () => ''),
}));
jest.mock('../platform/loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: jest.fn(),
  LOOP_METRIC_KINDS: { CODING_RETRIEVAL_USAGE: 'coding_retrieval_usage', CODING_RETRIEVAL_HITS: 'coding_retrieval_hits', MERGE_SIZE_GUARD: 'merge_size_guard' },
}));
jest.mock('./process.service', () => ({
  __esModule: true,
  startBackgroundProcess: jest.fn(), waitForProcessOutput: jest.fn(), readProcessOutput: jest.fn(),
  releaseHandle: jest.fn(), stopProcess: jest.fn(), listProcesses: jest.fn(), processSnapshot: jest.fn(() => []),
}));
jest.mock('./code-index.service', () => ({ __esModule: true, searchCodeSemantic: jest.fn(async () => []), kickCodeIndexSync: jest.fn() }));
jest.mock('./schedule.service', () => ({ __esModule: true, createSchedule: jest.fn() }));

import { executeCodingTool, ToolContext } from './tools';
import { executeClientWorkspaceTool } from './client-workspace-tools';
import { ClientWorkspace, deliverClientOpReply, registerClientPresence, type ClientWorkspaceStore, type ClientOpRequest } from './client-workspace';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';

// The CLI package lives outside backend/src (the tsc rootDir): load it untyped at run time.
const REPO = path.resolve(__dirname, '../../../../..');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { LocalExecutor } = require(path.join(REPO, 'packages/digby-cli/src/local/executor')) as { LocalExecutor: any };

function memoryStore(): ClientWorkspaceStore {
  const kv = new Map<string, string>();
  const lists = new Map<string, string[]>();
  return {
    async set(k, v) { kv.set(k, v); return 'OK'; },
    async get(k) { return kv.get(k) ?? null; },
    async del(k) { kv.delete(k); lists.delete(k); return 1; },
    async rPush(k, v) { const l = lists.get(k) ?? []; l.push(v); lists.set(k, l); return l.length; },
    async lPop(k) { const l = lists.get(k); return l?.length ? l.shift()! : null; },
    async expire() { return 1; },
  };
}

const CLIENT = 'cliToolsTest0123456';
const SESSION = 'sess-eng12-tools';
let CHECKOUT = '';
let SCRATCH = '';
let OUTSIDE = '';
let ops: ClientOpRequest[] = [];
const hasGit = (() => { try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
const posix = process.platform !== 'win32';

/** A client workspace whose ops are answered by the real CLI executor over CHECKOUT. */
async function bridgedWorkspace(policy = { allow: [] as string[], deny: ['sudo *', 'rm -rf /*'] }): Promise<ClientWorkspace> {
  const store = memoryStore();
  await registerClientPresence(SESSION, CLIENT, 60, store);
  const executor = await LocalExecutor.create({ root: CHECKOUT, policy, opTimeoutMs: 20_000 });
  return new ClientWorkspace({
    binding: { v: 1, clientId: CLIENT, root: '~/checkout', name: 'checkout', platform: process.platform, permissionAck: 'auto', opTimeoutMs: 20_000 },
    sessionId: SESSION, worktree: SCRATCH, store, pollMs: 2,
    emit: (type, data) => {
      if (type !== 'workspace_op') return;
      ops.push(data);
      void executor.handle(data).then((reply: any) => deliverClientOpReply(SESSION, CLIENT, data.opId, reply, store));
    },
  });
}

const mkCtx = (ws: ClientWorkspace, over: Partial<ToolContext> = {}): ToolContext => ({
  worktree: SCRATCH, sessionId: SESSION, userId: 'u1', permissionMode: 'auto',
  emit: jest.fn(), alwaysAllow: new Set<string>(),
  requestApproval: jest.fn(async () => 'allow' as const),
  execShell: ws.execShell, clientWorkspace: ws,
  ...over,
}) as unknown as ToolContext;
const read = (rel: string) => fs.readFile(path.join(CHECKOUT, rel), 'utf8');

beforeEach(async () => {
  ops = [];
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'eng12-tools-')));
  CHECKOUT = path.join(base, 'checkout');
  SCRATCH = path.join(base, 'scratch');
  OUTSIDE = path.join(base, 'outside');
  await fs.mkdir(path.join(CHECKOUT, 'src'), { recursive: true });
  await fs.mkdir(SCRATCH, { recursive: true });
  await fs.mkdir(OUTSIDE, { recursive: true });
  await fs.writeFile(path.join(CHECKOUT, 'src/app.ts'), 'export const answer = 41;\nexport const name = "app";\n');
  await fs.writeFile(path.join(CHECKOUT, 'README.md'), '# App\n');
  await fs.writeFile(path.join(OUTSIDE, 'secret.txt'), 'TOP SECRET\n');
});
afterEach(async () => {
  await fs.rm(path.dirname(CHECKOUT), { recursive: true, force: true });
});

describe('workspace tools act on the local checkout', () => {
  it('read_file / list_dir / glob / grep read the checkout, not the server scratch dir', async () => {
    const ctx = mkCtx(await bridgedWorkspace());
    expect(await executeCodingTool(ctx, 'read_file', { path: 'src/app.ts' })).toBe('export const answer = 41;\nexport const name = "app";\n');
    expect(await executeCodingTool(ctx, 'read_file', { path: 'src/app.ts', start_line: 2, end_line: 2 })).toBe('2\texport const name = "app";');
    expect(await executeCodingTool(ctx, 'list_dir', { path: '.' })).toBe('README.md\nsrc/');
    expect(await executeCodingTool(ctx, 'glob', { pattern: '**/*.ts' })).toBe('src/app.ts');
    expect(await executeCodingTool(ctx, 'grep', { pattern: '(?i)ANSWER' })).toBe('src/app.ts:1:export const answer = 41;');
    expect(await executeCodingTool(ctx, 'grep', { pattern: 'nothing-here' })).toBe('(no matches)');
    expect(await executeCodingTool(ctx, 'read_file', {})).toMatch(/^Tool read_file failed: no file path was given/);
    expect(await fs.readdir(SCRATCH)).toEqual([]);
    expect(ops.map((o) => o.method)).toEqual(['read', 'read', 'list', 'glob', 'grep', 'grep']);
  });

  it('write_file / edit_file / apply_patch change the checkout and emit file_changed', async () => {
    const ctx = mkCtx(await bridgedWorkspace());
    expect(await executeCodingTool(ctx, 'write_file', { path: 'docs/notes.md', content: 'hello\n' })).toMatch(/^Wrote docs\/notes\.md \(6 bytes, 2 lines\)/);
    expect(await read('docs/notes.md')).toBe('hello\n');
    const edited = await executeCodingTool(ctx, 'edit_file', { path: 'src/app.ts', old_string: 'answer = 41', new_string: 'answer = 42' });
    expect(edited).toMatch(/^Edited src\/app\.ts\n--- src\/app\.ts\n\+\+\+ src\/app\.ts\n-answer = 41\n\+answer = 42/);
    expect(await read('src/app.ts')).toContain('answer = 42');
    expect(await executeCodingTool(ctx, 'edit_file', { path: 'src/app.ts', old_string: 'answer = 99', new_string: 'x' })).toMatch(/^old_string not found in src\/app\.ts/);
    const patched = await executeCodingTool(ctx, 'apply_patch', { edits: [
      { path: 'src/app.ts', hunks: [{ old_string: '"app"', new_string: '"local"' }] },
      { path: 'README.md', hunks: [{ old_string: '# App', new_string: '# Local App' }] },
    ] });
    expect(patched).toMatch(/^Patched 2 files \(2 hunks/);
    expect(await read('README.md')).toBe('# Local App\n');
    const changed = (ctx.emit as jest.Mock).mock.calls.filter((c) => c[0] === 'file_changed').map((c) => c[1].path);
    expect(changed).toEqual(['docs/notes.md', 'src/app.ts', 'src/app.ts', 'README.md']);
    // An atomic patch with a bad hunk writes nothing.
    const before = await read('src/app.ts');
    const bad = await executeCodingTool(ctx, 'apply_patch', { edits: [{ path: 'src/app.ts', hunks: [{ old_string: 'export const', new_string: 'const' }] }] });
    expect(bad).toMatch(/^Tool apply_patch failed: .*NOTHING was written/);
    expect(await read('src/app.ts')).toBe(before);
  });

  it('run_command runs in the checkout with the server envelope; failures and policy refusals are honest', async () => {
    const ctx = mkCtx(await bridgedWorkspace());
    if (posix) {
      expect(await executeCodingTool(ctx, 'run_command', { command: 'cat src/app.ts | head -1' })).toBe('[command OK]\nexport const answer = 41;\n[exit: 0]');
      expect(await executeCodingTool(ctx, 'run_command', { command: 'echo nope >&2; exit 7' })).toBe('[command FAILED — exit 7]\nnope\n[exit: 7]');
    }
    expect(await executeCodingTool(ctx, 'run_command', { command: 'sudo ls' })).toMatch(/^\[command REFUSED — local policy\] NOTHING was executed\./);
    expect(await executeCodingTool(ctx, 'run_command', { command: 'sudo rm -rf /var' })).toMatch(/^BLOCKED \(hardline\):/);
  });

  (posix ? it : it.skip)('the CLI refuses symlink and .. escapes, and the tool reports it', async () => {
    await fs.symlink(path.join(OUTSIDE, 'secret.txt'), path.join(CHECKOUT, 'leak.txt'));
    const ctx = mkCtx(await bridgedWorkspace());
    expect(await executeCodingTool(ctx, 'read_file', { path: 'leak.txt' })).toMatch(/^Tool read_file failed: .*outside the checkout root/);
    expect(await executeCodingTool(ctx, 'write_file', { path: 'leak.txt', content: 'x' })).toMatch(/^Tool write_file failed: /);
    expect(await executeCodingTool(ctx, 'read_file', { path: '../outside/secret.txt' })).toMatch(/^Tool read_file failed: .*escapes the local checkout/);
    expect(await fs.readFile(path.join(OUTSIDE, 'secret.txt'), 'utf8')).toBe('TOP SECRET\n');
  });

  (hasGit ? it : it.skip)('git tools run on the checkout repo (status, diff, log, commit with the secret scan)', async () => {
    const g = (...args: string[]) => execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=T', ...args], { cwd: CHECKOUT, stdio: 'ignore' });
    g('init', '-q');
    g('add', '-A');
    g('commit', '-qm', 'init');
    g('config', 'user.email', 't@example.com');
    g('config', 'user.name', 'T');
    const ctx = mkCtx(await bridgedWorkspace());
    expect(await executeCodingTool(ctx, 'git_status', {})).toMatch(/^## /);
    await fs.writeFile(path.join(CHECKOUT, 'src/app.ts'), 'export const answer = 43;\n');
    expect(await executeCodingTool(ctx, 'git_diff', {})).toContain('+export const answer = 43;');
    expect(await executeCodingTool(ctx, 'git_commit', { message: 'bump' })).toMatch(/bump/);
    expect(await executeCodingTool(ctx, 'git_log', { max: 5 })).toMatch(/bump\n.*init$/);
    await fs.writeFile(path.join(CHECKOUT, 'creds.ts'), 'const key = "AKIAIOSFODNN7EXAMPLE";\n');
    expect(await executeCodingTool(ctx, 'git_commit', { message: 'oops' })).toMatch(/^COMMIT BLOCKED/);
    expect(await executeCodingTool(ctx, 'git_log', { rev: '--output=/tmp/x' })).toBe('Invalid rev/path (must not start with "-").');
  });
});

describe('server-only tools and non-workspace tools', () => {
  it('refuses server-workspace tools without sending any op', async () => {
    const ctx = mkCtx(await bridgedWorkspace());
    for (const t of ['git_push', 'open_pull_request', 'start_background_process', 'verify', 'lsp_diagnostics', 'view_image', 'rewind_to_step', 'search_code_semantic']) {
      expect(await executeCodingTool(ctx, t, {})).toMatch(new RegExp(`^Tool ${t} is not available in local-checkout mode`));
    }
    expect(ops).toEqual([]);
  });

  it('leaves non-workspace tools to the normal executor', async () => {
    const ws = await bridgedWorkspace();
    expect(await executeClientWorkspaceTool(mkCtx(ws), 'update_plan', { goal: 'x' })).toBeNull();
    expect(await executeClientWorkspaceTool(mkCtx(ws), 'ask_user', { question: 'x' })).toBeNull();
    expect(await executeClientWorkspaceTool({ ...mkCtx(ws), clientWorkspace: undefined } as any, 'read_file', { path: 'x' })).toBeNull();
    expect(ops).toEqual([]);
  });
});

describe('permission modes still apply — before any op leaves the server', () => {
  it('PLAN mode blocks edits, commands and commits; reads still work', async () => {
    const ctx = mkCtx(await bridgedWorkspace(), { permissionMode: 'plan' });
    expect(await executeCodingTool(ctx, 'write_file', { path: 'x.txt', content: 'x' })).toMatch(/^Blocked in PLAN mode/);
    expect(await executeCodingTool(ctx, 'edit_file', { path: 'src/app.ts', old_string: '41', new_string: '42' })).toMatch(/^Blocked in PLAN mode/);
    expect(await executeCodingTool(ctx, 'run_command', { command: 'touch pwned' })).toMatch(/^Blocked in PLAN mode/);
    expect(await executeCodingTool(ctx, 'git_commit', { message: 'x' })).toMatch(/^Blocked in PLAN mode/);
    expect(ops).toEqual([]);
    expect(await executeCodingTool(ctx, 'read_file', { path: 'README.md' })).toBe('# App\n');
    expect(ops.map((o) => o.method)).toEqual(['read']);
  });

  it('ASK mode asks first: a denial sends nothing, an approval runs it', async () => {
    const ws = await bridgedWorkspace();
    const deny = mkCtx(ws, { permissionMode: 'ask', userTurnAt: new Date(), requestApproval: jest.fn(async () => 'deny' as const) });
    expect(await executeCodingTool(deny, 'write_file', { path: 'x.txt', content: 'x' })).toMatch(/DENIED/);
    expect(deny.requestApproval).toHaveBeenCalledWith('write_file', { path: 'x.txt', content: 'x' });
    expect(ops).toEqual([]);
    await expect(fs.access(path.join(CHECKOUT, 'x.txt'))).rejects.toThrow();
    const allow = mkCtx(ws, { permissionMode: 'ask', userTurnAt: new Date(), requestApproval: jest.fn(async () => 'allow' as const) });
    expect(await executeCodingTool(allow, 'write_file', { path: 'x.txt', content: 'x' })).toMatch(/^Wrote x\.txt/);
    expect(await read('x.txt')).toBe('x');
  });
});

/**
 * Wave 7 — open-weight run_command_publish & run_command_read_only steering pins
 * (ZERO allowlist weakening: every guard still refuses/observes identically,
 * with clearer per-cause steering messages and role prompts).
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../platform/platform.service', () => ({ __esModule: true }));
jest.mock('../../../middleware/agent-auth', () => ({
  __esModule: true,
  AGENT_TOKEN_SCOPES: ['chats:read', 'chats:write', 'folders:read', 'folders:write', 'schedules:write', 'code:run'] as const,
}));
jest.mock('../feedback/feedback.service', () => ({
  __esModule: true,
  FEEDBACK_TYPES: ['feature_request', 'bug_report', 'general_feedback', 'mishap', 'enhancement', 'research_idea'],
}));
jest.mock('../memory/context-store', () => ({
  __esModule: true,
  storeGet: jest.fn(async () => null),
  storePut: jest.fn(async () => {}),
}));
jest.mock('./coding-retrieval.service', () => ({
  __esModule: true,
  searchMemory: jest.fn(async () => []),
  storeFindings: jest.fn(async () => 0),
  clearSessionMemory: jest.fn(async () => {}),
  buildSessionMemoryInventory: jest.fn(async () => ''),
}));
jest.mock('../platform/loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: jest.fn(),
  LOOP_METRIC_KINDS: {
    CODING_RETRIEVAL_USAGE: 'coding_retrieval_usage',
    CODING_RETRIEVAL_HITS: 'coding_retrieval_hits',
    MERGE_SIZE_GUARD: 'merge_size_guard',
    GUARD_STRIKE: 'guard_strike',
    GUARD_MISS: 'guard_miss',
  },
}));
jest.mock('./process.service', () => ({
  __esModule: true,
  startBackgroundProcess: jest.fn(async () => null),
  waitForProcessOutput: jest.fn(),
  readProcessOutput: jest.fn(),
  releaseHandle: jest.fn(),
  stopProcess: jest.fn(),
  listProcesses: jest.fn(),
  processSnapshot: jest.fn(() => []),
}));
jest.mock('./code-index.service', () => ({
  __esModule: true,
  searchCodeSemantic: jest.fn(async () => []),
  syncCodeIndex: jest.fn(async () => ({ changed: 0, removed: 0, skipped: true })),
  kickCodeIndexSync: jest.fn(),
}));

import { executeCodingTool, type ToolContext } from './tools';
import { BUILTIN_ROLES } from './roles/role-registry';
import { workerPostureOf, type WorkerPosture } from './run-command-remote-write';
import { READ_ONLY_DENY_ENFORCE_ENV } from './run-command-readonly-allow';

const CODER = workerPostureOf(BUILTIN_ROLES.find((r) => r.name === 'coder'))!;
const REVIEWER = workerPostureOf(BUILTIN_ROLES.find((r) => r.name === 'reviewer'))!;

const mkCtx = (posture?: WorkerPosture) => {
  const execShell = jest.fn(async () => ({ stdout: 'ok', stderr: '' }));
  const ctx = {
    worktree: '/tmp/wt',
    sessionId: 'sess-w7',
    userId: 'u1',
    runId: 'run-w7',
    permissionMode: 'auto',
    emit: jest.fn(),
    alwaysAllow: new Set<string>(),
    requestApproval: async () => 'allow' as const,
    execShell,
    ...(posture ? { workerPosture: posture } : {}),
  } as unknown as ToolContext;
  return { ctx, execShell };
};

afterEach(() => {
  delete process.env[READ_ONLY_DENY_ENFORCE_ENV];
  delete process.env.RUN_COMMAND_PUSH_GUARD_ENFORCE;
});

describe('Wave 7 — run_command steering without weakening allowlists', () => {
  it('worker publish guard branches message & useInstead for shell expansion and ssh runner while preserving envelope keys', async () => {
    const { ctx: c1, execShell: s1 } = mkCtx(CODER);
    const expOut = await executeCodingTool(c1, 'run_command', { command: 'git $SUBCMD origin HEAD' });
    expect(s1).not.toHaveBeenCalled();
    const expEnv = JSON.parse(expOut.slice(expOut.indexOf('{')));
    expect(expEnv).toMatchObject({ ok: false, reason: 'run_command_publish_guard', worker: 'coder' });
    expect(expEnv.message).toContain('literal program names');
    expect(expEnv.useInstead).toContain('literal git/gh subcommands');

    const { ctx: c2, execShell: s2 } = mkCtx(CODER);
    const sshOut = await executeCodingTool(c2, 'run_command', { command: "ssh box-a 'git status'" });
    expect(s2).not.toHaveBeenCalled();
    const sshEnv = JSON.parse(sshOut.slice(sshOut.indexOf('{')));
    expect(sshEnv).toMatchObject({ ok: false, reason: 'run_command_publish_guard', worker: 'coder' });
    expect(sshEnv.message).toContain('remote');
    expect(sshEnv.useInstead).toContain('orchestrator');
  });

  it('enforced read-only refusal includes the per-reason nativeReplacement hint', async () => {
    process.env[READ_ONLY_DENY_ENFORCE_ENV] = '1';

    const { ctx: c1, execShell: s1 } = mkCtx(REVIEWER);
    const sedOut = await executeCodingTool(c1, 'run_command', { command: 'sed -n 1,20p README.md' });
    expect(s1).not.toHaveBeenCalled();
    const sedEnv = JSON.parse(sedOut.slice(sedOut.indexOf('{')));
    expect(sedEnv.reason).toBe('run_command_read_only_worker');
    expect(sedEnv.message).toContain('read_file (with startLine/endLine) or grep');
    expect(sedEnv.useInstead).toContain('read_file (with startLine/endLine) or grep');

    const { ctx: c2, execShell: s2 } = mkCtx(REVIEWER);
    const globOut = await executeCodingTool(c2, 'run_command', { command: 'ls src/*.ts' });
    expect(s2).not.toHaveBeenCalled();
    const globEnv = JSON.parse(globOut.slice(globOut.indexOf('{')));
    expect(globEnv.message).toContain('glob or grep');
    expect(globEnv.useInstead).toContain('glob or grep');
  });

  it('built-in coder, editor, verifier, and reviewer prompts carry the literal-command and read-only steering', () => {
    const coder = BUILTIN_ROLES.find((r) => r.name === 'coder')!;
    const editor = BUILTIN_ROLES.find((r) => r.name === 'editor')!;
    const verifier = BUILTIN_ROLES.find((r) => r.name === 'verifier')!;
    const reviewer = BUILTIN_ROLES.find((r) => r.name === 'reviewer')!;

    for (const r of [coder, editor]) {
      expect(r.prompt).toContain('literal program names');
      expect(r.prompt).toContain('ssh, tmux, push, or merge');
    }
    for (const r of [verifier, reviewer]) {
      expect(r.prompt).toContain('~ paths');
      expect(r.prompt).toContain('*/?/[...]/{...}');
      expect(r.prompt).toContain('ssh/tmux');
    }
  });
});

/**
 * Wave 7 — open-weight run_command_publish steering & built-in role prompt pins
 * (ZERO allowlist weakening: every guard still refuses/observes identically,
 * with clearer per-cause steering messages, schema hints, and role prompts).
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

import { CODING_TOOL_SCHEMA, executeCodingTool, type ToolContext } from './tools';
import { BUILTIN_ROLES } from './roles/role-registry';

const mkCtx = () => {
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
  } as unknown as ToolContext;
  return { ctx, execShell };
};

afterEach(() => {
  delete process.env.RUN_COMMAND_PUSH_GUARD_ENFORCE;
});

describe('Wave 7 — run_command steering without weakening allowlists', () => {
  it('run_command schema description steers models onto native tools and literal commands', () => {
    const schema = CODING_TOOL_SCHEMA.find((t) => t.function.name === 'run_command');
    expect(schema).toBeDefined();
    expect(schema!.function.description).toContain('read_file/grep/glob/git_*/verify/check_ci');
    expect(schema!.function.description).toContain('literal program names');
  });

  it('publish guard enforces with clear steering on machine runs when RUN_COMMAND_PUSH_GUARD_ENFORCE=1 and emits notices in observe-only mode', async () => {
    process.env.RUN_COMMAND_PUSH_GUARD_ENFORCE = '1';
    const { ctx: c1, execShell: s1 } = mkCtx();
    const out1 = await executeCodingTool(c1, 'run_command', { command: 'git push origin main' });
    expect(s1).not.toHaveBeenCalled();
    const env1 = JSON.parse(out1.slice(out1.indexOf('{')));
    expect(env1).toMatchObject({ ok: false, reason: 'run_command_publish_guard' });
    expect(env1.message).toContain('git push');

    delete process.env.RUN_COMMAND_PUSH_GUARD_ENFORCE;
    const { ctx: c2, execShell: s2 } = mkCtx();
    const out2 = await executeCodingTool(c2, 'run_command', { command: 'git push origin feat/x' });
    expect(s2).toHaveBeenCalledTimes(1);
    expect(out2).toContain('[publish-intent notice]');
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

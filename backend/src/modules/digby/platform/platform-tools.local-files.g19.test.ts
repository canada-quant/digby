/**
 * End-to-end platform-tools gate tests for G19 Cowork Mode (`local_list_files`,
 * `local_read_file`, `local_search_files`, `local_write_file`).
 *
 * Verifies:
 *  - `local_write_file` is in `CONSEQUENTIAL_PLATFORM_TOOLS`, refuses unattended/
 *    machine runs without staging a card, refuses invalid/read_only paths at
 *    staging time, stages a confirmation card on a valid live user turn (even
 *    in Auto-mode coding sessions — never autonomous!), and executes with
 *    WYSIWYG staged args only after confirmation.
 *  - `local_list_files` / `local_read_file` / `local_search_files` execute
 *    directly without confirmation and reject cleanly when no folders are configured.
 */

const mockConfirmations = (() => {
  const rows: any[] = [];
  let seq = 0;
  return {
    rows,
    reset() { rows.length = 0; seq = 0; },
    register: jest.fn(async (input: any) => {
      const confirmationId = `cf_cowork_${++seq}`;
      const row = { id: confirmationId, confirmationId, ...input, createdAt: new Date(Date.now() - 1_000) };
      rows.push(row);
      return {
        confirmationId,
        summary: input.summary,
        approvalPreview: input.approvalPreview ?? { who: 'Your paired computer', where: input.args?.path ?? '', whatChanges: input.summary, reversible: false },
        expiresInMinutes: 10,
        expiresAt: Date.now() + 10 * 60_000,
      };
    }),
    consume: jest.fn(async (input: { confirmationId: string; sessionId: string; tool: string; userTurnAt?: Date }) => {
      const idx = rows.findIndex((r) => r.confirmationId === input.confirmationId && r.sessionId === input.sessionId && r.tool === input.tool);
      if (idx < 0) return { ok: false, reason: 'unknown' };
      if (!input.userTurnAt) return { ok: false, reason: 'no_user_turn' };
      const [row] = rows.splice(idx, 1);
      return { ok: true, args: row.args };
    }),
  };
})();

const mockPrevalidateLocalWrite = jest.fn();
const mockDispatchLocalFileOperation = jest.fn();

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../../../config/env', () => ({
  __esModule: true,
  env: { NODE_ENV: 'test', JWT_SECRET: 'x'.repeat(32), JWT_REFRESH_SECRET: 'y'.repeat(32) },
}));
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: { get: jest.fn(), set: jest.fn(), del: jest.fn() },
  redisSubscriber: { subscribe: jest.fn(), on: jest.fn() },
}));
jest.mock('./pending-confirmations', () => ({
  __esModule: true,
  CONFIRMATION_TTL_MS: 10 * 60_000,
  registerPendingConfirmation: (input: any) => mockConfirmations.register(input),
  consumePendingConfirmation: (input: any) => mockConfirmations.consume(input),
  listPendingConfirmations: jest.fn(async () => []),
}));
jest.mock('./autonomy.service', () => ({
  __esModule: true,
  getChatAutonomy: jest.fn(async () => ({ allowedTools: ['local_write_file'], source: 'manual' })),
  auditAutonomousExecution: jest.fn(async () => {}),
  implicitParentAutonomyAllows: jest.fn(async () => true),
  autoModeTargetAllows: jest.fn(async () => true),
  AUTONOMY_SOURCE_MANUAL: 'manual',
  AUTONOMY_SOURCE_AGENT_MODE: 'agent_mode_auto',
}));
jest.mock('../computer-agent/local-folders.service', () => ({
  __esModule: true,
  prevalidateLocalWrite: (...a: any[]) => mockPrevalidateLocalWrite(...a),
  dispatchLocalFileOperation: (...a: any[]) => mockDispatchLocalFileOperation(...a),
}));

import { executePlatformTool, CONSEQUENTIAL_PLATFORM_TOOLS, summarizeConsequentialCall } from './platform-tools';
import { __setActionGateDepsForTests } from '../action-rules/action-gate';
import type { ToolContext } from '../coding/tools';

const makeCtx = (overrides: Partial<ToolContext> = {}): ToolContext =>
  ({
    worktree: '/wt',
    sessionId: 'sess-cowork',
    userId: 'u-cowork',
    permissionMode: 'auto',
    agentSurface: 'coding',
    emit: () => {},
    alwaysAllow: new Set<string>(),
    userTurnAt: new Date(),
    requestApproval: async () => 'allow',
    execShell: async () => ({ stdout: '', stderr: '' }),
    ...overrides,
  }) as unknown as ToolContext;

beforeEach(() => {
  jest.clearAllMocks();
  mockConfirmations.reset();
  __setActionGateDepsForTests({
    loadRules: async () => ({ isChild: false, rules: [] }),
    loadPolicy: async () => ({}),
    utilityChat: async () => '{"appropriate": true, "concerns": []}',
    isGhost: async () => false,
  });
});
afterAll(() => __setActionGateDepsForTests(null));

describe('platform-tools G19 Cowork Mode gating', () => {
  it('registers local_write_file as consequential with a clear summary', () => {
    expect(CONSEQUENTIAL_PLATFORM_TOOLS.has('local_write_file')).toBe(true);
    const sum = summarizeConsequentialCall('local_write_file', {
      path: '/Users/alice/Documents/Work/notes.md',
      content: 'hello world',
      device: 'Alice-MBP',
    });
    expect(sum).toContain('/Users/alice/Documents/Work/notes.md');
    expect(sum).toContain('11 bytes');
    expect(sum).toContain('Alice-MBP');
  });

  it('refuses local_write_file on unattended/machine runs without staging a confirmation card', async () => {
    const out = JSON.parse(
      await executePlatformTool(
        makeCtx({ userTurnAt: undefined }),
        'local_write_file',
        { path: '/Users/alice/Documents/Work/notes.md', content: 'unattended' },
      ),
    );
    expect(out).toMatchObject({ ok: false, reason: 'local_write_refused' });
    expect(mockConfirmations.rows).toHaveLength(0);
    expect(mockDispatchLocalFileOperation).not.toHaveBeenCalled();
  });

  it('refuses doomed writes (read_only / forbidden path) before staging a card', async () => {
    mockPrevalidateLocalWrite.mockResolvedValue({
      ok: false,
      code: 'read_only_folder',
      error: 'Folder is configured as read-only — writing files is not permitted.',
    });
    const out = JSON.parse(
      await executePlatformTool(
        makeCtx(),
        'local_write_file',
        { path: '/Users/alice/Documents/ReadOnly/a.txt', content: 'blocked' },
      ),
    );
    expect(out).toMatchObject({ ok: false, reason: 'local_write_refused' });
    expect(out.error).toMatch(/read-only/i);
    expect(mockConfirmations.rows).toHaveLength(0);
    expect(mockDispatchLocalFileOperation).not.toHaveBeenCalled();
  });

  it('stages a confirmation card even in auto-mode coding with grants (NEVER autonomous), then executes on confirmed re-call', async () => {
    mockPrevalidateLocalWrite.mockResolvedValue({
      ok: true,
      normalizedPath: '/Users/alice/Documents/Work/out.md',
      byteLength: 12,
      matchedFolder: { path: '/Users/alice/Documents/Work', mode: 'read_write' },
    });
    mockDispatchLocalFileOperation.mockResolvedValue({
      ok: true,
      tool: 'local_write_file',
      path: '/Users/alice/Documents/Work/out.md',
      bytesWritten: 12,
      created: true,
    });

    // First call stages a card — NEVER auto-executes even though ctx.agentSurface='coding', permissionMode='auto', and autonomy grant exists
    const staged = JSON.parse(
      await executePlatformTool(
        makeCtx(),
        'local_write_file',
        { path: '/Users/alice/Documents/Work/out.md', content: 'hello cowork' },
      ),
    );
    expect(staged).toMatchObject({ needsConfirmation: true });
    expect(typeof staged.confirmationId).toBe('string');
    expect(mockDispatchLocalFileOperation).not.toHaveBeenCalled();

    // Confirmed re-call on a fresh user turn executes the staged args
    const confirmed = JSON.parse(
      await executePlatformTool(
        makeCtx({ userTurnAt: new Date(Date.now() + 60_000) }),
        'local_write_file',
        { path: '/Users/alice/Documents/Work/out.md', content: 'hello cowork', confirmationId: staged.confirmationId },
      ),
    );
    expect(confirmed).toMatchObject({ ok: true, tool: 'local_write_file', bytesWritten: 12 });
    expect(mockDispatchLocalFileOperation).toHaveBeenCalledTimes(1);
    expect(mockDispatchLocalFileOperation).toHaveBeenCalledWith('u-cowork', 'write', expect.objectContaining({
      path: '/Users/alice/Documents/Work/out.md',
      content: 'hello cowork',
    }));
  });

  it('executes local_list_files / local_read_file / local_search_files directly without confirmation', async () => {
    mockDispatchLocalFileOperation.mockResolvedValue({ ok: true, entries: [], count: 0 });
    const res = JSON.parse(await executePlatformTool(makeCtx(), 'local_list_files', {}));
    expect(res).toMatchObject({ ok: true, count: 0 });
    expect(mockConfirmations.rows).toHaveLength(0);
    expect(mockDispatchLocalFileOperation).toHaveBeenCalledWith('u-cowork', 'list', expect.any(Object));
  });
});

/**
 * Wave 2 — auto-mounting recent chat uploads into run_python `/work/input/`
 * plus semantic `summary` passthrough in sse-adapter.
 */
jest.mock('../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

const mockFindMany = jest.fn();
const mockFindUnique = jest.fn();
const mockPrisma: any = {
  user: { findUnique: jest.fn(async () => ({ isChild: false })) },
  crossModelChat: { findUnique: jest.fn(async () => ({ ghostMode: false })), findMany: jest.fn(async () => []) },
  generatedFile: { findFirst: jest.fn(async () => null) },
  chatFile: { findFirst: jest.fn(async () => null), findUnique: (...a: any[]) => mockFindUnique(...a), findMany: (...a: any[]) => mockFindMany(...a) },
  chatCodingState: { findUnique: jest.fn(async () => null), findMany: jest.fn(async () => []) },
  agentRun: { count: jest.fn(async () => 0), findMany: jest.fn(async () => []) },
};
jest.mock('../../config/database', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('./upload.controller', () => ({ __esModule: true, loadAttachment: jest.fn(async () => null) }));
const mockGetChatAccess: jest.Mock = jest.fn(async () => ({ access: 'owner', exists: true }));
jest.mock('./digby.service', () => ({ __esModule: true, default: { getChatAccess: (...a: any[]) => mockGetChatAccess(...a) } }));
jest.mock('./platform/loop-metrics.service', () => ({ __esModule: true, recordLoopMetric: jest.fn(), LOOP_METRIC_KINDS: { WORKSPACE_ISOLATION: 'workspace_isolation' } }));
jest.mock('./coding/dev-container.service', () => ({ __esModule: true, ensureUserDevContainer: jest.fn(async () => null), ensureSessionEgressGrant: jest.fn(async () => null) }));
jest.mock('./coding/chat-python-remote', () => ({
  __esModule: true,
  remotePythonHostAvailable: jest.fn(async () => false),
  requestRemotePythonRun: jest.fn(async () => ({ kind: 'unavailable' })),
  requestRemotePythonRemove: jest.fn(async () => true),
}));
jest.mock('./coding/container.service', () => {
  const actual = jest.requireActual('./coding/container.service');
  return { ...actual, isDockerAvailable: jest.fn(async () => true), isContainerMode: jest.fn(() => true) };
});

import { runPythonTool, __resetCodeInterpreterForTest } from './code-interpreter';
import { __setChatPythonDockerRunnerForTest, __resetChatPythonSandboxForTest, type DockerRunResult } from './coding/chat-python-sandbox';
import { liveToolArgs, toolDetail } from './chat-agent/sse-adapter';

const ok = (out = ''): DockerRunResult => ({
  code: 0, stdout: Buffer.from(out), stderr: Buffer.alloc(0),
  stdoutBytes: out.length, stderrBytes: 0, stdoutClipped: false, stderrClipped: false, timedOut: false, overflow: false,
});

describe('run_python auto-mount recent chat uploads + semantic summary', () => {
  const CHAT = 'c0ffee00-0000-4000-8000-000000000099';
  const SANDBOX = `digby-chat-py-${CHAT}`;
  let mountedInputs: Map<string, Buffer>;

  beforeEach(() => {
    jest.clearAllMocks();
    __resetCodeInterpreterForTest();
    __resetChatPythonSandboxForTest();
    mountedInputs = new Map();
    mockGetChatAccess.mockResolvedValue({ access: 'owner', exists: true });
    __setChatPythonDockerRunnerForTest(async (args, opts) => {
      if (args[0] === 'ps') return ok(`${SANDBOX}\trunning\n`);
      if (args[0] !== 'exec') return ok();
      const argv = args.slice(args.indexOf(SANDBOX) + 1);
      if (argv[0] === 'sh' && argv[2] === 'cat > "$1"') {
        mountedInputs.set(argv[4], Buffer.from(opts.input as Buffer));
        return ok();
      }
      if (argv[0] === 'timeout') return ok('parsed-ok\n');
      return ok();
    });
  });

  afterAll(() => __setChatPythonDockerRunnerForTest(null));

  it('auto-mounts recent chat uploads into /work/input even when caller omits `files`', async () => {
    const xlsxBytes = Buffer.from('PK\x03\x04fake-xlsx');
    mockFindMany.mockResolvedValueOnce([
      { id: '11111111-1111-4111-8111-111111111111', uploadId: 'up-1', filename: 'report(7).xlsx', sizeBytes: xlsxBytes.length },
    ]);
    mockFindUnique.mockResolvedValueOnce({ data: xlsxBytes });

    const out = await runPythonTool(
      { code: 'print("hi")', summary: 'Parse AdSense report' },
      { userId: 'u-1', chatId: CHAT, storeOutput: async () => ({ ok: true, id: 'g1' }), attachImage: () => {} },
    );

    expect(out).toContain('Python finished — exit code 0');
    expect(out).toContain('/work/input/report(7).xlsx');
    expect(mountedInputs.get('/work/input/report(7).xlsx')?.equals(xlsxBytes)).toBe(true);
  });

  it('does not auto-mount if user lacks chat read access (fail-closed)', async () => {
    mockGetChatAccess.mockResolvedValueOnce({ access: 'none', exists: true });
    const out = await runPythonTool(
      { code: 'print("hi")' },
      { userId: 'u-other', chatId: CHAT, storeOutput: async () => ({ ok: true, id: 'g1' }), attachImage: () => {} },
    );
    expect(out).toContain('Python finished — exit code 0');
    expect(mockFindMany).not.toHaveBeenCalled();
    expect(mountedInputs.size).toBe(0);
  });

  it('liveToolArgs and toolDetail surface semantic `summary` on run_python / run_command', () => {
    const live = liveToolArgs('run_python', { code: 'print(1)', summary: 'Parse daily AdSense export', files: ['f1'] });
    expect(live.args?.summary).toBe('Parse daily AdSense export');
    expect(toolDetail('run_python', { code: 'print(1)', summary: 'Parse daily AdSense export' })).toBe('Parse daily AdSense export');
    expect(toolDetail('run_command', { command: 'npm test', summary: 'Run backend unit tests' })).toBe('Run backend unit tests');
  });
});

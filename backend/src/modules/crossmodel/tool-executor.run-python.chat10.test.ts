/**
 * CHAT-10 — run_python through the ToolCache (the path every chat run takes:
 * TOOL_DEFINITIONS → WEB_TOOL_NAMES → getOrExecute). The container layer is a
 * scripted runner; code-interpreter.ts runs for real. Pins:
 *   - the schema: name, `code` required, `files` (string ids) and `timeoutSec`;
 *     the description within the 800-char budget and every parameter within 400;
 *   - a guest run gets the sign-in sentence and Docker is never touched;
 *   - outputs persist as GeneratedFile rows through the executor's own storage
 *     (the per-user quota first, the RUN's chat id, base64 data, the marker in
 *     textContent); a PNG rides takeAttachedImages() as source 'generated' with
 *     its fileId (the agent loop renders it inline under the card);
 *   - the per-user quota refuses an output with the quota sentence;
 *   - never served from the request cache: the same code twice runs twice.
 */
jest.mock('../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
const mockPrisma: any = {
  generatedFile: { create: jest.fn(), findFirst: jest.fn(async () => null), findMany: jest.fn(), update: jest.fn(), aggregate: jest.fn() },
  crossModelChat: { findFirst: jest.fn(), findUnique: jest.fn(async () => ({ ghostMode: false })), findMany: jest.fn(async () => []) },
  user: { findUnique: jest.fn(async () => ({ id: 'u-1', isChild: false })) },
  chatFile: { findFirst: jest.fn(async () => null), findUnique: jest.fn(async () => null), findMany: jest.fn() },
  projectDocument: { findFirst: jest.fn(), findMany: jest.fn() },
  projectChunk: { findMany: jest.fn() },
  chatCodingState: { findUnique: jest.fn(async () => null), findMany: jest.fn(async () => []) },
  agentRun: { count: jest.fn(async () => 0), findMany: jest.fn(async () => []) },
};
jest.mock('../../config/database', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('./upload.controller', () => ({ __esModule: true, loadAttachment: jest.fn(async () => null) }));
jest.mock('./crossmodel.service', () => ({ __esModule: true, default: { getChatAccess: jest.fn(async () => ({ access: 'owner', exists: true })) } }));
jest.mock('./mcp-search', () => ({ __esModule: true, callMcpTool: jest.fn(async () => null), webToolsDegraded: jest.fn(() => false) }));
jest.mock('../digby/coding/web-pipe', () => ({ __esModule: true, runWebPipe: jest.fn() }));
jest.mock('../digby/coding/youtube-pipe', () => ({ __esModule: true, runYoutubePipe: jest.fn() }));
jest.mock('../digby/platform/loop-metrics.service', () => ({ __esModule: true, recordLoopMetric: jest.fn(), LOOP_METRIC_KINDS: { WORKSPACE_ISOLATION: 'workspace_isolation', TOOL_CALL_FINALIZE: 'tool_call_finalize' } }));
jest.mock('../digby/coding/dev-container.service', () => ({ __esModule: true, ensureUserDevContainer: jest.fn(async () => null), ensureSessionEgressGrant: jest.fn(async () => null) }));
jest.mock('../digby/coding/container.service', () => {
  const actual = jest.requireActual('../digby/coding/container.service');
  return { ...actual, isDockerAvailable: jest.fn(async () => true), isContainerMode: () => true };
});

import { ToolCache, TOOL_DEFINITIONS } from './tool-executor';
import { __setChatPythonDockerRunnerForTest, __resetChatPythonSandboxForTest, type DockerRunResult, type DockerRunOptions } from '../digby/coding/chat-python-sandbox';
import { __resetCodeInterpreterForTest, PYTHON_OUTPUT_MARKER } from './code-interpreter';

const CHAT = 'c0ffee00-0000-4000-8000-0000000000aa';
const SANDBOX = `digby-chat-py-${CHAT}`;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9]);
const res = (out: string | Buffer = '', code = 0): DockerRunResult => {
  const stdout = Buffer.isBuffer(out) ? out : Buffer.from(out);
  return { code, stdout, stderr: Buffer.alloc(0), stdoutBytes: stdout.length, stderrBytes: 0, stdoutClipped: false, stderrClipped: false, timedOut: false, overflow: false };
};

let pythonRuns = 0;
let outputs: Map<string, Buffer>;
let writesPerRun: Record<string, Buffer>;
const calls: string[][] = [];
async function fakeDocker(args: string[], _opts: DockerRunOptions): Promise<DockerRunResult> {
  calls.push(args);
  if (args[0] === 'ps' && args.includes('-q')) return res('');
  if (args[0] === 'ps') return res(`${SANDBOX}\trunning\n`);
  const argv = args.slice(args.indexOf(SANDBOX) + 1);
  if (argv[0] === 'sh' && String(argv[2]).includes('find . -maxdepth 1')) {
    return res([...outputs.entries()].map(([n, b], i) => `${n}\0${b.length}\0${pythonRuns}.${i}\0`).join(''));
  }
  if (argv[0] === 'timeout') {
    pythonRuns++;
    for (const [n, b] of Object.entries(writesPerRun)) outputs.set(n, b);
    return res(`run ${pythonRuns}\n`);
  }
  if (argv[0] === 'cat') return res(outputs.get(String(argv[2]).replace('/work/output/', '')) ?? Buffer.alloc(0));
  return res();
}

beforeEach(() => {
  jest.clearAllMocks();
  __resetCodeInterpreterForTest();
  __resetChatPythonSandboxForTest();
  __setChatPythonDockerRunnerForTest(fakeDocker);
  pythonRuns = 0;
  outputs = new Map();
  writesPerRun = {};
  calls.length = 0;
  mockPrisma.generatedFile.aggregate.mockResolvedValue({ _count: { _all: 0 }, _sum: { size: 0 } });
  let n = 0;
  mockPrisma.generatedFile.create.mockImplementation(async () => ({ id: `gf-${++n}` }));
});
afterAll(() => __setChatPythonDockerRunnerForTest(null));

describe('the run_python schema', () => {
  const def = TOOL_DEFINITIONS.find((t) => t.function.name === 'run_python')!;
  it('exists with code required, files (ids) and timeoutSec', () => {
    expect(def).toBeDefined();
    const p = def.function.parameters as any;
    expect(p.required).toEqual(['code']);
    expect(p.properties.code.type).toBe('string');
    expect(p.properties.files).toMatchObject({ type: 'array', items: { type: 'string' } });
    expect(p.properties.timeoutSec.type).toBe('number');
  });
  it('fits the tool-description budget (800 top-level, 400 per parameter) and says when to use it and where inputs land', () => {
    expect(def.function.description.length).toBeLessThanOrEqual(800);
    for (const v of Object.values((def.function.parameters as any).properties) as any[]) expect(String(v.description).length).toBeLessThanOrEqual(400);
    expect(def.function.description).toMatch(/data analysis, charts, file conversion and exact calculations/);
    expect(def.function.description).toContain('/work/input/<filename>');
    expect(def.function.description).toContain('/work/output/');
    expect(def.function.description).toMatch(/No network/);
  });
});

describe('run_python through the ToolCache', () => {
  it('a guest gets the sign-in sentence and Docker is never touched', async () => {
    const out = await new ToolCache('anonymous', null).getOrExecute('run_python', { code: 'print(1)' });
    expect(out).toMatch(/needs a signed-in account/);
    expect(calls).toEqual([]);
  });

  it('persists outputs as GeneratedFile rows (quota first, the run\'s chat) and queues the PNG as an inline generated image', async () => {
    writesPerRun = { 'chart.png': PNG, 'table.csv': Buffer.from('a,b\n1,2\n') };
    const cache = new ToolCache('u-1', CHAT);
    const out = await cache.getOrExecute('run_python', { code: 'make()' });
    expect(mockPrisma.generatedFile.aggregate).toHaveBeenCalledWith(expect.objectContaining({ where: { userId: 'u-1' } }));
    const rows = mockPrisma.generatedFile.create.mock.calls.map((c: any[]) => c[0].data);
    expect(rows.map((r: any) => [r.filename, r.format, r.mimeType, r.chatId, r.userId])).toEqual([
      ['chart.png', 'png', 'image/png', CHAT, 'u-1'],
      ['table.csv', 'csv', 'text/csv', CHAT, 'u-1'],
    ]);
    expect(Buffer.from(rows[0].data, 'base64')).toEqual(PNG);
    expect(rows[1].textContent.startsWith(PYTHON_OUTPUT_MARKER)).toBe(true);
    const imgs = cache.takeAttachedImages();
    expect(imgs).toEqual([{ mediaType: 'image/png', data: PNG.toString('base64'), name: 'chart.png', source: 'generated', fileId: 'gf-1' }]);
    expect(out).toContain('/api/crossmodel/generated-files/gf-2/download');
  });

  it('the per-user quota refuses an output with its own sentence', async () => {
    mockPrisma.generatedFile.aggregate.mockResolvedValue({ _count: { _all: 100 }, _sum: { size: 10 } });
    writesPerRun = { 'a.csv': Buffer.from('1') };
    const out = await new ToolCache('u-1', CHAT).getOrExecute('run_python', { code: 'x' });
    expect(out).toMatch(/Not saved: a\.csv — Storage quota reached/);
    expect(mockPrisma.generatedFile.create).not.toHaveBeenCalled();
  });

  it('a storage failure after the program ran is reported against the file — the output still reaches the model (no re-run invitation)', async () => {
    mockPrisma.generatedFile.create.mockRejectedValueOnce(Object.assign(new Error('FK'), { code: 'P2003' }));
    writesPerRun = { 'a.csv': Buffer.from('1') };
    const out = await new ToolCache('u-1', CHAT).getOrExecute('run_python', { code: 'x' });
    expect(out).toMatch(/^Python finished/);
    expect(out).toContain('run 1');
    expect(out).toMatch(/Not saved: a\.csv — file storage is unavailable for this session/);
    expect(out).not.toContain('[tool_error');
  });

  it('is never served from the request cache — the same code twice runs twice', async () => {
    const cache = new ToolCache('u-1', CHAT);
    const a = await cache.getOrExecute('run_python', { code: 'print(1)' });
    const b = await cache.getOrExecute('run_python', { code: 'print(1)' });
    expect(pythonRuns).toBe(2);
    expect(a).toContain('run 1');
    expect(b).toContain('run 2');
    expect(cache.getStats().hits).toBe(0);
  });
});

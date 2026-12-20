/**
 * CHAT-10 — run_python against a REAL sandbox container (opt-in integration).
 *
 * Runs only when CHAT_PYTHON_IT_IMAGE names a Digby coding-runner image that is
 * ALREADY on the local Docker daemon (built from docker/images/coding-runner) and
 * the daemon answers; otherwise the whole suite is skipped — CI and laptops
 * without Docker pass it as "skipped". It never pulls an image and never needs
 * the network (the sandbox has none).
 *
 *   docker build -t digby-coding-runner:dev docker/images/coding-runner
 *   CHAT_PYTHON_IT_IMAGE=digby-coding-runner:dev npx jest code-interpreter.docker-it
 */
import { execFileSync } from 'child_process';

const IMAGE = String(process.env.CHAT_PYTHON_IT_IMAGE ?? '').trim();
function dockerImagePresent(image: string): boolean {
  if (!image) return false;
  try {
    execFileSync('docker', ['image', 'inspect', image], { stdio: 'ignore', timeout: 15_000 });
    return true;
  } catch {
    return false;
  }
}
const RUN = dockerImagePresent(IMAGE);

jest.mock('../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
const mockPrisma: any = {
  user: { findUnique: jest.fn(async () => ({ isChild: false })) },
  crossModelChat: { findUnique: jest.fn(async () => ({ ghostMode: false })), findMany: jest.fn(async () => []) },
  generatedFile: { findFirst: jest.fn(async () => null) },
  chatFile: { findFirst: jest.fn(async () => null), findUnique: jest.fn(async () => null) },
  chatCodingState: { findUnique: jest.fn(async () => null), findMany: jest.fn(async () => []) },
  agentRun: { count: jest.fn(async () => 0), findMany: jest.fn(async () => []) },
};
jest.mock('../../config/database', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('./upload.controller', () => ({ __esModule: true, loadAttachment: jest.fn(async () => null) }));
jest.mock('./crossmodel.service', () => ({ __esModule: true, default: { getChatAccess: jest.fn(async () => ({ access: 'owner', exists: true })) } }));
jest.mock('../digby/platform/loop-metrics.service', () => ({ __esModule: true, recordLoopMetric: jest.fn(), LOOP_METRIC_KINDS: { WORKSPACE_ISOLATION: 'workspace_isolation' } }));
jest.mock('../digby/coding/dev-container.service', () => ({ __esModule: true, ensureUserDevContainer: jest.fn(async () => null), ensureSessionEgressGrant: jest.fn(async () => null) }));
// The process under test is not a coding box: say the daemon is reachable (it is — RUN checked it).
jest.mock('../digby/coding/container.service', () => {
  const actual = jest.requireActual('../digby/coding/container.service');
  return { ...actual, isDockerAvailable: jest.fn(async () => true), isContainerMode: () => true };
});

import { runPythonTool, __resetCodeInterpreterForTest, type RunPythonDeps } from './code-interpreter';
import { removeChatPythonSandbox, __resetChatPythonSandboxForTest, chatPythonContainerName } from '../digby/coding/chat-python-sandbox';

const CHAT = `it-${process.pid}-${Date.now().toString(36)}`;
const GEN = '55555555-5555-4555-8555-555555555555';

(RUN ? describe : describe.skip)('run_python in a real sandbox container', () => {
  jest.setTimeout(180_000);
  const stored: Array<{ filename: string; mimeType: string; bytes: Buffer }> = [];
  const images: string[] = [];
  const deps: RunPythonDeps = {
    userId: 'u-it',
    chatId: CHAT,
    storeOutput: async (f) => { stored.push({ filename: f.filename, mimeType: f.mimeType, bytes: f.bytes }); return { ok: true, id: `gf-${stored.length}` }; },
    attachImage: (img) => { images.push(img.name); },
  };

  beforeAll(() => {
    process.env.CHAT_PYTHON_IMAGE = IMAGE;
    __resetCodeInterpreterForTest();
    __resetChatPythonSandboxForTest();
  });
  afterAll(async () => {
    await removeChatPythonSandbox(CHAT);
    try { execFileSync('docker', ['rm', '-f', chatPythonContainerName(CHAT)], { stdio: 'ignore' }); } catch { /* gone */ }
    __resetChatPythonSandboxForTest();
    delete process.env.CHAT_PYTHON_IMAGE;
  });

  it('analyses a full input file with pandas, saves a chart and a CSV, and has no network', async () => {
    const csv = `month,total\n${Array.from({ length: 20_000 }, (_, i) => `m${i},${i}`).join('\n')}\n`; // ~230 KB
    mockPrisma.generatedFile.findFirst.mockResolvedValueOnce({ filename: 'sales.csv', size: csv.length, data: Buffer.from(csv).toString('base64') });
    const code = [
      'import pandas as pd, matplotlib.pyplot as plt, urllib.request',
      "df = pd.read_csv('/work/input/sales.csv')",
      "print('rows', len(df), 'sum', int(df['total'].sum()))",
      "df.head(50).plot(x='month', y='total'); plt.savefig('/work/output/chart.png')",
      "df.describe().to_csv('/work/output/summary.csv')",
      "open('/work/state.txt', 'w').write('kept')",
      'try:',
      "    urllib.request.urlopen('http://example.com', timeout=3); print('NETWORK')",
      'except Exception:',
      "    print('offline')",
    ].join('\n');
    const out = await runPythonTool({ code, files: [GEN] }, deps);
    expect(out).toMatch(/^Python finished — exit code 0/);
    expect(out).toContain('rows 20000 sum 199990000');
    expect(out).toContain('offline');
    expect(stored.map((s) => s.filename)).toEqual(['chart.png', 'summary.csv']);
    expect(stored[0].bytes.subarray(0, 4).toString('hex')).toBe('89504e47');
    expect(images).toEqual(['chart.png']);
  });

  it('keeps /work between calls (each call a fresh process)', async () => {
    const out = await runPythonTool({ code: "import os; print(open('/work/state.txt').read(), os.getpid() > 1)" }, deps);
    expect(out).toContain('kept True');
  });

  it('cannot write the root filesystem and runs as uid 1001', async () => {
    const out = await runPythonTool({ code: "import os\ntry:\n    open('/etc/x', 'w')\n    print('WRITABLE')\nexcept OSError:\n    print('read-only', os.getuid())" }, deps);
    expect(out).toContain('read-only 1001');
  });

  it('kills a program at its wall-clock limit', async () => {
    const t0 = Date.now();
    const out = await runPythonTool({ code: 'import time\ntime.sleep(60)', timeoutSec: 2 }, deps);
    expect(out).toMatch(/^Python timed out — stopped after 2 s/);
    expect(Date.now() - t0).toBeLessThan(30_000);
  });
});

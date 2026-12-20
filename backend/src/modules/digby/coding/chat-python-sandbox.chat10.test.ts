/**
 * CHAT-10 — the chat code interpreter's sandbox container (chat-python-sandbox.ts),
 * with the Docker CLI replaced by a scripted runner (no daemon needed). Pins:
 *   - the create args: --network none, uid 1001, a read-only root with tmpfs
 *     /work + /tmp, memory (no swap) / cpu / pids limits, cap-drop ALL +
 *     no-new-privileges (container.service's hardening, tighter pid ceiling),
 *     no mount of any volume, and a name + label a coding session never uses;
 *   - the image: CHAT_PYTHON_IMAGE, else a CODING_RUNNER_IMAGE that is the Digby
 *     runner, else the published runner (never node:20 — it has no data libs);
 *   - ensure: no Docker → unavailable (nothing is run); a running container is
 *     reused; a stopped one is replaced; a failed create is cleaned up; the
 *     per-host ceiling refuses after an idle reap;
 *   - the reaper: idle past 30 min (in-container stamp), stopped, chat deleted,
 *     past the max age → removed; a fresh one is kept;
 *   - remove is an idempotent `docker rm -f`.
 */
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
const mockChatFindMany = jest.fn(async (..._a: any[]): Promise<Array<{ id: string }>> => []);
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    crossModelChat: { findMany: (...a: any[]) => mockChatFindMany(...a) },
    chatCodingState: { findUnique: jest.fn(async () => null), findMany: jest.fn(async () => []) },
    agentRun: { count: jest.fn(async () => 0), findMany: jest.fn(async () => []) },
  },
}));
jest.mock('../platform/loop-metrics.service', () => ({ __esModule: true, recordLoopMetric: jest.fn(), LOOP_METRIC_KINDS: { WORKSPACE_ISOLATION: 'workspace_isolation' } }));
jest.mock('./dev-container.service', () => ({ __esModule: true, ensureUserDevContainer: jest.fn(async () => null), ensureSessionEgressGrant: jest.fn(async () => null) }));
const mockDockerAvailable = jest.fn(async () => true);
const mockContainerMode = jest.fn(() => true);
jest.mock('./container.service', () => {
  const actual = jest.requireActual('./container.service');
  return { ...actual, isDockerAvailable: () => mockDockerAvailable(), isContainerMode: () => mockContainerMode() };
});

import {
  chatPythonCreateArgs, chatPythonContainerName, chatPythonSessionId, chatPythonImage, ensureChatPythonContainer,
  reapIdleChatPythonSandboxes, removeChatPythonSandbox, noteChatPythonUse, CHAT_PYTHON_LABEL, CHAT_PYTHON_LIMITS,
  CHAT_PYTHON_IDLE_MS, CHAT_PYTHON_MAX_CONTAINERS, DIGBY_RUNNER_IMAGE_DEFAULT,
  __setChatPythonDockerRunnerForTest, __resetChatPythonSandboxForTest, type DockerRunResult, type DockerRunOptions,
} from './chat-python-sandbox';
import { HARDENED_CREATE_ARGS, containerName } from './container.service';

const CHAT = '0b6f6a1e-1c1c-4d4d-8e8e-123456789abc';
const ok = (stdout = '', code = 0, stderr = ''): DockerRunResult => ({
  code, stdout: Buffer.from(stdout), stderr: Buffer.from(stderr), stdoutBytes: stdout.length, stderrBytes: stderr.length,
  stdoutClipped: false, stderrClipped: false, timedOut: false, overflow: false,
});
const calls: Array<{ args: string[]; opts: DockerRunOptions }> = [];
let respond: (args: string[]) => DockerRunResult = () => ok();

beforeEach(() => {
  calls.length = 0;
  __resetChatPythonSandboxForTest();
  mockDockerAvailable.mockResolvedValue(true);
  mockContainerMode.mockReturnValue(true);
  mockChatFindMany.mockResolvedValue([{ id: CHAT }]);
  respond = () => ok();
  __setChatPythonDockerRunnerForTest(async (args, opts) => { calls.push({ args, opts }); return respond(args); });
  delete process.env.CHAT_PYTHON_IMAGE;
  delete process.env.CODING_RUNNER_IMAGE;
});
afterAll(() => __setChatPythonDockerRunnerForTest(null));

const flagValue = (args: string[], flag: string): string | undefined => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};
const flagValues = (args: string[], flag: string): string[] => args.flatMap((a, i) => (a === flag ? [args[i + 1]] : []));

describe('the container a chat sandbox is created with', () => {
  const args = chatPythonCreateArgs(CHAT, 'digby-coding-runner:test');

  it('has NO network', () => {
    expect(flagValue(args, '--network')).toBe('none');
    expect(args.filter((a) => a === '--network')).toHaveLength(1);
  });

  it('runs as the unprivileged uid 1001 on a read-only root, writable only in tmpfs /work and /tmp', () => {
    expect(flagValue(args, '--user')).toBe('1001:1001');
    expect(args).toContain('--read-only');
    const tmpfs = flagValues(args, '--tmpfs');
    expect(tmpfs).toEqual([
      `/work:rw,nosuid,nodev,size=${CHAT_PYTHON_LIMITS.workTmpfs},uid=1001,gid=1001,mode=0700`,
      `/tmp:rw,nosuid,nodev,size=${CHAT_PYTHON_LIMITS.tmpTmpfs},mode=1777`,
    ]);
    expect(flagValue(args, '-w')).toBe('/work');
  });

  it('mounts NOTHING — no workspace volume, no bind, no HOME on a volume', () => {
    expect(args).not.toContain('-v');
    expect(args).not.toContain('--volume');
    expect(args).not.toContain('--mount');
    expect(args.join(' ')).not.toMatch(/coding-workspaces|\.sandbox-home|docker\.sock/);
  });

  it('carries the memory (no swap), cpu and pid limits', () => {
    expect(flagValue(args, '--memory')).toBe('2g');
    expect(flagValue(args, '--memory-swap')).toBe('2g');
    expect(flagValue(args, '--cpus')).toBe('1');
    expect(flagValues(args, '--pids-limit')).toEqual(['256']);
  });

  it('reuses container.service hardening (cap-drop ALL, no-new-privileges) with a tighter pid ceiling than a coding container', () => {
    for (let i = 0; i < HARDENED_CREATE_ARGS.length; i++) {
      if (HARDENED_CREATE_ARGS[i] === '--pids-limit') { i++; continue; }
      expect(args).toContain(HARDENED_CREATE_ARGS[i]);
    }
    expect(flagValue(args, '--cap-drop')).toBe('ALL');
    expect(flagValue(args, '--security-opt')).toBe('no-new-privileges');
    expect(Number(flagValues(args, '--pids-limit')[0])).toBeLessThan(Number(flagValue([...HARDENED_CREATE_ARGS], '--pids-limit')));
    expect(args).toContain('--init');
  });

  it('is keyed chat-py-<chatId> and never shares a name or label with a coding session', () => {
    expect(chatPythonSessionId(CHAT)).toBe(`chat-py-${CHAT}`);
    expect(chatPythonContainerName(CHAT)).toBe(`digby-chat-py-${CHAT}`);
    expect(flagValue(args, '--name')).toBe(`digby-chat-py-${CHAT}`);
    expect(chatPythonContainerName(CHAT)).not.toBe(containerName(CHAT));
    expect(chatPythonContainerName(CHAT)).not.toBe(containerName(chatPythonSessionId(CHAT)));
    const labels = flagValues(args, '--label');
    expect(labels).toContain(`${CHAT_PYTHON_LABEL}=chat-py-${CHAT}`);
    expect(labels.some((l) => l.startsWith('digby.code.session'))).toBe(false);
  });

  it('renders charts to files (Agg) with writable caches in /tmp, then idles on sleep', () => {
    const env = flagValues(args, '-e');
    expect(env).toEqual(expect.arrayContaining(['HOME=/work', 'MPLBACKEND=Agg', 'MPLCONFIGDIR=/tmp/matplotlib', 'PYTHONDONTWRITEBYTECODE=1']));
    expect(args.slice(-3)).toEqual(['digby-coding-runner:test', 'sleep', 'infinity']);
  });
});

describe('the image', () => {
  it('CHAT_PYTHON_IMAGE wins; a Digby CODING_RUNNER_IMAGE is reused; stock node images are never used', () => {
    expect(chatPythonImage({})).toBe(DIGBY_RUNNER_IMAGE_DEFAULT);
    expect(chatPythonImage({ CODING_RUNNER_IMAGE: 'node:24' })).toBe(DIGBY_RUNNER_IMAGE_DEFAULT);
    expect(chatPythonImage({ CODING_RUNNER_IMAGE: 'node:20' })).toBe(DIGBY_RUNNER_IMAGE_DEFAULT);
    expect(chatPythonImage({ CODING_RUNNER_IMAGE: 'ghcr.io/canada-quant/digby-coding-runner:1.2.0' })).toBe('ghcr.io/canada-quant/digby-coding-runner:1.2.0');
    expect(chatPythonImage({ CHAT_PYTHON_IMAGE: 'registry.local/py:7', CODING_RUNNER_IMAGE: 'ghcr.io/canada-quant/digby-coding-runner:1.2.0' })).toBe('registry.local/py:7');
  });
});

describe('ensureChatPythonContainer', () => {
  it('no container runtime → unavailable, and nothing is run (never a host fallback)', async () => {
    mockDockerAvailable.mockResolvedValue(false);
    expect(await ensureChatPythonContainer(CHAT)).toEqual({ ok: false, reason: 'unavailable' });
    expect(calls).toEqual([]);
  });

  it('a running sandbox is reused (no create)', async () => {
    respond = (a) => (a[0] === 'ps' ? ok(`digby-chat-py-${CHAT}\trunning\n`) : ok());
    expect(await ensureChatPythonContainer(CHAT)).toEqual({ ok: true, created: false, name: `digby-chat-py-${CHAT}` });
    expect(calls.some((c) => c.args[0] === 'run')).toBe(false);
  });

  it('a stopped sandbox is removed and recreated with the pinned args, then /work/input + /work/output exist', async () => {
    respond = (a) => (a[0] === 'ps' && a.includes('-a') ? ok(`digby-chat-py-${CHAT}\texited\n`) : ok());
    const r = await ensureChatPythonContainer(CHAT);
    expect(r).toMatchObject({ ok: true, created: true });
    const order = calls.map((c) => c.args[0]);
    expect(order.indexOf('rm')).toBeLessThan(order.indexOf('run'));
    const run = calls.find((c) => c.args[0] === 'run')!;
    expect(run.args).toEqual(chatPythonCreateArgs(CHAT));
    expect(calls.find((c) => c.args[0] === 'exec')!.args).toEqual(['exec', `digby-chat-py-${CHAT}`, 'mkdir', '-p', '/work/input', '/work/output']);
  });

  it('a failed create is reported with the daemon reason and the partial container removed', async () => {
    respond = (a) => (a[0] === 'run' ? ok('', 125, 'Unable to find image\nError response from daemon: pull access denied') : ok());
    const r = await ensureChatPythonContainer(CHAT);
    expect(r).toEqual({ ok: false, reason: 'create_failed', detail: 'Unable to find image' });
    expect(calls.filter((c) => c.args[0] === 'rm').length).toBeGreaterThan(0);
  });

  it('the per-host ceiling refuses a new sandbox after an idle reap could not make room', async () => {
    const many = Array.from({ length: CHAT_PYTHON_MAX_CONTAINERS }, (_, i) => `id${i}`).join('\n');
    respond = (a) => (a[0] === 'ps' && a.includes('-q') ? ok(many) : ok());
    expect(await ensureChatPythonContainer(CHAT)).toEqual({ ok: false, reason: 'capacity' });
    expect(calls.some((c) => c.args[0] === 'run')).toBe(false);
  });

  it('concurrent ensures for one chat share ONE attempt', async () => {
    const [a, b] = await Promise.all([ensureChatPythonContainer(CHAT), ensureChatPythonContainer(CHAT)]);
    expect(a).toEqual(b);
    expect(calls.filter((c) => c.args[0] === 'run')).toHaveLength(1);
  });
});

describe('the idle reaper', () => {
  const name = (id: string) => `digby-chat-py-${id}`;
  const NOW = Date.parse('2026-11-19T12:00:00Z');
  const sec = (ms: number) => String(Math.floor(ms / 1000));
  function fleet(rows: Array<{ id: string; state: string; lastUsedMs?: number; createdMs?: number }>) {
    mockChatFindMany.mockResolvedValue(rows.filter((r) => r.id !== 'gone').map((r) => ({ id: r.id })));
    respond = (a) => {
      if (a[0] === 'ps') return ok(rows.map((r) => `${name(r.id)}\t${r.id}\t${r.state}`).join('\n'));
      const row = rows.find((r) => a.includes(name(r.id)));
      if (a[0] === 'exec' && row) return row.lastUsedMs ? ok(sec(row.lastUsedMs)) : ok('', 1, 'No such file');
      if (a[0] === 'inspect' && row) return ok(new Date(row.createdMs ?? NOW - 60_000).toISOString());
      return ok();
    };
  }
  const removed = () => calls.filter((c) => c.args[0] === 'rm').map((c) => c.args[2]);

  it('removes a sandbox idle past 30 min, a stopped one, one whose chat is gone, and one past its max age — keeps a fresh one', async () => {
    fleet([
      { id: 'fresh', state: 'running', lastUsedMs: NOW - 5 * 60_000 },
      { id: 'idle', state: 'running', lastUsedMs: NOW - CHAT_PYTHON_IDLE_MS - 60_000 },
      { id: 'stopped', state: 'exited', lastUsedMs: NOW - 60_000 },
      { id: 'gone', state: 'running', lastUsedMs: NOW - 60_000 },
      { id: 'old', state: 'running', lastUsedMs: NOW - 60_000, createdMs: NOW - 25 * 3600_000 },
    ]);
    const n = await reapIdleChatPythonSandboxes({ now: NOW });
    expect(n).toBe(4);
    expect(removed().sort()).toEqual([name('gone'), name('idle'), name('old'), name('stopped')].sort());
  });

  it('the in-process memo counts as a use (a busy chat on this process is never reaped)', async () => {
    fleet([{ id: CHAT, state: 'running', lastUsedMs: NOW - 2 * CHAT_PYTHON_IDLE_MS }]);
    noteChatPythonUse(CHAT, NOW - 60_000);
    expect(await reapIdleChatPythonSandboxes({ now: NOW })).toBe(0);
  });

  it('only ever lists its own label (never a coding container)', async () => {
    fleet([]);
    await reapIdleChatPythonSandboxes({ now: NOW });
    const ps = calls.find((c) => c.args[0] === 'ps')!;
    expect(ps.args).toContain(`label=${CHAT_PYTHON_LABEL}`);
    expect(ps.args.join(' ')).not.toContain('digby.code.session');
  });

  it('does nothing without the container runtime', async () => {
    mockDockerAvailable.mockResolvedValue(false);
    expect(await reapIdleChatPythonSandboxes({ now: NOW })).toBe(0);
    expect(calls).toEqual([]);
  });
});

describe('removeChatPythonSandbox', () => {
  it('is an idempotent docker rm -f of the chat sandbox', async () => {
    expect(await removeChatPythonSandbox(CHAT)).toBe(true);
    expect(calls.map((c) => c.args)).toEqual([['rm', '-f', `digby-chat-py-${CHAT}`]]);
  });
  it('is a no-op when container mode is off', async () => {
    mockContainerMode.mockReturnValue(false);
    expect(await removeChatPythonSandbox(CHAT)).toBe(false);
    expect(calls).toEqual([]);
  });
});

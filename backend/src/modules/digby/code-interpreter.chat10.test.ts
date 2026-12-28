/**
 * CHAT-10 — the run_python tool (code-interpreter.ts) against a scripted Docker
 * runner: the container layer is mocked, everything above it is real. Pins:
 *   - availability: not offered to guests, Digby Kids accounts, workers, without
 *     the container runtime, or under CHAT_CODE_INTERPRETER_DISABLED=1; the
 *     executor refuses each of those too and never touches Docker;
 *   - the run: the program goes in on stdin under `timeout -k 3 <T>`, inside the
 *     container (default 60 s, max 300 s); the runner's own limit is a backstop;
 *     exit 124 / a long 137 read as a timeout, a short 137 as out-of-memory;
 *   - stdout / stderr are capped at 20,000 characters each and the cap is stated;
 *   - inputs: the user's own generated file / chat upload / staging upload are
 *     copied IN FULL (never the 50,000-char extracted text); someone else's file
 *     reads as not found and nothing runs;
 *   - outputs: new files in /work/output become GeneratedFile rows (type, count
 *     and size caps; PNG/JPEG inline, svg a file card); unchanged files are not
 *     saved twice; a quota refusal is reported per file;
 *   - ghost chats: the run works, and the sandbox is removed at the turn's end;
 *   - a container that vanished under the call is recreated once.
 *   - PRODUCTION TOPOLOGY (port 2026-11-20): a process WITHOUT Docker (a web box)
 *     offers the tool only while a sandbox host advertises itself, hands the
 *     whole call to it (chat-python-remote — mocked here), attaches the saved
 *     images by reading their bytes back scoped to the caller, and NEVER runs
 *     Docker itself; the host side (serveRemotePythonRun) re-applies every gate.
 */
jest.mock('../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
const mockPrisma: any = {
  user: { findUnique: jest.fn() },
  crossModelChat: { findUnique: jest.fn(), findMany: jest.fn(async () => []) },
  generatedFile: { findFirst: jest.fn() },
  chatFile: { findFirst: jest.fn(), findUnique: jest.fn() },
  chatCodingState: { findUnique: jest.fn(async () => null), findMany: jest.fn(async () => []) },
  agentRun: { count: jest.fn(async () => 0), findMany: jest.fn(async () => []) },
};
jest.mock('../../config/database', () => ({ __esModule: true, default: mockPrisma }));
const mockLoadAttachment: jest.Mock = jest.fn(async () => null);
jest.mock('./upload.controller', () => ({ __esModule: true, loadAttachment: (...a: any[]) => mockLoadAttachment(...a) }));
const mockGetChatAccess: jest.Mock = jest.fn(async () => ({ access: 'owner', exists: true }));
jest.mock('./digby.service', () => ({ __esModule: true, default: { getChatAccess: (...a: any[]) => mockGetChatAccess(...a) } }));
jest.mock('./platform/loop-metrics.service', () => ({ __esModule: true, recordLoopMetric: jest.fn(), LOOP_METRIC_KINDS: { WORKSPACE_ISOLATION: 'workspace_isolation' } }));
jest.mock('./coding/dev-container.service', () => ({ __esModule: true, ensureUserDevContainer: jest.fn(async () => null), ensureSessionEgressGrant: jest.fn(async () => null) }));
const mockDockerAvailable = jest.fn(async () => true);
// The Redis route to box C (coding/chat-python-remote.ts) — scripted per test.
const mockRemoteHost = jest.fn(async () => false);
const mockRemoteRun: jest.Mock = jest.fn(async () => ({ kind: 'unavailable' }));
const mockRemoteRemove: jest.Mock = jest.fn(async () => true);
jest.mock('./coding/chat-python-remote', () => ({
  __esModule: true,
  remotePythonHostAvailable: () => mockRemoteHost(),
  requestRemotePythonRun: (...a: any[]) => mockRemoteRun(...a),
  requestRemotePythonRemove: (...a: any[]) => mockRemoteRemove(...a),
}));
// serveRemotePythonRun stores outputs through the tool executor's seam (lazy import).
const mockStoreRunPythonOutput: jest.Mock = jest.fn(async (_u: string, _c: string, _f: any) => ({ ok: true, id: 'host-f-1' }));
jest.mock('./tool-executor', () => ({ __esModule: true, storeRunPythonOutput: (...a: any[]) => mockStoreRunPythonOutput(...a) }));
jest.mock('./coding/container.service', () => {
  const actual = jest.requireActual('./coding/container.service');
  return { ...actual, isDockerAvailable: () => mockDockerAvailable(), isContainerMode: () => true };
});

import {
  serveRemotePythonRun, removeChatPythonSandboxAnywhere, remoteRunBudgetMs,
  runPythonTool, codeInterpreterOffer, settleChatPythonTurn, validateRunPythonArgs, capOutput, formatRunPythonResult,
  resolveRunPythonInput, sandboxFileName, parseOutputListing, RUN_PYTHON_MSG, RUN_PYTHON_OUTPUT_CAP_CHARS,
  RUN_PYTHON_MAX_OUTPUT_FILES, RUN_PYTHON_MAX_OUTPUT_FILE_BYTES, PYTHON_OUTPUT_MARKER, __resetCodeInterpreterForTest,
  type RunPythonDeps,
} from './code-interpreter';
import { __setChatPythonDockerRunnerForTest, __resetChatPythonSandboxForTest, type DockerRunResult, type DockerRunOptions } from './coding/chat-python-sandbox';
import { takeGhostPythonTurn } from './code-interpreter-turns';
import { readFileSync } from 'fs';
import { join } from 'path';

const USER = 'u-1';
const CHAT = 'c0ffee00-0000-4000-8000-000000000001';
const SANDBOX = `digby-chat-py-${CHAT}`;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

const res = (o: Partial<DockerRunResult> & { out?: string | Buffer; err?: string } = {}): DockerRunResult => {
  const stdout = Buffer.isBuffer(o.out) ? o.out : Buffer.from(o.out ?? '');
  const stderr = Buffer.from(o.err ?? '');
  return { code: 0, stdoutBytes: stdout.length, stderrBytes: stderr.length, stdoutClipped: false, stderrClipped: false, timedOut: false, overflow: false, ...o, stdout, stderr };
};

/** A scripted sandbox: files in /work/output, what python does, and every docker call made. */
class FakeSandbox {
  calls: Array<{ args: string[]; opts: DockerRunOptions }> = [];
  output = new Map<string, Buffer>();
  inputs = new Map<string, Buffer>();
  running = true;
  python: (code: string) => { result: Partial<DockerRunResult> & { out?: string; err?: string }; writes?: Record<string, Buffer> } =
    () => ({ result: { out: 'hello\n' } });
  goneOnce = false;
  goneOnCopy = false;
  pythonGoneOnce = false;
  private stamp = 0;
  handle = async (args: string[], opts: DockerRunOptions): Promise<DockerRunResult> => {
    this.calls.push({ args, opts });
    if (args[0] === 'ps' && args.includes('-q')) return res({ out: this.running ? 'abc\n' : '' });
    if (args[0] === 'ps' && args.includes('status=running')) return res({ out: this.running ? `${SANDBOX}\n` : '' });
    if (args[0] === 'ps') return res({ out: this.running ? `${SANDBOX}\trunning\n` : '' });
    if (args[0] === 'run') { this.running = true; return res(); }
    if (args[0] === 'rm') { this.running = false; this.output.clear(); return res(); }
    if (args[0] !== 'exec') return res();
    const argv = args.slice(args.indexOf(SANDBOX) + 1);
    if (this.goneOnce) { this.goneOnce = false; return res({ code: 1, err: `Error response from daemon: No such container: ${SANDBOX}` }); }
    if (argv[0] === 'mkdir') return res();
    if (argv[0] === 'sh' && argv[1] === '-c' && argv[2].includes('find . -maxdepth 1')) {
      const listing = [...this.output.entries()].map(([n, b]) => `${n}\0${b.length}\0${this.stampOf(n)}\0`).join('');
      return res({ out: listing });
    }
    if (argv[0] === 'sh' && argv[1] === '-c' && argv[2] === 'cat > "$1"') {
      if (this.goneOnCopy) { this.goneOnCopy = false; this.running = false; return res({ code: 1, err: `Error response from daemon: No such container: ${SANDBOX}` }); }
      this.inputs.set(argv[4], Buffer.from(opts.input as Buffer));
      return res();
    }
    if (argv[0] === 'timeout') {
      if (this.pythonGoneOnce) { this.pythonGoneOnce = false; this.running = false; this.output.clear(); return res({ code: 1, err: `Error response from daemon: No such container: ${SANDBOX}` }); }
      const r = this.python(String(opts.input));
      for (const [n, b] of Object.entries(r.writes ?? {})) { this.output.set(n, b); this.stamps.set(n, ++this.stamp); }
      return res(r.result);
    }
    if (argv[0] === 'cat') {
      const f = this.output.get(argv[2].replace('/work/output/', ''));
      return f ? res({ out: f }) : res({ code: 1, err: 'No such file' });
    }
    return res();
  };
  stamps = new Map<string, number>();
  stampOf(n: string) { return `${this.stamps.get(n) ?? 0}.5`; }
  pythonCall() { return this.calls.find((c) => c.args.includes('timeout')); }
}

let box: FakeSandbox;
let stored: Array<{ filename: string; format: string; mimeType: string; bytes: Buffer; textContent: string }>;
let images: Array<{ mediaType: string; name: string; fileId: string }>;
let storeImpl: RunPythonDeps['storeOutput'];
const deps = (over: Partial<RunPythonDeps> = {}): RunPythonDeps => ({
  userId: USER,
  chatId: CHAT,
  storeOutput: (f) => storeImpl(f),
  attachImage: (img) => { images.push({ mediaType: img.mediaType, name: img.name, fileId: img.fileId }); },
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  __resetCodeInterpreterForTest();
  __resetChatPythonSandboxForTest();
  delete process.env.CHAT_CODE_INTERPRETER_DISABLED;
  delete process.env.CHAT_GHOST_MODE_DISABLED;
  box = new FakeSandbox();
  __setChatPythonDockerRunnerForTest(box.handle);
  stored = [];
  images = [];
  storeImpl = async (f) => { stored.push(f); return { ok: true, id: `f-${stored.length}` }; };
  mockDockerAvailable.mockResolvedValue(true);
  mockRemoteHost.mockResolvedValue(false);
  mockRemoteRun.mockResolvedValue({ kind: 'unavailable' });
  mockPrisma.user.findUnique.mockResolvedValue({ isChild: false });
  mockPrisma.crossModelChat.findUnique.mockResolvedValue({ ghostMode: false });
  mockPrisma.generatedFile.findFirst.mockResolvedValue(null);
  mockPrisma.chatFile.findFirst.mockResolvedValue(null);
  mockPrisma.chatFile.findUnique.mockResolvedValue(null);
  mockLoadAttachment.mockResolvedValue(null);
  mockGetChatAccess.mockResolvedValue({ access: 'owner', exists: true });
});
afterAll(() => __setChatPythonDockerRunnerForTest(null));

// ── availability ──────────────────────────────────────────────────────────────

describe('when the code interpreter is offered', () => {
  it('a signed-in adult with the container runtime up → offered', async () => {
    expect(await codeInterpreterOffer({ userId: USER, sessionId: CHAT })).toEqual({ offered: true });
  });
  it('never to a guest (no user, the anonymous sentinel, an anon- session)', async () => {
    for (const input of [{ userId: null, sessionId: CHAT }, { userId: 'anonymous', sessionId: 'anon-x' }, { userId: 'anon-123', sessionId: 'anon-123' }, { userId: USER, sessionId: 'anon-abc' }]) {
      expect(await codeInterpreterOffer(input)).toEqual({ offered: false, reason: 'guest' });
    }
  });
  it('never to a Digby Kids account; a failed account read fails closed', async () => {
    mockPrisma.user.findUnique.mockResolvedValueOnce({ isChild: true });
    expect(await codeInterpreterOffer({ userId: USER, sessionId: CHAT })).toEqual({ offered: false, reason: 'child_account' });
    mockPrisma.user.findUnique.mockRejectedValueOnce(new Error('db down'));
    expect(await codeInterpreterOffer({ userId: USER, sessionId: CHAT })).toEqual({ offered: false, reason: 'lookup_failed' });
  });
  it('never to a worker role', async () => {
    expect(await codeInterpreterOffer({ userId: USER, sessionId: CHAT, role: 'researcher' })).toEqual({ offered: false, reason: 'worker' });
  });
  it('never without the container runtime', async () => {
    mockDockerAvailable.mockResolvedValue(false);
    expect(await codeInterpreterOffer({ userId: USER, sessionId: CHAT })).toEqual({ offered: false, reason: 'no_sandbox' });
  });
  it('never under the admin switch CHAT_CODE_INTERPRETER_DISABLED=1 (checked first — no probe, no DB read)', async () => {
    process.env.CHAT_CODE_INTERPRETER_DISABLED = '1';
    expect(await codeInterpreterOffer({ userId: USER, sessionId: CHAT })).toEqual({ offered: false, reason: 'disabled' });
    expect(mockDockerAvailable).not.toHaveBeenCalled();
    expect(mockPrisma.user.findUnique).not.toHaveBeenCalled();
  });
});

describe('the executor refuses — and never touches Docker — when the tool should not run', () => {
  const code = { code: 'print(1)' };
  it('admin switch', async () => {
    process.env.CHAT_CODE_INTERPRETER_DISABLED = '1';
    expect(await runPythonTool(code, deps())).toBe(RUN_PYTHON_MSG.disabled);
    expect(box.calls).toEqual([]);
  });
  it('guest', async () => {
    expect(await runPythonTool(code, deps({ userId: 'anonymous' }))).toBe(RUN_PYTHON_MSG.signIn);
    expect(box.calls).toEqual([]);
  });
  it('kid account', async () => {
    mockPrisma.user.findUnique.mockResolvedValue({ isChild: true });
    expect(await runPythonTool(code, deps())).toBe(RUN_PYTHON_MSG.child);
    expect(box.calls).toEqual([]);
  });
  it('no container runtime — answers clearly, never runs code on the host', async () => {
    mockDockerAvailable.mockResolvedValue(false);
    const r = await runPythonTool(code, deps());
    expect(r).toBe(RUN_PYTHON_MSG.noSandbox);
    expect(r).toMatch(/will never be run on the server itself/);
    expect(box.calls).toEqual([]);
  });
  it('a chat-less run', async () => {
    expect(await runPythonTool(code, deps({ chatId: null }))).toBe(RUN_PYTHON_MSG.noChat);
    expect(box.calls).toEqual([]);
  });
  it('bad arguments are refused before any Docker work', async () => {
    expect(await runPythonTool({}, deps())).toMatch(/needs `code`/);
    expect(await runPythonTool({ code: 'x', timeoutSec: 301 }, deps())).toMatch(/timeoutSec must be 1–300/);
    expect(await runPythonTool({ code: 'x', files: 'nope' }, deps())).toMatch(/`files` must be a list/);
    expect(box.calls).toEqual([]);
  });
});

// ── the run ───────────────────────────────────────────────────────────────────

describe('running a program', () => {
  it('sends the program on stdin to python3 under an in-container timeout (default 60 s) and reports stdout + exit 0', async () => {
    box.python = (code) => ({ result: { out: `ran: ${code.length}\n` } });
    const out = await runPythonTool({ code: 'print(6*7)' }, deps());
    const call = box.pythonCall()!;
    expect(call.args).toEqual(['exec', '-i', '-w', '/work', SANDBOX, 'timeout', '-k', '3', '60', 'python3', '-u', '-']);
    expect(call.opts.input).toBe('print(6*7)');
    expect(call.opts.timeoutMs).toBe(80_000); // the backstop sits above the in-container kill
    expect(out.split('\n')[0]).toMatch(/^Python finished — exit code 0 · \d+\.\d s\.$/);
    expect(out).toContain('--- stdout (8 chars) ---\nran: 10');
    expect(out).toContain('--- stderr (empty) ---');
    expect(out).toContain('Sandbox: no network');
  });

  it('timeoutSec raises the limit (max 300)', async () => {
    await runPythonTool({ code: 'x', timeoutSec: 300 }, deps());
    const call = box.pythonCall()!;
    expect(call.args.slice(5, 9)).toEqual(['timeout', '-k', '3', '300']);
    expect(call.opts.timeoutMs).toBe(320_000);
    expect(validateRunPythonArgs({ code: 'x', timeoutSec: 0 }).ok).toBe(false);
  });

  it('the in-container kill (exit 124) reads as a timeout', async () => {
    box.python = () => ({ result: { code: 124, out: 'partial\n' } });
    const out = await runPythonTool({ code: 'while True: pass', timeoutSec: 5 }, deps());
    expect(out).toMatch(/^Python timed out — stopped after 5 s, the limit for this call\./);
  });

  it('the runner backstop firing also reads as a timeout', async () => {
    box.python = () => ({ result: { code: null, timedOut: true } });
    expect(await runPythonTool({ code: 'x' }, deps())).toMatch(/^Python timed out/);
  });

  it('a quick SIGKILL (137) reads as out of memory', async () => {
    box.python = () => ({ result: { code: 137, err: 'Killed' } });
    expect(await runPythonTool({ code: 'x' }, deps())).toMatch(/^Python was stopped — exit code 137 .*ran out of memory \(the sandbox has 2 GB\)/);
  });

  it('a traceback: exit code + stderr first so it survives the display cut', async () => {
    box.python = () => ({ result: { code: 1, out: 'before\n', err: 'Traceback (most recent call last):\nZeroDivisionError: division by zero\n' } });
    const out = await runPythonTool({ code: '1/0' }, deps());
    expect(out).toMatch(/^Python failed — exit code 1 /);
    expect(out.indexOf('--- stderr')).toBeLessThan(out.indexOf('--- stdout'));
    expect(out).toContain('ZeroDivisionError');
  });

  it('caps stdout and stderr at 20,000 characters each and says so', async () => {
    const big = 'x'.repeat(50_000);
    box.python = () => ({ result: { out: big, err: 'e'.repeat(30_000), code: 1 } });
    const out = await runPythonTool({ code: 'x' }, deps());
    expect(out).toContain(`--- stdout (50,000 chars; capped at ${RUN_PYTHON_OUTPUT_CAP_CHARS.toLocaleString('en-US')}) ---`);
    expect(out).toContain('--- stderr (30,000 chars; capped at 20,000) ---');
    expect(out).toContain('[output cut here — capped at 20,000 characters]');
    expect(out.length).toBeLessThan(45_000);
    expect(capOutput('a'.repeat(100), 1000)).toEqual({ text: 'a'.repeat(100), capped: false });
  });

  it('stamps "last used" and makes the dirs on every call (the reaper reads the stamp)', async () => {
    await runPythonTool({ code: 'x' }, deps());
    const lists = box.calls.filter((c) => c.args.includes('sh') && String(c.args[c.args.length - 1]).includes('find'));
    expect(lists).toHaveLength(2); // before + after
    expect(lists[0].args[lists[0].args.length - 1]).toContain('date +%s > /tmp/.digby-last-used');
    expect(lists[0].args[lists[0].args.length - 1]).toContain('mkdir -p /work/input /work/output');
  });

  it('a container that vanished under the call is recreated once, with a note', async () => {
    box.goneOnce = true;
    const out = await runPythonTool({ code: 'print(1)' }, deps());
    expect(out).toMatch(/^Python finished/);
    expect(out).toContain('the sandbox had been cleared');
    expect(box.calls.filter((c) => c.args.includes('timeout'))).toHaveLength(1);
  });

  it('a container lost while copying an input is recreated, the input copied again, and the program run once', async () => {
    mockPrisma.generatedFile.findFirst.mockResolvedValue({ filename: 'd.csv', size: 3, data: Buffer.from('1,2').toString('base64') });
    box.goneOnCopy = true;
    const out = await runPythonTool({ code: 'print(1)', files: ['11111111-1111-4111-8111-111111111111'] }, deps());
    expect(out).toMatch(/^Python finished/);
    expect(out).toContain('the sandbox had been cleared');
    expect(box.calls.filter((c) => c.args[0] === 'run')).toHaveLength(1); // recreated
    expect(box.inputs.get('/work/input/d.csv')!.toString()).toBe('1,2');
    expect(box.calls.filter((c) => c.args.includes('timeout'))).toHaveLength(1);
  });

  it('a container that died at the moment the program was launched is recreated and the program run once more', async () => {
    box.pythonGoneOnce = true;
    let runs = 0;
    box.python = () => { runs++; return { result: { out: 'ok\n' } }; };
    const out = await runPythonTool({ code: 'print(1)' }, deps());
    expect(out).toMatch(/^Python finished/);
    expect(runs).toBe(1);
    expect(box.calls.filter((c) => c.args[0] === 'run')).toHaveLength(1);
  });

  it("a program that merely PRINTS the daemon's 'No such container' wording is never re-run (the container is still up)", async () => {
    let runs = 0;
    box.python = () => { runs++; return { result: { code: 1, err: `Error response from daemon: No such container: ${SANDBOX}\n` } }; };
    const out = await runPythonTool({ code: 'import sys; sys.exit(1)' }, deps());
    expect(runs).toBe(1);
    expect(out).toMatch(/^Python failed — exit code 1/);
  });

  it('serializes calls in one chat (they share /work)', async () => {
    const order: string[] = [];
    box.python = (code) => { order.push(code); return { result: { out: code } }; };
    await Promise.all([runPythonTool({ code: 'A' }, deps()), runPythonTool({ code: 'B' }, deps())]);
    expect(order).toEqual(['A', 'B']);
  });
});

// ── inputs ────────────────────────────────────────────────────────────────────

describe('input files', () => {
  const GEN = '11111111-1111-4111-8111-111111111111';
  const UP = '22222222-2222-4222-8222-222222222222';
  const CF = '33333333-3333-4333-8333-333333333333';
  const bigCsv = `a,b\n${'1,2\n'.repeat(40_000)}`; // 160 KB — far past the 50,000-char upload text cut

  it("the user's own generated file is copied IN FULL to /work/input/<name>", async () => {
    mockPrisma.generatedFile.findFirst.mockResolvedValue({ filename: 'sales.csv', size: bigCsv.length, data: Buffer.from(bigCsv).toString('base64') });
    const out = await runPythonTool({ code: 'x', files: [GEN] }, deps());
    expect(mockPrisma.generatedFile.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: GEN, userId: USER } }));
    expect(box.inputs.get('/work/input/sales.csv')!.toString()).toBe(bigCsv);
    expect(out).toContain('Inputs: /work/input/sales.csv (156.3 KB)');
  });

  it('a staging upload is copied from its RAW bytes, never the 50,000-char extracted text', async () => {
    mockLoadAttachment.mockResolvedValue({ type: 'document', filename: 'big.csv', ownerUserId: USER, base64: Buffer.from(bigCsv).toString('base64'), extractedText: bigCsv.slice(0, 50_000) });
    await runPythonTool({ code: 'x', files: [UP] }, deps());
    const copied = box.inputs.get('/work/input/big.csv')!;
    expect(copied.length).toBe(bigCsv.length);
    expect(copied.length).toBeGreaterThan(50_000);
  });

  it('a durable chat upload the user can read is copied in full', async () => {
    mockPrisma.chatFile.findFirst.mockResolvedValue({ id: CF, chatId: CHAT, filename: 'q3.xlsx', sizeBytes: 4 });
    mockPrisma.chatFile.findUnique.mockResolvedValue({ data: new Uint8Array([1, 2, 3, 4]) });
    await runPythonTool({ code: 'x', files: [CF] }, deps());
    expect([...box.inputs.get('/work/input/q3.xlsx')!]).toEqual([1, 2, 3, 4]);
  });

  it("someone else's file reads as NOT FOUND and nothing runs", async () => {
    // generated file: the userId filter returns nothing; chat upload: no read access; staging: another owner.
    mockPrisma.chatFile.findFirst.mockResolvedValue({ id: CF, chatId: 'their-chat', filename: 'secret.csv', sizeBytes: 4 });
    mockGetChatAccess.mockResolvedValue({ access: 'none', exists: true });
    mockLoadAttachment.mockResolvedValue({ type: 'document', filename: 'x.csv', ownerUserId: 'someone-else', base64: 'AAAA' });
    for (const id of [GEN, CF, UP]) {
      const out = await runPythonTool({ code: 'x', files: [id] }, deps());
      expect(out).toBe(`run_python: No file "${id}" was found for this user. Pass an id from list_files (a chat upload id or a generated File id) or an attachment's uploadId. The code was NOT run.`);
    }
    expect(box.calls).toEqual([]);
    expect(mockPrisma.chatFile.findUnique).not.toHaveBeenCalled(); // the bytes of a foreign upload are never loaded
  });

  it('an expired staging id resolves to its durable copy in THIS chat; a filename resolves among this chat\'s uploads', async () => {
    mockPrisma.chatFile.findFirst.mockImplementation(async ({ where }: any) => (where.uploadId === UP || where.filename === 'notes.txt' ? { id: CF, chatId: CHAT, filename: where.filename ?? 'old.csv', sizeBytes: 2 } : null));
    mockPrisma.chatFile.findUnique.mockResolvedValue({ data: new Uint8Array([7, 8]) });
    expect((await resolveRunPythonInput(USER, CHAT, UP)).ok).toBe(true);
    expect(mockPrisma.chatFile.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { uploadId: UP, chatId: CHAT } }));
    expect(await resolveRunPythonInput(USER, CHAT, 'notes.txt')).toMatchObject({ ok: true, filename: 'notes.txt' });
    expect((await resolveRunPythonInput(USER, null, 'notes.txt')).ok).toBe(false);
  });

  it('names are made safe and unique (no paths, no hidden dot files)', async () => {
    expect(sandboxFileName('../../etc/passwd')).toBe('passwd');
    expect(sandboxFileName('.bashrc')).toBe('bashrc');
    expect(sandboxFileName('Q3 résumé.csv')).toBe('Q3 r_sum_.csv');
    expect(sandboxFileName('')).toBe('file');
    mockPrisma.generatedFile.findFirst.mockResolvedValue({ filename: 'data.csv', size: 1, data: 'QQ==' });
    await runPythonTool({ code: 'x', files: [GEN, '44444444-4444-4444-8444-444444444444'] }, deps());
    expect([...box.inputs.keys()]).toEqual(['/work/input/data.csv', '/work/input/data (2).csv']);
  });
});

// ── outputs ───────────────────────────────────────────────────────────────────

describe('output files', () => {
  it('new files in /work/output become GeneratedFile rows; PNG renders inline, others are file cards with download links', async () => {
    box.python = () => ({ result: { out: 'done\n' }, writes: { 'chart.png': PNG, 'summary.csv': Buffer.from('a,b\n1,2\n'), 'notes.svg': Buffer.from('<svg/>') } });
    const out = await runPythonTool({ code: 'x' }, deps());
    expect(stored.map((s) => [s.filename, s.format, s.mimeType])).toEqual([
      ['chart.png', 'png', 'image/png'], ['notes.svg', 'svg', 'image/svg+xml'], ['summary.csv', 'csv', 'text/csv'],
    ]);
    expect(stored[2].textContent).toBe(`${PYTHON_OUTPUT_MARKER} summary.csv — written by run_python in chat ${CHAT}\na,b\n1,2\n`);
    expect(stored[0].textContent.startsWith(PYTHON_OUTPUT_MARKER)).toBe(true);
    expect(images).toEqual([{ mediaType: 'image/png', name: 'chart.png', fileId: 'f-1' }]); // svg is never inline
    expect(out).toContain('Saved files (3)');
    expect(out).toContain('- chart.png (png, 11 B, shown inline) · File id f-1 · /api/digby/generated-files/f-1/download');
    expect(out).toContain('- summary.csv (csv, 8 B) · File id f-3 · /api/digby/generated-files/f-3/download');
  });

  it('a file that was already there and did not change is not saved again', async () => {
    box.output.set('old.csv', Buffer.from('x'));
    box.python = () => ({ result: {}, writes: { 'new.csv': Buffer.from('y') } });
    await runPythonTool({ code: 'x' }, deps());
    expect(stored.map((s) => s.filename)).toEqual(['new.csv']);
  });

  it('unsupported types, empty files, oversize files and a fake PNG are skipped with a reason', async () => {
    box.python = () => ({ result: {}, writes: { 'model.pkl': Buffer.from('x'), 'empty.txt': Buffer.alloc(0), 'fake.png': Buffer.from('not a png'), 'huge.csv': Buffer.alloc(RUN_PYTHON_MAX_OUTPUT_FILE_BYTES + 1, 0x41) } });
    const out = await runPythonTool({ code: 'x' }, deps());
    expect(stored).toEqual([]);
    expect(out).toContain('Not saved: model.pkl — unsupported type');
    expect(out).toContain('Not saved: empty.txt — empty file');
    expect(out).toContain('Not saved: fake.png — is not really a PNG image');
    expect(out).toMatch(/Not saved: huge\.csv — 20\.0 MB is over the 20\.0 MB per-file cap/);
  });

  it(`saves at most ${RUN_PYTHON_MAX_OUTPUT_FILES} files per call`, async () => {
    const writes: Record<string, Buffer> = {};
    for (let i = 0; i < 12; i++) writes[`f${String(i).padStart(2, '0')}.txt`] = Buffer.from(`row ${i}`);
    box.python = () => ({ result: {}, writes });
    const out = await runPythonTool({ code: 'x' }, deps());
    expect(stored).toHaveLength(RUN_PYTHON_MAX_OUTPUT_FILES);
    expect(out).toContain('Not saved: f10.txt — more than 10 files in one call');
  });

  it('a storage-quota refusal is reported per file (nothing silently lost)', async () => {
    storeImpl = async () => ({ ok: false, message: 'Storage quota reached: this account already has 100 generated files.' });
    box.python = () => ({ result: {}, writes: { 'a.csv': Buffer.from('1') } });
    expect(await runPythonTool({ code: 'x' }, deps())).toContain('Not saved: a.csv — Storage quota reached');
  });

  it('the listing parser drops names it cannot trust', () => {
    const m = parseOutputListing('ok.csv\u00003\u00001.0\u0000bad\nname.csv\u00001\u00002.0\u0000');
    expect([...m.keys()]).toEqual(['ok.csv']);
  });
});

// ── ghost chats ───────────────────────────────────────────────────────────────

describe('ghost chats', () => {
  it('works, delivers its outputs, says /work goes at the end of the turn — and the turn end removes the sandbox', async () => {
    mockPrisma.crossModelChat.findUnique.mockResolvedValue({ ghostMode: true });
    box.python = () => ({ result: { out: 'ok' }, writes: { 'r.csv': Buffer.from('1') } });
    const out = await runPythonTool({ code: 'x' }, deps());
    expect(stored.map((s) => s.filename)).toEqual(['r.csv']);
    expect(out).toContain('This is a ghost chat: /work is removed at the end of this turn.');
    expect(box.calls.some((c) => c.args[0] === 'rm')).toBe(false); // not mid-turn: later calls this turn keep /work
    await settleChatPythonTurn(CHAT);
    expect(box.calls.filter((c) => c.args[0] === 'rm').map((c) => c.args)).toEqual([['rm', '-f', SANDBOX]]);
    expect(takeGhostPythonTurn(CHAT)).toBe(false); // the mark is consumed
  });

  it('a normal chat keeps its sandbox past the turn', async () => {
    await runPythonTool({ code: 'x' }, deps());
    await settleChatPythonTurn(CHAT);
    expect(box.calls.some((c) => c.args[0] === 'rm')).toBe(false);
  });

  it('CHAT_GHOST_MODE_DISABLED=1 means the chat is not treated as ghost', async () => {
    process.env.CHAT_GHOST_MODE_DISABLED = '1';
    mockPrisma.crossModelChat.findUnique.mockResolvedValue({ ghostMode: true });
    await runPythonTool({ code: 'x' }, deps());
    await settleChatPythonTurn(CHAT);
    expect(box.calls.some((c) => c.args[0] === 'rm')).toBe(false);
  });
});

describe('the turn end (chat-agent.service runChatAgentTurn)', () => {
  it('takes the ghost mark in a finally — a turn that throws still removes the sandbox (wherever it lives) — and only loads the interpreter module when marked', () => {
    // Source pin: the chat-agent service's import graph cannot load under jest (config/env exits), the
    // same reason capability-surface.b7f4c2a9.test.ts reads its source. The leaf's behaviour is pinned above.
    const src = readFileSync(join(__dirname, 'chat-agent', 'chat-agent.service.ts'), 'utf8');
    const fn = src.slice(src.indexOf('export async function runChatAgentTurn('), src.indexOf('async function runChatAgentTurnInner('));
    // Port 2026-11-20: the sandbox lives on box C in production, so the turn end removes it ANYWHERE.
    expect(fn).toMatch(/\} finally \{[\s\S]*if \(takeGhostPythonTurn\(args\.chatId\)\)[\s\S]*import\('\.\.\/code-interpreter'\)[\s\S]*removeChatPythonSandboxAnywhere\(/);
    expect(src).toContain("import { takeGhostPythonTurn } from '../code-interpreter-turns';");
  });
});

describe('the result text is a contract (the chat card parses it)', () => {
  it('header, saved-file lines, then the two sections — stdout first on success', () => {
    const text = formatRunPythonResult({
      status: 'ok', exitCode: 0, elapsedMs: 1234, timeoutSec: 60, stdout: 'hi', stdoutChars: 2, stdoutCapped: false,
      stderr: '', stderrChars: 0, stderrCapped: false, saved: [{ filename: 'a.png', format: 'png', size: 2048, fileId: 'id1', inline: true }],
      skipped: [], inputs: [], notes: [], ghost: false,
    });
    expect(text.split('\n')).toEqual([
      'Python finished — exit code 0 · 1.2 s.',
      'Sandbox: no network; files in /work stay for this chat until it has been idle 30 minutes.',
      'Saved files (1) — already shown to the user under this call (images inline, the rest as file cards); never embed them again. If you link one, use its path exactly:',
      '- a.png (png, 2.0 KB, shown inline) · File id id1 · /api/digby/generated-files/id1/download',
      '--- stdout (2 chars) ---',
      'hi',
      '--- stderr (empty) ---',
    ]);
  });
});

// ── production topology: no Docker on this process (a web box) ────────────────

describe('production topology — the web box hands the call to the sandbox host (box C)', () => {
  beforeEach(() => { mockDockerAvailable.mockResolvedValue(false); });

  it('is offered only while a sandbox host advertises itself', async () => {
    expect(await codeInterpreterOffer({ userId: USER, sessionId: CHAT })).toEqual({ offered: false, reason: 'no_sandbox' });
    mockRemoteHost.mockResolvedValue(true);
    expect(await codeInterpreterOffer({ userId: USER, sessionId: CHAT })).toEqual({ offered: true });
  });

  it('runs on the host, never in this process: the result text comes back and the saved images are attached from generated_files, scoped to the caller', async () => {
    mockRemoteRun.mockResolvedValue({ kind: 'done', result: { text: 'Python finished — exit code 0 · 0.4 s.', ghost: false, images: [{ mediaType: 'image/png', name: 'chart.png', fileId: 'gf-9' }] } });
    mockPrisma.generatedFile.findFirst.mockResolvedValue({ data: PNG.toString('base64') });
    const attached: any[] = [];
    const out = await runPythonTool({ code: 'print(1)', files: ['f1'], timeoutSec: 30 }, deps({ attachImage: (img) => attached.push(img) }));
    expect(out).toBe('Python finished — exit code 0 · 0.4 s.');
    expect(mockRemoteRun).toHaveBeenCalledWith(USER, CHAT, { code: 'print(1)', files: ['f1'], timeoutSec: 30 }, remoteRunBudgetMs(30));
    expect(mockPrisma.generatedFile.findFirst).toHaveBeenCalledWith({ where: { id: 'gf-9', userId: USER }, select: { data: true } });
    expect(attached).toEqual([{ mediaType: 'image/png', data: PNG.toString('base64'), name: 'chart.png', fileId: 'gf-9' }]);
    expect(box.calls).toEqual([]); // no docker call in this process
    expect(stored).toEqual([]);    // the host stored the outputs, not this process
  });

  it('(eefc1c60) a flagged run forwards the remedy flag as the 5th pyexec argument; a flagless run keeps the historical 4-arg call shape', async () => {
    mockRemoteRun.mockResolvedValue({ kind: 'done', result: { text: 'ok', ghost: false, images: [] } });
    await runPythonTool({ code: 'print(1)', files: ['f1'], timeoutSec: 30 }, deps({ deleteDocumentExecutable: false }));
    expect(mockRemoteRun).toHaveBeenCalledWith(USER, CHAT, { code: 'print(1)', files: ['f1'], timeoutSec: 30 }, remoteRunBudgetMs(30), { deleteDocumentExecutable: false });
    await runPythonTool({ code: 'print(1)', files: ['f1'], timeoutSec: 30 }, deps({ deleteDocumentExecutable: true }));
    expect(mockRemoteRun).toHaveBeenLastCalledWith(USER, CHAT, { code: 'print(1)', files: ['f1'], timeoutSec: 30 }, remoteRunBudgetMs(30), { deleteDocumentExecutable: true });
    // Flagless stays byte-identical to the pre-eefc1c60 call — the arity pin
    // in the test above asserts the same shape.
    await runPythonTool({ code: 'print(1)', files: ['f1'], timeoutSec: 30 }, deps());
    expect(mockRemoteRun).toHaveBeenLastCalledWith(USER, CHAT, { code: 'print(1)', files: ['f1'], timeoutSec: 30 }, remoteRunBudgetMs(30));
  });

  it('an image id that is not the caller\'s (or an unknown media type) is never attached', async () => {
    mockRemoteRun.mockResolvedValue({ kind: 'done', result: { text: 'ok', ghost: false, images: [{ mediaType: 'image/png', name: 'a.png', fileId: 'someone-elses' }, { mediaType: 'image/svg+xml', name: 'b.svg', fileId: 'gf-2' }] } });
    mockPrisma.generatedFile.findFirst.mockResolvedValue(null);
    const attached: any[] = [];
    await runPythonTool({ code: 'x' }, deps({ attachImage: (img) => attached.push(img) }));
    expect(attached).toEqual([]);
    expect(mockPrisma.generatedFile.findFirst).toHaveBeenCalledTimes(1); // the svg is never even read
  });

  it('nobody claimed it → the honest no-sandbox sentence (the code was NOT run)', async () => {
    mockRemoteRun.mockResolvedValue({ kind: 'unavailable' });
    expect(await runPythonTool({ code: 'x' }, deps())).toBe(RUN_PYTHON_MSG.noSandbox);
  });

  it('claimed but no result in the budget → "may or may not have completed", never a silent retry', async () => {
    mockRemoteRun.mockResolvedValue({ kind: 'lost' });
    expect(await runPythonTool({ code: 'x' }, deps())).toBe(RUN_PYTHON_MSG.remoteLost);
    expect(mockRemoteRun).toHaveBeenCalledTimes(1);
  });

  it('the gates run BEFORE the hand-off: a guest, a kid or a bad argument never reaches the host', async () => {
    expect(await runPythonTool({ code: 'x' }, deps({ userId: 'anonymous' }))).toBe(RUN_PYTHON_MSG.signIn);
    mockPrisma.user.findUnique.mockResolvedValueOnce({ isChild: true });
    expect(await runPythonTool({ code: 'x' }, deps())).toBe(RUN_PYTHON_MSG.child);
    expect(await runPythonTool({ code: '' }, deps())).toMatch(/needs `code`/);
    expect(mockRemoteRun).not.toHaveBeenCalled();
  });

  it('a ghost run on the host marks THIS process\'s turn, so the turn end removes the sandbox on the host', async () => {
    mockRemoteRun.mockResolvedValue({ kind: 'done', result: { text: 'ok', ghost: true, images: [] } });
    await runPythonTool({ code: 'x' }, deps());
    await settleChatPythonTurn(CHAT);
    expect(mockRemoteRemove).toHaveBeenCalledWith(CHAT);
    expect(box.calls).toEqual([]);
  });

  it('removeChatPythonSandboxAnywhere asks the host when this process has no Docker, and removes locally when it does', async () => {
    expect(await removeChatPythonSandboxAnywhere(CHAT)).toBe(true);
    expect(mockRemoteRemove).toHaveBeenCalledWith(CHAT);
    mockRemoteRemove.mockClear();
    mockDockerAvailable.mockResolvedValue(true);
    await removeChatPythonSandboxAnywhere(CHAT);
    expect(mockRemoteRemove).not.toHaveBeenCalled();
    expect(box.calls.some((c) => c.args[0] === 'rm')).toBe(true);
  });
});

describe('the sandbox host side (serveRemotePythonRun — box C)', () => {
  it('re-applies every gate: a Redis message is not a user session', async () => {
    expect((await serveRemotePythonRun({ userId: 'anonymous', chatId: CHAT, args: { code: 'x' } })).text).toBe(RUN_PYTHON_MSG.signIn);
    mockPrisma.user.findUnique.mockResolvedValueOnce({ isChild: true });
    expect((await serveRemotePythonRun({ userId: USER, chatId: CHAT, args: { code: 'x' } })).text).toBe(RUN_PYTHON_MSG.child);
    process.env.CHAT_CODE_INTERPRETER_DISABLED = '1';
    expect((await serveRemotePythonRun({ userId: USER, chatId: CHAT, args: { code: 'x' } })).text).toBe(RUN_PYTHON_MSG.disabled);
    expect(box.calls).toEqual([]);
  });

  it('runs in its own Docker, stores outputs through the executor seam, and returns image IDS (no bytes on the wire)', async () => {
    box.python = () => ({ result: { out: 'done\n' }, writes: { 'chart.png': PNG, 'table.csv': Buffer.from('a,b\n1,2\n') } });
    mockStoreRunPythonOutput.mockImplementation(async (_u: string, _c: string, f: any) => ({ ok: true, id: `host-${f.filename}` }));
    const r = await serveRemotePythonRun({ userId: USER, chatId: CHAT, args: { code: 'plot()' } });
    expect(r.text).toMatch(/^Python finished — exit code 0/);
    expect(r.images).toEqual([{ mediaType: 'image/png', name: 'chart.png', fileId: 'host-chart.png' }]);
    expect(JSON.stringify(r)).not.toContain(PNG.toString('base64'));
    expect(mockStoreRunPythonOutput.mock.calls.map((c: any[]) => [c[0], c[1], c[2].filename])).toEqual([[USER, CHAT, 'chart.png'], [USER, CHAT, 'table.csv']]);
    expect(r.ghost).toBe(false);
  });

  it('(eefc1c60) threads the originating run\'s remedy flag into the stored-output quota refusal — the legacy request shape stays unset', async () => {
    box.python = () => ({ result: { out: 'done\n' }, writes: { 'table.csv': Buffer.from('a,b\n1,2\n') } });
    mockStoreRunPythonOutput.mockImplementation(async () => ({ ok: true, id: 'host-table.csv' }));
    // A narrowed chat run's flag arrived over the pyexec request (pinned in
    // chat-python-remote.chat10): the HOST's store seam must pass it through.
    await serveRemotePythonRun({ userId: USER, chatId: CHAT, args: { code: 'x' }, deleteDocumentExecutable: false });
    expect(mockStoreRunPythonOutput).toHaveBeenCalledWith(USER, CHAT, expect.objectContaining({ filename: 'table.csv' }), { deleteDocumentExecutable: false });
    await serveRemotePythonRun({ userId: USER, chatId: CHAT, args: { code: 'x' } });
    expect(mockStoreRunPythonOutput).toHaveBeenLastCalledWith(USER, CHAT, expect.objectContaining({ filename: 'table.csv' }), { deleteDocumentExecutable: undefined });
  });

  it('a ghost chat is reported to the requester and NOT marked on the host (the requester owns the turn)', async () => {
    mockPrisma.crossModelChat.findUnique.mockResolvedValue({ ghostMode: true });
    const r = await serveRemotePythonRun({ userId: USER, chatId: CHAT, args: { code: 'x' } });
    expect(r.ghost).toBe(true);
    expect(takeGhostPythonTurn(CHAT)).toBe(false);
  });

  it('without Docker on the host it says so (never a fallback to the host process)', async () => {
    mockDockerAvailable.mockResolvedValue(false);
    expect((await serveRemotePythonRun({ userId: USER, chatId: CHAT, args: { code: 'x' } })).text).toBe(RUN_PYTHON_MSG.noSandbox);
    expect(box.calls).toEqual([]);
  });
});

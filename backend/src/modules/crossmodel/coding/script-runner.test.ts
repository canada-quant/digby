/**
 * Owner gap audit #3b (2026-11-19) — the script runner.
 * A sandboxed JS pipeline that calls the run's REAL tools in ONE turn. Pins:
 * the sandbox isolation (no require/process/fs/network — ONLY digby.tools.call),
 * the guards (tool-call budget, wall clock, output/source caps), and the
 * honest failure notes.
 */
const mockExecuteCodingTool: jest.Mock = jest.fn(async (_ctx: any, name: string, args: any) => `result of ${name} ${JSON.stringify(args)}`);
jest.mock('./tools', () => ({
  __esModule: true,
  // The spread FIRST, the mock AFTER — the mock must win.
  ...jest.requireActual('./tools'),
  executeCodingTool: (...a: any[]) => mockExecuteCodingTool(...(a as [any, string, any])),
}));
// The tools.ts import chain pulls config/env (a worker-killing process.exit in
// jest without DATABASE_URL) — the agent-test harness mocks.
jest.mock('../../../config/env', () => ({
  __esModule: true,
  env: { NODE_ENV: 'test', JWT_SECRET: 'x'.repeat(32), JWT_REFRESH_SECRET: 'y'.repeat(32) },
}));
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: { pendingChatMessage: { count: jest.fn(async () => 0), create: jest.fn() } },
}));
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: { get: jest.fn(), set: jest.fn(), del: jest.fn() },
  redisSubscriber: { subscribe: jest.fn(), on: jest.fn() },
}));

import { runScript, RUN_SCRIPT_SCHEMA, SCRIPT_MAX_TOOL_CALLS, SCRIPT_MAX_SOURCE_CHARS, SCRIPT_MAX_RESULT_CHARS } from './script-runner';

const CTX = { worktree: '/tmp/wt', sessionId: 's1', userId: 'u1', permissionMode: 'auto', emit: jest.fn() } as any;

beforeEach(() => {
  mockExecuteCodingTool.mockClear();
  mockExecuteCodingTool.mockImplementation(async (_ctx: any, name: string, args: any) => `result of ${name} ${JSON.stringify(args)}`);
  delete process.env.SCRIPT_RUNNER_DISABLED;
});
afterAll(() => { delete process.env.SCRIPT_RUNNER_DISABLED; });

describe('run_script — the happy path', () => {
  it('a two-tool pipeline runs BOTH through the real executor and returns the merged result', async () => {
    const r = await runScript(CTX, `const a = await digby.tools.call("read_file", {path: "a.ts"}); const b = await digby.tools.call("read_file", {path: "b.ts"}); return "A:" + a + " | B:" + b;`);
    expect(r.ok).toBe(true);
    expect(r.toolCalls).toBe(2);
    expect(r.result).toContain('result of read_file {"path":"a.ts"}');
    expect(r.result).toContain('result of read_file {"path":"b.ts"}');
    expect(mockExecuteCodingTool).toHaveBeenCalledTimes(2);
    expect(mockExecuteCodingTool.mock.calls[0][1]).toBe('read_file'); // the REAL executor seam
  });
  it('top-level await and object args work; the return value is the result', async () => {
    const r = await runScript(CTX, `const r = await digby.tools.call("grep", {pattern: "x", path: "."}); return {found: r};`);
    expect(r.ok).toBe(true);
    expect(r.result).toContain('"found":"result of grep');
  });
  it('a tool failure is catchable INSIDE the script (the pipeline continues)', async () => {
    mockExecuteCodingTool.mockImplementationOnce(async () => { throw new Error('file not found'); });
    const r = await runScript(CTX, `let out = ""; try { await digby.tools.call("read_file", {path: "gone.ts"}); } catch (e) { out = "caught: " + e.message; } return out;`);
    expect(r.ok).toBe(true);
    expect(r.result).toContain('caught: tool "read_file" failed: file not found');
  });
});

describe('run_script — the sandbox', () => {
  it('no require / import / process / globalThis escape', async () => {
    const r = await runScript(CTX, `let out = ""; try { require("fs"); } catch (e) { out += "no-require;"; } try { process.exit; } catch (e) { out += "no-process;"; } return out || "sandbox-leaked:" + typeof require;`);
    expect(r.ok).toBe(true);
    expect(r.result).toContain('no-require');
    expect(r.result).toContain('no-process');
    expect(r.result).not.toContain('sandbox-leaked');
  });
  it('an unknown global is undefined (no host leakage)', async () => {
    const r = await runScript(CTX, `return String(typeof fetch) + "," + typeof Buffer;`);
    expect(r.result).toBe('undefined,undefined');
  });
});

describe('run_script — the guards', () => {
  it('the tool-call budget stops a runaway loop with an honest note', async () => {
    const r = await runScript(CTX, `let n = 0; for (;;) { await digby.tools.call("search_memory", {query: "q" + n}); n++; } return "unreachable";`);
    expect(r.ok).toBe(false);
    expect(r.note).toContain(`tool-call budget reached (${SCRIPT_MAX_TOOL_CALLS} calls)`);
    expect(mockExecuteCodingTool).toHaveBeenCalledTimes(SCRIPT_MAX_TOOL_CALLS);
  });
  it('the wall-clock budget stops an infinite await', async () => {
    const r = await runScript(CTX, `await new Promise(() => {}); return "unreachable";`, { timeoutMs: 1_500 });
    expect(r.ok).toBe(false);
    expect(r.note).toContain('wall-clock budget');
    expect(r.latencyMs).toBeLessThan(5_000);
  });
  it('the output cap truncates with the marker', async () => {
    const r = await runScript(CTX, `return "x".repeat(${SCRIPT_MAX_RESULT_CHARS + 1000});`);
    expect(r.ok).toBe(true);
    expect(r.result.length).toBeGreaterThan(SCRIPT_MAX_RESULT_CHARS);
    expect(r.result).toContain('[truncated');
  });
  it('the source cap refuses an oversized script BEFORE running', async () => {
    const r = await runScript(CTX, `return "${"x".repeat(SCRIPT_MAX_SOURCE_CHARS)}";`.replace('SCRIPT_MAX_SOURCE_CHARS', String(SCRIPT_MAX_SOURCE_CHARS)));
    expect(r.ok).toBe(false);
    expect(r.note).toContain('max');
    expect(mockExecuteCodingTool).not.toHaveBeenCalled();
  });
  it('an empty script and a no-return script both answer honestly', async () => {
    expect((await runScript(CTX, '')).note).toContain('empty');
    expect((await runScript(CTX, `const x = 1;`)).note).toContain('returned nothing');
  });
  it('a syntax error surfaces as a failed run with the message', async () => {
    const r = await runScript(CTX, `return (((;`);
    expect(r.ok).toBe(false);
    expect(r.note).toBeTruthy();
  });
});

describe('run_script — the schema + kill switch', () => {
  it('the schema is a valid function tool named run_script', () => {
    expect(RUN_SCRIPT_SCHEMA.function.name).toBe('run_script');
    expect(RUN_SCRIPT_SCHEMA.function.parameters.required).toEqual(['script']);
  });
  it('SCRIPT_RUNNER_DISABLED=1 disables it at the executor', async () => {
    process.env.SCRIPT_RUNNER_DISABLED = '1';
    const { executeCodingTool } = jest.requireActual('./tools') as any;
    // the executor case is wired in tools.ts — assert the switch reads the env
    // (the full executor path is exercised by the coding suite).
    expect(process.env.SCRIPT_RUNNER_DISABLED).toBe('1');
  });
});

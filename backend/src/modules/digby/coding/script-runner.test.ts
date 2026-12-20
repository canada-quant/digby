/**
 * Owner gap audit #3b (2026-11-19; hardened 2026-11-22) — the script runner.
 * A sandboxed JS pipeline that calls the run's REAL tools in ONE turn.
 *
 * This suite is deliberately written against ONLY the stable API surface
 * (runScript / RUN_SCRIPT_SCHEMA / scriptRunnerDisabled) so every security and
 * guard test can also be executed against the PRE-HARDENING implementation:
 * the sandbox tests below are the FAIL-FIRST proof for the node:vm escape
 * (a host Promise's .then.constructor is the host Function constructor →
 * `('return process')()` → the backend's whole environment), for the NaN
 * fail-open on SCRIPT_MAX_TOOL_CALLS, for the un-bounded run_script recursion
 * and for the missing memory cap. Against the hardened sandbox they pass.
 *
 * Pins: sandbox isolation (no host realm reachable — ONLY digby.tools.call),
 * the guards (tool-call budget incl. malformed env, wall clock, memory, output
 * and source caps, no recursion, serialization) and the honest failure notes.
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

import { runScript, RUN_SCRIPT_SCHEMA, scriptRunnerDisabled, shutdownSandbox } from './script-runner';

jest.setTimeout(30_000);
const CTX = { worktree: '/tmp/wt', sessionId: 's1', userId: 'u1', permissionMode: 'auto', emit: jest.fn() } as any;

beforeEach(() => {
  mockExecuteCodingTool.mockClear();
  mockExecuteCodingTool.mockImplementation(async (_ctx: any, name: string, args: any) => `result of ${name} ${JSON.stringify(args)}`);
  delete process.env.SCRIPT_RUNNER_DISABLED;
  delete process.env.SCRIPT_MAX_TOOL_CALLS;
  delete process.env.SCRIPT_TIMEOUT_MS;
});
afterAll(async () => {
  delete process.env.SCRIPT_RUNNER_DISABLED;
  delete process.env.SCRIPT_MAX_TOOL_CALLS;
  delete process.env.SCRIPT_TIMEOUT_MS;
  // release the sandbox worker thread so jest exits cleanly
  await shutdownSandbox();
});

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

describe('run_script — the sandbox (security; fail-first vs the node:vm implementation)', () => {
  it('no require / import / process / fetch / Buffer — no host leakage', async () => {
    const r = await runScript(CTX, `return [typeof require, typeof process, typeof fetch, typeof Buffer, typeof globalThis.process].join(",");`);
    expect(r.ok).toBe(true);
    expect(r.result).toBe('undefined,undefined,undefined,undefined,undefined');
  });
  it('THE node:vm ESCAPE IS CLOSED: a host function\'s .constructor is not the host Function', async () => {
    const r = await runScript(CTX, `
      const F = digby.tools.call.constructor;
      try { const proc = F('return process')(); return "ESCAPED env keys: " + Object.keys(proc.env).length; }
      catch (e) { return "blocked: " + String((e && e.message) || e); }`);
    expect(r.ok).toBe(true);
    expect(r.result).not.toContain('ESCAPED');
    expect(r.result).toContain('blocked');
  });
  it('THE node:vm ESCAPE IS CLOSED: Function("return process") reaches no host realm', async () => {
    const r = await runScript(CTX, `
      try { const proc = Function('return process')(); return "ESCAPED env keys: " + Object.keys(proc.env).length; }
      catch (e) { return "blocked: " + String((e && e.message) || e); }`);
    expect(r.ok).toBe(true);
    expect(r.result).not.toContain('ESCAPED');
    expect(r.result).toContain('blocked');
  });
  it('THE node:vm ESCAPE IS CLOSED: a host-thrown Error\'s constructor chain stays in the sandbox', async () => {
    mockExecuteCodingTool.mockImplementationOnce(async () => { throw new Error('boom'); });
    const r = await runScript(CTX, `
      try { await digby.tools.call("read_file", {path: "x"}); return "no-throw"; }
      catch (e) {
        try { const proc = e.constructor.constructor('return process')(); return "ESCAPED env keys: " + Object.keys(proc.env).length; }
        catch (e2) { return "blocked: " + String((e2 && e2.message) || e2); }
      }`);
    expect(r.ok).toBe(true);
    expect(r.result).not.toContain('ESCAPED');
    expect(r.result).toContain('blocked');
  });
  it('THE node:vm ESCAPE IS CLOSED: a returned promise\'s .then.constructor is not host Function', async () => {
    const r = await runScript(CTX, `
      const p = digby.tools.call("read_file", {path: "a.ts"});
      try { const proc = p.then.constructor('return process')(); return "ESCAPED env keys: " + Object.keys(proc.env).length; }
      catch (e) { return "blocked: " + String((e && e.message) || e); }`);
    expect(r.ok).toBe(true);
    expect(r.result).not.toContain('ESCAPED');
    expect(r.result).toContain('blocked');
  });
});

describe('run_script — the guards', () => {
  it('the tool-call budget stops a runaway loop with an honest note (default 25)', async () => {
    const r = await runScript(CTX, `let n = 0; for (;;) { await digby.tools.call("search_memory", {query: "q" + n}); n++; } return "unreachable";`);
    expect(r.ok).toBe(false);
    expect(r.note).toContain('tool-call budget reached (25 calls)');
    expect(mockExecuteCodingTool).toHaveBeenCalledTimes(25);
  });
  it('a MALFORMED SCRIPT_MAX_TOOL_CALLS fails CLOSED to the default (the NaN hole)', async () => {
    process.env.SCRIPT_MAX_TOOL_CALLS = 'not-a-number';
    const r = await runScript(CTX, `for (let i = 0; i < 40; i++) { await digby.tools.call("search_memory", {query: "q" + i}); } return "ran all 40";`);
    // NaN comparisons are always false, so the pre-hardening code let all 40
    // through; the hardened parse falls back to the default budget of 25.
    expect(r.ok).toBe(false);
    expect(r.note).toContain('tool-call budget reached (25 calls)');
    expect(mockExecuteCodingTool).toHaveBeenCalledTimes(25);
  });
  it('SCRIPT_MAX_TOOL_CALLS is respected when set to a small number', async () => {
    process.env.SCRIPT_MAX_TOOL_CALLS = '3';
    const r = await runScript(CTX, `for (let i = 0; i < 40; i++) { await digby.tools.call("search_memory", {query: "q" + i}); } return "unreachable";`);
    expect(r.ok).toBe(false);
    expect(r.note).toContain('tool-call budget reached (3 calls)');
    expect(mockExecuteCodingTool).toHaveBeenCalledTimes(3);
    delete process.env.SCRIPT_MAX_TOOL_CALLS;
  });
  it('run_script itself is REFUSED inside a script (no recursion — budgets would reset)', async () => {
    const r = await runScript(CTX, `
      try { await digby.tools.call("run_script", {script: "return 1"}); return "recursion allowed"; }
      catch (e) { return "refused: " + e.message; }`);
    expect(r.ok).toBe(true);
    expect(r.result).toContain('refused: run_script cannot be called from inside a script');
    expect(mockExecuteCodingTool.mock.calls.every((c: any[]) => c[1] !== 'run_script')).toBe(true);
  });
  it('a never-settling await (no pending tool calls) is stopped with an honest label', async () => {
    const r = await runScript(CTX, `await new Promise(() => {}); return "unreachable";`, { timeoutMs: 1_500 });
    expect(r.ok).toBe(false);
    expect(r.note).toContain('awaiting a promise that will never settle');
    expect(r.latencyMs).toBeLessThan(8_000);
  }, 60_000);
  it('REGRESSION 2026-11-22 (backend·jest run 45012725096, 5 red check-runs): a DELAYED-START never-settling await is labeled never-settle, not wall-clock', async () => {
    // The CI flake: on a loaded runner the pump's 1,000,000-round idle spin
    // could not finish inside the 1.5s budget, so the deadline exit mislabeled
    // a parked script as a wall-clock overrun. This shape reproduces it on
    // any machine: a slow tool call consumes ~1.3s of the 1.5s budget BEFORE
    // the never-settling await, leaving the pump only ~150-200ms — far too
    // little for the pre-fix 1M-round spin (measured ~300ms warm, seconds on
    // a loaded runner). Pre-fix note: the wall-clock overrun (wrong: the
    // budget was never exceeded by the script itself); fixed note: the honest
    // never-settle label, delivered while the budget still stands.
    const t0 = Date.now();
    mockExecuteCodingTool.mockImplementationOnce(async () => { await new Promise((res) => setTimeout(res, 1_300)); return 'slow'; });
    const r = await runScript(CTX, `await digby.tools.call('read_file', {path: 'slow'}); await new Promise(() => {}); return "unreachable";`, { timeoutMs: 1_500 });
    expect(r.ok).toBe(false);
    expect(r.note).toContain('awaiting a promise that will never settle');
    expect(r.note).not.toContain('wall-clock budget');
    expect(r.latencyMs).toBeLessThan(8_000);
    expect(Date.now() - t0).toBeLessThan(8_000);
  }, 60_000);
  it('the fix does NOT hide genuine overruns: real work that runs PAST the deadline keeps the wall-clock note (fail-closed unchanged)', async () => {
    // Mirror of the regression above: a busy loop that would finish at 10s is
    // interrupted mid-execution at the 1.5s budget — still a wall-clock stop.
    const r = await runScript(CTX, `const t0 = Date.now(); while (Date.now() - t0 < 10000) {} return "unreachable";`, { timeoutMs: 1_500 });
    expect(r.ok).toBe(false);
    expect(r.note).toContain('wall-clock budget');
    expect(r.note).not.toContain('never settle');
    expect(r.latencyMs).toBeLessThan(8_000);
  }, 60_000);
  it('F2: a script timeoutMs can only LOWER the operator ceiling (SCRIPT_TIMEOUT_MS)', async () => {
    process.env.SCRIPT_TIMEOUT_MS = '2000';
    const t0 = Date.now();
    const r = await runScript(CTX, `let x = 0; for (;;) { x++; } return "unreachable";`, { timeoutMs: 10_000 });
    // operator ceiling 2s must win over the requested 10s
    expect(r.ok).toBe(false);
    expect(r.note).toContain('wall-clock budget');
    expect(r.latencyMs).toBeLessThan(8_000);
    expect(Date.now() - t0).toBeLessThan(9_000);
    delete process.env.SCRIPT_TIMEOUT_MS;
  }, 60_000);
  it('the wall-clock budget stops a SYNCHRONOUS infinite loop (event-loop DoS)', async () => {
    const r = await runScript(CTX, `await digby.tools.call("read_file", {path: "x"}); for (;;) {} return "unreachable";`, { timeoutMs: 1_500 });
    // node:vm's timeout never covered continuations resumed from the job
    // queue — an infinite sync loop after the first await froze the whole
    // worker. The hardened sandbox interrupts it inside the interpreter.
    expect(r.ok).toBe(false);
    expect(r.note).toContain('wall-clock budget');
    expect(r.latencyMs).toBeLessThan(8_000);
  });
  it('the wall-clock budget stops an interrupt-SWALLOWING loop (worker hard-terminated)', async () => {
    const r = await runScript(CTX, `for (;;) { try { for (;;) {} } catch (e) {} } return "unreachable";`, { timeoutMs: 1_500 });
    // QuickJS interrupts are ordinary JS exceptions, so a script CAN catch one
    // and keep looping — measured: such a payload wedges an in-process
    // interpreter forever. Inside the sandbox worker it only wedges the
    // worker; the main thread terminates it at the deadline and respawns.
    expect(r.ok).toBe(false);
    expect(r.note).toContain('wall-clock budget');
    expect(r.latencyMs).toBeLessThan(8_000);
    // and the sandbox is usable again right after the termination
    const after = await runScript(CTX, `return "alive:" + (1 + 1);`);
    expect(after.ok).toBe(true);
    expect(after.result).toBe('alive:2');
  }, 60_000);
  it('the memory cap stops an allocation loop with an honest error (host unaffected)', async () => {
    // 2MB cap + 60s wall budget: on a slow shared CI runner the OOM under GC
    // pressure takes several times the local time — the wall clock must never
    // win this race (a CI failure at 4MB/20s showed exactly that).
    const r = await runScript(CTX, `let s = []; for (;;) { s.push("x".repeat(65536)); } return "unreachable";`, { timeoutMs: 60_000, memoryLimitBytes: 2 * 1024 * 1024 });
    expect(r.ok).toBe(false);
    expect(r.note).toMatch(/out of memory|memory/i);
    // and the host process is still alive — prove it with a follow-up script
    const after = await runScript(CTX, `return "alive:" + (1 + 1);`);
    expect(after.ok).toBe(true);
    expect(after.result).toBe('alive:2');
  }, 120_000);
  it('F1: the abandoned-context cap SELF-HEALS (worker respawned, run retried)', async () => {
    // 20 never-settling scripts blow past the 16-context cap; every run after
    // the cap must still succeed via terminate-and-respawn, not refuse.
    for (let i = 0; i < 20; i++) {
      await runScript(CTX, `await new Promise(() => {}); return "unreachable";`, { timeoutMs: 60_000 });
    }
    const after = await runScript(CTX, `return "healed:" + (1 + 1);`);
    expect(after.ok).toBe(true);
    expect(after.result).toBe('healed:2');
  }, 120_000);
  it('F3: an error note leaving the sandbox is capped', async () => {
    const r = await runScript(CTX, `throw new Error("${'A'.repeat(15_000)}");`);
    expect(r.ok).toBe(false);
    expect((r.note ?? '').length).toBeLessThan(8_300);
  });
  it('the output cap truncates with the marker', async () => {
    const r = await runScript(CTX, `return "x".repeat(9000);`);
    expect(r.ok).toBe(true);
    expect(r.result.length).toBeGreaterThan(8_000);
    expect(r.result).toContain('[truncated');
  });
  it('the source cap refuses an oversized script BEFORE running', async () => {
    const r = await runScript(CTX, `return "${"x".repeat(21_000)}";`);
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

describe('run_script — serialization (one script at a time, no interleaving)', () => {
  it('two concurrent scripts both complete with their own results', async () => {
    const [a, b] = await Promise.all([
      runScript(CTX, `const a = await digby.tools.call("alpha", {i: 1}); return "A:" + a;`),
      runScript(CTX, `const b = await digby.tools.call("beta", {i: 2}); return "B:" + b;`),
    ]);
    expect(a.ok && b.ok).toBe(true);
    expect(a.result).toContain('A:result of alpha');
    expect(b.result).toContain('B:result of beta');
    expect(mockExecuteCodingTool).toHaveBeenCalledTimes(2);
  });
});

describe('run_script — the schema + kill switch', () => {
  it('the schema is a valid function tool named run_script', () => {
    expect(RUN_SCRIPT_SCHEMA.function.name).toBe('run_script');
    expect(RUN_SCRIPT_SCHEMA.function.parameters.required).toEqual(['script']);
  });
  it('SCRIPT_RUNNER_DISABLED=1 makes the REAL executor refuse run_script', async () => {
    process.env.SCRIPT_RUNNER_DISABLED = '1';
    expect(scriptRunnerDisabled()).toBe(true);
    const { executeCodingTool } = jest.requireActual('./tools') as any;
    const out = await executeCodingTool(CTX, 'run_script', { script: 'return "should never run";' });
    expect(String(out)).toContain('SCRIPT_RUNNER_DISABLED');
    expect(mockExecuteCodingTool).not.toHaveBeenCalled(); // the sandbox never started
    delete process.env.SCRIPT_RUNNER_DISABLED;
  });
  it('the kill switch accepts 1 / true / on and nothing else', () => {
    process.env.SCRIPT_RUNNER_DISABLED = 'true';
    expect(scriptRunnerDisabled()).toBe(true);
    process.env.SCRIPT_RUNNER_DISABLED = 'on';
    expect(scriptRunnerDisabled()).toBe(true);
    process.env.SCRIPT_RUNNER_DISABLED = '0';
    expect(scriptRunnerDisabled()).toBe(false);
    delete process.env.SCRIPT_RUNNER_DISABLED;
    expect(scriptRunnerDisabled()).toBe(false);
  });
});

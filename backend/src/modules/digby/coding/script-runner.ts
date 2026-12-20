/**
 * THE SCRIPT RUNNER (owner gap audit #3b, 2026-11-19; hardened 2026-11-22) — a
 * sandboxed script that calls Digby's own tools, collapsing a multi-step
 * pipeline into ONE model turn.
 *
 * THE GAP: the dispatch loop runs a turn's tool calls one after another, and
 * EVERY step of a multi-step task costs a model turn — the model re-reads the
 * transcript and re-decides between each call. A "read these 12 files and
 * summarize" task is 13 model turns. The script runner lets the model WRITE the
 * pipeline once (a JS script whose `digby.tools.call(name, args)` invokes the
 * run's real tools) and execute it in ONE turn — zero context cost per step.
 *
 * THE SANDBOX (hardened 2026-11-22). Three layers, each closing a hole the
 * previous implementation had:
 *
 *   1. QuickJS compiled to WebAssembly (quickjs-emscripten) — a SEPARATE
 *      JavaScript realm that holds no host objects. The first implementation
 *      used node:vm, which is not a security boundary: every host value that
 *      crossed into the context (the injected call function, the Promise it
 *      returns, a thrown host Error) carries the host realm's Function
 *      constructor on its prototype chain, so `promise.then.constructor(
 *      'return process')()` read the worker process's entire environment —
 *      every key of process.env — and in a CommonJS process reaches `require`
 *      from there. The fail-first suite in script-runner.test.ts proves that
 *      hole against the pre-hardening implementation. In the WASM realm there
 *      is no process, no require, no fs and no network, and the only bridge
 *      (digby.tools.call) marshals values as JSON strings, so a host function
 *      object can never cross — there is no host prototype chain to climb.
 *
 *   2. The interpreter runs in its own WORKER THREAD (worker_threads). QuickJS
 *      interrupts are ordinary JS exceptions, so a script CAN catch one and
 *      keep looping — measured: a `try { for(;;) {} } catch {}` payload keeps
 *      the host thread forever (thousands of swallowed interrupts). Inside a
 *      worker that payload only wedges the worker, and the main thread
 *      TERMINATES it at the wall-clock deadline and respawns on demand.
 *
 *   3. Every tool call goes through the run's REAL executor
 *      (executeCodingTool) on the MAIN thread — permissions, receipts, the
 *      read cache and the loop metrics all fire exactly as a direct call
 *      would. The sandbox cannot escalate, only ask.
 *
 * GUARDS (all enforced, none optional):
 *   - wall clock: SCRIPT_TIMEOUT_MS sets the CEILING budget (default 60 s; a
 *     script's own timeoutMs argument can only LOWER it, never raise it; hard
 *     max 300 s). Enforced twice: by the interpreter's interrupt handler inside
 *     the worker, and by a main-thread race that hard-terminates a wedged
 *     worker. A worker past the abandoned-context cap is terminated and
 *     respawned (the run retried once), so the lane self-heals instead of
 *     dying until process restart.
 *   - tool-call budget: SCRIPT_MAX_TOOL_CALLS (default 25, clamped 1..1000).
 *     A malformed value falls back to the DEFAULT — never to NaN, which would
 *     make every comparison false and silently disable the guard.
 *   - no recursion: run_script is refused inside a script — a nested pipeline
 *     would reset both the call budget and the wall clock.
 *   - memory: the interpreter heap is capped inside the worker (default 64 MB;
 *     overridable per run in tests). An allocation loop dies with an honest
 *     out-of-memory error inside the sandbox; the host process is unaffected.
 *   - output cap: the script's return value is capped (SCRIPT_MAX_RESULT_CHARS)
 *     with a truncation marker; the script source itself is capped
 *     (SCRIPT_MAX_SOURCE_CHARS); tool results posted INTO the sandbox are
 *     capped too (SCRIPT_TOOL_RESULT_CAP).
 *   - one script at a time (runs serialize; the worker executes a single
 *     script end-to-end), and at most MAX_ABANDONED_CONTEXTS leaked contexts
 *     per worker — past that the worker is terminated and respawned (the run
 *     retried once) — the lane self-heals instead of leaking more.
 *
 * Kill switch SCRIPT_RUNNER_DISABLED=1 — the executor refuses every call.
 */
import { Worker } from 'node:worker_threads';
import { executeCodingTool, type ToolContext } from './tools';

export function scriptRunnerDisabled(): boolean {
  const v = String(process.env.SCRIPT_RUNNER_DISABLED ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'on';
}

export const SCRIPT_MAX_SOURCE_CHARS = 20_000;
export const SCRIPT_MAX_RESULT_CHARS = 8_000;
export const SCRIPT_TIMEOUT_DEFAULT_MS = 60_000;
export const SCRIPT_TIMEOUT_MIN_MS = 1_000;
export const SCRIPT_TIMEOUT_MAX_MS = 300_000;
export const SCRIPT_SANDBOX_MEMORY_BYTES = 64 * 1024 * 1024;
export const SCRIPT_TOOL_RESULT_CAP = 60_000;
export const MAX_ABANDONED_CONTEXTS = 16;

/**
 * Env ints fail CLOSED to the default. Number('abc') is NaN and every
 * comparison against NaN is false — a naive `Number(env || 25)` read would
 * silently disable whatever guard consumes it.
 */
function envInt(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw == null || String(raw).trim() === '') return fallback;
  const n = Number(String(raw).trim());
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

/** Max tool calls one script may make (SCRIPT_MAX_TOOL_CALLS, default 25, 1..1000). */
export function scriptMaxToolCalls(): number {
  return envInt('SCRIPT_MAX_TOOL_CALLS', 25, 1, 1_000);
}

/** Default wall-clock budget per script (SCRIPT_TIMEOUT_MS, default 60s, 1s..300s). */
export function scriptTimeoutMs(): number {
  return envInt('SCRIPT_TIMEOUT_MS', SCRIPT_TIMEOUT_DEFAULT_MS, SCRIPT_TIMEOUT_MIN_MS, SCRIPT_TIMEOUT_MAX_MS);
}

export interface ScriptRunResult {
  ok: boolean;
  /** The script's return value (string), capped. */
  result: string;
  /** How many tool calls the script made. */
  toolCalls: number;
  /** Wall-clock ms. */
  latencyMs: number;
  /** Present when the script threw / timed out / hit a guard — the honest reason. */
  note?: string;
}

/** The tool schema for the run_script tool. */
export const RUN_SCRIPT_SCHEMA = {
  type: 'function' as const,
  function: {
    name: 'run_script',
    description: 'Run a SHORT JavaScript pipeline that calls your own tools — collapses a multi-step task into ONE turn. The script runs sandboxed: it has ONLY `digby.tools.call(name, args)` (await it — it runs the real tool with all permissions) and nothing else (no require/import/fs/process/network). Return the final string. Use for: read N files then summarize; search several sources then merge; any fan-out-then-reduce. NOT for: one tool call (just call it), writes (do those directly), or anything needing libraries.',
    parameters: {
      type: 'object',
      properties: {
        script: { type: 'string', description: 'The JS pipeline. Async/await allowed at top level. Must RETURN a string (the result you want back). Example: `const a = await digby.tools.call("read_file", {path: "src/a.ts"}); const b = await digby.tools.call("read_file", {path: "src/b.ts"}); return "A:\\n" + a + "\\nB:\\n" + b;`' },
        timeoutMs: { type: 'number', description: 'Wall-clock budget in ms — can only LOWER the instance default (SCRIPT_TIMEOUT_MS, default 60000); hard max 300000.' },
      },
      required: ['script'],
    },
  },
};

// ── the sandbox worker ─────────────────────────────────────────────────────────
//
// The worker owns the QuickJS runtime and executes ONE script at a time:
//
//   main → worker  {type:'run', id, src, budget, timeoutMs, memoryLimitBytes}
//   worker → main  {type:'call', id, callId, name, argsJson}      (tool bridge)
//   main → worker  {type:'result', id, callId, ok, payload}
//   worker → main  {type:'done', id, ok, value, toolCalls}        (final settle)
//
// The interpreter's pieces are required from their CJS subpath builds by
// ABSOLUTE path: quickjs-emscripten's official loader reaches them via dynamic
// import(), which jest's CJS sandbox refuses ("A dynamic import callback was
// invoked without --experimental-vm-modules"), and the construction below is
// exactly what the library itself performs at this pinned version
// (quickjs-emscripten-core@0.32.0, newQuickJSWASMModuleFromVariant): load the
// emscripten module, tag it "sync", wrap the FFI, `new QuickJSWASMModule(...)`.
// All three packages are pinned --save-exact so the contract cannot drift.

interface SandboxRunMessage {
  type: 'run';
  id: number;
  src: string;
  budget: number;
  timeoutMs: number;
  memoryLimitBytes: number;
}
interface SandboxCallMessage { type: 'call'; id: number; callId: number; name: string; argsJson: string }
interface SandboxResultMessage { type: 'result'; id: number; callId: number; ok: boolean; payload: string }
interface SandboxDoneMessage { type: 'done'; id: number; ok: boolean; value: string; toolCalls: number; abandonedCap?: boolean }
type ToWorker = SandboxRunMessage | SandboxResultMessage;
type FromWorker = SandboxCallMessage | SandboxDoneMessage;

/** The worker's whole program, as a string (worker_threads eval mode: no file
 *  path assumptions, identical under jest, tsx dev and the compiled dist). */
const WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
const emscriptenFactory = require(workerData.paths.emscripten).default;
const { QuickJSFFI } = require(workerData.paths.ffi);
const { QuickJSWASMModule } = require(workerData.paths.core);
let runtime = null;
let abandonedContexts = 0;
let sandboxDeadline = 0;
function ensureRuntime(memoryLimitBytes) {
  if (runtime) { runtime.setMemoryLimit(memoryLimitBytes); return runtime; }
  return emscriptenFactory().then((wasmModule) => {
    wasmModule.type = 'sync';
    const mod = new QuickJSWASMModule(wasmModule, new QuickJSFFI(wasmModule));
    runtime = mod.newRuntime();
    if (typeof runtime.setMaxStackTrace === 'function') runtime.setMaxStackTrace(1024 * 1024);
    runtime.setInterruptHandler(() => sandboxDeadline > 0 && Date.now() > sandboxDeadline);
    runtime.setMemoryLimit(memoryLimitBytes);
    return runtime;
  });
}
const pendingById = new Map();
parentPort.on('message', (msg) => {
  if (msg.type === 'result') {
    const p = pendingById.get(msg.callId);
    if (p) { pendingById.delete(msg.callId); msg.ok ? p.resolve(msg.payload) : p.reject(msg.payload); }
    return;
  }
  if (msg.type !== 'run') return;
  runScript(msg).then((out) => parentPort.postMessage({ type: 'done', id: msg.id, ...out }))
    .catch((err) => parentPort.postMessage({ type: 'done', id: msg.id, ok: false, value: String((err && err.message) || err), toolCalls: 0 }));
});
async function runScript(msg) {
  const { src, budget, timeoutMs, memoryLimitBytes } = msg;
  let rt;
  try { rt = await ensureRuntime(memoryLimitBytes); }
  catch (err) { return { ok: false, value: 'the script sandbox failed to start: ' + String((err && err.message) || err), toolCalls: 0 }; }
  if (abandonedContexts >= ${MAX_ABANDONED_CONTEXTS}) {
    return { ok: false, value: 'the script sandbox worker reached its abandoned-context cap (' + abandonedContexts + ') and was respawned', toolCalls: 0, abandonedCap: true };
  }
  pendingById.clear(); // callIds are per-run; never let a stale result answer a new call
  const deadline = Date.now() + timeoutMs;
  sandboxDeadline = deadline;
  const c = rt.newContext();
  let toolCalls = 0;
  let settled = null;
  const pending = [];
  let abandoned = false;
  const wallNote = 'the script exceeded its ' + Math.round(timeoutMs / 1000) + 's wall-clock budget and was stopped';
  try {
    const hostCall = c.newFunction('__digbyCall', (nameH, argsH) => {
      const name = c.getString(nameH);
      const argsJson = c.getString(argsH);
      const promise = c.newPromise();
      if (name === 'run_script') {
        promise.reject(c.newString('run_script cannot be called from inside a script — nested pipelines would reset the budget and the wall clock'));
        return promise.handle;
      }
      if (toolCalls >= budget) {
        promise.reject(c.newString('tool-call budget reached (' + budget + ' calls) — return what you have'));
        return promise.handle;
      }
      toolCalls += 1;
      const callId = toolCalls; // unique within this script run
      pending.push({ name, argsJson, callId, promise });
      return promise.handle;
    });
    const settleFn = c.newFunction('__settle', (kindH, valueH) => {
      settled = { kind: c.getString(kindH) === 'ok' ? 'ok' : 'err', value: c.getString(valueH) };
    });
    c.setProp(c.global, '__digbyCall', hostCall);
    c.setProp(c.global, '__settle', settleFn);
    hostCall.dispose();
    settleFn.dispose();
    c.unwrapResult(c.evalCode(
      'globalThis.digby = { tools: { call: async (name, args) => {' +
      'try { return await __digbyCall(String(name ?? \\'\\'), JSON.stringify(args ?? {})); }' +
      'catch (e) { throw new Error(String((e && e.message) || e)); } } } };' +
      'globalThis.__stringify = (v) => { if (v === null || v === undefined) return \\'\\';' +
      ' if (typeof v === \\'object\\') { try { return JSON.stringify(v); } catch (e) { return String(v); } } return String(v); };'
    )).dispose();
    const wrapped = '(async () => {\\ntry {\\nconst v = await (async () => {\\n' + src + '\\n})();\\n' +
      'globalThis.__settle(\\'ok\\', globalThis.__stringify(v));\\n' +
      '} catch (e) { globalThis.__settle(\\'err\\', String((e && e.message) || e)); }\\n})()';
    c.unwrapResult(c.evalCode(wrapped)).dispose();
    let guard = 0;
    // 2026-11-22 CI flake (canada-quant/digby run 45012725096, 5 consecutive
    // red backend·jest check-runs): the never-settling-await label depended on
    // this pump finishing its 1,000,000-round idle spin BEFORE the wall-clock
    // deadline. Every round costs a real executePendingJobs FFI call, so on a
    // loaded CI runner the 1M rounds can exceed the whole budget — the loop
    // then exits through the deadline condition and a script that never ran a
    // single instruction past its first await was mislabeled as a wall-clock
    // overrun. Two honest corrections, no guard weakened:
    //   1. EARLY parked detection: after a round's jobs ran, a pump with NO
    //      pending tool calls and an EMPTY VM job queue (QTS_IsJobPending,
    //      read shape-safely through hasPendingJob()) cannot advance the
    //      script by any mechanism — no host promise outstanding, no VM jobs
    //      queued, the interpreter not executing. A few consecutive rounds
    //      like that prove the script is parked on a promise that will never
    //      settle: stop THEN, in microseconds, instead of after a machine-
    //      speed-dependent spin count.
    //   2. Deadline-exit distinction: if the deadline is reached while the
    //      script is PARKED (idle, nothing in flight), the label is still the
    //      honest never-settle one — the budget was not consumed by the
    //      script's work. A deadline hit while the interpreter was executing
    //      or jobs/tool calls were still in flight keeps the wall-clock note:
    //      genuine overruns stay fail-closed.
    // (executePendingJobs's RETURN value is deliberately not used: it is a
    // DisposableResult wrapper object at the pinned quickjs-emscripten-core
    // version, not a plain count — hasPendingJob() is the boolean truth.)
    let lastRoundIdle = false; // the most recent completed round found NOTHING that could advance the script
    let idleRounds = 0;
    while (!settled && Date.now() < deadline && guard++ < 1000000) {
      if (pending.length > 0) {
        // Ask the main thread to run every outstanding call, then wait for
        // ALL of them — executePendingJobs cannot advance while the script is
        // awaiting a host promise. (A call the main thread never answers parks
        // here until the deadline; the MAIN thread's wall clock then
        // terminates the whole worker — that race lives outside.)
        const batch = pending.splice(0, pending.length);
        const waits = batch.map((call) => new Promise((res) => {
          pendingById.set(call.callId, {
            resolve: (s) => { try { call.promise.resolve(c.newString(s)); } catch (e) {} res(); },
            reject: (s) => { try { call.promise.reject(c.newString(s)); } catch (e) {} res(); },
          });
        }));
        for (const call of batch) {
          parentPort.postMessage({ type: 'call', id: msg.id, callId: call.callId, name: call.name, argsJson: call.argsJson });
        }
        await Promise.all(waits);
        idleRounds = 0; // a dispatched call came back — the script may advance
        lastRoundIdle = false;
      }
      if (!settled) {
        try { rt.executePendingJobs(); }
        catch (jobErr) {
          const m = String((jobErr && jobErr.message) || jobErr);
          if (!settled) { if (/interrupt/i.test(m)) { abandoned = true; settled = { kind: 'err', value: wallNote }; } else settled = { kind: 'err', value: m }; }
        }
      }
      // after the round's jobs ran: can ANYTHING still advance the script?
      lastRoundIdle = !settled
        && pending.length === 0
        && typeof rt.hasPendingJob === 'function'
        && !rt.hasPendingJob();
      if (lastRoundIdle) {
        idleRounds += 1;
        if (idleRounds >= 3) break; // provably parked — stop now, with the honest label
      } else {
        idleRounds = 0;
      }
    }
    if (!settled) {
      abandoned = true;
      // F5 (review): if the deadline has NOT passed, this is the pump guard —
      // the script is awaiting a VM promise nothing will ever resolve (there
      // are no pending tool calls). Label it what it is, not a wall-clock hit.
      // The same holds when the deadline passed while the script was PARKED
      // (no tool calls in flight, the job queue empty): the wall clock fired
      // on an idle script, not on its work. Only a deadline hit with something
      // still in flight or advancing is a real overrun.
      settled = (Date.now() < deadline || lastRoundIdle)
        ? { kind: 'err', value: 'the script is awaiting a promise that will never settle (no pending tool calls) and was stopped' }
        : { kind: 'err', value: wallNote };
    }
    // A script's own try/catch can swallow the interrupt InternalError and
    // settle with it — map that back to the honest wall-clock note.
    if (settled && settled.kind === 'err' && /interrupt/i.test(settled.value)) { abandoned = true; settled = { kind: 'err', value: wallNote }; }
    const value = settled.kind === 'ok' ? settled.value : settled.value.slice(0, ${SCRIPT_MAX_RESULT_CHARS});
    return { ok: settled.kind === 'ok', value, toolCalls };
  } catch (err) {
    const m = String((err && err.message) || err);
    const isInterrupt = /interrupt/i.test(m);
    if (isInterrupt) abandoned = true;
    return { ok: false, value: isInterrupt ? wallNote : m.slice(0, ${SCRIPT_MAX_RESULT_CHARS}), toolCalls };
  } finally {
    sandboxDeadline = 0;
    if (abandoned) abandonedContexts += 1;
    else { try { c.dispose(); } catch (e) { abandonedContexts += 1; } }
  }
}
parentPort.postMessage({ type: 'ready' });
`;

function sandboxPaths(): { emscripten: string; ffi: string; core: string } {
  return {
    emscripten: require.resolve('@jitl/quickjs-wasmfile-release-sync/emscripten-module'),
    ffi: require.resolve('@jitl/quickjs-wasmfile-release-sync/ffi'),
    core: require.resolve('quickjs-emscripten-core'),
  };
}

interface SandboxWorker {
  worker: Worker;
  ready: Promise<void>;
  call: ((m: ToWorker) => void) | null;
  onCall: ((m: SandboxCallMessage) => void) | null;
  onDone: ((m: SandboxDoneMessage) => void) | null;
  /** F6 (review): fires when the worker exits or errors while a run is in flight. */
  onExit: (() => void) | null;
  dead: boolean;
}

let sandbox: SandboxWorker | null = null;

/** (Re)spawn the worker. The caller wires onCall/onDone BEFORE awaiting ready. */
function spawnWorker(): SandboxWorker {
  const sw: SandboxWorker = { worker: null as any, ready: null as any, call: null, onCall: null, onDone: null, onExit: null, dead: false };
  const worker = new Worker(WORKER_SOURCE, {
    eval: true,
    workerData: { paths: sandboxPaths() },
    resourceLimits: { maxOldGenerationSizeMb: 512, maxYoungGenerationSizeMb: 32 },
  });
  sw.worker = worker;
  sw.ready = new Promise<void>((resolve, reject) => {
    worker.once('message', function onFirst(m: any) {
      if (m && m.type === 'ready') resolve();
      else reject(new Error('sandbox worker sent an unexpected first message'));
    });
    worker.once('error', (err: Error) => { sw.dead = true; reject(new Error(`the script sandbox worker failed to start: ${err?.message ?? err}`)); });
  });
  worker.on('message', (m: FromWorker) => {
    if (m.type === 'call') sw.onCall?.(m);
    else if (m.type === 'done') sw.onDone?.(m);
  });
  worker.on('error', () => { sw.dead = true; sw.onExit?.(); });
  worker.on('exit', () => { sw.dead = true; sw.onExit?.(); });
  sw.call = (m: ToWorker) => worker.postMessage(m);
  return sw;
}

/** Terminate the sandbox worker (tests, graceful shutdown). No-op if none. */
export async function shutdownSandbox(): Promise<void> {
  const sw = sandbox;
  sandbox = null;
  if (sw) {
    sw.dead = true;
    try { await sw.worker.terminate(); } catch { /* already gone */ }
  }
}

async function getSandbox(): Promise<SandboxWorker> {
  if (sandbox && !sandbox.dead) return sandbox;
  sandbox = spawnWorker();
  await sandbox.ready;
  return sandbox;
}

let queueTail: Promise<unknown> = Promise.resolve();

/** One script at a time (single worker, single interpreter). */
function serialize<T>(fn: () => Promise<T>): Promise<T> {
  const run = queueTail.then(fn, fn);
  queueTail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/**
 * Run a script in the sandbox. Every `digby.tools.call` goes through the run's
 * REAL executor — permissions, receipts, metrics, the read cache all apply.
 */
export async function runScript(
  ctx: ToolContext,
  script: string,
  opts?: { timeoutMs?: number; memoryLimitBytes?: number },
): Promise<ScriptRunResult> {
  const t0 = Date.now();
  const src = String(script ?? '');
  if (!src.trim()) return { ok: false, result: '', toolCalls: 0, latencyMs: 0, note: 'the script is empty' };
  if (src.length > SCRIPT_MAX_SOURCE_CHARS) {
    return { ok: false, result: '', toolCalls: 0, latencyMs: 0, note: `the script is ${src.length} chars — max ${SCRIPT_MAX_SOURCE_CHARS}. Write a tighter pipeline (or do it in steps).` };
  }
  const budget = scriptMaxToolCalls();
  // F2 (review): a script's own timeoutMs may only LOWER the operator's
  // SCRIPT_TIMEOUT_MS — never raise it. The operator value is the ceiling.
  const operatorBudgetMs = scriptTimeoutMs();
  const timeoutMs = Math.min(Math.max(SCRIPT_TIMEOUT_MIN_MS, Number(opts?.timeoutMs) || operatorBudgetMs), operatorBudgetMs);
  const memoryLimitBytes = Math.max(1024 * 1024, Number(opts?.memoryLimitBytes) || SCRIPT_SANDBOX_MEMORY_BYTES);
  return serialize(() => runExclusive(ctx, src, { budget, timeoutMs, memoryLimitBytes, t0 }));
}

async function runExclusive(
  ctx: ToolContext,
  src: string,
  cfg: { budget: number; timeoutMs: number; memoryLimitBytes: number; t0: number; retried?: boolean },
): Promise<ScriptRunResult> {
  const { budget, timeoutMs, memoryLimitBytes, t0 } = cfg;
  let sw: SandboxWorker;
  try {
    sw = await getSandbox();
  } catch (err: any) {
    return { ok: false, result: '', toolCalls: 0, latencyMs: Date.now() - t0, note: String(err?.message ?? err) };
  }

  const id = Date.now() + Math.floor(Math.random() * 1e6);
  let lastError: string | null = null;
  // F7/F4 (review): the run's OWN counters observed on the main thread — no
  // guessing the budget, and knowing whether a tool call was still in flight.
  let toolCallsObserved = 0;
  let inFlightToolCalls = 0;
  // A holder (not a bare let): TS control-flow analysis does not track
  // assignments made inside the onDone callback, and would narrow a bare
  // `let done = null` to `null` forever.
  const box: { done: SandboxDoneMessage | null } = { done: null };

  const wallClock = new Promise<{ kind: 'timeout' }>((resolve) => {
    const timer = setTimeout(() => resolve({ kind: 'timeout' }), timeoutMs + SCRIPT_TIMEOUT_MIN_MS);
    (timer as any).unref?.();
  });

  sw.onCall = (m) => {
    toolCallsObserved += 1;
    inFlightToolCalls += 1;
    // The tool bridge: the run's REAL executor, on THIS thread.
    let parsed: any = {};
    if (m.argsJson && m.argsJson !== '{}') {
      try {
        parsed = JSON.parse(m.argsJson);
      } catch {
        inFlightToolCalls -= 1;
        sw.call?.({ type: 'result', id: m.id, callId: m.callId, ok: false, payload: `digby.tools.call("${m.name}") args must be an object or JSON — got unparseable input` });
        return;
      }
    }
    executeCodingTool(ctx, m.name, parsed)
      .then((out: unknown) => {
        inFlightToolCalls -= 1;
        let payload = typeof out === 'string' ? out : JSON.stringify(out);
        if (payload.length > SCRIPT_TOOL_RESULT_CAP) {
          payload = payload.slice(0, SCRIPT_TOOL_RESULT_CAP) + '\n[tool result truncated for the sandbox]';
        }
        sw.call?.({ type: 'result', id: m.id, callId: m.callId, ok: true, payload });
      })
      .catch((err: any) => {
        inFlightToolCalls -= 1;
        lastError = `${m.name}: ${err?.message ?? err}`;
        sw.call?.({ type: 'result', id: m.id, callId: m.callId, ok: false, payload: `tool "${m.name}" failed: ${err?.message ?? err}` });
      });
  };

  const donePromise = new Promise<void>((resolve) => {
    sw.onDone = (m) => {
      if (m.id === id) { box.done = m; resolve(); }
    };
  });

  // F6 (review): a worker that crashes mid-run must fail FAST with the true
  // reason, not wait out the wall clock wearing a timeout label.
  const crashed = new Promise<void>((resolve) => { sw.onExit = () => { if (!box.done) resolve(); }; });

  sw.call?.({ type: 'run', id, src, budget, timeoutMs, memoryLimitBytes });
  const outcome = await Promise.race([
    donePromise.then(() => ('done' as const)),
    wallClock.then(() => ('timeout' as const)),
    crashed.then(() => ('crashed' as const)),
  ]);

  sw.onExit = null;
  const done = box.done;
  const inflightNote = inFlightToolCalls > 0 ? ' (a dispatched tool call may still be completing)' : '';

  if (outcome === 'crashed') {
    sandbox = null; // the next run respawns
    return { ok: false, result: '', toolCalls: toolCallsObserved, latencyMs: Date.now() - t0, note: `the script sandbox worker exited unexpectedly before finishing — the run was stopped${inflightNote}` };
  }

  if (outcome !== 'done' || !done) {
    // The worker is wedged (a swallowing loop, or a hung host promise) —
    // hard-terminate it; the next run respawns on demand.
    sandbox = null;
    const worker = sw.worker;
    sw.dead = true;
    await Promise.race([worker.terminate(), new Promise((r) => setTimeout(r, 2_000))]);
    return {
      ok: false, result: '', toolCalls: toolCallsObserved,
      latencyMs: Date.now() - t0,
      note: `the script exceeded its ${Math.round(timeoutMs / 1000)}s wall-clock budget and was stopped${inflightNote}${lastError ? ` (last tool error: ${lastError})` : ''}`,
    };
  }

  sw.onCall = null;
  sw.onDone = null;

  // F1 (review): the abandoned-context cap SELF-HEALS — terminate the saturated
  // worker and retry the run once on a fresh one (a fresh worker starts at 0).
  if (done.abandonedCap) {
    sandbox = null;
    try { await sw.worker.terminate(); } catch { /* already gone */ }
    if (!cfg.retried) return runExclusive(ctx, src, { ...cfg, retried: true });
    return { ok: false, result: '', toolCalls: 0, latencyMs: Date.now() - t0, note: done.value };
  }

  const latencyMs = Date.now() - t0;
  if (!done.ok) {
    const note = done.value.length > SCRIPT_MAX_RESULT_CHARS ? done.value.slice(0, SCRIPT_MAX_RESULT_CHARS) + ' [truncated]' : done.value;
    return { ok: false, result: '', toolCalls: done.toolCalls, latencyMs, note: `${note}${lastError ? ` (last tool error: ${lastError})` : ''}` };
  }
  let result = done.value ?? '';
  if (result.length > SCRIPT_MAX_RESULT_CHARS) {
    result = result.slice(0, SCRIPT_MAX_RESULT_CHARS) + `\n[truncated at ${SCRIPT_MAX_RESULT_CHARS} chars — return LESS, or write the bulk to a file with write_file and reference it]`;
  }
  if (!result.trim()) {
    return { ok: false, result: '', toolCalls: done.toolCalls, latencyMs, note: 'the script returned nothing — RETURN the string you want back (the final report, the merged data, …)' };
  }
  return { ok: true, result, toolCalls: done.toolCalls, latencyMs };
}

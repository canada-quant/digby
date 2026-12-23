/**
 * G15 — Programmatic Read-Tool Batching (`batch_read_tools` / Hermes `execute_code` pattern).
 *
 * Collapses multiple independent read-only tool calls (or a short read-only JS
 * fan-out/reduce script) into ONE inference turn, executing read-only tools in
 * parallel under a bounded FIFO concurrency semaphore (`PARALLEL_READ_CONCURRENCY = 6`).
 *
 * Security & fail-closed invariants:
 *   1. HARD ALLOWLIST: ONLY tools permitted by `isBatchReadToolAllowed`
 *      (`PARALLEL_SAFE_LOCAL_READS` + `READ_CACHE_TTL_MS`, strictly read-only)
 *      may ever run. Mutating, write, send, delete, create, update, shell/exec,
 *      browser-act, and recursive (`batch_read_tools`, `run_script`) calls are
 *      ALWAYS refused before dispatch.
 *   2. LOCKED-DOWN `node:vm` SANDBOX (script mode):
 *      - `vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false }, microtaskMode: 'afterEvaluate' })`
 *      - Strict `3000ms` wall-clock timeout PER eval step (kills BOTH initial
 *        sync loops AND post-`await` infinite loops because microtasks drain
 *        inside `vm.runInContext`!).
 *      - Zero host object leakage: the host bridge crosses ONLY via JSON
 *        strings and primitive integers, and every Promise / result object seen
 *        by user code is created inside the VM realm itself (so
 *        `obj.constructor.constructor("return process")()` hits the VM realm's
 *        `codeGeneration: { strings: false }` `EvalError`).
 *      - Exposes ONLY `callTool(name, args)` and frozen `Promise` (`all`,
 *        `allSettled`, `resolve`, `reject`); `globalThis`, `Function`, `eval`,
 *        `WebAssembly`, `Proxy`, `Reflect`, `require`, `process`, `fs`, `fetch`
 *        are absent or locked to `undefined`.
 *   3. HARD BOUNDS & ERROR ISOLATION:
 *      - Max 12 tool calls per batch (`BATCH_READ_MAX_CALLS = 12`).
 *      - Max 6 concurrent in-flight tool calls (`PARALLEL_READ_CONCURRENCY = 6`).
 *      - Per-call char cap (`BATCH_READ_PER_RESULT_MAX_CHARS = 8_000`) and
 *        strict total output cap (`BATCH_READ_MAX_OUTPUT_CHARS = 32_000`).
 *      - Per-call error isolation (`{ ok: true, result }` | `{ ok: false, error }`):
 *        one failed or refused read never aborts sibling reads.
 *
 * Pure keyless leaf: uses only `node:vm`, `node:crypto`, and `./run-read-cache`
 * (zero DB, Redis, or env imports).
 */

import crypto from 'node:crypto';
import vm from 'node:vm';
import { isParallelSafeRead, PARALLEL_READ_CONCURRENCY } from './run-read-cache';

export const BATCH_READ_TOOLS_NAME = 'batch_read_tools';
export const BATCH_READ_MAX_CALLS = 12;
export const BATCH_READ_CONCURRENCY = PARALLEL_READ_CONCURRENCY;
export const BATCH_READ_PER_RESULT_MAX_CHARS = 8_000;
export const BATCH_READ_MAX_OUTPUT_CHARS = 32_000;
export const BATCH_READ_SCRIPT_MAX_CHARS = 8_000;
export const BATCH_READ_SCRIPT_STEP_TIMEOUT_MS = 3_000;
export const BATCH_READ_SCRIPT_MAX_STEPS = 16;
export const BATCH_READ_ERROR_MAX_CHARS = 500;

export interface BatchReadCallSpec {
  id?: string;
  tool: string;
  args?: Record<string, unknown>;
}

export interface BatchReadCallOutcome {
  id: string;
  tool: string;
  ok: boolean;
  result?: string;
  error?: string;
  truncated?: boolean;
}

export interface BatchReadToolArgs {
  calls?: BatchReadCallSpec[];
  script?: string;
}

export type BatchReadDispatcher = (tool: string, args: Record<string, unknown>) => Promise<string>;

export interface RunProgrammaticToolBatchOptions {
  dispatch: BatchReadDispatcher;
  /** Override max concurrency (clamped to 1..BATCH_READ_CONCURRENCY). */
  concurrency?: number;
  /** Override per-step VM timeout in ms (clamped to 50..BATCH_READ_SCRIPT_STEP_TIMEOUT_MS). */
  stepTimeoutMs?: number;
  /** Override per-result char cap (clamped to 200..BATCH_READ_PER_RESULT_MAX_CHARS). */
  perResultMaxChars?: number;
  /** Override total output char cap (clamped to 500..BATCH_READ_MAX_OUTPUT_CHARS). */
  maxOutputChars?: number;
}

export interface BatchReadEnvelope {
  ok: boolean;
  mode: 'calls' | 'script';
  totalCalls: number;
  succeeded: number;
  failed: number;
  skippedCalls?: number;
  truncated?: boolean;
  results: BatchReadCallOutcome[];
  scriptResult?: unknown;
  error?: string;
  note?: string;
}

/**
 * Tool schema registered in PLATFORM_TOOL_SCHEMA (pure leaf, prompt-hygiene clean).
 */
export const BATCH_READ_TOOLS_SCHEMA = {
  type: 'function' as const,
  function: {
    name: BATCH_READ_TOOLS_NAME,
    description:
      'Execute up to 12 independent READ-ONLY tool calls in parallel in a single turn. ' +
      'Accepts either a structured `calls` array (`[{ id?, tool, args? }]`) OR a short sandboxed JS `script` ' +
      'with only `callTool(name, args)` and `Promise.all` (no require, fs, process, fetch, eval, or Function) — ' +
      'pass exactly ONE of `calls` or `script`, never both (a call with both is refused without running anything). ' +
      'Strictly read-only: only parallel-safe read tools are allowed; any write, send, delete, create, update, shell, or recursive batch call is rejected. ' +
      'Use when gathering multiple independent lookups across files, mail, calendar, Drive, Slack, memory, or platform reads in one round-trip.',
    parameters: {
      type: 'object',
      properties: {
        calls: {
          type: 'array',
          description: 'Structured list of up to 12 parallel read-only tool calls.',
          maxItems: BATCH_READ_MAX_CALLS,
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Optional caller-chosen label for this call.' },
              tool: { type: 'string', description: 'Exact read-only tool name (e.g. read_file, grep, gmail_search, calendar_list_events).' },
              args: { type: 'object', description: 'JSON object arguments for the tool.' },
            },
            required: ['tool'],
          },
        },
        script: {
          type: 'string',
          description:
            'Async JS body (max 8000 chars), sandboxed to `callTool(name, args)` and `Promise.all`. ' +
            'Each `callTool` resolves to `{ ok: true, result: <string> }` or `{ ok: false, error: <string> }` — read `.result`, never the raw tool string. ' +
            'Use `return` to report the script result. ' +
            'Ex: `const r = await callTool("read_file", { path: "a.ts" }); return r.result;`',
        },
      },
      required: [] as string[],
    },
  },
};

/**
 * Hard fail-closed allowlist for `batch_read_tools`.
 * Permits ONLY tools in `PARALLEL_SAFE_LOCAL_READS` (and `READ_CACHE_TTL_MS` pure reads).
 * Explicitly forbids recursive `batch_read_tools`, `run_script`, and every non-read tool.
 */
export function isBatchReadToolAllowed(tool: unknown): boolean {
  if (typeof tool !== 'string') return false;
  const name = tool.trim();
  if (!name) return false;
  if (name === BATCH_READ_TOOLS_NAME || name === 'run_script') return false;
  return isParallelSafeRead(name);
}

/** Human-readable refusal when a tool is not on the read-only batch allowlist. */
export function batchReadToolRefusal(tool: unknown): string {
  const raw = typeof tool === 'string' ? tool.trim() : '';
  if (!raw) return 'Tool name is required.';
  if (raw === BATCH_READ_TOOLS_NAME || raw === 'run_script') {
    return `Tool "${raw}" is forbidden inside ${BATCH_READ_TOOLS_NAME} (recursive or nested execution is not allowed).`;
  }
  return `Tool "${raw}" is not allowed in ${BATCH_READ_TOOLS_NAME}: only read-only parallel-safe tools may be batched.`;
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function sanitizeError(err: unknown): string {
  const msg =
    err && typeof err === 'object' && 'message' in err && typeof (err as { message: unknown }).message === 'string'
      ? (err as { message: string }).message
      : String(err ?? 'Unknown error');
  return msg.replace(/[\r\n]+/g, ' ').trim().slice(0, BATCH_READ_ERROR_MAX_CHARS) || 'Tool call failed';
}

function clipText(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  const suffix = `\n[… ${text.length - maxChars} chars truncated]`;
  const keep = Math.max(0, maxChars - suffix.length);
  return { text: `${text.slice(0, keep)}${suffix}`, truncated: true };
}

function normalizePlainArgs(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return raw as Record<string, unknown>;
}

/**
 * Bounded FIFO concurrency runner shared by structured `calls[]` mode and
 * `script` mode's batched `Promise.all` ticks.
 */
async function mapBounded<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const out = new Array<R>(items.length);
  let cursor = 0;

  const runSlot = async (): Promise<void> => {
    while (cursor < items.length) {
      const idx = cursor++;
      out[idx] = await worker(items[idx], idx);
    }
  };

  await Promise.all(Array.from({ length: limit }, () => runSlot()));
  return out;
}

async function executeOneRead(
  id: string,
  tool: unknown,
  args: unknown,
  dispatch: BatchReadDispatcher,
  perResultMaxChars: number,
): Promise<BatchReadCallOutcome> {
  const toolName = typeof tool === 'string' ? tool.trim() : '';
  if (!isBatchReadToolAllowed(toolName)) {
    return {
      id,
      tool: toolName || '(missing)',
      ok: false,
      error: batchReadToolRefusal(toolName),
    };
  }
  const plainArgs = normalizePlainArgs(args);
  try {
    const rawResult = await dispatch(toolName, plainArgs);
    const asString = typeof rawResult === 'string' ? rawResult : JSON.stringify(rawResult ?? '');
    const clipped = clipText(asString, perResultMaxChars);
    return {
      id,
      tool: toolName,
      ok: true,
      result: clipped.text,
      ...(clipped.truncated ? { truncated: true } : {}),
    };
  } catch (err) {
    return {
      id,
      tool: toolName,
      ok: false,
      error: sanitizeError(err),
    };
  }
}

/**
 * Serialize a `BatchReadEnvelope` strictly within `maxOutputChars`.
 * Shrinks per-call result strings / scriptResult cleanly before falling back
 * to a bounded summary envelope so the returned string is ALWAYS valid JSON
 * and `<= maxOutputChars`.
 */
export function formatBatchReadOutput(
  envelope: BatchReadEnvelope,
  maxOutputChars: number = BATCH_READ_MAX_OUTPUT_CHARS,
): string {
  const cap = Math.max(256, Math.floor(maxOutputChars));
  let json = JSON.stringify(envelope);
  if (json.length <= cap) return json;

  // Progressively trim large result payloads while keeping valid JSON structure.
  const copy: BatchReadEnvelope = {
    ...envelope,
    truncated: true,
    results: envelope.results.map((r) => ({ ...r })),
    note: envelope.note
      ? `${envelope.note} Output clipped to ${cap} chars.`
      : `Output clipped to ${cap} chars.`,
  };

  if (copy.scriptResult !== undefined) {
    const srText = typeof copy.scriptResult === 'string' ? copy.scriptResult : JSON.stringify(copy.scriptResult);
    const budget = Math.max(256, Math.floor(cap * 0.45));
    if (srText.length > budget) {
      copy.scriptResult = clipText(srText, budget).text;
    }
  }

  json = JSON.stringify(copy);
  if (json.length <= cap) return json;

  // Shrink per-call result bodies proportionally until the envelope fits.
  const okIndices = copy.results
    .map((r, i) => (r.ok && typeof r.result === 'string' ? i : -1))
    .filter((i) => i >= 0);

  if (okIndices.length > 0) {
    const nonResultCopy: BatchReadEnvelope = {
      ...copy,
      results: copy.results.map((r) => (r.ok ? { ...r, result: '' } : r)),
    };
    const overhead = JSON.stringify(nonResultCopy).length + 64;
    const avail = Math.max(0, cap - overhead);
    const perItemBudget = Math.floor(avail / okIndices.length);

    for (const idx of okIndices) {
      const r = copy.results[idx];
      if (typeof r.result === 'string' && r.result.length > perItemBudget) {
        if (perItemBudget < 48) {
          r.result = '[truncated]';
        } else {
          r.result = clipText(r.result, perItemBudget).text;
        }
        r.truncated = true;
      }
    }
  }

  json = JSON.stringify(copy);
  if (json.length <= cap) return json;

  // If scriptResult alone still overflows, shrink it to fit the remaining budget.
  if (copy.scriptResult !== undefined) {
    const withoutScript = JSON.stringify({ ...copy, scriptResult: '' }).length + 64;
    const rem = Math.max(0, cap - withoutScript);
    const srText = typeof copy.scriptResult === 'string' ? copy.scriptResult : JSON.stringify(copy.scriptResult);
    copy.scriptResult = rem < 48 ? '[truncated]' : clipText(srText, rem).text;
  }

  json = JSON.stringify(copy);
  if (json.length <= cap) return json;

  // Hard final fallback: guaranteed valid JSON strictly <= cap.
  const minimal: BatchReadEnvelope = {
    ok: copy.ok,
    mode: copy.mode,
    totalCalls: copy.totalCalls,
    succeeded: copy.succeeded,
    failed: copy.failed,
    ...(copy.skippedCalls ? { skippedCalls: copy.skippedCalls } : {}),
    truncated: true,
    results: copy.results.map((r) => ({
      id: r.id.slice(0, 32),
      tool: r.tool.slice(0, 48),
      ok: r.ok,
      ...(r.ok ? { result: '[truncated]', truncated: true } : { error: (r.error ?? 'failed').slice(0, 80) }),
    })),
    ...(copy.error ? { error: copy.error.slice(0, 120) } : {}),
    note: `Output clipped to ${cap} chars.`,
  };
  const minimalJson = JSON.stringify(minimal);
  if (minimalJson.length <= cap) return minimalJson;
  return JSON.stringify({
    ok: copy.ok,
    mode: copy.mode,
    totalCalls: copy.totalCalls,
    succeeded: copy.succeeded,
    failed: copy.failed,
    truncated: true,
    results: [],
    note: `Output clipped to ${cap} chars.`,
  }).slice(0, cap);
}

async function runStructuredCalls(
  calls: readonly BatchReadCallSpec[],
  dispatch: BatchReadDispatcher,
  concurrency: number,
  perResultMaxChars: number,
): Promise<BatchReadEnvelope> {
  if (!calls.length) {
    return {
      ok: false,
      mode: 'calls',
      totalCalls: 0,
      succeeded: 0,
      failed: 0,
      results: [],
      error: 'calls must contain at least one tool call.',
    };
  }

  const bounded = calls.slice(0, BATCH_READ_MAX_CALLS);
  const skippedCalls = Math.max(0, calls.length - bounded.length);

  const outcomes = await mapBounded(bounded, concurrency, (spec, index) => {
    const id =
      spec && typeof spec.id === 'string' && spec.id.trim()
        ? spec.id.trim().slice(0, 64)
        : `call_${index + 1}`;
    const tool = spec && typeof spec === 'object' ? (spec as BatchReadCallSpec).tool : '';
    const callArgs = spec && typeof spec === 'object' ? (spec as BatchReadCallSpec).args : undefined;
    return executeOneRead(id, tool, callArgs, dispatch, perResultMaxChars);
  });

  const succeeded = outcomes.filter((r) => r.ok).length;
  const failed = outcomes.length - succeeded;
  const anyTruncated = outcomes.some((r) => r.truncated) || skippedCalls > 0;

  return {
    ok: succeeded > 0 || failed === 0,
    mode: 'calls',
    totalCalls: outcomes.length,
    succeeded,
    failed,
    ...(skippedCalls > 0 ? { skippedCalls } : {}),
    ...(anyTruncated ? { truncated: true } : {}),
    results: outcomes,
    ...(skippedCalls > 0
      ? { note: `Capped at ${BATCH_READ_MAX_CALLS} tool calls per batch (${skippedCalls} additional call(s) skipped).` }
      : {}),
  };
}

interface QueuedScriptCall {
  seq: number;
  payloadJson: string;
}

async function runScriptMode(
  scriptSource: string,
  dispatch: BatchReadDispatcher,
  concurrency: number,
  stepTimeoutMs: number,
  perResultMaxChars: number,
): Promise<BatchReadEnvelope> {
  const source = String(scriptSource ?? '').trim();
  if (!source) {
    return {
      ok: false,
      mode: 'script',
      totalCalls: 0,
      succeeded: 0,
      failed: 0,
      results: [],
      error: 'script must be a non-empty JavaScript string.',
    };
  }
  if (source.length > BATCH_READ_SCRIPT_MAX_CHARS) {
    return {
      ok: false,
      mode: 'script',
      totalCalls: 0,
      succeeded: 0,
      failed: 0,
      results: [],
      error: `script exceeds maximum length (${BATCH_READ_SCRIPT_MAX_CHARS} chars).`,
    };
  }

  // Locked-down VM context: null-prototype sandbox, string/wasm codegen disabled,
  // and `microtaskMode: 'afterEvaluate'` so every continuation step drains strictly
  // inside `vm.runInContext(..., { timeout: stepTimeoutMs })`.
  const sandbox: Record<string, unknown> = Object.create(null);
  const ctx = vm.createContext(sandbox, {
    codeGeneration: { strings: false, wasm: false },
    microtaskMode: 'afterEvaluate',
  });

  // Per-invocation random token guards internal bridge names so user scripts
  // cannot predict or call them.
  const internalKey = crypto.randomBytes(16).toString('hex');
  const enqueueProp = `__enq_${internalKey}`;
  const finishProp = `__fin_${internalKey}`;
  const runnerProp = `__run_${internalKey}`;
  const deliverProp = `__del_${internalKey}`;
  const payloadProp = `__pay_${internalKey}`;

  const pendingQueue: QueuedScriptCall[] = [];
  let scriptFinished = false;
  let scriptOk = false;
  let scriptReturnJson = '';
  let scriptError = '';

  sandbox[enqueueProp] = (seq: number, payloadJson: string) => {
    pendingQueue.push({ seq: Number(seq), payloadJson: String(payloadJson) });
  };
  sandbox[finishProp] = (ok: boolean, returnJson: string, errMsg: string) => {
    scriptFinished = true;
    scriptOk = Boolean(ok);
    scriptReturnJson = String(returnJson ?? '');
    scriptError = String(errMsg ?? '');
  };

  // Bootstrap inside the VM realm BEFORE user code runs:
  //   - captures host callbacks in closure and deletes them from the context;
  //   - builds VM-realm-owned `callTool` and frozen `Promise` wrapper so ZERO
  //     host objects or host Promises ever enter user code;
  //   - neutralizes `globalThis`, `Function`, `eval`, `WebAssembly`, `Proxy`, `Reflect`.
  const bootstrapSource = `
    "use strict";
    (function() {
      const hostEnqueue = this[${JSON.stringify(enqueueProp)}];
      const hostFinish = this[${JSON.stringify(finishProp)}];
      delete this[${JSON.stringify(enqueueProp)}];
      delete this[${JSON.stringify(finishProp)}];

      const _Promise = Promise;
      const _PromiseAll = Promise.all.bind(Promise);
      const _PromiseAllSettled = Promise.allSettled.bind(Promise);
      const _PromiseResolve = Promise.resolve.bind(Promise);
      const _PromiseReject = Promise.reject.bind(Promise);
      const _JSONParse = JSON.parse;
      const _JSONStringify = JSON.stringify;
      const _String = String;
      const _Map = Map;
      const _ObjectFreeze = Object.freeze;
      const _ObjectDefineProperty = Object.defineProperty;

      const resolvers = new _Map();
      let nextSeq = 1;

      const callTool = function callTool(name, args) {
        let payload;
        try {
          payload = _JSONStringify({
            tool: typeof name === "string" ? name : "",
            args: args === undefined ? {} : args,
          });
        } catch {
          return _PromiseResolve({ ok: false, error: "Invalid tool arguments (must be JSON-serializable)." });
        }
        const seq = nextSeq++;
        return new _Promise((resolve) => {
          resolvers.set(seq, resolve);
          hostEnqueue(seq, payload);
        });
      };

      const safePromise = _ObjectFreeze({
        all: (items) => _PromiseAll(items),
        allSettled: (items) => _PromiseAllSettled(items),
        resolve: (value) => _PromiseResolve(value),
        reject: (reason) => _PromiseReject(reason),
      });

      const runUserPromise = function(promise) {
        _PromiseResolve(promise).then(
          (val) => {
            let out;
            try {
              out = _JSONStringify(val === undefined ? null : val);
            } catch {
              out = _JSONStringify(_String(val));
            }
            hostFinish(true, out === undefined ? "null" : out, "");
          },
          (err) => {
            let msg = "Script error";
            try {
              msg = err && typeof err === "object" && "message" in err ? _String(err.message) : _String(err);
            } catch {
              msg = "Script error";
            }
            hostFinish(false, "", msg);
          },
        );
      };

      const deliverBatch = function(batchJson) {
        let items = [];
        try {
          items = _JSONParse(_String(batchJson));
        } catch {
          return;
        }
        for (let i = 0; i < items.length; i++) {
          const item = items[i];
          const resolve = resolvers.get(item.seq);
          if (!resolve) continue;
          resolvers.delete(item.seq);
          try {
            resolve(_JSONParse(_String(item.outcomeJson)));
          } catch {
            resolve({ ok: false, error: "Failed to decode tool response." });
          }
        }
      };

      _ObjectDefineProperty(this, ${JSON.stringify(runnerProp)}, {
        value: runUserPromise, writable: false, enumerable: false, configurable: false,
      });
      _ObjectDefineProperty(this, ${JSON.stringify(deliverProp)}, {
        value: deliverBatch, writable: false, enumerable: false, configurable: false,
      });

      _ObjectDefineProperty(this, "callTool", {
        value: callTool, writable: false, enumerable: true, configurable: false,
      });
      _ObjectDefineProperty(this, "Promise", {
        value: safePromise, writable: false, enumerable: true, configurable: false,
      });

      for (const blocked of ["globalThis", "Function", "eval", "WebAssembly", "Proxy", "Reflect"]) {
        try {
          _ObjectDefineProperty(this, blocked, {
            value: undefined, writable: false, enumerable: false, configurable: false,
          });
        } catch {
          // Ignore non-configurable built-in if runtime disallows redefining.
        }
      }
    }).call(globalThis);
  `;

  try {
    vm.runInContext(bootstrapSource, ctx, { timeout: stepTimeoutMs });
  } catch (err) {
    return {
      ok: false,
      mode: 'script',
      totalCalls: 0,
      succeeded: 0,
      failed: 0,
      results: [],
      error: `Sandbox initialization failed: ${sanitizeError(err)}`,
    };
  }

  // Compile user script in top-level strict mode so even unbalanced braces cannot
  // drop out of strict mode to recover `this` as the global object. Dynamic
  // `import()` is disabled because `vm.Script` receives no module callback.
  const wrappedUserSource =
    `"use strict";\n` +
    `${runnerProp}((async function(require, process, module, exports, fs, fetch, Buffer, setTimeout, setInterval, setImmediate) {\n` +
    `${source}\n` +
    `})(undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined));`;

  let compiled: vm.Script;
  try {
    compiled = new vm.Script(wrappedUserSource, { filename: 'batch_read_tools.vm.js' });
  } catch (err) {
    return {
      ok: false,
      mode: 'script',
      totalCalls: 0,
      succeeded: 0,
      failed: 0,
      results: [],
      error: `Script syntax error: ${sanitizeError(err)}`,
    };
  }

  const allOutcomes: BatchReadCallOutcome[] = [];
  let executedCount = 0;
  let skippedCalls = 0;

  try {
    compiled.runInContext(ctx, { timeout: stepTimeoutMs });
  } catch (err) {
    return {
      ok: false,
      mode: 'script',
      totalCalls: 0,
      succeeded: 0,
      failed: 0,
      results: [],
      error: sanitizeError(err),
    };
  }

  let steps = 0;
  while (!scriptFinished && pendingQueue.length > 0 && steps < BATCH_READ_SCRIPT_MAX_STEPS) {
    steps += 1;
    const queuedBatch = pendingQueue.splice(0, pendingQueue.length);

    const parsedBatch = queuedBatch.map((item) => {
      let tool = '';
      let callArgs: unknown = {};
      try {
        const parsed = JSON.parse(item.payloadJson) as { tool?: unknown; args?: unknown };
        tool = typeof parsed?.tool === 'string' ? parsed.tool.trim() : '';
        callArgs = parsed?.args;
      } catch {
        tool = '';
        callArgs = {};
      }
      return { seq: item.seq, tool, callArgs };
    });

    // Reserve budget slots up to BATCH_READ_MAX_CALLS (12). Calls past the cap
    // never invoke `dispatch` and immediately resolve with an error envelope.
    const toExecute: Array<{ seq: number; id: string; tool: string; callArgs: unknown }> = [];
    const immediateDeliveries: Array<{ seq: number; outcomeJson: string }> = [];

    for (const item of parsedBatch) {
      if (executedCount >= BATCH_READ_MAX_CALLS) {
        skippedCalls += 1;
        const limitErr = `Batch call limit exceeded (max ${BATCH_READ_MAX_CALLS} tool calls per batch).`;
        immediateDeliveries.push({
          seq: item.seq,
          outcomeJson: JSON.stringify({ ok: false, error: limitErr }),
        });
        continue;
      }
      executedCount += 1;
      toExecute.push({
        seq: item.seq,
        id: `call_${executedCount}`,
        tool: item.tool,
        callArgs: item.callArgs,
      });
    }

    const executedOutcomes = await mapBounded(toExecute, concurrency, async (item) => {
      const outcome = await executeOneRead(item.id, item.tool, item.callArgs, dispatch, perResultMaxChars);
      allOutcomes.push(outcome);
      return {
        seq: item.seq,
        outcomeJson: JSON.stringify(
          outcome.ok
            ? { ok: true, result: outcome.result ?? '' }
            : { ok: false, error: outcome.error ?? 'Tool call failed' },
        ),
      };
    });

    const deliveries = [...executedOutcomes, ...immediateDeliveries];
    sandbox[payloadProp] = JSON.stringify(deliveries);
    try {
      vm.runInContext(
        `(() => { const p = ${payloadProp}; delete ${payloadProp}; ${deliverProp}(p); })();`,
        ctx,
        { timeout: stepTimeoutMs },
      );
    } catch (err) {
      delete sandbox[payloadProp];
      const succeeded = allOutcomes.filter((r) => r.ok).length;
      return {
        ok: false,
        mode: 'script',
        totalCalls: allOutcomes.length,
        succeeded,
        failed: allOutcomes.length - succeeded,
        ...(skippedCalls > 0 ? { skippedCalls } : {}),
        results: allOutcomes,
        error: sanitizeError(err),
      };
    }
  }

  const succeeded = allOutcomes.filter((r) => r.ok).length;
  const failed = allOutcomes.length - succeeded;

  if (!scriptFinished) {
    return {
      ok: false,
      mode: 'script',
      totalCalls: allOutcomes.length,
      succeeded,
      failed,
      ...(skippedCalls > 0 ? { skippedCalls } : {}),
      results: allOutcomes,
      error:
        steps >= BATCH_READ_SCRIPT_MAX_STEPS
          ? `Script exceeded maximum async step limit (${BATCH_READ_SCRIPT_MAX_STEPS}).`
          : 'Script did not settle (unresolved async operation).',
    };
  }

  if (!scriptOk) {
    return {
      ok: false,
      mode: 'script',
      totalCalls: allOutcomes.length,
      succeeded,
      failed,
      ...(skippedCalls > 0 ? { skippedCalls } : {}),
      results: allOutcomes,
      error: scriptError || 'Script execution failed.',
    };
  }

  let parsedReturn: unknown = null;
  if (scriptReturnJson) {
    try {
      parsedReturn = JSON.parse(scriptReturnJson);
    } catch {
      parsedReturn = scriptReturnJson;
    }
  }

  const anyTruncated = allOutcomes.some((r) => r.truncated) || skippedCalls > 0;
  return {
    ok: true,
    mode: 'script',
    totalCalls: allOutcomes.length,
    succeeded,
    failed,
    ...(skippedCalls > 0 ? { skippedCalls } : {}),
    ...(anyTruncated ? { truncated: true } : {}),
    results: allOutcomes,
    scriptResult: parsedReturn,
    ...(skippedCalls > 0
      ? { note: `Capped at ${BATCH_READ_MAX_CALLS} tool calls per batch (${skippedCalls} additional call(s) skipped).` }
      : {}),
  };
}

/**
 * Entry point for the `batch_read_tools` tool.
 * Accepts either `{ calls: [...] }` or `{ script: '...' }` and returns a
 * bounded JSON string (`<= maxOutputChars`, default 32,000 chars).
 */
export async function runProgrammaticToolBatch(
  rawArgs: unknown,
  opts: RunProgrammaticToolBatchOptions,
): Promise<string> {
  const concurrency = clampInt(opts.concurrency, BATCH_READ_CONCURRENCY, 1, BATCH_READ_CONCURRENCY);
  const stepTimeoutMs = clampInt(opts.stepTimeoutMs, BATCH_READ_SCRIPT_STEP_TIMEOUT_MS, 50, BATCH_READ_SCRIPT_STEP_TIMEOUT_MS);
  const perResultMaxChars = clampInt(opts.perResultMaxChars, BATCH_READ_PER_RESULT_MAX_CHARS, 200, BATCH_READ_PER_RESULT_MAX_CHARS);
  const maxOutputChars = clampInt(opts.maxOutputChars, BATCH_READ_MAX_OUTPUT_CHARS, 500, BATCH_READ_MAX_OUTPUT_CHARS);

  const args = (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {}) as BatchReadToolArgs;
  const hasCalls = Array.isArray(args.calls);
  const hasScript = typeof args.script === 'string' && args.script.trim().length > 0;

  if (hasCalls && hasScript) {
    return formatBatchReadOutput(
      {
        ok: false,
        mode: 'calls',
        totalCalls: 0,
        succeeded: 0,
        failed: 0,
        results: [],
        error: 'Provide either `calls` or `script`, not both.',
      },
      maxOutputChars,
    );
  }

  if (!hasCalls && !hasScript) {
    return formatBatchReadOutput(
      {
        ok: false,
        mode: 'calls',
        totalCalls: 0,
        succeeded: 0,
        failed: 0,
        results: [],
        error: 'Provide either `calls` (array of read-only tool calls) or `script` (short sandboxed JS).',
      },
      maxOutputChars,
    );
  }

  const envelope = hasCalls
    ? await runStructuredCalls(args.calls!, opts.dispatch, concurrency, perResultMaxChars)
    : await runScriptMode(args.script!, opts.dispatch, concurrency, stepTimeoutMs, perResultMaxChars);

  return formatBatchReadOutput(envelope, maxOutputChars);
}

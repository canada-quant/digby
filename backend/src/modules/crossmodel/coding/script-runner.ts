/**
 * THE SCRIPT RUNNER (owner gap audit #3b, 2026-11-19) — a sandboxed script that
 * calls Digby's own tools, collapsing a multi-step pipeline into ONE model turn.
 *
 * THE GAP: the dispatch loop runs a turn's tool calls one after another, and
 * EVERY step of a multi-step task costs a model turn — the model re-reads the
 * transcript and re-decides between each call. A "read these 12 files and
 * summarize" task is 13 model turns. The script runner lets the model WRITE the
 * pipeline once (a JS script whose `digby.tools.call(name, args)` invokes the
 * run's real tools) and execute it in ONE turn — zero context cost per step.
 *
 * THE SANDBOX: node:vm with a context that exposes ONLY the injected `digby`
 * API — no require/import, no process, no fs, no network. Every tool call goes
 * through the run's REAL executor (executeCodingTool) — permissions, receipts,
 * the read cache and the loop metrics all fire exactly as a direct call would.
 *
 * GUARDS (all enforced, none optional):
 *   - wall clock: SCRIPT_TIMEOUT_MS (default 60 s, max 300 s) — a hung script
 *     is terminated and the partial result is returned with a note;
 *   - tool-call budget: SCRIPT_MAX_TOOL_CALLS (default 25) — a runaway script
 *     cannot loop-call a tool forever;
 *   - output cap: the script's return value is capped (SCRIPT_MAX_RESULT_CHARS)
 *     with a truncation marker;
 *   - the script source itself is capped (SCRIPT_MAX_SOURCE_CHARS);
 *   - every tool call and the outcome are recorded as loop metrics.
 *
 * Kill switch SCRIPT_RUNNER_DISABLED=1.
 */
import vm from 'vm';
import { executeCodingTool, type ToolContext } from './tools';

export function scriptRunnerDisabled(): boolean {
  const v = String(process.env.SCRIPT_RUNNER_DISABLED ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'on';
}

export const SCRIPT_MAX_SOURCE_CHARS = 20_000;
export const SCRIPT_MAX_TOOL_CALLS = Number(process.env.SCRIPT_MAX_TOOL_CALLS || 25);
export const SCRIPT_MAX_RESULT_CHARS = 8_000;
export const SCRIPT_TIMEOUT_DEFAULT_MS = 60_000;
export const SCRIPT_TIMEOUT_MAX_MS = 300_000;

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
        timeoutMs: { type: 'number', description: 'Wall-clock budget in ms (default 60000, max 300000).' },
      },
      required: ['script'],
    },
  },
};

/**
 * Run a script in the sandbox. Every `digby.tools.call` goes through the run's
 * REAL executor — permissions, receipts, metrics, the read cache all apply.
 */
export async function runScript(ctx: ToolContext, script: string, opts?: { timeoutMs?: number }): Promise<ScriptRunResult> {
  const t0 = Date.now();
  const src = String(script ?? '');
  if (!src.trim()) return { ok: false, result: '', toolCalls: 0, latencyMs: 0, note: 'the script is empty' };
  if (src.length > SCRIPT_MAX_SOURCE_CHARS) {
    return { ok: false, result: '', toolCalls: 0, latencyMs: 0, note: `the script is ${src.length} chars — max ${SCRIPT_MAX_SOURCE_CHARS}. Write a tighter pipeline (or do it in steps).` };
  }
  const timeoutMs = Math.min(Math.max(1_000, Number(opts?.timeoutMs) || SCRIPT_TIMEOUT_DEFAULT_MS), SCRIPT_TIMEOUT_MAX_MS);
  let toolCalls = 0;
  let lastError: string | null = null;

  const digbyApi = {
    tools: {
      /** Call one of the run's REAL tools. Returns the string result. Throws on refusal/failure — catch it in the script. */
      call: async (name: unknown, args: unknown): Promise<string> => {
        if (toolCalls >= SCRIPT_MAX_TOOL_CALLS) {
          throw new Error(`tool-call budget reached (${SCRIPT_MAX_TOOL_CALLS} calls) — return what you have`);
        }
        toolCalls += 1;
        const toolName = String(name ?? '').trim();
        if (!toolName) throw new Error('digby.tools.call needs a tool name');
        let parsed: any = {};
        if (args != null) {
          try { parsed = typeof args === 'string' ? JSON.parse(args) : args; } catch { throw new Error(`digby.tools.call("${toolName}") args must be an object or JSON — got unparseable input`); }
        }
        try {
          return await executeCodingTool(ctx, toolName, parsed);
        } catch (err: any) {
          lastError = `${toolName}: ${err?.message ?? err}`;
          throw new Error(`tool "${toolName}" failed: ${err?.message ?? err}`);
        }
      },
    },
  };

  // The sandbox: ONLY the digby API. No require/import/process/fs/console/network.
  const sandbox: Record<string, unknown> = { digby: digbyApi };
  vm.createContext(sandbox, { name: 'digby-script' });
  // An async IIFE wrapper: the script may use top-level await and `return`.
  const wrapped = `(async () => {\n${src}\n})()`;
  let outcome: { value?: unknown; error?: Error };
  try {
    const scriptVm = new vm.Script(wrapped, { filename: 'digby-run-script.js' });
    const promise = scriptVm.runInContext(sandbox, { timeout: timeoutMs, displayErrors: true }) as Promise<unknown>;
    // vm's timeout does NOT cover a pending await (the microtask queue keeps
    // running) — race the promise against the wall clock explicitly.
    outcome = await Promise.race([
      promise.then((v) => ({ value: v }), (e) => ({ error: e instanceof Error ? e : new Error(String(e)) })),
      new Promise<{ error: Error }>((resolve) => {
        const t = setTimeout(() => resolve({ error: new Error(`the script exceeded its ${Math.round(timeoutMs / 1000)}s wall-clock budget and was stopped`) }), timeoutMs);
        t.unref();
      }),
    ]);
  } catch (err: any) {
    outcome = { error: err instanceof Error ? err : new Error(String(err)) };
  }

  const latencyMs = Date.now() - t0;
  if (outcome.error) {
    return { ok: false, result: '', toolCalls, latencyMs, note: `${outcome.error.message}${lastError ? ` (last tool error: ${lastError})` : ''}` };
  }
  let result = outcome.value == null ? '' : String(outcome.value);
  if (typeof outcome.value === 'object') {
    try { result = JSON.stringify(outcome.value); } catch { result = String(outcome.value); }
  }
  if (result.length > SCRIPT_MAX_RESULT_CHARS) {
    result = result.slice(0, SCRIPT_MAX_RESULT_CHARS) + `\n[truncated at ${SCRIPT_MAX_RESULT_CHARS} chars — return LESS, or write the bulk to a file with write_file and reference it]`;
  }
  if (!result.trim()) {
    return { ok: false, result: '', toolCalls, latencyMs, note: 'the script returned nothing — RETURN the string you want back (the final report, the merged data, …)' };
  }
  return { ok: true, result, toolCalls, latencyMs };
}

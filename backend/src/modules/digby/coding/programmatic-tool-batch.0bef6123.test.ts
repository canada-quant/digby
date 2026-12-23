/**
 * Replay-pin adjudication for ticket 0bef6123 — tool-failure-streak family
 * (2026-12-22): 3× batch_read_tools in one supervisor run (guard_strike seam
 * tool_derail_break 09:36:21Z).
 *
 * FILED SHAPES (verbatim from the ticket's failure texts):
 *   1–2. `{"ok":false,"mode":"calls","totalCalls":0,"succeeded":0,"failed":0,
 *        "results":[],"error":"Provide either `calls` or `script`, not both."}`
 *        ×2 — the model supplied BOTH `calls` (get_feedback ff196ae2) and
 *        `script` (a todo_list reduce) in one batch_read_tools call.
 *   3.   `{"ok":false,"mode":"script","totalCalls":1,"succeeded":1,"failed":0,
 *        "results":[{"id":"call_1","tool":"todo_list","ok":true,…}]}` — the
 *        script ran one todo_list call successfully, then threw: the model
 *        assumed `callTool` resolves to the raw tool string (it hedged
 *        `if (typeof r === "string") { t = JSON.parse(r) }`) while the runtime
 *        resolves `{ ok: true, result: <string> }`, so `t.todos` was undefined.
 *
 * VERDICT: both shapes are MODEL BEHAVIOR against a correct guard — the
 * exclusivity refusal is designed (nothing was dispatched, the tool stayed
 * usable), and the script failure is the model's own JavaScript exception,
 * isolated per-call and reported with the successful call's outcome intact
 * (the run recovered). No framework guard defect exists, and no guard was
 * relaxed. ONE deterministic schema gap ships as the fix: the
 * BATCH_READ_TOOLS_SCHEMA never told the model that `calls` and `script` are
 * mutually exclusive at the call-argument level, nor what `callTool` resolves
 * to (the model's `typeof r === "string"` hedge is the receipt of that gap).
 * The schema description now states both; this file pins the two filed
 * envelopes (breaker-visible), the working script path, and the schema
 * contract together so the guard/contract cannot silently regress.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
// learnings-index.service pulls config/database → config/env (which
// process.exit(1)s without env), memory services and token-manager — mocked
// exactly like platform/secret-handoff-tools.c82b0f63.test.ts; the REAL
// looksLikeToolFailure predicate is the only thing imported from it.
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    userFeatureRequest: { findMany: jest.fn(async () => []) },
    user: { findUnique: jest.fn(async () => null) },
  },
}));
jest.mock('../../../config/env', () => ({
  __esModule: true,
  env: { NODE_ENV: 'test', JWT_SECRET: 'x'.repeat(32), JWT_REFRESH_SECRET: 'y'.repeat(32) },
}));
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: { get: jest.fn(), set: jest.fn(), del: jest.fn() },
  redisSubscriber: { subscribe: jest.fn(), on: jest.fn() },
}));
jest.mock('../memory/context-store', () => ({
  __esModule: true,
  storeGet: jest.fn(async () => null),
  storePut: jest.fn(async () => {}),
}));
jest.mock('../memory/unified-memory.service', () => ({
  __esModule: true,
  memReplaceRef: jest.fn(async () => ''),
  memSearch: jest.fn(async () => []),
}));
jest.mock('../platform/loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: jest.fn(async () => {}),
  LOOP_METRIC_KINDS: { DECISION_GATE: 'decision_gate' },
}));
jest.mock('../github/token-manager', () => ({
  __esModule: true,
  getValidToken: jest.fn(async () => null),
}));

import {
  BATCH_READ_TOOLS_SCHEMA,
  runProgrammaticToolBatch,
  type BatchReadEnvelope,
} from './programmatic-tool-batch';
import { looksLikeToolFailure } from './learnings-index.service';

const parse = (raw: string): BatchReadEnvelope => JSON.parse(raw) as BatchReadEnvelope;

// The both-fields call the reporter actually sent (ticket: calls=[get_feedback
// ff196ae2] + script starting with the todo_list call) — sent twice.
const FILED_BOTH_ARGS = {
  calls: [{ id: 'ticket', tool: 'get_feedback', args: { id: 'ff196ae2' } }],
  script:
    'const r = await callTool("todo_list", {projectId: "00000000-0000-4000-8000-000000000000"}); return r;',
};

// The script the reporter actually sent — its first 200 chars are verbatim in
// the ticket's call args; the tail completes the `t.todos…` read that threw
// AFTER call_1 (todo_list) had already succeeded.
const FILED_SCRIPT = [
  'const r = await callTool("todo_list", {projectId: "00000000-0000-4000-8000-000000000000"});',
  'let t = r;',
  'if (typeof r === "string") { try { t = JSON.parse(r); } catch (e) {} }',
  'const todos = t.todos;',
  'return todos.length;',
].join('\n');

const TODO_LIST_RESULT = JSON.stringify({
  todos: [{ id: 'todo-1', title: 'Dropped relay todo', status: 'dropped' }],
});

const dispatchOk = jest.fn(async (_tool: string, _args: Record<string, unknown>) => TODO_LIST_RESULT);

beforeEach(() => dispatchOk.mockClear());

describe('ticket 0bef6123 — the filed both-fields envelope is the designed exclusivity guard', () => {
  it('reproduces the filed refusal byte-for-byte and dispatches nothing (both filed occurrences)', async () => {
    const raw = await runProgrammaticToolBatch(FILED_BOTH_ARGS, { dispatch: dispatchOk });
    expect(raw).toBe(
      '{"ok":false,"mode":"calls","totalCalls":0,"succeeded":0,"failed":0,"results":[],"error":"Provide either `calls` or `script`, not both."}',
    );
    const rawAgain = await runProgrammaticToolBatch(FILED_BOTH_ARGS, { dispatch: dispatchOk });
    expect(rawAgain).toBe(raw);
    expect(dispatchOk).not.toHaveBeenCalled();
  });

  it('the refusal is breaker-visible (it is what fed the 3× tool-failure streak that filed this ticket)', async () => {
    const raw = await runProgrammaticToolBatch(FILED_BOTH_ARGS, { dispatch: dispatchOk });
    expect(looksLikeToolFailure(raw)).toBe(true);
  });

  it('a calls-only or script-only retry succeeds (the guard leaves the tool usable)', async () => {
    const callsOnly = parse(
      await runProgrammaticToolBatch({ calls: FILED_BOTH_ARGS.calls }, { dispatch: dispatchOk }),
    );
    expect(callsOnly.ok).toBe(true);
    expect(callsOnly.mode).toBe('calls');
    expect(dispatchOk).toHaveBeenCalledTimes(1);
  });

  it('the schema description now states the exclusivity contract the model ignored', () => {
    const desc = BATCH_READ_TOOLS_SCHEMA.function.description;
    expect(desc).toMatch(/pass exactly ONE of `calls` or `script`, never both/);
  });
});

describe('ticket 0bef6123 — the filed ok:false script envelope is a model-authored exception after a successful call', () => {
  it('reproduces the filed shape: callTool resolves to { ok, result }, the raw-string assumption throws, call_1 stays ok', async () => {
    const raw = await runProgrammaticToolBatch({ script: FILED_SCRIPT }, { dispatch: dispatchOk });
    const out = parse(raw);
    expect(dispatchOk).toHaveBeenCalledTimes(1);
    expect(out.ok).toBe(false);
    expect(out.mode).toBe('script');
    expect(out.totalCalls).toBe(1);
    expect(out.succeeded).toBe(1);
    expect(out.failed).toBe(0);
    expect(out.results).toEqual([
      { id: 'call_1', tool: 'todo_list', ok: true, result: TODO_LIST_RESULT },
    ]);
    expect(out.error).toMatch(/Cannot read properties of undefined/);
    expect(looksLikeToolFailure(raw)).toBe(true);
  });

  it('the documented contract works: read .result on success and .error on a failing call', async () => {
    const dispatch = jest.fn(async (_tool: string, args: Record<string, unknown>) => {
      if (args.path === 'boom.ts') throw new Error('ENOENT: boom.ts');
      return TODO_LIST_RESULT;
    });
    const raw = await runProgrammaticToolBatch(
      {
        script: [
          'const r = await callTool("todo_list", { projectId: "p" });',
          'const todos = JSON.parse(r.result).todos;',
          'const bad = await callTool("read_file", { path: "boom.ts" });',
          'return { count: todos.length, ok: r.ok, badOk: bad.ok, badErr: bad.error };',
        ].join('\n'),
      },
      { dispatch },
    );
    const out = parse(raw);
    expect(out.ok).toBe(true);
    expect(out.totalCalls).toBe(2);
    expect(out.succeeded).toBe(1);
    expect(out.failed).toBe(1);
    expect(out.scriptResult).toEqual({ count: 1, ok: true, badOk: false, badErr: 'ENOENT: boom.ts' });
  });

  it('the script description documents callTool’s resolved shape (the gap that misled the model)', () => {
    const scriptDesc = BATCH_READ_TOOLS_SCHEMA.function.parameters.properties.script.description;
    expect(scriptDesc).toContain('{ ok: true, result: <string> }');
    expect(scriptDesc).toContain('{ ok: false, error: <string> }');
    expect(scriptDesc).toMatch(/read `\.result`, never the raw tool string/);
    expect(scriptDesc).toMatch(/Use `return`/);
  });
});

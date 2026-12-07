/**
 * G15 — Programmatic Read-Tool Batching (`batch_read_tools`) security & functional pins.
 *
 * Keyless pure test suite: verifies parallel execution speed, bounded concurrency (6),
 * strict read-only allowlist enforcement, node:vm sandbox escape & timeout blocking,
 * partial failure isolation, 12-call cap, and per-result / 32k total output caps.
 */

import {
  BATCH_READ_CONCURRENCY,
  BATCH_READ_MAX_CALLS,
  BATCH_READ_MAX_OUTPUT_CHARS,
  BATCH_READ_PER_RESULT_MAX_CHARS,
  BATCH_READ_SCRIPT_MAX_CHARS,
  BATCH_READ_SCRIPT_STEP_TIMEOUT_MS,
  BATCH_READ_TOOLS_NAME,
  BATCH_READ_TOOLS_SCHEMA,
  isBatchReadToolAllowed,
  runProgrammaticToolBatch,
  type BatchReadEnvelope,
} from './programmatic-tool-batch';
import { PARALLEL_READ_CONCURRENCY, PARALLEL_SAFE_LOCAL_READS, RunReadCache } from './run-read-cache';

const parse = (raw: string): BatchReadEnvelope => JSON.parse(raw) as BatchReadEnvelope;

describe('programmatic-tool-batch — constants, schema & allowlist', () => {
  it('matches required hard bounds and schema shape', () => {
    expect(BATCH_READ_TOOLS_NAME).toBe('batch_read_tools');
    expect(BATCH_READ_TOOLS_SCHEMA.function.name).toBe('batch_read_tools');
    expect(BATCH_READ_MAX_CALLS).toBe(12);
    expect(BATCH_READ_CONCURRENCY).toBe(6);
    expect(BATCH_READ_CONCURRENCY).toBe(PARALLEL_READ_CONCURRENCY);
    expect(BATCH_READ_MAX_OUTPUT_CHARS).toBe(32_000);
    expect(BATCH_READ_SCRIPT_STEP_TIMEOUT_MS).toBe(3_000);
  });

  it('permits PARALLEL_SAFE_LOCAL_READS and rejects all mutating/write/send/delete/shell/recursive tools', () => {
    for (const readTool of [
      'read_file', 'list_dir', 'glob', 'grep', 'ast_search',
      'search_memory', 'list_memory', 'recall_past_chats',
      'gmail_search', 'gmail_get_message', 'calendar_list_events', 'drive_search',
      'slack_search', 'github_list_prs', 'list_chats', 'get_chat_messages', 'todo_list',
    ]) {
      expect(isBatchReadToolAllowed(readTool)).toBe(true);
    }

    // Sanity: every member of PARALLEL_SAFE_LOCAL_READS is permitted, never batch_read_tools itself.
    expect(PARALLEL_SAFE_LOCAL_READS.has('batch_read_tools')).toBe(false);
    expect(isBatchReadToolAllowed('batch_read_tools')).toBe(false);
    expect(isBatchReadToolAllowed('run_script')).toBe(false);

    const forbidden = [
      'gmail_send_email',
      'gmail_trash_message',
      'gmail_delete_message',
      'gmail_get_attachment',
      'calendar_create_event',
      'calendar_delete_event',
      'local_write_file',
      'write_file',
      'edit_file',
      'apply_patch',
      'run_command',
      'git_commit',
      'git_push',
      'merge_pull_request',
      'send_chat_message',
      'start_coding_session',
      'delete_chat',
      'delete_project',
      'browser_task',
      'computer_task',
      'slack_post_message',
      'asana_create_task',
      'imessage_send',
      'discord_send_message',
      'x_post',
      'send_email_as_digby',
      'batch_read_tools',
      'run_script',
      '',
      'nonexistent_tool',
    ];
    for (const tool of forbidden) {
      expect(isBatchReadToolAllowed(tool)).toBe(false);
    }
  });

  it('does not invalidate RunReadCache when dispatched', () => {
    const cache = new RunReadCache(() => 10_000);
    cache.record('todo_list', '{}', 'rows', 1, null);
    cache.noteDispatch('batch_read_tools');
    expect(cache.invalidations).toBe(0);
  });
});

describe('programmatic-tool-batch — parallel execution & bounded concurrency (6)', () => {
  it('runs 12 structured calls in parallel capped at concurrency 6 (faster than serial)', async () => {
    let active = 0;
    let peak = 0;
    const delayMs = 30;
    const dispatch = jest.fn(async (tool: string, args: Record<string, unknown>) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, delayMs));
      active -= 1;
      return `${tool}:${String(args.path ?? '')}`;
    });

    const calls = Array.from({ length: 12 }, (_, i) => ({
      id: `f${i + 1}`,
      tool: 'read_file',
      args: { path: `src/file_${i + 1}.ts` },
    }));

    const t0 = Date.now();
    const out = parse(await runProgrammaticToolBatch({ calls }, { dispatch }));
    const elapsed = Date.now() - t0;

    expect(out.ok).toBe(true);
    expect(out.mode).toBe('calls');
    expect(out.totalCalls).toBe(12);
    expect(out.succeeded).toBe(12);
    expect(out.failed).toBe(0);
    expect(dispatch).toHaveBeenCalledTimes(12);
    expect(peak).toBe(6);
    // Serial would take >= 12 * 30 = 360ms; 2 parallel waves of 6 finish well under 250ms.
    expect(elapsed).toBeLessThan(260);
    expect(out.results.map((r) => r.id)).toEqual(calls.map((c) => c.id));
    expect(out.results[0]).toEqual({ id: 'f1', tool: 'read_file', ok: true, result: 'read_file:src/file_1.ts' });
  });

  it('runs script-mode Promise.all calls in parallel capped at concurrency 6 and supports multi-step chaining', async () => {
    let active = 0;
    let peak = 0;
    const dispatch = jest.fn(async (tool: string, args: Record<string, unknown>) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 20));
      active -= 1;
      return `${tool}:${JSON.stringify(args)}`;
    });

    const script = `
      const firstWave = await Promise.all([
        callTool("read_file", { path: "a.ts" }),
        callTool("read_file", { path: "b.ts" }),
        callTool("read_file", { path: "c.ts" }),
        callTool("read_file", { path: "d.ts" }),
        callTool("read_file", { path: "e.ts" }),
        callTool("read_file", { path: "f.ts" }),
        callTool("read_file", { path: "g.ts" }),
        callTool("read_file", { path: "h.ts" }),
      ]);
      const followUp = await callTool("grep", { pattern: firstWave[0].result });
      return { count: firstWave.length, allOk: firstWave.every((x) => x.ok), followUp: followUp.result };
    `;

    const out = parse(await runProgrammaticToolBatch({ script }, { dispatch }));
    expect(out.ok).toBe(true);
    expect(out.mode).toBe('script');
    expect(out.totalCalls).toBe(9);
    expect(out.succeeded).toBe(9);
    expect(out.failed).toBe(0);
    expect(peak).toBe(6);
    expect(out.scriptResult).toEqual({
      count: 8,
      allOk: true,
      followUp: 'grep:{"pattern":"read_file:{\\"path\\":\\"a.ts\\"}"}',
    });
  });
});

describe('programmatic-tool-batch — hard fail-closed allowlist enforcement', () => {
  const mutatingTools = [
    'gmail_send_email',
    'calendar_delete_event',
    'local_write_file',
    'write_file',
    'run_command',
    'delete_chat',
    'batch_read_tools',
    'run_script',
  ];

  it('rejects every mutating/write/send/delete/shell/recursive tool in calls[] mode without invoking dispatch', async () => {
    const dispatch = jest.fn(async () => 'SHOULD_NOT_RUN');
    const calls = mutatingTools.map((tool, i) => ({ id: `bad_${i}`, tool, args: { x: 1 } }));
    const out = parse(await runProgrammaticToolBatch({ calls }, { dispatch }));

    expect(dispatch).not.toHaveBeenCalled();
    expect(out.ok).toBe(false);
    expect(out.succeeded).toBe(0);
    expect(out.failed).toBe(mutatingTools.length);
    for (const r of out.results) {
      expect(r.ok).toBe(false);
      expect(r.error).toMatch(/not allowed|forbidden/i);
    }
  });

  it('rejects every mutating/write/send/delete/shell/recursive tool in script mode without invoking dispatch', async () => {
    const dispatch = jest.fn(async () => 'SHOULD_NOT_RUN');
    const script = `
      const names = ${JSON.stringify(mutatingTools)};
      const outcomes = await Promise.all(names.map((t) => callTool(t, { x: 1 })));
      return outcomes;
    `;
    const out = parse(await runProgrammaticToolBatch({ script }, { dispatch }));

    expect(dispatch).not.toHaveBeenCalled();
    expect(out.ok).toBe(true);
    expect(out.succeeded).toBe(0);
    expect(out.failed).toBe(mutatingTools.length);
    const returned = out.scriptResult as Array<{ ok: boolean; error?: string }>;
    expect(returned).toHaveLength(mutatingTools.length);
    for (const item of returned) {
      expect(item.ok).toBe(false);
      expect(item.error).toMatch(/not allowed|forbidden/i);
    }
  });
});

describe('programmatic-tool-batch — locked-down node:vm sandbox security', () => {
  const dispatch = jest.fn(async (tool: string, args: Record<string, unknown>) => `${tool}:${JSON.stringify(args)}`);

  beforeEach(() => dispatch.mockClear());

  const escapeVectors: Array<[string, string]> = [
    ['this.constructor.constructor("return process")()', 'return this.constructor.constructor("return process")();'],
    ['({}).constructor.constructor("return process")()', 'return ({}).constructor.constructor("return process")();'],
    ['callTool.constructor("return process")()', 'return callTool.constructor("return process")();'],
    ['Promise.all.constructor("return process")()', 'return Promise.all.constructor("return process")();'],
    ['arrow.constructor("return process")()', 'return (() => {}).constructor("return process")();'],
    ['async.constructor("return process")()', 'return (async () => {}).constructor("return process")();'],
    [
      'tool result prototype chain escape',
      'const r = await callTool("read_file", { path: "a" }); return r.constructor.constructor("return process")();',
    ],
    ['Function("return process")()', 'return Function("return process")();'],
    ['eval("process")', 'return eval("process");'],
    ['require("fs")', 'return require("fs");'],
    ['process.env', 'return process.env;'],
    ['fetch(...)', 'return fetch("https://example.com");'],
    ['dynamic import("node:fs")', 'return await import("node:fs");'],
    ['sloppy-mode breakout attempt', 'return (function() { return this.constructor.constructor("return process")(); })();'],
  ];

  it.each(escapeVectors)('blocks VM escape vector: %s', async (_label, script) => {
    const out = parse(await runProgrammaticToolBatch({ script }, { dispatch, stepTimeoutMs: 500 }));
    expect(out.ok).toBe(false);
    expect(out.error).toBeTruthy();
    expect(JSON.stringify(out)).not.toContain(process.execPath);
  });

  it('neutralizes globalThis to undefined (never leaks host globals)', async () => {
    const out = parse(await runProgrammaticToolBatch({ script: 'return { gt: typeof globalThis, p: typeof process, r: typeof require, f: typeof fetch };' }, { dispatch }));
    expect(out.ok).toBe(true);
    expect(out.scriptResult).toEqual({ gt: 'undefined', p: 'undefined', r: 'undefined', f: 'undefined' });
  });

  it('terminates synchronous infinite loops via eval step timeout', async () => {
    const t0 = Date.now();
    const out = parse(
      await runProgrammaticToolBatch({ script: 'while (true) {}' }, { dispatch, stepTimeoutMs: 120 }),
    );
    const elapsed = Date.now() - t0;
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(/timed out/i);
    expect(elapsed).toBeLessThan(1_500);
  });

  it('terminates post-await infinite loops via microtaskMode afterEvaluate step timeout', async () => {
    const t0 = Date.now();
    const out = parse(
      await runProgrammaticToolBatch(
        { script: 'await callTool("read_file", { path: "x" }); while (true) {}' },
        { dispatch, stepTimeoutMs: 120 },
      ),
    );
    const elapsed = Date.now() - t0;
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(/timed out/i);
    expect(elapsed).toBeLessThan(1_500);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });
});

describe('programmatic-tool-batch — partial failure isolation, 12-call cap & output size caps', () => {
  it('isolates failed and disallowed calls so sibling reads still succeed', async () => {
    const dispatch = jest.fn(async (tool: string, args: Record<string, unknown>) => {
      if (args.path === 'boom.ts') throw new Error('ENOENT: boom.ts');
      return `content:${String(args.path ?? args.query ?? '')}`;
    });

    const out = parse(
      await runProgrammaticToolBatch(
        {
          calls: [
            { id: 'ok1', tool: 'read_file', args: { path: 'a.ts' } },
            { id: 'err1', tool: 'read_file', args: { path: 'boom.ts' } },
            { id: 'blocked1', tool: 'gmail_send_email', args: { to: 'x@example.com' } },
            { id: 'ok2', tool: 'gmail_search', args: { query: 'invoice' } },
          ],
        },
        { dispatch },
      ),
    );

    expect(out.ok).toBe(true);
    expect(out.totalCalls).toBe(4);
    expect(out.succeeded).toBe(2);
    expect(out.failed).toBe(2);
    expect(dispatch).toHaveBeenCalledTimes(3); // gmail_send_email never dispatched
    expect(out.results).toEqual([
      { id: 'ok1', tool: 'read_file', ok: true, result: 'content:a.ts' },
      { id: 'err1', tool: 'read_file', ok: false, error: 'ENOENT: boom.ts' },
      { id: 'blocked1', tool: 'gmail_send_email', ok: false, error: expect.stringMatching(/not allowed/i) },
      { id: 'ok2', tool: 'gmail_search', ok: true, result: 'content:invoice' },
    ]);
  });

  it('enforces the 12-call cap in calls[] mode', async () => {
    const dispatch = jest.fn(async (_t: string, args: Record<string, unknown>) => `ok:${String(args.path)}`);
    const calls = Array.from({ length: 15 }, (_, i) => ({
      id: `c${i + 1}`,
      tool: 'read_file',
      args: { path: `f${i + 1}.ts` },
    }));
    const out = parse(await runProgrammaticToolBatch({ calls }, { dispatch }));

    expect(dispatch).toHaveBeenCalledTimes(12);
    expect(out.totalCalls).toBe(12);
    expect(out.succeeded).toBe(12);
    expect(out.skippedCalls).toBe(3);
    expect(out.truncated).toBe(true);
    expect(out.note).toMatch(/12/);
  });

  it('enforces the 12-call cap in script mode without dispatching calls 13..15', async () => {
    const dispatch = jest.fn(async (_t: string, args: Record<string, unknown>) => `ok:${String(args.path)}`);
    const script = `
      const all = await Promise.all(
        Array.from({ length: 15 }, (_, i) => callTool("read_file", { path: "f" + (i + 1) }))
      );
      return {
        okCount: all.filter((r) => r.ok).length,
        failCount: all.filter((r) => !r.ok).length,
        thirteenthError: all[12].error,
      };
    `;
    const out = parse(await runProgrammaticToolBatch({ script }, { dispatch }));

    expect(dispatch).toHaveBeenCalledTimes(12);
    expect(out.ok).toBe(true);
    expect(out.totalCalls).toBe(12);
    expect(out.skippedCalls).toBe(3);
    expect(out.scriptResult).toEqual({
      okCount: 12,
      failCount: 3,
      thirteenthError: expect.stringMatching(/max 12/i),
    });
  });

  it('caps per-result output and enforces strict 32,000-char total JSON output cap', async () => {
    const giant = 'A'.repeat(20_000);
    const dispatch = jest.fn(async () => giant);
    const calls = Array.from({ length: 12 }, (_, i) => ({
      id: `big_${i + 1}`,
      tool: 'read_file',
      args: { path: `big_${i + 1}.txt` },
    }));

    const raw = await runProgrammaticToolBatch({ calls }, { dispatch });
    expect(raw.length).toBeLessThanOrEqual(BATCH_READ_MAX_OUTPUT_CHARS);

    const out = parse(raw);
    expect(out.ok).toBe(true);
    expect(out.truncated).toBe(true);
    expect(out.results).toHaveLength(12);
    for (const r of out.results) {
      expect(r.ok).toBe(true);
      expect((r.result ?? '').length).toBeLessThanOrEqual(BATCH_READ_PER_RESULT_MAX_CHARS);
      expect(r.truncated).toBe(true);
    }
  });

  it('validates invalid arguments cleanly', async () => {
    const dispatch = jest.fn(async () => 'ok');
    expect(parse(await runProgrammaticToolBatch({}, { dispatch }))).toMatchObject({ ok: false, error: expect.stringMatching(/Provide either/) });
    expect(parse(await runProgrammaticToolBatch({ calls: [{ tool: 'read_file' }], script: 'return 1;' }, { dispatch }))).toMatchObject({ ok: false, error: expect.stringMatching(/not both/) });
    expect(parse(await runProgrammaticToolBatch({ calls: [] }, { dispatch }))).toMatchObject({ ok: false, error: expect.stringMatching(/at least one/) });
    expect(parse(await runProgrammaticToolBatch({ script: 'a'.repeat(BATCH_READ_SCRIPT_MAX_CHARS + 1) }, { dispatch }))).toMatchObject({ ok: false, error: expect.stringMatching(/maximum length/) });
    expect(parse(await runProgrammaticToolBatch({ script: 'const = ;' }, { dispatch }))).toMatchObject({ ok: false, error: expect.stringMatching(/syntax error/i) });
    expect(dispatch).not.toHaveBeenCalled();
  });
});

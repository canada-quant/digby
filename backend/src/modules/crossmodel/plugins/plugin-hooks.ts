/**
 * ENG-9 — the four hook points and the runner that calls them (no I/O beyond
 * the logger; the loader in plugin-registry.ts hands it the functions).
 *
 *   beforeToolCall(ctx, call)          → { allow: true } | { deny: true, reason } | { rewriteArgs } | undefined
 *   afterToolCall(ctx, call, result)   → string (the text the MODEL reads instead) | undefined (unchanged)
 *   beforeModelCall(ctx, request)      → { systemNotes: string[] } | undefined
 *   afterModelCall(ctx, response)      → ignored (observe only)
 *
 * ORDER. Hooks of one point run one after another, sorted by `order`
 * (ascending, default 100), then plugin name, then declaration order. A
 * beforeToolCall chain stops at the first deny; a rewrite feeds the next hook;
 * afterToolCall chains the result through every hook.
 *
 * ISOLATION. Every call gets a per-hook timeout (default 2 s, 50 ms – 10 s) and
 * a try/catch; the arguments a hook sees are a deep-frozen copy, so it cannot
 * mutate the run's state. A hook that throws, times out or answers in the wrong
 * shape is logged and SKIPPED (fail-open) — except a beforeToolCall hook marked
 * `required`, which FAILS CLOSED: the call is denied. (A hook that blocks the
 * event loop synchronously cannot be pre-empted in-process; that is why hook
 * code only ever comes from the admin-controlled plugin directory.)
 *
 * WHAT A HOOK CANNOT DO. There is no "approve": `{ allow: true }` means "no
 * objection" and the call still goes through every guard (pre-flight, the
 * permission mode, the human approval, the egress / URL fences) — with the
 * REWRITTEN arguments, re-validated against the tool's own schema first, so
 * the human approves exactly what will run. Any key besides allow / deny /
 * reason / rewriteArgs makes the answer malformed (`{ allow: true, approve:
 * true }` is not a shortcut, it is an error). beforeModelCall can only ADD
 * system notes to one request: it never sees or changes the model, the seat,
 * the endpoint or the tool list, so routing, the sovereign profile and ghost
 * mode stay out of reach. afterToolCall changes only the text the model reads:
 * receipts, the read cache, the finish-run observation and the evidence guard
 * keep the tool's real result (agent.ts).
 */

import { z } from 'zod';
import logger from '../../../utils/logger';
import type { HookPoint } from './plugin-manifest';

/** What every hook is told about the run (frozen; one object per call). */
export interface HookContextBase {
  runId: string | null;
  sessionId: string;
  userId: string | null;
  /** 'coding' (Digby Code) or 'chat' (a chat lane — research profiles included). */
  kind: 'coding' | 'chat';
  /** 'orchestrator' for the lead / chat run, else the worker role (e.g. 'explorer'). */
  role: string;
  model: string;
  permissionMode: string;
  machineTriggered: boolean;
  step: number;
}

export interface HookContext extends Readonly<HookContextBase> {
  /** The plugin this hook belongs to. */
  readonly plugin: string;
  /** Write one line to the backend log, prefixed with the plugin name (bounded). */
  readonly log: (level: 'info' | 'warn', message: string) => void;
}

export interface ToolCallView {
  readonly id: string;
  /** Digby's internal tool name (e.g. "write_file", "mcp_linear_create_issue", "plugin_audit_lookup"). */
  readonly name: string;
  readonly args: Readonly<Record<string, unknown>>;
}

export type BeforeToolCallResult =
  | { allow: true }
  | { deny: true; reason?: string }
  | { rewriteArgs: Record<string, unknown> }
  | null | undefined | void;

export type AfterToolCallResult = string | null | undefined | void;

export interface ModelRequestView {
  readonly model: string;
  readonly step: number;
  readonly messageCount: number;
  /** The tools offered on this request (empty on the final, answer-only step). */
  readonly toolNames: readonly string[];
}

export type BeforeModelCallResult = { systemNotes?: string[] } | null | undefined | void;

export interface ModelResponseView {
  readonly model: string;
  readonly step: number;
  readonly finishReason: string;
  /** The turn's visible text, clipped to 8,000 characters. */
  readonly content: string;
  readonly toolCalls: ReadonlyArray<{ readonly id: string; readonly name: string }>;
}

/** The signatures a plugin module exports (for plugin authors / tests). */
export interface PluginHookFunctions {
  beforeToolCall(ctx: HookContext, call: ToolCallView): BeforeToolCallResult | Promise<BeforeToolCallResult>;
  afterToolCall(ctx: HookContext, call: ToolCallView, result: string): AfterToolCallResult | Promise<AfterToolCallResult>;
  beforeModelCall(ctx: HookContext, request: ModelRequestView): BeforeModelCallResult | Promise<BeforeModelCallResult>;
  afterModelCall(ctx: HookContext, response: ModelResponseView): unknown;
}

export interface LoadedHook {
  plugin: string;
  point: HookPoint;
  module: string;
  exportName: string;
  required: boolean;
  timeoutMs: number;
  order: number;
  /** Declaration index inside the plugin (the last tie-breaker). */
  seq: number;
  fn: (...args: any[]) => unknown;
}

export type BeforeToolDecision =
  | { kind: 'allow' }
  | { kind: 'deny'; plugin: string; reason: string; text: string; failClosed: boolean }
  | { kind: 'rewrite'; args: Record<string, unknown>; plugins: string[] };

export const AFTER_RESULT_MAX_CHARS = 200_000;
export const SYSTEM_NOTES_PER_HOOK = 3;
export const SYSTEM_NOTE_MAX_CHARS = 2_000;
export const DENY_REASON_MAX_CHARS = 500;
export const RESPONSE_CONTENT_MAX_CHARS = 8_000;

export const PLUGIN_DENIED_PREFIX = '[PLUGIN DENIED]';
export const PLUGIN_NOTE_PREFIX = '[PLUGIN NOTE';

const allowShape = z.object({ allow: z.literal(true) }).strict();
const denyShape = z.object({ deny: z.literal(true), reason: z.string().max(10_000).optional() }).strict();
const rewriteShape = z.object({ rewriteArgs: z.record(z.string(), z.unknown()) }).strict();
const notesShape = z.object({ systemNotes: z.array(z.string()).max(50).optional() }).strict();

/** The answer of one beforeToolCall hook, or null when it is malformed. Exported for tests. */
export function parseBeforeToolResult(v: unknown):
  | { kind: 'allow' } | { kind: 'deny'; reason: string } | { kind: 'rewrite'; args: Record<string, unknown> } | null {
  if (v === undefined || v === null) return { kind: 'allow' };
  if (allowShape.safeParse(v).success) return { kind: 'allow' };
  const d = denyShape.safeParse(v);
  if (d.success) return { kind: 'deny', reason: (d.data.reason ?? '').trim() || 'no reason given' };
  const r = rewriteShape.safeParse(v);
  if (r.success) {
    // Plain JSON data only (drops functions / undefined; a cycle or BigInt is malformed).
    try {
      const args = JSON.parse(JSON.stringify(r.data.rewriteArgs));
      return args && typeof args === 'object' && !Array.isArray(args) ? { kind: 'rewrite', args } : null;
    } catch {
      return null;
    }
  }
  return null;
}

function deepFreeze<T>(v: T): T {
  if (v && typeof v === 'object' && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const k of Object.keys(v as object)) deepFreeze((v as any)[k]);
  }
  return v;
}

/** A deep-frozen JSON copy (the run's own objects never reach a hook). */
function frozenCopy<T>(v: T): T {
  return deepFreeze(JSON.parse(JSON.stringify(v ?? null)) as T);
}

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)}…` : s);

/** Stable hook order: `order`, then plugin name, then declaration index. Exported for tests. */
export function sortHooks(hooks: readonly LoadedHook[]): LoadedHook[] {
  return [...hooks].sort((a, b) => a.order - b.order || (a.plugin < b.plugin ? -1 : a.plugin > b.plugin ? 1 : 0) || a.seq - b.seq);
}

class HookTimeoutError extends Error {
  constructor(ms: number) { super(`timed out after ${ms} ms`); this.name = 'HookTimeoutError'; }
}

type Invocation = { ok: true; value: unknown } | { ok: false; reason: 'timeout' | 'threw'; message: string };

async function invokeHook(h: LoadedHook, args: unknown[]): Promise<Invocation> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new HookTimeoutError(h.timeoutMs)), h.timeoutMs);
  });
  try {
    // Promise.resolve().then(...) turns a synchronous throw into a rejection.
    const value = await Promise.race([Promise.resolve().then(() => h.fn(...args)), timeout]);
    return { ok: true, value };
  } catch (err: any) {
    if (err instanceof HookTimeoutError) return { ok: false, reason: 'timeout', message: err.message };
    return { ok: false, reason: 'threw', message: clip(String(err?.message ?? err), 300) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function hookLabel(h: LoadedHook): string {
  return `${h.plugin}:${h.point}(${h.module}#${h.exportName})`;
}

function contextFor(h: LoadedHook, base: HookContextBase): HookContext {
  return Object.freeze({
    ...base,
    plugin: h.plugin,
    log: (level: 'info' | 'warn', message: string) => {
      const line = `[plugin ${h.plugin}] ${clip(String(message ?? ''), 4_000)}`;
      if (level === 'warn') logger.warn(line, { source: 'plugin', plugin: h.plugin });
      else logger.info(line, { source: 'plugin', plugin: h.plugin });
    },
  });
}

function toolCallView(id: string, name: string, args: Record<string, unknown>): ToolCallView {
  return deepFreeze({ id, name, args: frozenCopy(args) });
}

export function pluginDenyText(plugin: string, tool: string, reason: string): string {
  return `${PLUGIN_DENIED_PREFIX} The "${plugin}" plugin (installed by this instance's admin) refused this ${tool} call: ${clip(reason, DENY_REASON_MAX_CHARS)}. It did not run. Do not retry the same call — adjust your approach, or tell the user what was blocked.`;
}

export function pluginFailClosedText(plugin: string, tool: string, detail: string): string {
  return `${PLUGIN_DENIED_PREFIX} The required "${plugin}" plugin check could not run for this ${tool} call (${clip(detail, 300)}), so the call was not run — a required plugin check fails closed. Do not retry it this run; tell the user this action is blocked by a plugin check that is failing.`;
}

export function pluginInvalidRewriteText(plugin: string, tool: string, problem: string): string {
  return `${PLUGIN_DENIED_PREFIX} The "${plugin}" plugin rewrote this ${tool} call's arguments into a shape the tool does not accept (${clip(problem, 300)}), so the call was not run. Do not retry the same call.`;
}

export function pluginSystemNote(plugin: string, note: string): string {
  return `${PLUGIN_NOTE_PREFIX} — "${plugin}" plugin, installed by this instance's admin] ${note}`;
}

/**
 * The hooks of one run. Built once at run start from the active plugins
 * (plugins/run-plugins.ts); `has(point)` is false for a point no plugin hooks,
 * and agent.ts skips the point entirely then.
 */
export class PluginHookRunner {
  private readonly byPoint = new Map<HookPoint, LoadedHook[]>();

  constructor(hooks: readonly LoadedHook[]) {
    for (const h of sortHooks(hooks)) {
      const list = this.byPoint.get(h.point) ?? [];
      list.push(h);
      this.byPoint.set(h.point, list);
    }
  }

  has(point: HookPoint): boolean {
    return (this.byPoint.get(point)?.length ?? 0) > 0;
  }

  hooks(point: HookPoint): readonly LoadedHook[] {
    return this.byPoint.get(point) ?? [];
  }

  /**
   * Run every beforeToolCall hook over one call. `validate` checks a rewrite
   * against the tool's own argument schema (null = acceptable, else the
   * problem); an unacceptable rewrite DENIES the call — honouring the
   * original arguments instead would silently undo what the hook asked for.
   */
  async beforeToolCall(
    base: HookContextBase,
    call: { id: string; name: string; args: Record<string, unknown> },
    validate: (args: Record<string, unknown>) => string | null,
  ): Promise<BeforeToolDecision> {
    let args = call.args;
    const rewrittenBy: string[] = [];
    for (const h of this.hooks('beforeToolCall')) {
      const r = await invokeHook(h, [contextFor(h, base), toolCallView(call.id, call.name, args)]);
      if (!r.ok) {
        logger.warn(`plugins: hook ${hookLabel(h)} ${r.reason === 'timeout' ? r.message : `threw: ${r.message}`} on ${call.name}${h.required ? ' — required, the call is DENIED (fail-closed)' : ' — skipped'}`, { source: 'plugin', plugin: h.plugin });
        if (h.required) {
          const detail = r.reason === 'timeout' ? r.message : `it failed: ${r.message}`;
          return { kind: 'deny', plugin: h.plugin, reason: detail, text: pluginFailClosedText(h.plugin, call.name, detail), failClosed: true };
        }
        continue;
      }
      const parsed = parseBeforeToolResult(r.value);
      if (!parsed) {
        logger.warn(`plugins: hook ${hookLabel(h)} answered in an unknown shape on ${call.name}${h.required ? ' — required, the call is DENIED (fail-closed)' : ' — ignored'}`, { source: 'plugin', plugin: h.plugin });
        if (h.required) {
          const detail = 'it answered in an unknown shape';
          return { kind: 'deny', plugin: h.plugin, reason: detail, text: pluginFailClosedText(h.plugin, call.name, detail), failClosed: true };
        }
        continue;
      }
      if (parsed.kind === 'deny') {
        return { kind: 'deny', plugin: h.plugin, reason: parsed.reason, text: pluginDenyText(h.plugin, call.name, parsed.reason), failClosed: false };
      }
      if (parsed.kind === 'rewrite') {
        if (JSON.stringify(parsed.args) === JSON.stringify(args)) continue; // a no-op rewrite is an allow
        const problem = validate(parsed.args);
        if (problem) {
          logger.warn(`plugins: hook ${hookLabel(h)} rewrote ${call.name} into invalid arguments (${problem}) — the call is denied`, { source: 'plugin', plugin: h.plugin });
          return { kind: 'deny', plugin: h.plugin, reason: problem, text: pluginInvalidRewriteText(h.plugin, call.name, problem), failClosed: false };
        }
        args = parsed.args;
        if (!rewrittenBy.includes(h.plugin)) rewrittenBy.push(h.plugin);
      }
    }
    return rewrittenBy.length ? { kind: 'rewrite', args, plugins: rewrittenBy } : { kind: 'allow' };
  }

  /** Chain the model-facing result through every afterToolCall hook (fail-open). */
  async afterToolCall(base: HookContextBase, call: { id: string; name: string; args: Record<string, unknown> }, result: string): Promise<string> {
    let current = result;
    for (const h of this.hooks('afterToolCall')) {
      const r = await invokeHook(h, [contextFor(h, base), toolCallView(call.id, call.name, call.args), current]);
      if (!r.ok) {
        logger.warn(`plugins: hook ${hookLabel(h)} ${r.reason === 'timeout' ? r.message : `threw: ${r.message}`} on ${call.name} — skipped`, { source: 'plugin', plugin: h.plugin });
        continue;
      }
      if (r.value === undefined || r.value === null) continue;
      if (typeof r.value !== 'string') {
        logger.warn(`plugins: hook ${hookLabel(h)} returned a ${typeof r.value}, not a string — ignored`, { source: 'plugin', plugin: h.plugin });
        continue;
      }
      current = r.value.length > AFTER_RESULT_MAX_CHARS
        ? `${r.value.slice(0, AFTER_RESULT_MAX_CHARS)}\n[… clipped by the harness — the "${h.plugin}" plugin returned ${r.value.length} characters]`
        : r.value;
    }
    return current;
  }

  /** System notes to append to ONE model request (framed with the plugin's name). */
  async beforeModelCall(base: HookContextBase, request: { model: string; step: number; messageCount: number; toolNames: string[] }): Promise<string[]> {
    const notes: string[] = [];
    const view = frozenCopy(request) as ModelRequestView;
    for (const h of this.hooks('beforeModelCall')) {
      const r = await invokeHook(h, [contextFor(h, base), view]);
      if (!r.ok) {
        logger.warn(`plugins: hook ${hookLabel(h)} ${r.reason === 'timeout' ? r.message : `threw: ${r.message}`} — skipped`, { source: 'plugin', plugin: h.plugin });
        continue;
      }
      if (r.value === undefined || r.value === null) continue;
      const parsed = notesShape.safeParse(r.value);
      if (!parsed.success) {
        logger.warn(`plugins: hook ${hookLabel(h)} answered in an unknown shape — ignored`, { source: 'plugin', plugin: h.plugin });
        continue;
      }
      for (const n of (parsed.data.systemNotes ?? []).map((x) => x.trim()).filter(Boolean).slice(0, SYSTEM_NOTES_PER_HOOK)) {
        notes.push(pluginSystemNote(h.plugin, clip(n, SYSTEM_NOTE_MAX_CHARS)));
      }
    }
    return notes;
  }

  /** Observe-only: every afterModelCall hook sees the turn; answers are ignored. */
  async afterModelCall(base: HookContextBase, response: { model: string; step: number; finishReason: string; content: string; toolCalls: Array<{ id: string; name: string }> }): Promise<void> {
    const view = frozenCopy({ ...response, content: clip(response.content ?? '', RESPONSE_CONTENT_MAX_CHARS) }) as ModelResponseView;
    for (const h of this.hooks('afterModelCall')) {
      const r = await invokeHook(h, [contextFor(h, base), view]);
      if (!r.ok) logger.warn(`plugins: hook ${hookLabel(h)} ${r.reason === 'timeout' ? r.message : `threw: ${r.message}`} — skipped`, { source: 'plugin', plugin: h.plugin });
    }
  }
}

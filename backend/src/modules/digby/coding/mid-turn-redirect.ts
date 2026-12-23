/**
 * Mid-Turn Redirect Primitive (`MidTurnRedirectController`) + Safe Checkpoint
 * Scrubber + Foreground Command Yield Registry.
 *
 * Enables redirecting a live agent turn mid-stream WITHOUT hard-cancelling the
 * run:
 *   - Generation-fenced stream-only `AbortController`: `requestRedirect(text)`
 *     aborts ONLY the active LLM stream call (leaving the run, workspace, and
 *     completed tool outputs intact). A stale redirect targeting generation N
 *     cannot abort generation N+1.
 *   - `buildSafeRedirectCheckpoint(partialContent)`: scrubs unclosed `<think>` /
 *     leaked CoT, partial `<tool_call` fragments, trailing repetition loops, and
 *     unclosed code fences into a clean assistant prefix that preserves prompt
 *     KV cache when the loop re-enters with the user's redirect message.
 *   - Foreground command yield registry (`registerYieldableCommand` /
 *     `requestForegroundYield`): lets a long-running foreground shell command
 *     hand off cleanly to background process tracking instead of blocking a
 *     redirect until the command exits.
 */

import { ensureClosedCodeFences } from '../inbound/channel-stream';

// ── Foreground command yield registry ────────────────────────────────────────

export interface YieldedCommandOutcome {
  id: string;
  command: string;
  yielded: boolean;
  backgroundId?: string;
  partialOutput?: string;
  error?: string;
}

export interface YieldableForegroundCommand {
  id: string;
  command: string;
  /** Hand off the running foreground process to background tracking and return quickly. */
  onYield: () =>
    | Promise<{ backgroundId?: string; partialOutput?: string } | void>
    | { backgroundId?: string; partialOutput?: string }
    | void;
}

const yieldRegistry = new Map<string, Map<string, YieldableForegroundCommand>>();

/**
 * Register a foreground shell command that can yield to background tracking
 * when a mid-turn redirect arrives. Returns an idempotent unregister callback.
 */
export function registerYieldableCommand(
  sessionId: string,
  cmd: YieldableForegroundCommand,
): () => void {
  const sid = String(sessionId ?? '').trim();
  const cid = String(cmd?.id ?? '').trim();
  if (!sid || !cid) return () => {};
  let bucket = yieldRegistry.get(sid);
  if (!bucket) {
    bucket = new Map();
    yieldRegistry.set(sid, bucket);
  }
  bucket.set(cid, cmd);
  return () => unregisterYieldableCommand(sid, cid);
}

/** Remove a yieldable foreground command once it finishes or hands off. */
export function unregisterYieldableCommand(sessionId: string, commandId: string): boolean {
  const sid = String(sessionId ?? '').trim();
  const bucket = yieldRegistry.get(sid);
  if (!bucket) return false;
  const removed = bucket.delete(String(commandId ?? '').trim());
  if (bucket.size === 0) yieldRegistry.delete(sid);
  return removed;
}

export function hasYieldableCommand(sessionId: string): boolean {
  const bucket = yieldRegistry.get(String(sessionId ?? '').trim());
  return Boolean(bucket && bucket.size > 0);
}

export function listYieldableCommands(sessionId: string): Array<{ id: string; command: string }> {
  const bucket = yieldRegistry.get(String(sessionId ?? '').trim());
  if (!bucket) return [];
  return [...bucket.values()].map((c) => ({ id: c.id, command: c.command }));
}

/**
 * Ask every active yieldable foreground command on `sessionId` to hand off to
 * background tracking. Never throws; each command's yield outcome is reported.
 */
export async function requestForegroundYield(sessionId: string): Promise<YieldedCommandOutcome[]> {
  const sid = String(sessionId ?? '').trim();
  const bucket = yieldRegistry.get(sid);
  if (!bucket || bucket.size === 0) return [];
  const entries = [...bucket.values()];
  // Detach before invoking so duplicate concurrent yields don't double-trigger.
  yieldRegistry.delete(sid);

  const outcomes: YieldedCommandOutcome[] = [];
  for (const cmd of entries) {
    try {
      const res = await cmd.onYield();
      outcomes.push({
        id: cmd.id,
        command: cmd.command,
        yielded: true,
        ...(res && typeof res === 'object' && res.backgroundId ? { backgroundId: res.backgroundId } : {}),
        ...(res && typeof res === 'object' && res.partialOutput ? { partialOutput: res.partialOutput } : {}),
      });
    } catch (err: any) {
      outcomes.push({
        id: cmd.id,
        command: cmd.command,
        yielded: false,
        error: String(err?.message ?? err),
      });
    }
  }
  return outcomes;
}

// ── Safe redirect checkpoint scrubber ────────────────────────────────────────

const COMPLETE_THINK_BLOCK_RE = /<(think|thinking|thought|reasoning)>[\s\S]*?<\/\1>[ \t]*\r?\n?/gi;
const UNCLOSED_THINK_OPEN_RE = /<(?:think|thinking|thought|reasoning)\b[\s\S]*$/i;
const ORPHAN_THINK_CLOSE_RE = /<\/(?:think|thinking|thought|reasoning)>[ \t]*\r?\n?/gi;
const UNCLOSED_TOOL_FRAGMENT_RE = /<(?:tool_call|function_call|invoke|antml:invoke)\b[\s\S]*$/i;

function safeUtf16Slice(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 0) return '';
  let end = maxChars;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

/**
 * Collapse trailing repetition loops (same non-empty line or short phrase
 * repeating >= 3 consecutive times at the tail of an interrupted stream).
 */
function scrubTrailingRepetitionLoop(text: string): string {
  if (!text) return text;

  // 1. Line-level tail repetition: keep only the first occurrence of a tail line repeated >= 3x.
  const lines = text.split('\n');
  let end = lines.length;
  while (end >= 3) {
    const last = lines[end - 1].trim();
    if (!last) { end -= 1; continue; }
    let run = 1;
    while (end - 1 - run >= 0 && lines[end - 1 - run].trim() === last) run += 1;
    if (run >= 3) {
      lines.splice(end - run + 1, run - 1);
      end = lines.length;
    } else {
      break;
    }
  }
  let out = lines.join('\n');

  // 2. Inline phrase repetition loop (8..120 chars repeated >= 3 times consecutively at tail).
  const inlineLoopRe = /(.{8,120}?)(?:\s*\1){2,}\s*$/s;
  const m = inlineLoopRe.exec(out);
  if (m && m[1].trim().length >= 8) {
    out = out.slice(0, m.index) + m[1].trimEnd();
  }

  return out;
}

/**
 * Scrub partial assistant output from an interrupted LLM stream into a clean,
 * KV-cache-preserving assistant prefix:
 *   - removes complete `<think>...</think>` blocks and any unclosed `<think>` tail
 *   - strips partial `<tool_call` / `<function_call` XML scaffolding
 *   - collapses trailing repetition loops
 *   - closes any unclosed markdown code fences
 *   - removes NUL bytes and enforces a surrogate-safe character cap
 * Returns `""` when no usable visible assistant content remains.
 */
export function buildSafeRedirectCheckpoint(
  partialContent: string,
  opts: { maxChars?: number } = {},
): string {
  const maxChars = Math.max(64, opts.maxChars ?? 8_000);
  let text = String(partialContent ?? '').replace(/\u0000/g, '');
  if (!text.trim()) return '';

  text = text.replace(COMPLETE_THINK_BLOCK_RE, '');
  text = text.replace(UNCLOSED_THINK_OPEN_RE, '');
  text = text.replace(ORPHAN_THINK_CLOSE_RE, '');
  text = text.replace(UNCLOSED_TOOL_FRAGMENT_RE, '');
  text = scrubTrailingRepetitionLoop(text);
  text = text.trim();
  if (!text) return '';

  if (text.length > maxChars) {
    text = `${safeUtf16Slice(text, maxChars - 1).trimEnd()}…`;
  }
  text = ensureClosedCodeFences(text).trim();
  return text;
}

// ── MidTurnRedirectController ────────────────────────────────────────────────

export interface RedirectRequestResult {
  accepted: boolean;
  mode: 'stream_aborted' | 'foreground_yielded' | 'queued' | 'rejected';
  generation: number;
  reason?: string;
}

/**
 * Generation-fenced controller for mid-turn redirects on a single active run.
 * Aborts ONLY the active LLM stream signal (never hard-cancelling the run).
 */
export class MidTurnRedirectController {
  readonly sessionId: string;
  private streamGeneration = 0;
  private activeStreamAbort: AbortController | null = null;
  private activeStreamGen: number | null = null;
  private redirectedGenerations = new Set<number>();
  private pendingRedirects: string[] = [];
  private closed = false;

  constructor(sessionId: string) {
    this.sessionId = String(sessionId ?? '').trim();
  }

  get generation(): number {
    return this.streamGeneration;
  }

  get streamActive(): boolean {
    return this.activeStreamAbort !== null && !this.activeStreamAbort.signal.aborted;
  }

  /**
   * Open a new generation-fenced LLM stream scope.
   * Returns `{ generation, signal }` — pass `signal` to the model HTTP stream.
   */
  beginStream(): { generation: number; signal: AbortSignal } {
    this.streamGeneration += 1;
    const gen = this.streamGeneration;
    const ac = new AbortController();
    this.activeStreamAbort = ac;
    this.activeStreamGen = gen;
    // If a redirect was already queued before the stream opened, don't abort a fresh
    // generation — let the caller drain before beginning, or fence by generation.
    return { generation: gen, signal: ac.signal };
  }

  /** Close a stream scope. Stale generations are ignored cleanly. */
  endStream(generation: number): void {
    if (this.activeStreamGen === generation) {
      this.activeStreamAbort = null;
      this.activeStreamGen = null;
    }
  }

  /**
   * Request a mid-turn redirect with new user guidance.
   * Aborts ONLY the active LLM stream (not the run) and triggers yield on any
   * registered foreground shell commands for this session.
   */
  requestRedirect(
    text: string,
    opts: { requireGeneration?: number } = {},
  ): RedirectRequestResult {
    if (this.closed) {
      return { accepted: false, mode: 'rejected', generation: this.streamGeneration, reason: 'controller_closed' };
    }
    const cleaned = String(text ?? '').replace(/\u0000/g, '').trim();
    if (!cleaned) {
      return { accepted: false, mode: 'rejected', generation: this.streamGeneration, reason: 'empty_text' };
    }
    if (opts.requireGeneration !== undefined && opts.requireGeneration !== this.streamGeneration) {
      return { accepted: false, mode: 'rejected', generation: this.streamGeneration, reason: 'stale_generation' };
    }

    this.pendingRedirects.push(cleaned);

    let mode: RedirectRequestResult['mode'] = 'queued';
    if (this.activeStreamAbort && !this.activeStreamAbort.signal.aborted && this.activeStreamGen !== null) {
      this.redirectedGenerations.add(this.activeStreamGen);
      this.activeStreamAbort.abort('mid_turn_redirect');
      mode = 'stream_aborted';
    } else if (hasYieldableCommand(this.sessionId)) {
      mode = 'foreground_yielded';
    }

    // Trigger foreground command yield asynchronously (never blocks redirect acceptance).
    if (hasYieldableCommand(this.sessionId)) {
      void requestForegroundYield(this.sessionId).catch(() => undefined);
    }

    return { accepted: true, mode, generation: this.streamGeneration };
  }

  /** True when the given stream generation (or current one) was aborted due to a redirect. */
  isStreamRedirected(generation?: number): boolean {
    const target = generation ?? this.streamGeneration;
    return this.redirectedGenerations.has(target);
  }

  hasPendingRedirect(): boolean {
    return this.pendingRedirects.length > 0;
  }

  /** Drain all queued redirect instructions joined cleanly into one correction block. */
  drainRedirect(): string | null {
    if (this.pendingRedirects.length === 0) return null;
    const parts = this.pendingRedirects.splice(0, this.pendingRedirects.length);
    return parts.join('\n\n[Additional user correction]\n');
  }

  /** Clear state on run exit or explicit hard stop. */
  clear(): void {
    this.closed = true;
    this.pendingRedirects.length = 0;
    this.activeStreamAbort = null;
    this.activeStreamGen = null;
  }
}

// ── Session-scoped MidTurnRedirectController registry ────────────────────────

const activeControllers = new Map<string, MidTurnRedirectController>();

export function registerMidTurnRedirectController(
  sessionId: string,
  controller: MidTurnRedirectController,
): () => void {
  const sid = String(sessionId ?? '').trim();
  if (!sid) return () => {};
  activeControllers.set(sid, controller);
  return () => {
    if (activeControllers.get(sid) === controller) {
      activeControllers.delete(sid);
    }
    controller.clear();
  };
}

export function getMidTurnRedirectController(sessionId: string): MidTurnRedirectController | undefined {
  return activeControllers.get(String(sessionId ?? '').trim());
}

/**
 * Convenience entry point: redirect a live session mid-turn if a controller is
 * registered, otherwise return `{ accepted: false }`.
 */
export function requestSessionMidTurnRedirect(
  sessionId: string,
  text: string,
  opts?: { requireGeneration?: number },
): RedirectRequestResult {
  const ctrl = getMidTurnRedirectController(sessionId);
  if (!ctrl) {
    return { accepted: false, mode: 'rejected', generation: 0, reason: 'no_active_controller' };
  }
  return ctrl.requestRedirect(text, opts);
}

/** Test-only cleanup helper. */
export function resetMidTurnRedirectRegistriesForTests(): void {
  for (const ctrl of activeControllers.values()) ctrl.clear();
  activeControllers.clear();
  yieldRegistry.clear();
}

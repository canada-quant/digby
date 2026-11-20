/**
 * The terminal renderer. TTY-aware: ANSI colors only when the output is a TTY,
 * NO_COLOR is unset (https://no-color.org), --no-color was not passed and TERM
 * is not "dumb" (FORCE_COLOR=1 forces them). `--json` switches to machine
 * output: one JSON object per run event on stdout (NDJSON), human notes on
 * stderr. Assistant text streams as it arrives; tool calls are compact lines.
 */

import type { RunEvent } from './sse';

export interface RenderOptions {
  out: NodeJS.WritableStream & { isTTY?: boolean };
  err: NodeJS.WritableStream & { isTTY?: boolean };
  env?: NodeJS.ProcessEnv;
  json?: boolean;
  noColor?: boolean;
  verbose?: boolean;
}

export function colorEnabled(stream: { isTTY?: boolean }, env: NodeJS.ProcessEnv = process.env, noColor = false): boolean {
  if (noColor) return false;
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return false;
  if (env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== '' && env.FORCE_COLOR !== '0') return true;
  if (!stream.isTTY) return false;
  return env.TERM !== 'dumb';
}

const CODES = {
  bold: [1, 22], dim: [2, 22], red: [31, 39], green: [32, 39], yellow: [33, 39], blue: [34, 39], magenta: [35, 39], cyan: [36, 39], gray: [90, 39],
} as const;
export type Style = keyof typeof CODES;

/** Short human summary of a tool call's arguments. */
export function summarizeArgs(name: string, args: any): string {
  if (!args || typeof args !== 'object') return '';
  const pick = args.command ?? args.path ?? args.pattern ?? args.query ?? args.url ?? args.message ?? args.task ?? args.title;
  let s: string;
  if (typeof pick === 'string') s = pick;
  else if (name === 'apply_patch' && Array.isArray(args.edits)) s = args.edits.map((e: any) => e?.path).filter(Boolean).join(', ');
  else {
    try { s = JSON.stringify(args); } catch { s = ''; }
  }
  s = s.replace(/\s+/g, ' ').trim();
  return s.length > 100 ? `${s.slice(0, 99)}…` : s;
}

const FAILURE_RE = /^(Tool \S+ failed|\[command FAILED|\[INFRA\]|\[command REFUSED|old_string (not found|appears)|COMMIT BLOCKED|git \w+ failed|Blocked in PLAN mode|AUTO-DENIED|The user DENIED|Not permitted)/;

/** A tool result's verdict + a one-line preview. */
export function summarizeResult(result: unknown): { failed: boolean; preview: string } {
  const text = typeof result === 'string' ? result : (() => { try { return JSON.stringify(result); } catch { return String(result); } })();
  const failed = FAILURE_RE.test(text.trimStart());
  const lines = text.split('\n').filter((l) => l.trim());
  const first = (lines[0] || '(no output)').trim();
  const preview = first.length > 110 ? `${first.slice(0, 109)}…` : first;
  return { failed, preview: lines.length > 1 ? `${preview}  (${lines.length} lines)` : preview };
}

export class Renderer {
  readonly color: boolean;
  readonly json: boolean;
  readonly verbose: boolean;
  private readonly out: RenderOptions['out'];
  private readonly err: RenderOptions['err'];
  private atLineStart = true;
  private streamedText = false;

  constructor(opts: RenderOptions) {
    this.out = opts.out;
    this.err = opts.err;
    this.json = opts.json === true;
    this.verbose = opts.verbose === true;
    this.color = !this.json && colorEnabled(opts.out, opts.env ?? process.env, opts.noColor === true);
  }

  paint(style: Style, text: string): string {
    if (!this.color) return text;
    const [a, b] = CODES[style];
    return `\u001b[${a}m${text}\u001b[${b}m`;
  }

  private write(s: string): void {
    if (!s) return;
    this.out.write(s);
    this.atLineStart = s.endsWith('\n');
  }

  private newline(): void {
    if (!this.atLineStart) this.write('\n');
  }

  /** A human line on stdout (stderr in --json mode, so stdout stays NDJSON). */
  line(text: string): void {
    if (this.json) { this.err.write(`${text}\n`); return; }
    this.newline();
    this.write(`${text}\n`);
  }

  info(text: string): void { this.line(this.paint('dim', text)); }
  success(text: string): void { this.line(this.paint('green', text)); }
  warn(text: string): void {
    if (this.json) { this.err.write(`warning: ${text}\n`); return; }
    this.newline();
    this.err.write(`${this.paint('yellow', 'warning:')} ${text}\n`);
  }
  error(text: string): void {
    if (this.json) { this.err.write(`error: ${text}\n`); return; }
    this.newline();
    this.err.write(`${this.paint('red', 'error:')} ${text}\n`);
  }

  /** Machine output for --json. */
  emitJson(obj: unknown): void {
    this.out.write(`${JSON.stringify(obj)}\n`);
  }

  /** Render one run event. */
  event(e: RunEvent): void {
    if (this.json) { this.emitJson({ type: e.type, data: e.data, ...(e.id ? { id: e.id } : {}), ...(e.ts ? { ts: e.ts } : {}) }); return; }
    const d = e.data ?? {};
    switch (e.type) {
      case 'text':
        if (typeof d.delta === 'string' && d.delta) { this.write(d.delta); this.streamedText = true; }
        return;
      case 'tool_call':
        this.newline();
        this.write(`${this.paint('cyan', '  > ')}${this.paint('bold', String(d.name ?? 'tool'))} ${this.paint('gray', summarizeArgs(String(d.name ?? ''), d.args))}\n`);
        return;
      case 'tool_result': {
        const r = summarizeResult(d.result);
        this.newline();
        this.write(`    ${r.failed ? this.paint('red', `x ${r.preview}`) : this.paint('gray', r.preview)}\n`);
        if (this.verbose && typeof d.result === 'string') {
          const more = d.result.split('\n').slice(1, 20).map((l: string) => `      ${l}`).join('\n');
          if (more.trim()) this.write(`${this.paint('gray', more)}\n`);
        }
        return;
      }
      case 'subagent_start':
        this.newline();
        this.write(`${this.paint('magenta', `  [${d.role ?? 'worker'}]`)} ${String(d.title ?? d.task ?? '').slice(0, 100)}\n`);
        return;
      case 'subagent_end':
        this.newline();
        this.write(`${this.paint('magenta', '  [worker done]')} ${this.paint('gray', String(d.title ?? '').slice(0, 100))}\n`);
        return;
      case 'subagent:tool_call':
        if (this.verbose) { this.newline(); this.write(this.paint('gray', `      > ${d.name} ${summarizeArgs(String(d.name ?? ''), d.args)}\n`)); }
        return;
      case 'progress':
        if (this.verbose && d.message) this.info(`  · ${String(d.message).slice(0, 200)}`);
        return;
      case 'workspace_op':
        if (this.verbose) this.info(`    · local ${d.method} ${summarizeArgs(String(d.method ?? ''), d.params)}`);
        return;
      case 'verify_result':
        this.line(d.passed ? this.paint('green', '  verify passed') : this.paint('red', `  verify failed${d.failedStage ? ` (${d.failedStage})` : ''}`));
        return;
      case 'stopped':
        this.line(this.paint('yellow', d?.reason === 'client_disconnected' ? 'Run stopped: the local client disconnected.' : 'Stopping…'));
        return;
      case 'error':
        this.error(String(d.message ?? 'the run failed'));
        return;
      case 'complete':
        this.newline();
        if (!this.streamedText && typeof d.finalText === 'string' && d.finalText.trim()) this.write(`${d.finalText.trim()}\n`);
        this.streamedText = false;
        return;
      default:
        return; // reasoning, context, plan updates, … stay quiet
    }
  }

  /** Reset per-turn state. */
  startTurn(): void {
    this.streamedText = false;
  }
}

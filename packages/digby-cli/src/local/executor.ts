/**
 * The LOCAL EXECUTOR: runs the server's workspace ops (exec, read, write, list,
 * glob, grep, git) inside the checkout root, as the user, and returns replies in
 * the device-agent shape { ok, result } | { ok: false, code, error }.
 *
 * Guarantees (each covered by test/executor.test.ts):
 *  - every path is confined to the realpath of the checkout root (confine.ts);
 *  - every command passes the user's allow / deny policy first (policy.ts);
 *  - every op is bounded: commands are killed (whole process group) at the
 *    op timeout, grep runs in a worker thread that is terminated on timeout
 *    (a pathological regex cannot wedge the CLI), git / glob have timeouts;
 *  - killAll() stops everything in flight (Ctrl-C, disconnect, exit);
 *  - git runs with an argv (no shell) and only an allowlisted set of
 *    subcommands; the mutating ones (add, commit) only in the exact shapes the
 *    server's tools send.
 */

import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { promises as fsp, constants as fsc, existsSync } from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { Confinement, ConfineError } from './confine';
import { checkCommand, type CommandPolicy } from './policy';
import { globToRegExp } from './glob';
import { loadLocalHooks, runLocalPreToolHooks, runLocalPostToolHooks, type LocalHooksConfig } from './hooks';
import { detectSandbox, wrapCommandInSandbox, type SandboxMode, type SandboxStatus } from './sandbox';

export interface OpRequest {
  protocol: number;
  opId: string;
  clientId: string;
  method: string;
  params: Record<string, any>;
  timeoutMs: number;
}

export interface OpReply {
  ok: boolean;
  result?: unknown;
  error?: string;
  code?: string;
}

export interface ExecutorOptions {
  root: string;
  policy: CommandPolicy;
  /** The user's per-op cap (--op-timeout). */
  opTimeoutMs: number;
  shell?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  maxOutputBytes?: number;
  maxReadBytes?: number;
  /** Override path to user-global hooks.json (pass `null` in tests to ignore `~/.config/digby/hooks.json`). */
  globalHooksPath?: string | null;
  /** Explicitly opt into running repo-supplied `<root>/.digby/hooks.json` (default `false` — fail-closed). */
  trustProjectHooks?: boolean;
  /** Disable all local shell hooks (enforced in read-only `plan` mode). */
  hooksDisabled?: boolean;
  /** Kernel OS sandbox mode (`auto` | `on` | `off`, default `off` for direct callers; CLI passes `auto`). */
  sandbox?: SandboxMode;
}

const DEFAULT_MAX_OUTPUT = 1024 * 1024;
const DEFAULT_MAX_READ = 2 * 1024 * 1024;
const GREP_MAX_FILE_BYTES = 1024 * 1024;
const FILE_OP_TIMEOUT_MS = 30_000;
const GIT_READ_SUBCOMMANDS = new Set(['status', 'diff', 'log', 'show', 'ls-files', 'rev-parse']);
const GIT_FORBIDDEN_ARG = /^--(output|exec|upload-pack|receive-pack|ext-diff|textconv|git-dir|work-tree)\b/;

export function sha256(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

function isBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

function errReply(err: any): OpReply {
  if (err instanceof ConfineError) return { ok: false, code: err.code, error: err.message };
  const code = err?.code;
  if (code === 'ENOENT') return { ok: false, code: 'not_found', error: 'no such file or directory' };
  if (code === 'EISDIR') return { ok: false, code: 'is_directory', error: 'is a directory' };
  if (code === 'ENOTDIR') return { ok: false, code: 'not_found', error: 'not a directory' };
  if (code === 'ELOOP') return { ok: false, code: 'symlink_escape', error: 'refusing to write through a symlink' };
  if (code === 'EACCES' || code === 'EPERM') return { ok: false, code: 'permission_denied', error: 'permission denied' };
  return { ok: false, code: 'internal', error: String(err?.message ?? err) };
}

/** Bounded capture: the first HEAD bytes and the last (max − HEAD) bytes. */
class Capture {
  private head: Buffer[] = [];
  private headLen = 0;
  private tail: Buffer[] = [];
  private tailLen = 0;
  private dropped = 0;
  constructor(private readonly max: number, private readonly headMax = Math.min(64 * 1024, Math.floor(max / 4))) {}
  push(chunk: Buffer): void {
    if (this.headLen < this.headMax) {
      const take = chunk.subarray(0, this.headMax - this.headLen);
      this.head.push(take);
      this.headLen += take.length;
      chunk = chunk.subarray(take.length);
    }
    if (!chunk.length) return;
    this.tail.push(chunk);
    this.tailLen += chunk.length;
    const tailMax = this.max - this.headMax;
    while (this.tailLen > tailMax && this.tail.length) {
      const over = this.tailLen - tailMax;
      const first = this.tail[0];
      if (first.length <= over) { this.tail.shift(); this.tailLen -= first.length; this.dropped += first.length; }
      else { this.tail[0] = first.subarray(over); this.tailLen -= over; this.dropped += over; }
    }
  }
  get truncated(): boolean { return this.dropped > 0; }
  text(): string {
    const h = Buffer.concat(this.head).toString('utf8');
    const t = Buffer.concat(this.tail).toString('utf8');
    return this.dropped ? `${h}\n…[${this.dropped} bytes of output truncated]…\n${t}` : h + t;
  }
}

/** The grep worker: reads candidate files and matches lines. Runs as eval'd code (no file to resolve). */
const GREP_WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
const fs = require('node:fs');
const { files, pattern, flags, limit, maxLineChars, maxFileBytes } = workerData;
const re = new RegExp(pattern, flags);
const matches = [];
let truncated = false;
outer: for (const f of files) {
  let st;
  try { st = fs.lstatSync(f.abs); } catch { continue; }
  if (!st.isFile() || st.size > maxFileBytes) continue;
  let buf;
  try { buf = fs.readFileSync(f.abs); } catch { continue; }
  const n = Math.min(buf.length, 8000);
  let bin = false;
  for (let i = 0; i < n; i++) if (buf[i] === 0) { bin = true; break; }
  if (bin) continue;
  const lines = buf.toString('utf8').split(/\\r?\\n/);
  for (let i = 0; i < lines.length; i++) {
    re.lastIndex = 0;
    if (re.test(lines[i])) {
      if (matches.length >= limit) { truncated = true; break outer; }
      const line = lines[i].length > maxLineChars ? lines[i].slice(0, maxLineChars) : lines[i];
      matches.push(f.rel + ':' + (i + 1) + ':' + line);
    }
  }
}
parentPort.postMessage({ matches, truncated });
`;

export class LocalExecutor {
  private readonly children = new Set<ChildProcess>();
  private readonly workers = new Set<Worker>();
  private gitRepo: boolean | null = null;
  private readonly platform: NodeJS.Platform;
  private readonly maxOutput: number;
  private readonly maxRead: number;
  private readonly hooks: LocalHooksConfig;
  private hooksDisabled: boolean;
  readonly sandboxStatus: SandboxStatus;

  private constructor(readonly confine: Confinement, private readonly opts: ExecutorOptions) {
    this.platform = opts.platform ?? process.platform;
    this.maxOutput = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT;
    this.maxRead = opts.maxReadBytes ?? DEFAULT_MAX_READ;
    this.hooks = loadLocalHooks(confine.root, {
      globalHooksPath: opts.globalHooksPath,
      trustProjectHooks: opts.trustProjectHooks === true,
    });
    this.hooksDisabled = opts.hooksDisabled === true;
    this.sandboxStatus = detectSandbox({ mode: opts.sandbox ?? 'off', platform: this.platform });
  }

  /** Toggle local shell hooks dynamically (e.g. when ACP switches into/out of read-only `plan` mode). */
  setHooksDisabled(disabled: boolean): void {
    this.hooksDisabled = disabled;
  }

  static async create(opts: ExecutorOptions): Promise<LocalExecutor> {
    return new LocalExecutor(await Confinement.create(opts.root), opts);
  }

  get root(): string { return this.confine.root; }
  get inFlight(): number { return this.children.size + this.workers.size; }

  /** The shell commands run in (display + the server's doctrine). */
  get shellLabel(): string {
    if (this.platform === 'win32') return 'cmd.exe';
    return this.opts.shell ?? (existsSync('/bin/bash') ? 'bash' : 'sh');
  }

  /** Handle one op. Never throws. */
  async handle(op: OpRequest): Promise<OpReply> {
    if (!op || op.protocol !== 1) return { ok: false, code: 'bad_request', error: `unsupported protocol ${op?.protocol}` };
    let params = op.params && typeof op.params === 'object' ? op.params : {};
    const timeoutMs = Math.max(1_000, Math.min(Number(op.timeoutMs) || this.opts.opTimeoutMs, this.opts.opTimeoutMs));
    try {
      if (!this.hooksDisabled && this.hooks.PreToolUse.length > 0) {
        const pre = await runLocalPreToolHooks(this.hooks, {
          root: this.confine.root,
          method: op.method,
          params,
          shell: this.opts.shell,
          env: this.opts.env,
          platform: this.platform,
          sandboxStatus: this.sandboxStatus,
        });
        if (!pre.allow) return { ok: false, code: 'hook_denied', error: `Local PreToolUse hook blocked ${op.method}: ${pre.reason}` };
        params = pre.params;
      }
      let reply: OpReply;
      switch (op.method) {
        case 'exec': reply = await this.exec(params, timeoutMs); break;
        case 'read': reply = await this.withTimeout(this.read(params), Math.min(timeoutMs, FILE_OP_TIMEOUT_MS)); break;
        case 'write': reply = await this.withTimeout(this.write(params), Math.min(timeoutMs, FILE_OP_TIMEOUT_MS)); break;
        case 'list': reply = await this.withTimeout(this.list(params), Math.min(timeoutMs, FILE_OP_TIMEOUT_MS)); break;
        case 'glob': reply = await this.glob(params, Math.min(timeoutMs, 60_000)); break;
        case 'grep': reply = await this.grep(params, Math.min(timeoutMs, 60_000)); break;
        case 'git': reply = await this.git(params, timeoutMs); break;
        default: return { ok: false, code: 'bad_request', error: `unknown op ${String(op.method)}` };
      }
      if (!this.hooksDisabled && this.hooks.PostToolUse.length > 0) {
        await runLocalPostToolHooks(this.hooks, {
          root: this.confine.root,
          method: op.method,
          params,
          ok: reply.ok,
          resultSummary: reply.ok ? JSON.stringify(reply.result ?? '').slice(0, 2_000) : String(reply.error ?? ''),
          shell: this.opts.shell,
          env: this.opts.env,
          platform: this.platform,
          sandboxStatus: this.sandboxStatus,
        }).catch(() => undefined);
      }
      return reply;
    } catch (err) {
      return errReply(err);
    }
  }

  /** Stop every command and worker in flight. */
  killAll(): void {
    for (const c of this.children) this.killTree(c);
    for (const w of this.workers) void w.terminate();
    this.workers.clear();
  }

  private async withTimeout(p: Promise<OpReply>, ms: number): Promise<OpReply> {
    let t: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<OpReply>((resolve) => { t = setTimeout(() => resolve({ ok: false, code: 'timeout', error: `timed out after ${Math.round(ms / 1000)}s` }), ms); });
    try {
      return await Promise.race([p, timeout]);
    } finally {
      if (t) clearTimeout(t);
    }
  }

  private shellArgv(command: string): { file: string; args: string[]; verbatim: boolean } {
    if (this.platform === 'win32') return { file: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', `"${command}"`], verbatim: true };
    const file = this.opts.shell ?? (existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh');
    return { file, args: ['-c', command], verbatim: false };
  }

  private killTree(child: ChildProcess): void {
    if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
    if (this.platform === 'win32') {
      try { spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch { child.kill(); }
      return;
    }
    const pid = child.pid;
    try { process.kill(-pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch { /* gone */ } }
    const hard = setTimeout(() => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      try { process.kill(-pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* gone */ } }
    }, 2_000);
    hard.unref?.();
  }

  private async exec(params: Record<string, any>, timeoutMs: number): Promise<OpReply> {
    const command = typeof params.command === 'string' ? params.command : '';
    if (!command.trim()) return { ok: false, code: 'bad_request', error: 'empty command' };
    const verdict = checkCommand(command, this.opts.policy);
    if (!verdict.ok) return { ok: false, code: 'policy_denied', error: `Your local policy blocked this command: ${verdict.reason}.` };
    const cwd = await this.confine.resolve(params.cwd ?? '.', 'cwd');
    const st = await fsp.stat(cwd);
    if (!st.isDirectory()) return { ok: false, code: 'bad_request', error: 'cwd is not a directory' };
    const { file: shellFile, args: shellArgs, verbatim: shellVerbatim } = this.shellArgv(command);
    let spawned;
    try {
      spawned = wrapCommandInSandbox({
        status: this.sandboxStatus,
        root: this.confine.root,
        cwd,
        shellFile,
        shellArgs,
        verbatim: shellVerbatim,
      });
    } catch (err: any) {
      return { ok: false, code: 'sandbox_unavailable', error: String(err?.message ?? err) };
    }
    const { file, args, verbatim } = spawned;
    const started = Date.now();
    return await new Promise<OpReply>((resolve) => {
      let child: ChildProcess;
      try {
        child = spawn(file, args, {
          cwd,
          env: { ...(this.opts.env ?? process.env), DIGBY_CLIENT: '1', GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', PAGER: 'cat' },
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: this.platform !== 'win32',
          windowsHide: true,
          windowsVerbatimArguments: verbatim,
        });
      } catch (err: any) {
        resolve({ ok: false, code: 'spawn_failed', error: String(err?.message ?? err) });
        return;
      }
      this.children.add(child);
      const out = new Capture(this.maxOutput);
      const errc = new Capture(this.maxOutput);
      child.stdout?.on('data', (c: Buffer) => out.push(c));
      child.stderr?.on('data', (c: Buffer) => errc.push(c));
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; this.killTree(child); }, timeoutMs);
      let settled = false;
      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.children.delete(child);
        resolve({ ok: false, code: 'spawn_failed', error: String(err?.message ?? err) });
      });
      child.on('close', (code, signal) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.children.delete(child);
        resolve({
          ok: true,
          result: {
            stdout: out.text(), stderr: errc.text(),
            exitCode: timedOut ? 124 : code, signal: signal ?? null, timedOut,
            ...(out.truncated || errc.truncated ? { truncated: true } : {}),
            durationMs: Date.now() - started,
          },
        });
      });
    });
  }

  private async read(params: Record<string, any>): Promise<OpReply> {
    const abs = await this.confine.resolve(params.path, 'read');
    const st = await fsp.stat(abs);
    if (st.isDirectory()) return { ok: false, code: 'is_directory', error: `"${params.path}" is a directory — use list_dir` };
    if (st.size > this.maxRead) return { ok: false, code: 'too_large', error: `"${params.path}" is ${st.size} bytes (the local client reads at most ${this.maxRead})` };
    const buf = await fsp.readFile(abs);
    if (isBinary(buf)) return { ok: false, code: 'binary', error: `"${params.path}" is a binary file` };
    return { ok: true, result: { content: buf.toString('utf8'), bytes: buf.length, sha256: sha256(buf) } };
  }

  private async write(params: Record<string, any>): Promise<OpReply> {
    if (typeof params.content !== 'string') return { ok: false, code: 'bad_request', error: 'content must be a string' };
    const abs = await this.confine.resolve(params.path, 'write');
    const existing = await fsp.readFile(abs).catch((e: any) => (e?.code === 'ENOENT' ? null : Promise.reject(e)));
    if (typeof params.ifMatchSha256 === 'string' && (!existing || sha256(existing) !== params.ifMatchSha256)) {
      return { ok: false, code: 'conflict', error: `"${params.path}" changed on disk since it was read — re-read it and retry` };
    }
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    // The parent now exists: re-confirm it is really inside the root (a symlink
    // swapped in between the check and the mkdir is refused here).
    await this.confine.resolve(path.relative(this.root, path.dirname(abs)) || '.', 'list');
    const flags = fsc.O_WRONLY | fsc.O_CREAT | fsc.O_TRUNC | (this.platform === 'win32' ? 0 : (fsc.O_NOFOLLOW ?? 0));
    const fh = await fsp.open(abs, flags, 0o666);
    try {
      await fh.writeFile(params.content, 'utf8');
    } finally {
      await fh.close();
    }
    return { ok: true, result: { bytes: Buffer.byteLength(params.content), created: existing === null, sha256: sha256(params.content) } };
  }

  private async list(params: Record<string, any>): Promise<OpReply> {
    const abs = await this.confine.resolve(params.path ?? '.', 'list');
    const st = await fsp.stat(abs);
    if (!st.isDirectory()) return { ok: false, code: 'bad_request', error: `"${params.path}" is not a directory` };
    const dirents = await fsp.readdir(abs, { withFileTypes: true });
    const entries = dirents.slice(0, 5000).map((d) => ({
      name: d.name,
      type: d.isDirectory() ? 'dir' : d.isFile() ? 'file' : d.isSymbolicLink() ? 'symlink' : 'other',
    }));
    return { ok: true, result: { entries, truncated: dirents.length > 5000 } };
  }

  private async isGitRepo(): Promise<boolean> {
    if (this.gitRepo !== null) return this.gitRepo;
    this.gitRepo = await new Promise<boolean>((resolve) => {
      execFile('git', ['rev-parse', '--is-inside-work-tree'], { cwd: this.root, timeout: 10_000 }, (err, stdout) => resolve(!err && String(stdout).trim() === 'true'));
    });
    return this.gitRepo;
  }

  /** Every file in the checkout, repo-relative: git's view (tracked + untracked, ignores honored) or a walk. */
  async listFiles(timeoutMs = 60_000): Promise<string[]> {
    if (await this.isGitRepo()) {
      const stdout = await new Promise<string>((resolve, reject) => {
        execFile('git', ['-c', 'core.quotepath=off', 'ls-files', '-z', '--cached', '--others', '--exclude-standard'],
          { cwd: this.root, timeout: timeoutMs, maxBuffer: 256 * 1024 * 1024 },
          (err, out) => (err ? reject(err) : resolve(String(out))));
      });
      return [...new Set(stdout.split('\0').filter(Boolean))];
    }
    const out: string[] = [];
    const walk = async (dir: string, rel: string): Promise<void> => {
      if (out.length >= 100_000) return;
      const ents = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const e of ents) {
        if (e.name === '.git' || e.name === 'node_modules') continue;
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) await walk(path.join(dir, e.name), r);
        else if (e.isFile() || e.isSymbolicLink()) out.push(r);
        if (out.length >= 100_000) return;
      }
    };
    await walk(this.root, '');
    return out;
  }

  private async glob(params: Record<string, any>, timeoutMs: number): Promise<OpReply> {
    const pattern = typeof params.pattern === 'string' ? params.pattern.trim() : '';
    if (!pattern) return { ok: false, code: 'bad_request', error: 'pattern is required' };
    const limit = Math.min(1000, Math.max(1, Number(params.limit) || 300));
    const re = globToRegExp(pattern);
    const files = (await this.listFiles(timeoutMs)).filter((f) => re.test(f)).sort();
    return { ok: true, result: { paths: files.slice(0, limit), truncated: files.length > limit } };
  }

  private async grep(params: Record<string, any>, timeoutMs: number): Promise<OpReply> {
    const pattern = typeof params.pattern === 'string' ? params.pattern : '';
    if (!pattern) return { ok: false, code: 'bad_request', error: 'pattern is required' };
    const flags = params.ignoreCase === true ? 'i' : '';
    try { new RegExp(pattern, flags); } catch (err: any) { return { ok: false, code: 'bad_pattern', error: `invalid regular expression: ${err?.message ?? err}` }; }
    const limit = Math.min(1000, Math.max(1, Number(params.limit) || 200));
    const maxLineChars = Math.min(2000, Math.max(40, Number(params.maxLineChars) || 500));
    const scopeAbs = await this.confine.resolve(params.path ?? '.', 'read');
    const scopeRel = this.confine.relative(scopeAbs);
    const st = await fsp.stat(scopeAbs);
    let candidates: string[];
    if (st.isFile()) {
      candidates = [scopeRel];
    } else {
      const prefix = scopeRel === '.' ? '' : `${scopeRel}/`;
      candidates = (await this.listFiles(timeoutMs)).filter((f) => f.startsWith(prefix));
      if (typeof params.glob === 'string' && params.glob.trim()) {
        const g = params.glob.trim();
        const re = globToRegExp(g.includes('/') ? g : `**/${g}`);
        candidates = candidates.filter((f) => re.test(f.slice(prefix.length)));
      }
    }
    const files = candidates.sort().map((rel) => ({ rel, abs: path.join(this.root, rel) }));
    return await new Promise<OpReply>((resolve) => {
      const worker = new Worker(GREP_WORKER_SOURCE, {
        eval: true,
        workerData: { files, pattern, flags, limit, maxLineChars, maxFileBytes: GREP_MAX_FILE_BYTES },
      });
      this.workers.add(worker);
      let done = false;
      const finish = (r: OpReply) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.workers.delete(worker);
        void worker.terminate();
        resolve(r);
      };
      const timer = setTimeout(() => finish({ ok: false, code: 'timeout', error: `grep timed out after ${Math.round(timeoutMs / 1000)}s (simplify the pattern or narrow the path)` }), timeoutMs);
      worker.once('message', (m: any) => finish({ ok: true, result: { matches: m.matches, truncated: m.truncated } }));
      worker.once('error', (err: unknown) => finish({ ok: false, code: 'internal', error: err instanceof Error ? err.message : String(err) }));
      worker.once('exit', () => finish({ ok: false, code: 'cancelled', error: 'grep was stopped' }));
    });
  }

  private async git(params: Record<string, any>, timeoutMs: number): Promise<OpReply> {
    const args = Array.isArray(params.args) ? params.args.map(String) : [];
    const sub = args[0];
    const okShape =
      (sub && GIT_READ_SUBCOMMANDS.has(sub) && !args.slice(1).some((a: string) => GIT_FORBIDDEN_ARG.test(a)))
      || (sub === 'add' && args.length === 2 && args[1] === '-A')
      || (sub === 'commit' && args.length === 3 && args[1] === '-m' && typeof args[2] === 'string');
    if (!okShape) return { ok: false, code: 'policy_denied', error: `git ${sub ?? ''} is not allowed from the server (allowed: status, diff, log, show, ls-files, rev-parse, add -A, commit -m)` };
    return await new Promise<OpReply>((resolve) => {
      const child = execFile('git', ['--no-pager', '-c', 'core.quotepath=off', ...args], {
        cwd: this.root, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024,
        env: { ...(this.opts.env ?? process.env), GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat' },
        windowsHide: true,
      }, (err: any, stdout, stderr) => {
        this.children.delete(child);
        if (err && err.code === 'ENOENT') { resolve({ ok: false, code: 'git_missing', error: 'git is not installed on this machine' }); return; }
        const exitCode = err ? (typeof err.code === 'number' ? err.code : (err.killed ? 124 : 1)) : 0;
        resolve({ ok: true, result: { stdout: String(stdout), stderr: String(stderr), exitCode } });
      });
      this.children.add(child);
    });
  }
}

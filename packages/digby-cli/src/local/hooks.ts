/**
 * Local CLI lifecycle hooks (`.digby/hooks.json` + `~/.config/digby/hooks.json`,
 * SOTA Phase 1C).
 *
 * Mirrors the server coding-harness `.digby/hooks.json` format so developers
 * running `digby code --local` get the exact same deterministic `PreToolUse`
 * and `PostToolUse` hooks locally across both project and global user configs.
 */

import { spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { globToRegExp } from './glob';
import { wrapCommandInSandbox, type SandboxStatus } from './sandbox';

export type LocalHookEvent = 'PreToolUse' | 'PostToolUse';

export interface LocalHookAction {
  type: 'command';
  command: string;
  timeoutMs: number;
  failClosed: boolean;
}

export interface LocalHookRule {
  matcher?: string;
  actions: LocalHookAction[];
}

export interface LocalHooksConfig {
  PreToolUse: LocalHookRule[];
  PostToolUse: LocalHookRule[];
}

const MAX_RULES_PER_EVENT = 8;
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_TIMEOUT_MS = 30_000;
const MAX_FILE_BYTES = 64 * 1024;
const MAX_OUTPUT_CHARS = 4_000;

/** Map local executor op names to canonical Digby tool names for matchers. */
export function localMethodToToolName(method: string): string {
  switch (method) {
    case 'exec': return 'run_command';
    case 'read': return 'read_file';
    case 'write': return 'write_file';
    case 'list': return 'list_dir';
    case 'glob': return 'glob';
    case 'grep': return 'grep';
    case 'git': return 'git';
    default: return method;
  }
}

export function matchLocalHookTool(toolName: string, matcher: string | undefined): boolean {
  if (!matcher || matcher === '*') return true;
  const trimmed = matcher.trim();
  if (!trimmed || trimmed === '*') return true;
  if (/^\/.+\/[a-z]*$/.test(trimmed)) {
    try {
      const last = trimmed.lastIndexOf('/');
      return new RegExp(trimmed.slice(1, last), trimmed.slice(last + 1).replace(/[^gimsuy]/g, '')).test(toolName);
    } catch {
      return false;
    }
  }
  for (const branch of trimmed.split('|').map((s) => s.trim()).filter(Boolean)) {
    if (branch === '*' || branch === toolName) return true;
    if (/[*?{}]/.test(branch)) {
      try { if (globToRegExp(branch).test(toolName)) return true; } catch { /* ignore */ }
    }
  }
  return false;
}

function parseAction(raw: any): LocalHookAction | null {
  if (!raw || typeof raw !== 'object') return null;
  const kind = String(raw.type ?? (raw.command ? 'command' : '')).trim().toLowerCase();
  if (kind !== 'command') return null;
  const command = typeof raw.command === 'string' ? raw.command.trim() : '';
  if (!command || command.length > 1_000) return null;
  const t = Number(raw.timeoutMs ?? (Number(raw.timeout) ? Number(raw.timeout) * 1000 : undefined));
  const timeoutMs = Number.isFinite(t) && t > 0 ? Math.max(1_000, Math.min(Math.floor(t), MAX_TIMEOUT_MS)) : DEFAULT_TIMEOUT_MS;
  return { type: 'command', command, timeoutMs, failClosed: raw.failClosed === true };
}

export function parseLocalHooksJson(raw: unknown): LocalHooksConfig {
  const out: LocalHooksConfig = { PreToolUse: [], PostToolUse: [] };
  if (!raw || typeof raw !== 'object') return out;
  const root = (raw as any).hooks && typeof (raw as any).hooks === 'object' ? (raw as any).hooks : raw;
  for (const event of ['PreToolUse', 'PostToolUse'] as const) {
    const list = (root as any)[event];
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (out[event].length >= MAX_RULES_PER_EVENT) break;
      if (!entry || typeof entry !== 'object') continue;
      const matcher = typeof entry.matcher === 'string' && entry.matcher.trim() ? entry.matcher.trim().slice(0, 200) : undefined;
      const actions: LocalHookAction[] = [];
      if (Array.isArray(entry.hooks)) {
        for (const h of entry.hooks) {
          if (actions.length >= 4) break;
          const a = parseAction(h);
          if (a) actions.push(a);
        }
      } else {
        const a = parseAction(entry);
        if (a) actions.push(a);
      }
      if (actions.length) out[event].push({ matcher, actions });
    }
  }
  return out;
}

function readHooksFile(filePath: string): LocalHooksConfig {
  try {
    if (!existsSync(filePath)) return { PreToolUse: [], PostToolUse: [] };
    const st = statSync(filePath);
    if (!st.isFile() || st.size > MAX_FILE_BYTES) return { PreToolUse: [], PostToolUse: [] };
    return parseLocalHooksJson(JSON.parse(readFileSync(filePath, 'utf8')));
  } catch {
    return { PreToolUse: [], PostToolUse: [] };
  }
}

/**
 * Load user-global (`~/.config/digby/hooks.json`) hooks, and ONLY merge
 * repo-supplied `<root>/.digby/hooks.json` when the caller has explicitly
 * trusted project hooks (`trustProjectHooks: true`, e.g. via `--trust-hooks`).
 * Failing closed prevents an untrusted repository checkout from achieving
 * developer-machine code execution on the first read/search op.
 */
export function loadLocalHooks(
  root: string,
  opts?: { globalHooksPath?: string | null; trustProjectHooks?: boolean },
): LocalHooksConfig {
  const globalPath = opts?.globalHooksPath === null
    ? null
    : (opts?.globalHooksPath ?? path.join(os.homedir(), '.config', 'digby', 'hooks.json'));
  const globalCfg = globalPath ? readHooksFile(globalPath) : { PreToolUse: [], PostToolUse: [] };
  const projectCfg = opts?.trustProjectHooks === true
    ? readHooksFile(path.join(root, '.digby', 'hooks.json'))
    : { PreToolUse: [], PostToolUse: [] };
  return {
    PreToolUse: [...globalCfg.PreToolUse, ...projectCfg.PreToolUse].slice(0, MAX_RULES_PER_EVENT),
    PostToolUse: [...globalCfg.PostToolUse, ...projectCfg.PostToolUse].slice(0, MAX_RULES_PER_EVENT),
  };
}

function tryParseDecisionJson(stdout: string): {
  decision?: 'allow' | 'block' | 'deny';
  reason?: string;
  updatedInput?: Record<string, any>;
} | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  const lastBrace = trimmed.lastIndexOf('{');
  const candidates = lastBrace > 0 ? [trimmed, trimmed.slice(lastBrace)] : [trimmed];
  for (const cand of candidates) {
    if (!cand.startsWith('{')) continue;
    try {
      const obj = JSON.parse(cand);
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;
      const dec = String(obj.decision ?? obj.permissionDecision ?? '').toLowerCase();
      return {
        ...(dec === 'allow' || dec === 'block' || dec === 'deny' ? { decision: dec } : {}),
        ...(typeof obj.reason === 'string' && obj.reason.trim() ? { reason: obj.reason.trim().slice(0, 600) } : {}),
        ...(obj.updatedInput && typeof obj.updatedInput === 'object' && !Array.isArray(obj.updatedInput)
          ? { updatedInput: obj.updatedInput }
          : {}),
      };
    } catch { /* ignore */ }
  }
  return null;
}

async function execLocalHook(
  action: LocalHookAction,
  cwd: string,
  payload: Record<string, unknown>,
  opts?: { shell?: string; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; sandboxStatus?: SandboxStatus },
): Promise<{ exitCode: number; stdout: string; stderr: string; error?: string }> {
  const platform = opts?.platform ?? process.platform;
  const shellFile = platform === 'win32'
    ? (process.env.ComSpec || 'cmd.exe')
    : (opts?.shell ?? (existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh'));
  const shellArgs = platform === 'win32' ? ['/d', '/s', '/c', `"${action.command}"`] : ['-c', action.command];
  let file = shellFile;
  let args = shellArgs;
  let verbatim = platform === 'win32';
  if (opts?.sandboxStatus) {
    try {
      const wrapped = wrapCommandInSandbox({
        status: opts.sandboxStatus,
        root: cwd,
        cwd,
        shellFile,
        shellArgs,
        verbatim,
      });
      file = wrapped.file;
      args = wrapped.args;
      verbatim = wrapped.verbatim;
    } catch (err: any) {
      return { exitCode: -1, stdout: '', stderr: '', error: String(err?.message ?? err) };
    }
  }

  return await new Promise((resolve) => {
    let settled = false;
    const finish = (r: { exitCode: number; stdout: string; stderr: string; error?: string }) => {
      if (settled) return;
      settled = true;
      resolve(r);
    };
    let child;
    try {
      child = spawn(file, args, {
        cwd,
        env: { ...(opts?.env ?? process.env), DIGBY_HOOK: '1' },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        windowsVerbatimArguments: verbatim,
      });
    } catch (err: any) {
      finish({ exitCode: -1, stdout: '', stderr: '', error: String(err?.message ?? err) });
      return;
    }

    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (d: Buffer) => {
      if (stdout.length < MAX_OUTPUT_CHARS) stdout += d.toString('utf8');
    });
    child.stderr?.on('data', (d: Buffer) => {
      if (stderr.length < MAX_OUTPUT_CHARS) stderr += d.toString('utf8');
    });

    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      finish({ exitCode: -1, stdout, stderr, error: `hook timed out after ${action.timeoutMs} ms` });
    }, action.timeoutMs);
    timer.unref?.();

    child.on('error', (err) => {
      clearTimeout(timer);
      finish({ exitCode: -1, stdout, stderr, error: String(err.message) });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      finish({ exitCode: code ?? 1, stdout: stdout.slice(0, MAX_OUTPUT_CHARS), stderr: stderr.slice(0, MAX_OUTPUT_CHARS) });
    });

    // Attach an error listener on stdin BEFORE writing so a fast-exiting hook
    // (e.g., `exit 2` without consuming stdin) never raises an uncaught EPIPE.
    child.stdin?.on('error', () => { /* ignore broken pipe if hook exits early */ });
    try {
      child.stdin?.write(JSON.stringify(payload));
      child.stdin?.end();
    } catch { /* ignore broken pipe if hook exits early */ }
  });
}

export async function runLocalPreToolHooks(
  cfg: LocalHooksConfig,
  opts: {
    root: string;
    method: string;
    params: Record<string, any>;
    shell?: string;
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    sandboxStatus?: SandboxStatus;
  },
): Promise<{ allow: true; params: Record<string, any> } | { allow: false; reason: string }> {
  const toolName = localMethodToToolName(opts.method);
  const matching = cfg.PreToolUse.filter((r) => matchLocalHookTool(toolName, r.matcher));
  if (!matching.length) return { allow: true, params: opts.params };

  let currentParams = opts.params;
  for (const rule of matching) {
    for (const action of rule.actions) {
      const res = await execLocalHook(
        action,
        opts.root,
        { event: 'PreToolUse', toolName, method: opts.method, toolInput: currentParams, worktree: opts.root },
        opts,
      );
      const parsed = tryParseDecisionJson(res.stdout);
      if (res.exitCode === 2 || parsed?.decision === 'block' || parsed?.decision === 'deny') {
        const reason = parsed?.reason || res.stderr.trim() || res.stdout.trim() || 'blocked by local PreToolUse hook';
        return { allow: false, reason };
      }
      if (res.exitCode !== 0 && action.failClosed) {
        return { allow: false, reason: res.error || res.stderr.trim() || `fail-closed PreToolUse hook exited ${res.exitCode}` };
      }
      if (res.exitCode === 0 && parsed?.updatedInput) {
        currentParams = { ...currentParams, ...parsed.updatedInput };
      }
    }
  }
  return { allow: true, params: currentParams };
}

export async function runLocalPostToolHooks(
  cfg: LocalHooksConfig,
  opts: {
    root: string;
    method: string;
    params: Record<string, any>;
    ok: boolean;
    resultSummary?: string;
    shell?: string;
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    sandboxStatus?: SandboxStatus;
  },
): Promise<void> {
  const toolName = localMethodToToolName(opts.method);
  const matching = cfg.PostToolUse.filter((r) => matchLocalHookTool(toolName, r.matcher));
  if (!matching.length) return;
  for (const rule of matching) {
    for (const action of rule.actions) {
      await execLocalHook(
        action,
        opts.root,
        {
          event: 'PostToolUse',
          toolName,
          method: opts.method,
          toolInput: opts.params,
          ok: opts.ok,
          resultSummary: (opts.resultSummary ?? '').slice(0, 4_000),
          worktree: opts.root,
        },
        opts,
      );
    }
  }
}

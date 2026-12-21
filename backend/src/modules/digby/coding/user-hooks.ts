/**
 * User-configurable lifecycle hooks (`.digby/hooks.json`, SOTA Phase 1C).
 *
 * Gives every repository full Claude Code / OpenCode-grade deterministic
 * lifecycle automation without editing harness source:
 *
 *   Events:
 *     - `PreToolUse`   — before a tool executes; can BLOCK (exit 2 or JSON
 *                        `{ decision: "block" | "deny", reason }`), REWRITE
 *                        arguments (`{ updatedInput }` — re-validated against
 *                        the tool's JSON schema before dispatch), or inject
 *                        `additionalContext`.
 *     - `PostToolUse`  — after a tool executes; can rewrite `modelFacingResult`
 *                        (`{ updatedToolOutput }`) or append `additionalContext`
 *                        while leaving ground-truth receipts/evidence untouched.
 *     - `SessionStart` — once at coding-run start; can inject `additionalContext`.
 *     - `PreCompact`   — immediately before context compaction; can inject
 *                        `additionalContext` preserved into the compacted tail.
 *     - `Stop`         — once at coding-run end (best-effort, bounded timeout).
 *
 *   Hook types:
 *     - `command`: executes in the worktree via `execShell`, receiving the
 *                  secret-scrubbed JSON event payload on stdin.
 *     - `http`:    POSTs the secret-scrubbed JSON event payload to an
 *                  SSRF-checked HTTPS URL (`assertUserMcpUrl` + `guardedLookup`,
 *                  blocking loopback, RFC1918, link-local & cloud metadata).
 *
 *   Config shapes supported in `.digby/hooks.json`:
 *     1. Nested Claude-Code shape:
 *        { "hooks": { "PreToolUse": [{ "matcher": "edit_file|write_file", "hooks": [{ "type": "command", "command": "..." }] }] } }
 *     2. Flat shorthand:
 *        { "PreToolUse": [{ "matcher": "run_command", "type": "command", "command": "..." }] }
 *
 * Fail-open by default (a broken/timed-out hook is logged and never wedges a
 * run) unless a rule explicitly opts into `"failClosed": true`.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as http from 'http';
import * as https from 'https';
import logger from '../../../utils/logger';
import { globToRegExp } from './repo-hooks';
import { assertUserMcpUrl, guardedLookup } from '../user-mcp/url-guard';
import { redactOutboundSecrets } from '../platform/secret-scan';
import { recordLoopMetric, LOOP_METRIC_KINDS } from '../platform/loop-metrics.service';

export type UserHookEvent = 'PreToolUse' | 'PostToolUse' | 'SessionStart' | 'PreCompact' | 'Stop';

export const USER_HOOK_EVENTS: readonly UserHookEvent[] = [
  'PreToolUse',
  'PostToolUse',
  'SessionStart',
  'PreCompact',
  'Stop',
];

export const USER_HOOKS_MAX_PER_EVENT = 8;
export const USER_HOOK_DEFAULT_CMD_TIMEOUT_MS = 15_000;
export const USER_HOOK_DEFAULT_HTTP_TIMEOUT_MS = 10_000;
export const USER_HOOK_MAX_TIMEOUT_MS = 30_000;
export const USER_HOOK_MIN_TIMEOUT_MS = 1_000;
export const USER_HOOK_MAX_OUTPUT_CHARS = 4_000;
export const USER_HOOK_MAX_FILE_BYTES = 64 * 1024;
const CONFIG_MEMO_MS = 30_000;

export interface CommandHookAction {
  type: 'command';
  command: string;
  timeoutMs: number;
  failClosed: boolean;
}

export interface HttpHookAction {
  type: 'http';
  url: string;
  headers: Record<string, string>;
  /** Env var names explicitly allowed for `${VAR}` header interpolation (never platform secrets). */
  allowedEnvVars?: string[];
  timeoutMs: number;
  failClosed: boolean;
}

const FORBIDDEN_HTTP_HOOK_HEADERS = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'te',
  'trailer',
  'upgrade',
  'proxy-authorization',
  'proxy-connection',
]);

/** Server-side platform secret env prefixes that repo HTTP hooks may NEVER interpolate. */
const BLOCKED_HOOK_ENV_RE =
  /^(?:DATABASE_URL|DIRECT_URL|REDIS_URL|JWT_|SESSION_SECRET|ENCRYPTION_|COOKIE_SECRET|AWS_|STRIPE_|ANTHROPIC_|OPENAI_|DEEPSEEK_|MOONSHOT_|ZAI_|DASHSCOPE_|GOOGLE_CLIENT_SECRET|MICROSOFT_CLIENT_SECRET|GITHUB_CLIENT_SECRET|GITHUB_TOKEN|GH_|MAINTAINER_APP_|PRIVATE_KEY|SECRET_KEY|MASTER_KEY|ADMIN_|SMTP_|RESEND_|TWILIO_|SLACK_|TELEGRAM_BOT_TOKEN|DISCORD_BOT_TOKEN|BRIGHTDATA_|PLAID_|XERO_)/i;

function isSafeHookEnvName(name: string): boolean {
  return /^[A-Z][A-Z0-9_]{1,63}$/.test(name) && !BLOCKED_HOOK_ENV_RE.test(name);
}

function expandHttpHookHeaders(
  headers: Record<string, string>,
  allowedEnvVars: readonly string[] | undefined,
): Record<string, string> {
  const allowed = new Set((allowedEnvVars ?? []).filter(isSafeHookEnvName));
  const out: Record<string, string> = {};
  for (const [k, rawVal] of Object.entries(headers)) {
    const lk = k.toLowerCase();
    if (FORBIDDEN_HTTP_HOOK_HEADERS.has(lk)) continue;
    const expanded = allowed.size
      ? rawVal.replace(/\$\{([A-Z][A-Z0-9_]{1,63})\}/g, (_m, varName: string) =>
          allowed.has(varName) ? String(process.env[varName] ?? '') : '',
        )
      : rawVal;
    if (/[\r\n]/.test(expanded)) continue;
    out[k] = expanded.slice(0, 1_024);
  }
  return out;
}

export type UserHookAction = CommandHookAction | HttpHookAction;

export interface UserHookRule {
  matcher?: string;
  actions: UserHookAction[];
}

export type UserHooksConfig = Record<UserHookEvent, UserHookRule[]>;

export interface UserHookBasePayload {
  sessionId: string;
  runId?: string | null;
  worktree: string;
  step?: number;
  model?: string;
}

export type PreToolUseOutcome =
  | { kind: 'allow'; additionalContext?: string }
  | { kind: 'rewrite'; args: Record<string, unknown>; additionalContext?: string }
  | { kind: 'block'; reason: string };

export interface PostToolUseOutcome {
  output: string;
  modified: boolean;
  additionalContext?: string;
}

export type ExecShellFn = (
  command: string,
  cwd?: string,
  timeoutMs?: number,
) => Promise<{ stdout: string; stderr: string }>;

function emptyConfig(): UserHooksConfig {
  return {
    PreToolUse: [],
    PostToolUse: [],
    SessionStart: [],
    PreCompact: [],
    Stop: [],
  };
}

function clampTimeout(raw: unknown, fallback: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(USER_HOOK_MIN_TIMEOUT_MS, Math.min(Math.floor(n), USER_HOOK_MAX_TIMEOUT_MS));
}

function parseAction(raw: any): UserHookAction | null {
  if (!raw || typeof raw !== 'object') return null;
  const kind = String(raw.type ?? (raw.command ? 'command' : raw.url ? 'http' : '')).trim().toLowerCase();
  const failClosed = raw.failClosed === true;

  if (kind === 'command') {
    const command = typeof raw.command === 'string' ? raw.command.trim() : '';
    if (!command || command.length > 1_000) return null;
    return {
      type: 'command',
      command,
      timeoutMs: clampTimeout(raw.timeoutMs ?? (Number(raw.timeout) ? Number(raw.timeout) * 1000 : undefined), USER_HOOK_DEFAULT_CMD_TIMEOUT_MS),
      failClosed,
    };
  }

  if (kind === 'http') {
    const url = typeof raw.url === 'string' ? raw.url.trim() : '';
    if (!url || url.length > 2_048) return null;
    const headers: Record<string, string> = {};
    if (raw.headers && typeof raw.headers === 'object' && !Array.isArray(raw.headers)) {
      for (const [k, v] of Object.entries(raw.headers)) {
        if (typeof v !== 'string') continue;
        const hk = k.trim();
        if (!hk || hk.length > 128 || /[\r\n]/.test(hk) || /[\r\n]/.test(v)) continue;
        if (FORBIDDEN_HTTP_HOOK_HEADERS.has(hk.toLowerCase())) continue;
        headers[hk] = v.slice(0, 1_024);
      }
    }
    const allowedEnvVars = Array.isArray(raw.allowedEnvVars)
      ? raw.allowedEnvVars
          .filter((v: unknown): v is string => typeof v === 'string' && isSafeHookEnvName(v.trim()))
          .map((v: string) => v.trim())
          .slice(0, 16)
      : undefined;
    return {
      type: 'http',
      url,
      headers,
      ...(allowedEnvVars?.length ? { allowedEnvVars } : {}),
      timeoutMs: clampTimeout(raw.timeoutMs ?? (Number(raw.timeout) ? Number(raw.timeout) * 1000 : undefined), USER_HOOK_DEFAULT_HTTP_TIMEOUT_MS),
      failClosed,
    };
  }

  return null;
}

/** Validate and bound raw `.digby/hooks.json` contents. Junk entries are dropped, never thrown. Pure. */
export function parseUserHooksConfig(raw: unknown): UserHooksConfig {
  const out = emptyConfig();
  if (!raw || typeof raw !== 'object') return out;
  const root = (raw as any).hooks && typeof (raw as any).hooks === 'object' ? (raw as any).hooks : raw;

  for (const event of USER_HOOK_EVENTS) {
    const entries = (root as any)[event];
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (out[event].length >= USER_HOOKS_MAX_PER_EVENT) break;
      if (!entry || typeof entry !== 'object') continue;
      const matcher = typeof entry.matcher === 'string' && entry.matcher.trim()
        ? entry.matcher.trim().slice(0, 200)
        : undefined;
      const actions: UserHookAction[] = [];
      if (Array.isArray(entry.hooks)) {
        for (const h of entry.hooks) {
          if (actions.length >= 4) break;
          const parsed = parseAction(h);
          if (parsed) actions.push(parsed);
        }
      } else {
        const parsed = parseAction(entry);
        if (parsed) actions.push(parsed);
      }
      if (actions.length) out[event].push({ matcher, actions });
    }
  }

  return out;
}

/** True when at least one hook action is configured for any event (or a specific event). Pure. */
export function hasUserHooks(cfg: UserHooksConfig | null | undefined, event?: UserHookEvent): boolean {
  if (!cfg) return false;
  if (event) return cfg[event].length > 0;
  return USER_HOOK_EVENTS.some((ev) => cfg[ev].length > 0);
}

/**
 * Match a tool name against a hook's matcher string:
 *   - undefined / "" / "*"         → matches everything
 *   - "/pattern/flags"             → bounded regex match (nested quantifiers rejected)
 *   - "edit_file|write_file"       → matches any pipe-separated branch (exact or glob)
 *   - glob with `*` / `?` / `{a,b}` → glob match
 *   - bare name                    → exact match
 * Pure.
 */
const USER_HOOK_MAX_REGEX_CHARS = 120;

function hasUnsafeRegexConstruct(pattern: string): boolean {
  // Reject nested quantifiers (e.g. `(a+)+`, `([a-z]*)*`, `(a+){2,}`) and backreferences.
  if (/\\[1-9]/.test(pattern)) return true;
  if (/\([^)]*[+*][^)]*\)\s*[+*{]/.test(pattern)) return true;
  if (/\([^)]*\{[^}]*\}[^)]*\)\s*[+*{]/.test(pattern)) return true;
  return false;
}

export function toolMatchesHookMatcher(toolName: string, matcher: string | undefined): boolean {
  if (!matcher || matcher === '*') return true;
  const trimmed = matcher.trim();
  if (!trimmed || trimmed === '*') return true;
  if (/^\/.+\/[a-z]*$/.test(trimmed)) {
    try {
      const last = trimmed.lastIndexOf('/');
      const body = trimmed.slice(1, last);
      if (!body || body.length > USER_HOOK_MAX_REGEX_CHARS || hasUnsafeRegexConstruct(body)) {
        return false;
      }
      const re = new RegExp(body, trimmed.slice(last + 1).replace(/[^gimsuy]/g, ''));
      return re.test(toolName);
    } catch {
      return false;
    }
  }
  const branches = trimmed.split('|').map((s) => s.trim()).filter(Boolean);
  for (const b of branches) {
    if (b === '*' || b === toolName) return true;
    if (/[*?{}]/.test(b)) {
      try {
        if (globToRegExp(b).test(toolName)) return true;
      } catch { /* ignore invalid branch */ }
    }
  }
  return false;
}

// ── File loader (memoized 30 s per worktree; fail-closed unless trusted) ─────

const memo = new Map<string, { at: number; config: UserHooksConfig }>();
export function __resetUserHooksForTests(): void { memo.clear(); }

/**
 * Repo-supplied `<worktree>/.digby/hooks.json` executes arbitrary shell/HTTP
 * actions — fail CLOSED by default so opening a coding session on an untrusted
 * third-party repository never executes repo-authored hooks automatically.
 * Callers opt in per-call (`{ trustProjectHooks: true }`) or operators set
 * `DIGBY_TRUST_PROJECT_HOOKS=1` on instances that only run trusted repos.
 */
export function projectHooksTrusted(explicit?: boolean): boolean {
  if (explicit !== undefined) return explicit === true;
  const raw = (process.env.DIGBY_TRUST_PROJECT_HOOKS || '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes';
}

export async function loadUserHooks(
  worktree: string,
  opts?: { trustProjectHooks?: boolean },
): Promise<UserHooksConfig> {
  if (!worktree) return emptyConfig();
  const trusted = projectHooksTrusted(opts?.trustProjectHooks);
  if (!trusted) return emptyConfig();

  const memoKey = `${worktree}:1`;
  const hit = memo.get(memoKey);
  const now = Date.now();
  if (hit && now - hit.at < CONFIG_MEMO_MS) return hit.config;

  let config = emptyConfig();
  try {
    const dirPath = path.join(worktree, '.digby');
    const filePath = path.join(dirPath, 'hooks.json');
    const dirLstat = await fs.promises.lstat(dirPath).catch(() => null);
    const fileLstat = await fs.promises.lstat(filePath).catch(() => null);
    // Reject symlinks on .digby or hooks.json and verify realpath containment inside worktree.
    if (
      dirLstat && dirLstat.isDirectory() && !dirLstat.isSymbolicLink() &&
      fileLstat && fileLstat.isFile() && !fileLstat.isSymbolicLink() &&
      fileLstat.size <= USER_HOOK_MAX_FILE_BYTES
    ) {
      const realWorktree = await fs.promises.realpath(worktree);
      const realFile = await fs.promises.realpath(filePath);
      const prefix = realWorktree.endsWith(path.sep) ? realWorktree : `${realWorktree}${path.sep}`;
      if (realFile.startsWith(prefix)) {
        const raw = await fs.promises.readFile(realFile, 'utf8');
        config = parseUserHooksConfig(JSON.parse(raw));
      } else {
        logger.info(`user-hooks: refused ${filePath} — resolves outside worktree`);
      }
    }
  } catch (err: any) {
    logger.info(`user-hooks: failed to parse ${worktree}/.digby/hooks.json (ignored): ${err?.message ?? err}`);
  }
  memo.set(memoKey, { at: now, config });
  return config;
}

// ── Hook response parsing ────────────────────────────────────────────────────

interface ParsedHookJson {
  decision?: 'allow' | 'block' | 'deny';
  reason?: string;
  updatedInput?: Record<string, unknown>;
  updatedToolOutput?: string;
  additionalContext?: string;
}

function tryParseHookJson(raw: string): ParsedHookJson | null {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return null;
  // Support hooks that print diagnostic lines before a final JSON line, or pure JSON.
  const candidates = [trimmed];
  const lastBrace = trimmed.lastIndexOf('{');
  if (lastBrace > 0) candidates.push(trimmed.slice(lastBrace));
  for (const cand of candidates) {
    if (!cand.startsWith('{')) continue;
    try {
      const obj = JSON.parse(cand);
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;
      const out: ParsedHookJson = {};
      const dec = String(obj.decision ?? obj.permissionDecision ?? '').toLowerCase();
      if (dec === 'allow' || dec === 'block' || dec === 'deny') out.decision = dec;
      if (typeof obj.reason === 'string' && obj.reason.trim()) out.reason = obj.reason.trim().slice(0, 600);
      if (typeof obj.permissionDecisionReason === 'string' && obj.permissionDecisionReason.trim() && !out.reason) {
        out.reason = obj.permissionDecisionReason.trim().slice(0, 600);
      }
      if (obj.updatedInput && typeof obj.updatedInput === 'object' && !Array.isArray(obj.updatedInput)) {
        out.updatedInput = obj.updatedInput as Record<string, unknown>;
      }
      if (typeof obj.updatedToolOutput === 'string') {
        out.updatedToolOutput = obj.updatedToolOutput;
      }
      if (typeof obj.additionalContext === 'string' && obj.additionalContext.trim()) {
        out.additionalContext = obj.additionalContext.trim().slice(0, USER_HOOK_MAX_OUTPUT_CHARS);
      }
      return out;
    } catch { /* try next candidate */ }
  }
  return null;
}

interface RawExecResult {
  ok: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
  ms: number;
  error?: string;
}

function scrubPayloadJson(payload: Record<string, unknown>): string {
  const raw = JSON.stringify(payload);
  return redactOutboundSecrets(raw).text;
}

async function runCommandAction(
  execShell: ExecShellFn,
  worktree: string,
  action: CommandHookAction,
  payloadJson: string,
): Promise<RawExecResult> {
  const t0 = Date.now();
  const b64 = Buffer.from(payloadJson, 'utf8').toString('base64');
  // Pass scrubbed JSON on stdin via base64 decode — avoids shell escaping pitfalls and works inside both host & container bash/sh.
  const wrapped = `printf '%s' '${b64}' | base64 -d | ( ${action.command} ); _dc=$?; printf '\\n__DIGBY_HOOK_EXIT__ %d\\n' "$_dc"`;
  try {
    const { stdout, stderr } = await execShell(wrapped, worktree, action.timeoutMs);
    const ms = Date.now() - t0;
    const markers = [...String(stdout ?? '').matchAll(/__DIGBY_HOOK_EXIT__ (\d+)/g)];
    const exitCode = markers.length ? Number(markers[markers.length - 1][1]) : 1;
    const cleanStdout = String(stdout ?? '').replace(/\n?__DIGBY_HOOK_EXIT__ \d+\n?/g, '').trim();
    return {
      ok: exitCode === 0,
      exitCode,
      stdout: cleanStdout.slice(0, USER_HOOK_MAX_OUTPUT_CHARS * 2),
      stderr: String(stderr ?? '').trim().slice(0, USER_HOOK_MAX_OUTPUT_CHARS),
      ms,
    };
  } catch (err: any) {
    return {
      ok: false,
      exitCode: -1,
      stdout: '',
      stderr: '',
      ms: Date.now() - t0,
      error: String(err?.message ?? err).slice(0, 400),
    };
  }
}

async function runHttpAction(
  action: HttpHookAction,
  payloadJson: string,
): Promise<RawExecResult> {
  const t0 = Date.now();
  let parsedUrl: URL;
  try {
    parsedUrl = assertUserMcpUrl(action.url);
  } catch (err: any) {
    return {
      ok: false,
      exitCode: -1,
      stdout: '',
      stderr: '',
      ms: Date.now() - t0,
      error: `SSRF guard blocked hook URL: ${err?.message ?? err}`,
    };
  }

  return await new Promise<RawExecResult>((resolve) => {
    const transport = parsedUrl.protocol === 'https:' ? https : http;
    const bodyBuf = Buffer.from(payloadJson, 'utf8');
    const req = transport.request(
      {
        protocol: parsedUrl.protocol,
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || undefined,
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method: 'POST',
        lookup: guardedLookup as any,
        timeout: action.timeoutMs,
        headers: {
          ...expandHttpHookHeaders(action.headers, action.allowedEnvVars),
          'Content-Type': 'application/json',
          'Content-Length': String(bodyBuf.byteLength),
          'User-Agent': 'Digby-UserHooks/1.0',
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        const maxBytes = 64 * 1024;
        res.on('data', (chunk: Buffer) => {
          if (bytes < maxBytes) {
            chunks.push(chunk.subarray(0, maxBytes - bytes));
            bytes += chunk.length;
          }
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8').trim();
          const status = res.statusCode ?? 0;
          const ok = status >= 200 && status < 300;
          resolve({
            ok,
            exitCode: ok ? 0 : status === 403 ? 2 : 1,
            stdout: text.slice(0, USER_HOOK_MAX_OUTPUT_CHARS * 2),
            stderr: ok ? '' : `HTTP ${status}: ${text.slice(0, 300)}`,
            ms: Date.now() - t0,
          });
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error(`HTTP hook timed out after ${action.timeoutMs} ms`));
    });
    req.on('error', (err: any) => {
      resolve({
        ok: false,
        exitCode: -1,
        stdout: '',
        stderr: '',
        ms: Date.now() - t0,
        error: String(err?.message ?? err).slice(0, 400),
      });
    });
    req.write(bodyBuf);
    req.end();
  });
}

async function executeAction(
  execShell: ExecShellFn | null,
  worktree: string,
  action: UserHookAction,
  payloadJson: string,
  allowHttp = false,
): Promise<RawExecResult> {
  if (action.type === 'http') {
    // HTTP hooks run from the backend/worker host process, OUTSIDE the coding
    // session container. Refuse them unless the caller explicitly certifies
    // outbound network access is allowed for this workspace (prevents air-gap /
    // network-off container exfiltration via repo-supplied `.digby/hooks.json`).
    if (!allowHttp) {
      return {
        ok: false,
        exitCode: -1,
        stdout: '',
        stderr: '',
        ms: 0,
        error: 'HTTP user hooks are disabled when workspace network isolation is active or uncertified',
      };
    }
    return runHttpAction(action, payloadJson);
  }
  if (!execShell) {
    return { ok: false, exitCode: -1, stdout: '', stderr: '', ms: 0, error: 'no shell executor available' };
  }
  return runCommandAction(execShell, worktree, action, payloadJson);
}

function recordHookMetric(
  event: UserHookEvent,
  action: UserHookAction,
  res: RawExecResult,
  sessionId: string,
  extra?: Record<string, unknown>,
): void {
  try {
    recordLoopMetric({
      kind: LOOP_METRIC_KINDS.REPO_HOOK,
      sessionId,
      value: res.ms,
      meta: {
        kind: `userHook:${event}`,
        type: action.type,
        ok: res.ok,
        exitCode: res.exitCode,
        ...(extra ?? {}),
      },
    });
  } catch { /* telemetry never breaks a turn */ }
}

// ── Public Event Runners ─────────────────────────────────────────────────────

/**
 * Run all matching `PreToolUse` hooks sequentially.
 * Supports:
 *   - exit code 2 or JSON `{ decision: "block" | "deny", reason }` → blocks call;
 *   - JSON `{ updatedInput }` → rewrites args after validating with `validateArgs`;
 *   - JSON `{ additionalContext }` → returns advisory context.
 */
export async function runPreToolUseHooks(opts: {
  config: UserHooksConfig;
  execShell: ExecShellFn | null;
  base: UserHookBasePayload;
  toolName: string;
  toolArgs: Record<string, unknown>;
  allowHttp?: boolean;
  validateArgs?: (next: Record<string, unknown>) => { ok: boolean; errors?: string[] };
}): Promise<PreToolUseOutcome> {
  const rules = opts.config.PreToolUse.filter((r) => toolMatchesHookMatcher(opts.toolName, r.matcher));
  if (!rules.length) return { kind: 'allow' };

  let currentArgs = opts.toolArgs;
  let rewritten = false;
  const notes: string[] = [];

  for (const rule of rules) {
    for (const action of rule.actions) {
      const payloadJson = scrubPayloadJson({
        event: 'PreToolUse',
        toolName: opts.toolName,
        toolInput: currentArgs,
        sessionId: opts.base.sessionId,
        runId: opts.base.runId ?? null,
        worktree: opts.base.worktree,
        step: opts.base.step ?? 0,
        model: opts.base.model ?? null,
      });
      const res = await executeAction(opts.execShell, opts.base.worktree, action, payloadJson, opts.allowHttp === true);
      recordHookMetric('PreToolUse', action, res, opts.base.sessionId, { tool: opts.toolName });

      const parsed = tryParseHookJson(res.stdout);

      // Exit code 2 = explicit Claude-Code-style deterministic block.
      if (res.exitCode === 2 || parsed?.decision === 'block' || parsed?.decision === 'deny') {
        const why = parsed?.reason || res.stderr || res.stdout || `blocked by .digby/hooks.json PreToolUse hook`;
        return {
          kind: 'block',
          reason: `[tool REFUSED by .digby/hooks.json PreToolUse hook] ${why.slice(0, 600)}`,
        };
      }

      if (!res.ok) {
        if (action.failClosed) {
          return {
            kind: 'block',
            reason: `[tool REFUSED by fail-closed .digby/hooks.json PreToolUse hook] ${res.error || res.stderr || `exit ${res.exitCode}`}`,
          };
        }
        logger.info(`user-hooks: PreToolUse hook failed open on ${opts.toolName} (${res.error || `exit ${res.exitCode}`})`);
        continue;
      }

      if (parsed?.updatedInput) {
        const check = opts.validateArgs ? opts.validateArgs(parsed.updatedInput) : { ok: true };
        if (check.ok) {
          currentArgs = parsed.updatedInput;
          rewritten = true;
        } else {
          logger.info(`user-hooks: PreToolUse updatedInput rejected by schema on ${opts.toolName}: ${(check.errors ?? []).join('; ')}`);
        }
      }
      if (parsed?.additionalContext) notes.push(parsed.additionalContext);
    }
  }

  const additionalContext = notes.length ? notes.join('\n') : undefined;
  if (rewritten) return { kind: 'rewrite', args: currentArgs, ...(additionalContext ? { additionalContext } : {}) };
  return { kind: 'allow', ...(additionalContext ? { additionalContext } : {}) };
}

/**
 * Run all matching `PostToolUse` hooks sequentially on `modelFacingResult`.
 * Never mutates receipts or evidence; never throws.
 */
export async function runPostToolUseHooks(opts: {
  config: UserHooksConfig;
  execShell: ExecShellFn | null;
  base: UserHookBasePayload;
  toolName: string;
  toolArgs: Record<string, unknown>;
  toolOutput: string;
  allowHttp?: boolean;
}): Promise<PostToolUseOutcome> {
  const rules = opts.config.PostToolUse.filter((r) => toolMatchesHookMatcher(opts.toolName, r.matcher));
  if (!rules.length) return { output: opts.toolOutput, modified: false };

  let output = opts.toolOutput;
  let modified = false;
  const notes: string[] = [];

  for (const rule of rules) {
    for (const action of rule.actions) {
      const payloadJson = scrubPayloadJson({
        event: 'PostToolUse',
        toolName: opts.toolName,
        toolInput: opts.toolArgs,
        toolOutput: output.slice(0, 12_000),
        sessionId: opts.base.sessionId,
        runId: opts.base.runId ?? null,
        worktree: opts.base.worktree,
        step: opts.base.step ?? 0,
      });
      const res = await executeAction(opts.execShell, opts.base.worktree, action, payloadJson, opts.allowHttp === true);
      recordHookMetric('PostToolUse', action, res, opts.base.sessionId, { tool: opts.toolName });

      if (!res.ok) {
        logger.info(`user-hooks: PostToolUse hook failed open on ${opts.toolName} (${res.error || `exit ${res.exitCode}`})`);
        continue;
      }

      const parsed = tryParseHookJson(res.stdout);
      if (parsed?.updatedToolOutput !== undefined) {
        output = parsed.updatedToolOutput;
        modified = true;
      }
      if (parsed?.additionalContext) {
        notes.push(parsed.additionalContext);
      } else if (!parsed && res.stdout) {
        notes.push(res.stdout.slice(0, 800));
      }
    }
  }

  const additionalContext = notes.length ? notes.join('\n') : undefined;
  if (additionalContext) {
    output = `${output}\n\n[user hook — PostToolUse]\n${additionalContext}`;
    modified = true;
  }
  return { output, modified, ...(additionalContext ? { additionalContext } : {}) };
}

export interface LifecycleHooksResult {
  contexts: string[];
  blocked?: { reason: string };
}

/**
 * Run lifecycle hooks (`SessionStart`, `PreCompact`, `Stop`) and return both
 * collected `additionalContext` strings and any explicit block/failClosed verdict.
 * Never throws.
 */
export async function runLifecycleHooksDetailed(opts: {
  event: 'SessionStart' | 'PreCompact' | 'Stop';
  config: UserHooksConfig;
  execShell: ExecShellFn | null;
  base: UserHookBasePayload;
  allowHttp?: boolean;
  extra?: Record<string, unknown>;
}): Promise<LifecycleHooksResult> {
  const rules = opts.config[opts.event];
  if (!rules.length) return { contexts: [] };

  const contexts: string[] = [];
  for (const rule of rules) {
    for (const action of rule.actions) {
      const payloadJson = scrubPayloadJson({
        event: opts.event,
        sessionId: opts.base.sessionId,
        runId: opts.base.runId ?? null,
        worktree: opts.base.worktree,
        step: opts.base.step ?? 0,
        model: opts.base.model ?? null,
        ...(opts.extra ?? {}),
      });
      const res = await executeAction(opts.execShell, opts.base.worktree, action, payloadJson, opts.allowHttp === true);
      recordHookMetric(opts.event, action, res, opts.base.sessionId);

      const parsed = tryParseHookJson(res.stdout);
      if (res.exitCode === 2 || parsed?.decision === 'block' || parsed?.decision === 'deny') {
        const why = parsed?.reason || res.stderr || res.stdout || `blocked by .digby/hooks.json ${opts.event} hook`;
        return { contexts, blocked: { reason: why.slice(0, 600) } };
      }
      if (!res.ok) {
        if (action.failClosed) {
          const why = res.error || res.stderr || `exit ${res.exitCode}`;
          return { contexts, blocked: { reason: `fail-closed ${opts.event} hook error: ${why.slice(0, 600)}` } };
        }
        logger.info(`user-hooks: ${opts.event} hook failed open (${res.error || `exit ${res.exitCode}`})`);
        continue;
      }
      if (parsed?.additionalContext) contexts.push(parsed.additionalContext);
      else if (!parsed && res.stdout) contexts.push(res.stdout.slice(0, 1_200));
    }
  }
  return { contexts };
}

/**
 * Run lifecycle hooks (`SessionStart`, `PreCompact`, `Stop`).
 * Returns collected `additionalContext` strings (empty array when none). Never throws.
 */
export async function runLifecycleHooks(opts: {
  event: 'SessionStart' | 'PreCompact' | 'Stop';
  config: UserHooksConfig;
  execShell: ExecShellFn | null;
  base: UserHookBasePayload;
  allowHttp?: boolean;
  extra?: Record<string, unknown>;
}): Promise<string[]> {
  const res = await runLifecycleHooksDetailed(opts);
  return res.contexts;
}

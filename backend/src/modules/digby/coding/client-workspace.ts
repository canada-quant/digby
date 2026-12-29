/**
 * ENG-12 — the CLIENT WORKSPACE: a coding session whose workspace is the user's
 * LOCAL CHECKOUT, reached through the Digby CLI (`digby code --local`).
 *
 * The agent loop stays on the server. Every workspace operation a tool needs
 * (run a command, read / write / list a file, glob, grep, git) becomes a
 * WORKSPACE OP that rides the run's own event stream to the CLI, which runs it
 * inside the checkout root and POSTs the result back. This module is the thin
 * adapter between the two: it implements the surface the coding tools use today
 * (`execShell`, read / write file, `worktree` path semantics) on top of that
 * round trip, so it can become a "device" target of the coming Workspace
 * interface (ENG-11) without a rewrite. It owns no tool logic (that lives in
 * client-workspace-tools.ts) and never touches the server filesystem.
 *
 * WIRE SHAPE — the device-agent dispatch shape (imessage/agent-link.ts), reused:
 *   request  (worker → stream)   event 'workspace_op'
 *            { protocol, opId, clientId, method, params, timeoutMs }
 *   result   (CLI → web → worker) POST …/ops/:opId { clientId, ok, result?, error?, code? }
 *            → Redis list coding:clientws:res:<opId> → polled here (like imsg:res:<cmdId>).
 *   pending  coding:clientws:op:<opId> = { sessionId, clientId } — the web endpoint
 *            refuses a result for an op that is not pending for THAT session + client.
 *   presence coding:clientws:presence:<sessionId> = { clientId, local: true }, short TTL,
 *            refreshed by the CLI's open stream (code-cli.controller.ts).
 *
 * SAFETY (each pinned by client-workspace.eng12.test.ts):
 *  - an op is only ever addressed to the ONE client the run was started by
 *    (RunInput.clientWorkspace.clientId) and only while that client's presence
 *    says it opted into local mode — a CLI that did not pass --local never
 *    registers presence, so nothing is ever sent to it;
 *  - presence lost (the CLI exited, crashed, or lost the network past the grace)
 *    ⇒ the adapter latches DISCONNECTED: the pending op fails, no further op is
 *    sent, and onDisconnect stops the run;
 *  - every op has a bounded timeout (the CLI kills the command; the server stops
 *    waiting a little later) — CLIENT_OP_MAX_TIMEOUT_MS caps any request.
 *
 * Redis is loaded lazily (config/redis validates env at import) and is
 * injectable, so tests run the real loop against an in-memory store.
 */

import { randomUUID, createHash } from 'crypto';
import * as path from 'path';
import * as os from 'os';
import { promises as fsp } from 'fs';
import type { PermissionMode } from './tools';

export const CLIENT_WORKSPACE_PROTOCOL = 1;

/** Context-store namespace of the durable session flag (one row per client-workspace session). */
export const CLIENT_WORKSPACE_STORE_NS = ['coding', 'client-workspace'];
/** Context-store namespace mapping a checkout fingerprint to its folder (per user). */
export const CLIENT_CHECKOUT_STORE_NS = ['coding', 'client-checkouts'];

/** Presence TTL while the CLI's stream is open (refreshed every PRESENCE_REFRESH_MS). */
export const PRESENCE_TTL_SEC = 20;
export const PRESENCE_REFRESH_MS = 5_000;
/** Presence set by POST /run, before the CLI's stream attaches. */
export const PRESENCE_START_TTL_SEC = 45;
/** Presence left after the stream closes — a reconnect inside it keeps the run alive. */
export const PRESENCE_GRACE_SEC = 10;

/** Default and hard cap for one op (commands); file ops use CLIENT_FILE_OP_TIMEOUT_MS. */
export const CLIENT_OP_DEFAULT_TIMEOUT_MS = 300_000;
export const CLIENT_OP_MAX_TIMEOUT_MS = 600_000;
export const CLIENT_FILE_OP_TIMEOUT_MS = 30_000;
/** Extra time the server waits past an op's own timeout for the CLI's reply. */
export const CLIENT_OP_REPLY_GRACE_MS = 10_000;
const RESULT_TTL_SEC = 120;

export type ClientOpMethod = 'exec' | 'read' | 'write' | 'list' | 'glob' | 'grep' | 'git';
export const CLIENT_OP_METHODS: readonly ClientOpMethod[] = ['exec', 'read', 'write', 'list', 'glob', 'grep', 'git'];

/**
 * What a CLI run binds the session to — persisted in RunInput.clientWorkspace
 * (agent_runs.input), so a deploy-resumed attempt rebuilds the same adapter.
 */
export interface LocalWorkspaceHints {
  guideFiles?: string[];
  skillRoots?: string[];
}

export interface ClientWorkspaceBinding {
  v: 1;
  /** Random per CLI process; ops are addressed to it and results must carry it. */
  clientId: string;
  /** Display label of the checkout root on the user's machine (e.g. ~/src/app). */
  root: string;
  /** The checkout's directory name. */
  name: string;
  /** process.platform of the CLI host. */
  platform: string;
  /** Shell the CLI runs commands with (display / doctrine only). */
  shell?: string;
  /** The permission mode the user approved when the CLI started the session. */
  permissionAck: PermissionMode;
  /** The CLI's own per-command cap (≤ CLIENT_OP_MAX_TIMEOUT_MS). */
  opTimeoutMs: number;
  /** Optional allowlisted hints of present local guide/skill paths (avoids blind RPC probes). */
  localHints?: LocalWorkspaceHints;
}

/** The durable session flag (context store) — what makes a session a client-workspace session. */
export interface ClientWorkspaceFlag {
  v: 1;
  root: string;
  name: string;
  platform: string;
  hostname?: string;
  fingerprint: string;
  createdAt: string;
}

export interface ClientOpRequest {
  protocol: number;
  opId: string;
  clientId: string;
  method: ClientOpMethod;
  params: Record<string, unknown>;
  timeoutMs: number;
}

export interface ClientOpReply {
  ok: boolean;
  result?: any;
  error?: string;
  /** Machine-readable failure class: outside_root | symlink_escape | not_found | timeout | policy_denied | conflict | protected | too_large | binary | bad_request | internal | disconnected | cancelled. */
  code?: string;
}

/** The slice of node-redis the adapter uses — injectable for tests. */
export interface ClientWorkspaceStore {
  set(key: string, value: string, opts?: { EX?: number }): Promise<unknown>;
  get(key: string): Promise<string | null>;
  del(key: string): Promise<unknown>;
  rPush(key: string, value: string): Promise<unknown>;
  lPop(key: string): Promise<string | null>;
  expire(key: string, seconds: number): Promise<unknown>;
}

const PRESENCE_KEY = (sessionId: string) => `coding:clientws:presence:${sessionId}`;
const OP_KEY = (opId: string) => `coding:clientws:op:${opId}`;
const RES_KEY = (opId: string) => `coding:clientws:res:${opId}`;

let storeOverride: ClientWorkspaceStore | null = null;
/** Tests only: route every presence / op / result read+write through an in-memory store. */
export function setClientWorkspaceStoreForTests(store: ClientWorkspaceStore | null): void {
  storeOverride = store;
}
async function defaultStore(): Promise<ClientWorkspaceStore> {
  if (storeOverride) return storeOverride;
  const mod = await import('../../../config/redis');
  return mod.default as unknown as ClientWorkspaceStore;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// ── Binding validation ───────────────────────────────────────────────────────

const PERMISSION_MODES: readonly PermissionMode[] = ['auto', 'plan', 'ask'];

const ALLOWED_GUIDE_HINTS = new Set([
  'AGENTS.override.md', 'AGENTS.md', 'CLAUDE.md', 'GEMINI.md', '.gemini/GEMINI.md',
  '.github/copilot-instructions.md', '.digby/notes/learnings.md', '.digby/rules',
]);
const ALLOWED_SKILL_ROOT_HINTS = new Set([
  '.digby/skills', '.claude/skills', '.agents/skills', '.gemini/skills', '.cursor/skills',
  '.codex/skills', '.opencode/skills', '.windsurf/skills', '.github/skills',
]);

function parseLocalHints(raw: unknown): LocalWorkspaceHints | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  const guideFiles = Array.isArray(o.guideFiles)
    ? [...new Set(o.guideFiles.filter((x): x is string => typeof x === 'string' && ALLOWED_GUIDE_HINTS.has(x)))]
    : [];
  const skillRoots = Array.isArray(o.skillRoots)
    ? [...new Set(o.skillRoots.filter((x): x is string => typeof x === 'string' && ALLOWED_SKILL_ROOT_HINTS.has(x)))]
    : [];
  if (!guideFiles.length && !skillRoots.length) return undefined;
  return { ...(guideFiles.length ? { guideFiles } : {}), ...(skillRoots.length ? { skillRoots } : {}) };
}

/** Parse an untrusted binding (request body / persisted run input); null when malformed. */
export function parseClientWorkspaceBinding(raw: unknown): ClientWorkspaceBinding | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const str = (v: unknown, max: number) => (typeof v === 'string' && v.trim() && v.length <= max ? v.trim() : null);
  const clientId = str(r.clientId, 80);
  const root = str(r.root, 1000);
  const name = str(r.name, 200);
  const platform = str(r.platform, 40);
  if (!clientId || !/^[A-Za-z0-9_-]{8,80}$/.test(clientId) || !root || !name || !platform) return null;
  const permissionAck = PERMISSION_MODES.includes(r.permissionAck as PermissionMode) ? r.permissionAck as PermissionMode : null;
  if (!permissionAck) return null;
  const t = Number(r.opTimeoutMs);
  const opTimeoutMs = Number.isFinite(t) && t > 0 ? Math.min(Math.round(t), CLIENT_OP_MAX_TIMEOUT_MS) : CLIENT_OP_DEFAULT_TIMEOUT_MS;
  const shell = str(r.shell, 200) ?? undefined;
  const localHints = parseLocalHints(r.localHints);
  return { v: 1, clientId, root, name, platform, ...(shell ? { shell } : {}), permissionAck, opTimeoutMs, ...(localHints ? { localHints } : {}) };
}

// ── Presence (web side writes, worker side reads) ────────────────────────────

export interface ClientPresence { clientId: string; local: true; at: number }

export async function registerClientPresence(sessionId: string, clientId: string, ttlSec = PRESENCE_TTL_SEC, store?: ClientWorkspaceStore): Promise<void> {
  const s = store ?? await defaultStore();
  const value: ClientPresence = { clientId, local: true, at: Date.now() };
  await s.set(PRESENCE_KEY(sessionId), JSON.stringify(value), { EX: Math.max(1, Math.round(ttlSec)) });
}

export async function readClientPresence(sessionId: string, store?: ClientWorkspaceStore): Promise<ClientPresence | null> {
  const s = store ?? await defaultStore();
  const raw = await s.get(PRESENCE_KEY(sessionId)).catch(() => null);
  if (!raw) return null;
  try {
    const p = JSON.parse(raw);
    if (typeof p?.clientId === 'string' && p.local === true) return { clientId: p.clientId, local: true, at: Number(p.at) || 0 };
  } catch { /* malformed → absent */ }
  return null;
}

/**
 * The client is going away. `graceSec` > 0 leaves a short presence (a stream that
 * dropped may reconnect); 0 removes it at once (the CLI exited on purpose). Only
 * the client that owns the presence can shorten it.
 */
export async function releaseClientPresence(sessionId: string, clientId: string, graceSec = 0, store?: ClientWorkspaceStore): Promise<void> {
  const s = store ?? await defaultStore();
  const cur = await readClientPresence(sessionId, s);
  if (!cur || cur.clientId !== clientId) return;
  if (graceSec > 0) await s.expire(PRESENCE_KEY(sessionId), Math.round(graceSec));
  else await s.del(PRESENCE_KEY(sessionId));
}

/**
 * Web side of the result POST. 'ok' = queued for the waiting worker;
 * 'unknown' = no such pending op (expired, already answered, or never sent);
 * 'forbidden' = the op is pending for another session or client.
 */
export async function deliverClientOpReply(
  sessionId: string, clientId: string, opId: string, reply: ClientOpReply, store?: ClientWorkspaceStore,
): Promise<'ok' | 'unknown' | 'forbidden'> {
  const s = store ?? await defaultStore();
  const raw = await s.get(OP_KEY(opId)).catch(() => null);
  if (!raw) return 'unknown';
  let pending: { sessionId?: string; clientId?: string };
  try { pending = JSON.parse(raw); } catch { return 'unknown'; }
  if (pending.sessionId !== sessionId || pending.clientId !== clientId) return 'forbidden';
  const clean: ClientOpReply = reply.ok
    ? { ok: true, result: reply.result }
    : { ok: false, error: String(reply.error || 'the local client reported an error').slice(0, 4000), ...(reply.code ? { code: String(reply.code).slice(0, 40) } : {}) };
  await s.rPush(RES_KEY(opId), JSON.stringify(clean));
  await s.expire(RES_KEY(opId), RESULT_TTL_SEC);
  // One reply per op: a second POST finds nothing pending.
  await s.del(OP_KEY(opId));
  return 'ok';
}

// ── Errors ───────────────────────────────────────────────────────────────────

/** A workspace op that did not produce a result (the tool renders it as an infra failure). */
export class ClientOpError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'ClientOpError';
  }
}

// ── The adapter ──────────────────────────────────────────────────────────────

export interface ClientWorkspaceOptions {
  binding: ClientWorkspaceBinding;
  sessionId: string;
  runId?: string | null;
  /** The server-side scratch directory the harness treats as ctx.worktree (never the user's files). */
  worktree: string;
  /** The run-level emit (un-prefixed — a worker's ops must reach the CLI too). */
  emit: (type: string, data: any) => void;
  /** Called ONCE when the client is gone — the executor stops the run. */
  onDisconnect?: (reason: string) => void;
  /** The user pressed Stop: stop waiting for the in-flight op. */
  isCancelled?: () => boolean;
  /** False once the run finished — the presence watchdog retires itself. */
  isActive?: () => boolean;
  store?: ClientWorkspaceStore;
  /** Result poll cadence (the agent-link broker polls at 250 ms; ops are latency-sensitive). */
  pollMs?: number;
  /** Presence re-check cadence while an op is in flight and for the watchdog. */
  presenceCheckMs?: number;
  /** How long past an op's own timeout the server waits for the reply (default CLIENT_OP_REPLY_GRACE_MS). */
  replyGraceMs?: number;
}

export interface ExecOutcome { stdout: string; stderr: string; exitCode: number | null; timedOut: boolean; truncated?: boolean }

/** Tools that need the SERVER workspace (its mirror, container, index, or background rail) — not offered in local mode. */
export const CLIENT_UNAVAILABLE_TOOLS: ReadonlySet<string> = new Set([
  'git_push', 'open_pull_request', 'merge_pull_request', 'check_ci', 'verify',
  'start_background_process', 'read_process_output', 'wait_for_process_output', 'list_processes', 'stop_process',
  'lsp_diagnostics', 'lsp_definition', 'lsp_references', 'lsp_rename',
  'ast_search', 'ast_rewrite', 'view_image', 'rewind_to_step', 'search_code_semantic',
  'web_pipe', 'youtube_pipe', 'run_python',
]);

export class ClientWorkspace {
  readonly binding: ClientWorkspaceBinding;
  readonly sessionId: string;
  readonly worktree: string;
  private readonly emit: (type: string, data: any) => void;
  private readonly onDisconnect?: (reason: string) => void;
  private readonly isCancelled?: () => boolean;
  private readonly isActive?: () => boolean;
  private readonly storeOpt?: ClientWorkspaceStore;
  private readonly pollMs: number;
  private readonly presenceCheckMs: number;
  private readonly replyGraceMs: number;
  private disconnectedReason: string | null = null;
  private watch: ReturnType<typeof setInterval> | null = null;
  /** Ops sent / answered this run — surfaced in tests and the stop notice. */
  readonly stats = { sent: 0, answered: 0, failed: 0 };

  constructor(opts: ClientWorkspaceOptions) {
    this.binding = opts.binding;
    this.sessionId = opts.sessionId;
    this.worktree = path.resolve(opts.worktree);
    this.emit = opts.emit;
    this.onDisconnect = opts.onDisconnect;
    this.isCancelled = opts.isCancelled;
    this.isActive = opts.isActive;
    this.storeOpt = opts.store;
    this.pollMs = Math.max(10, opts.pollMs ?? 100);
    this.presenceCheckMs = Math.max(20, opts.presenceCheckMs ?? 2_000);
    this.replyGraceMs = Math.max(0, opts.replyGraceMs ?? CLIENT_OP_REPLY_GRACE_MS);
  }

  get root(): string { return this.binding.root; }
  get disconnected(): boolean { return this.disconnectedReason !== null; }

  private async store(): Promise<ClientWorkspaceStore> {
    return this.storeOpt ?? defaultStore();
  }

  /** Is the bound client present AND opted into local mode right now? */
  async clientPresent(): Promise<boolean> {
    const p = await readClientPresence(this.sessionId, await this.store()).catch(() => null);
    return !!p && p.local === true && p.clientId === this.binding.clientId;
  }

  /** Latch DISCONNECTED (idempotent) and tell the executor to stop the run. */
  markDisconnected(reason: string): void {
    if (this.disconnectedReason !== null) return;
    this.disconnectedReason = reason;
    this.stopWatch();
    try {
      this.emit('progress', { stage: 'client', message: `Local client disconnected (${reason}) — stopping the run; nothing further runs on your machine.` });
    } catch { /* emit is best-effort */ }
    try { this.onDisconnect?.(reason); } catch { /* the stop path must never throw into a tool */ }
  }

  /** Watch presence for the whole run, not only during ops: a run that is only thinking still stops promptly. */
  startPresenceWatch(): void {
    if (this.watch || this.disconnected) return;
    let checking = false;
    this.watch = setInterval(() => {
      if (checking) return;
      if (this.isActive && !this.isActive()) { this.stopWatch(); return; }
      checking = true;
      void this.clientPresent()
        .then((ok) => { if (!ok) this.markDisconnected('the Digby CLI is no longer connected'); })
        .catch(() => { /* a Redis hiccup is not a disconnect */ })
        .finally(() => { checking = false; });
    }, this.presenceCheckMs);
    (this.watch as any).unref?.();
  }

  stopWatch(): void {
    if (this.watch) clearInterval(this.watch);
    this.watch = null;
  }

  /**
   * ctx.worktree path semantics → a checkout-relative POSIX path. Accepts a
   * path relative to the checkout, an absolute path under the server-side
   * worktree (what resolveInside produces), or an absolute path under the
   * client's own root label. Anything else is outside the workspace.
   */
  toRelative(p: string | undefined | null): string {
    const raw = String(p ?? '').trim() || '.';
    const clientRoot = this.binding.root.replace(/[\\/]+$/, '');
    let rel: string;
    if (path.isAbsolute(raw) || /^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith('~')) {
      const abs = path.resolve(raw);
      if (abs === this.worktree || abs.startsWith(this.worktree + path.sep)) rel = path.relative(this.worktree, abs);
      else if (clientRoot && (raw === clientRoot || raw.startsWith(clientRoot + '/') || raw.startsWith(clientRoot + '\\'))) rel = raw.slice(clientRoot.length);
      else throw new ClientOpError('outside_root', `"${raw}" is outside the local checkout (${this.binding.root}). Use a path relative to the checkout root.`);
    } else {
      rel = raw;
    }
    const norm = path.posix.normalize(rel.replace(/\\/g, '/').replace(/^\/+/, '')) || '.';
    if (norm === '..' || norm.startsWith('../')) {
      throw new ClientOpError('outside_root', `"${raw}" escapes the local checkout (${this.binding.root}).`);
    }
    return norm === '' ? '.' : norm;
  }

  /** Send one op and await its reply. Throws ClientOpError when no reply arrives. */
  async request(method: ClientOpMethod, params: Record<string, unknown>, timeoutMs?: number): Promise<any> {
    if (this.disconnected) throw new ClientOpError('disconnected', `the local client is disconnected (${this.disconnectedReason}) — nothing was run`);
    const store = await this.store();
    // The ONE routing rule: an op goes only to the client this run was started
    // by, and only while it is present in local mode.
    if (!(await this.clientPresent())) {
      this.markDisconnected('the Digby CLI is not connected');
      throw new ClientOpError('disconnected', 'the Digby CLI that started this run is not connected — nothing was run');
    }
    const cap = method === 'exec' || method === 'git' ? this.binding.opTimeoutMs : CLIENT_FILE_OP_TIMEOUT_MS;
    const want = Number.isFinite(timeoutMs) && (timeoutMs as number) > 0 ? (timeoutMs as number) : cap;
    const opTimeout = Math.max(1_000, Math.min(want, cap, CLIENT_OP_MAX_TIMEOUT_MS));
    const opId = randomUUID();
    await store.set(OP_KEY(opId), JSON.stringify({ sessionId: this.sessionId, clientId: this.binding.clientId }), { EX: Math.ceil(opTimeout / 1000) + 60 });
    const req: ClientOpRequest = { protocol: CLIENT_WORKSPACE_PROTOCOL, opId, clientId: this.binding.clientId, method, params, timeoutMs: opTimeout };
    this.stats.sent++;
    this.emit('workspace_op', req);
    const deadline = Date.now() + opTimeout + this.replyGraceMs;
    let nextPresenceCheck = Date.now() + this.presenceCheckMs;
    try {
      for (;;) {
        const raw = await store.lPop(RES_KEY(opId)).catch(() => null);
        if (raw) {
          let reply: ClientOpReply;
          try { reply = JSON.parse(raw); } catch { throw new ClientOpError('internal', 'the local client sent an unreadable reply'); }
          this.stats.answered++;
          if (reply.ok) return reply.result ?? {};
          throw new ClientOpError(reply.code || 'client_error', reply.error || 'the local client reported an error');
        }
        if (this.isCancelled?.()) throw new ClientOpError('cancelled', 'the run was stopped');
        if (this.disconnected) throw new ClientOpError('disconnected', `the local client disconnected (${this.disconnectedReason})`);
        const now = Date.now();
        if (now >= deadline) throw new ClientOpError('timeout', `the local client did not answer within ${Math.round(opTimeout / 1000)}s`);
        if (now >= nextPresenceCheck) {
          nextPresenceCheck = now + this.presenceCheckMs;
          if (!(await this.clientPresent())) {
            this.markDisconnected('the Digby CLI disconnected mid-operation');
            throw new ClientOpError('disconnected', 'the Digby CLI disconnected before answering');
          }
        }
        await sleep(Math.min(this.pollMs, Math.max(1, deadline - now)));
      }
    } catch (err) {
      this.stats.failed++;
      throw err;
    } finally {
      await store.del(OP_KEY(opId)).catch(() => undefined);
    }
  }

  // ── The tool surface ───────────────────────────────────────────────────────

  /** Run a command in the checkout (cwd defaults to its root). */
  async exec(command: string, cwd?: string, timeoutMs?: number): Promise<ExecOutcome> {
    const r = await this.request('exec', { command, cwd: this.toRelative(cwd ?? '.') }, timeoutMs);
    return {
      stdout: String(r?.stdout ?? ''),
      stderr: String(r?.stderr ?? ''),
      exitCode: Number.isInteger(r?.exitCode) ? r.exitCode : null,
      timedOut: r?.timedOut === true,
      ...(r?.truncated ? { truncated: true } : {}),
    };
  }

  /**
   * ToolContext.execShell contract (agent.ts execInProcess): stdout + stderr,
   * with `[exit: N]` appended to stderr on a non-zero exit. Never throws — a
   * missing reply is reported in stderr like any exec-layer failure.
   */
  execShell = async (command: string, cwd?: string, timeoutMs?: number): Promise<{ stdout: string; stderr: string }> => {
    try {
      const r = await this.exec(command, cwd, timeoutMs);
      if (r.timedOut) return { stdout: r.stdout, stderr: `${r.stderr}\n[timed out — the local command was killed]\n[exit: 124]` };
      if (r.exitCode !== 0) return { stdout: r.stdout, stderr: `${r.stderr}\n[exit: ${r.exitCode ?? 'error'}]` };
      return { stdout: r.stdout, stderr: r.stderr };
    } catch (err: any) {
      return { stdout: '', stderr: `[local checkout] ${err?.message ?? err}\n[exit: error]` };
    }
  };

  async readFile(p: string): Promise<{ content: string; sha256: string; bytes: number }> {
    const r = await this.request('read', { path: this.toRelative(p) });
    const content = String(r?.content ?? '');
    return { content, sha256: typeof r?.sha256 === 'string' ? r.sha256 : sha256(content), bytes: Number(r?.bytes) || Buffer.byteLength(content) };
  }

  async writeFile(p: string, content: string, opts?: { ifMatchSha256?: string }): Promise<{ bytes: number; created: boolean }> {
    const r = await this.request('write', { path: this.toRelative(p), content, ...(opts?.ifMatchSha256 ? { ifMatchSha256: opts.ifMatchSha256 } : {}) });
    return { bytes: Number(r?.bytes) || Buffer.byteLength(content), created: r?.created === true };
  }

  async listDir(p: string): Promise<Array<{ name: string; type: string }>> {
    const r = await this.request('list', { path: this.toRelative(p) });
    return Array.isArray(r?.entries) ? r.entries.filter((e: any) => typeof e?.name === 'string').map((e: any) => ({ name: e.name, type: String(e.type || 'file') })) : [];
  }

  async glob(pattern: string, limit = 300): Promise<{ paths: string[]; truncated: boolean }> {
    const r = await this.request('glob', { pattern, limit });
    return { paths: Array.isArray(r?.paths) ? r.paths.map(String) : [], truncated: r?.truncated === true };
  }

  async grep(q: { pattern: string; ignoreCase?: boolean; path?: string; glob?: string; limit?: number }): Promise<{ matches: string[]; truncated: boolean }> {
    const r = await this.request('grep', {
      pattern: q.pattern, ignoreCase: q.ignoreCase === true, path: this.toRelative(q.path ?? '.'),
      ...(q.glob ? { glob: q.glob } : {}), limit: q.limit ?? 200, maxLineChars: 500,
    });
    return { matches: Array.isArray(r?.matches) ? r.matches.map(String) : [], truncated: r?.truncated === true };
  }

  /** git with an argv (no shell). The CLI only runs an allowlisted set of subcommands. */
  async git(args: string[], timeoutMs = 60_000): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
    const r = await this.request('git', { args: args.map(String) }, timeoutMs);
    return { stdout: String(r?.stdout ?? ''), stderr: String(r?.stderr ?? ''), exitCode: Number.isInteger(r?.exitCode) ? r.exitCode : null };
  }

  /**
   * The harness's worktree-progress fingerprint input (agent.ts worktreeDiffHash)
   * WITHOUT the server path's `git add -A -N`: read-only, it never touches the
   * user's index. '' when unavailable.
   */
  async diffFingerprintInput(): Promise<string> {
    try {
      const diff = await this.git(['diff', 'HEAD'], 20_000);
      const untracked = await this.git(['ls-files', '--others', '--exclude-standard'], 20_000);
      return `${diff.stdout}\n--untracked--\n${untracked.stdout}`;
    } catch {
      return '';
    }
  }

  /** Is this tool offered in local mode? (Its executor refuses a by-name call too.) */
  offersTool(name: string): boolean {
    return !CLIENT_UNAVAILABLE_TOOLS.has(name);
  }

  /** Appended to the system prompt of a local-checkout run (replaces the server [SHELL STATE] notes). */
  systemNote(): string {
    const b = this.binding;
    const shell = b.shell || (b.platform === 'win32' ? 'cmd.exe' : 'bash');
    return `\n\n[LOCAL CHECKOUT]\nThis session works on the user's OWN checkout "${b.name}" at ${b.root} on their ${platformLabel(b.platform)} machine, through the Digby CLI. Every file and shell tool runs THERE, as the user, with the user's permissions — not in a server sandbox.\n- Paths are relative to the checkout root (the shell's cwd). File tools refuse anything outside the checkout, including symlinks that point out of it.\n- Commands run in ${shell} on ${platformLabel(b.platform)}${b.platform === 'win32' ? ' — write Windows-compatible commands' : ''}. Each run_command is a fresh shell; the user's own PATH and tools are available. The user may restrict commands with an allow/deny list: a "[command REFUSED — local policy]" result means the user's policy blocked it — do not retry it, ask or work around it.\n- There are NO server-side extras here: no background processes, no dev-container, no push / pull-request / CI tools, no language servers. Commit locally with git_commit when asked; the user pushes.\n- Be conservative: this is a real machine. Never delete outside the task's scope, never touch files outside the checkout, never print or move secrets.`;
  }
}

function platformLabel(p: string): string {
  return p === 'darwin' ? 'macOS' : p === 'win32' ? 'Windows' : p === 'linux' ? 'Linux' : p;
}

export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** The server-side scratch directory a client-workspace run uses as ctx.worktree (never holds the user's files). */
export async function ensureClientScratchDir(sessionId: string): Promise<string> {
  const safe = String(sessionId).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80) || 'session';
  const dir = path.join(os.tmpdir(), 'digby-client-workspaces', safe);
  await fsp.mkdir(dir, { recursive: true });
  return dir;
}

// ── The run-start gate (run-executor) ────────────────────────────────────────

export type ClientWorkspaceGate =
  | { kind: 'none' }
  | { kind: 'refuse'; message: string }
  | { kind: 'client'; binding: ClientWorkspaceBinding; flag: ClientWorkspaceFlag };

/**
 * Decide how a claimed run may use its workspace. A client-workspace session
 * runs ONLY from the CLI that started the run, in the permission mode the user
 * approved there, while that CLI is connected; every other run of such a
 * session (a browser send, a schedule, a hook wake, a harness continuation) is
 * refused — it must never fall back to a server workspace the user did not ask
 * for. A server session never takes a client binding.
 */
export async function clientWorkspaceGate(
  session: { id: string; permissionMode: string },
  input: { clientWorkspace?: unknown } | null | undefined,
  deps: { readFlag?: (sessionId: string) => Promise<ClientWorkspaceFlag | null>; store?: ClientWorkspaceStore } = {},
): Promise<ClientWorkspaceGate> {
  const readFlag = deps.readFlag ?? readClientWorkspaceFlag;
  const flag = await readFlag(session.id).catch(() => null);
  const hasBinding = input?.clientWorkspace != null;
  if (!flag && !hasBinding) return { kind: 'none' };
  if (!flag) return { kind: 'refuse', message: 'This session runs in a server workspace, not on a local checkout — start it without --local.' };
  const binding = parseClientWorkspaceBinding(input?.clientWorkspace);
  if (!binding) {
    return { kind: 'refuse', message: `This session works on your local checkout "${flag.name}" (${flag.root}), so its runs start from the Digby CLI on that machine: digby code --local --resume ${session.id}` };
  }
  if (binding.permissionAck !== session.permissionMode) {
    return { kind: 'refuse', message: `The session's permission mode is now "${session.permissionMode}", but the Digby CLI approved "${binding.permissionAck}". Restart digby code to review and approve the new mode — nothing was run.` };
  }
  const presence = await readClientPresence(session.id, deps.store ?? await defaultStore()).catch(() => null);
  if (!presence || presence.clientId !== binding.clientId) {
    return { kind: 'refuse', message: 'The Digby CLI that started this run is no longer connected — nothing was run on your machine.' };
  }
  return { kind: 'client', binding, flag };
}

export async function readClientWorkspaceFlag(sessionId: string): Promise<ClientWorkspaceFlag | null> {
  const { storeGet } = await import('../memory/context-store');
  const v = await storeGet<ClientWorkspaceFlag>(CLIENT_WORKSPACE_STORE_NS, sessionId);
  return v && v.v === 1 && typeof v.root === 'string' ? v : null;
}

export async function readClientWorkspaceFlags(sessionIds: string[]): Promise<Map<string, ClientWorkspaceFlag>> {
  if (!sessionIds.length) return new Map();
  const { storeGetMany } = await import('../memory/context-store');
  const rows = await storeGetMany<ClientWorkspaceFlag>(CLIENT_WORKSPACE_STORE_NS, sessionIds);
  const out = new Map<string, ClientWorkspaceFlag>();
  for (const [k, v] of rows) if (v && v.v === 1) out.set(k, v);
  return out;
}

export async function writeClientWorkspaceFlag(sessionId: string, flag: ClientWorkspaceFlag): Promise<void> {
  const { storePut } = await import('../memory/context-store');
  await storePut(CLIENT_WORKSPACE_STORE_NS, sessionId, flag as unknown as Record<string, unknown>);
}

/**
 * digby acp — the Agent Client Protocol (agentclientprotocol.com) over stdio,
 * bridged onto a Digby Code LOCAL-CHECKOUT session.
 *
 * ACP is the editor protocol Zed and JetBrains speak natively: the editor
 * spawns this process, sends JSON-RPC 2.0 on stdin (one message per line) and
 * reads ours on stdout. This adapter lets such an editor drive Digby Code on
 * the project the editor has open.
 *
 * PORT (2026-11-20) of public 3e95242 (#80, backend/scripts/acp-server.mjs),
 * adapted for production:
 *  - AUTH: the saved CLI credentials (`digby login` — a scoped `dgt_` agent
 *    token with code:run, or DIGBY_URL / DIGBY_TOKEN), sent ONLY in the
 *    Authorization header. The public script put the raw bearer in the stream
 *    URL (`?token=`) — never here: URLs land in proxy and access logs.
 *  - SURFACE: the code:run CLI API (/api/digby/platform/code), the only
 *    agent-token surface that streams a USER-anchored run. The public script
 *    drove a plain chat through the browser's /stream route, which accepts a
 *    user JWT only; a chat send from an agent token is an AGENT-origin queued
 *    turn with no stream.
 *  - WORKSPACE: the editor's `cwd` becomes a local-checkout session, exactly
 *    `digby code --local <cwd>`: Digby's file and shell tools run in that
 *    checkout on this machine (realpath confinement, the default deny list,
 *    bounded op timeouts — local/executor.ts), the agent stays on the server.
 *  - APPROVALS: Ask mode (the default) turns every edit / command into an ACP
 *    `session/request_permission` the editor shows as buttons. Auto mode needs
 *    the explicit `--mode auto --yes` at launch — never a silent default.
 *
 * Methods (v1): initialize · session/new · session/prompt · session/cancel.
 * Events → session/update: text → agent_message_chunk · tool_call →
 * tool_call (pending) · tool_result → tool_call_update (completed / failed) ·
 * progress → agent_thought_chunk. Logs go to stderr; stdout is protocol only.
 */

import * as os from 'node:os';
import * as path from 'node:path';
import * as readline from 'node:readline';
import { Writable } from 'node:stream';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { ApiError, type DigbyApi, type ClientBinding } from '../api';
import { UsageError, PERMISSION_MODES, type PermissionMode, type SandboxMode } from '../args';
import { Approver, type Decision, type PermissionRequest, type UserQuestion } from '../approvals';
import { Renderer, summarizeArgs, summarizeResult } from '../render';
import { runTurn, type LocalContext } from '../session-runner';
import { LocalExecutor } from '../local/executor';
import { DEFAULT_DENY, validatePatterns } from '../local/policy';
import type { RunEvent } from '../sse';
import { VERSION } from '../version';
import { AuthError, connect, EXIT, type Io } from './common';

export const ACP_PROTOCOL_VERSION = 1;

export interface AcpOptions {
  mode?: PermissionMode;
  /** Required with --mode auto: the user confirms edits and commands may run without asking. */
  yes: boolean;
  allow: string[];
  deny: string[];
  noDefaultDeny: boolean;
  opTimeoutSec?: number;
  sandbox?: SandboxMode;
  trustProjectHooks?: boolean;
  verbose: boolean;
}

type Json = Record<string, any>;

/** A JSON-RPC 2.0 message off the wire (request, notification or response). */
interface RpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: any;
  result?: any;
  error?: { code: number; message: string };
}

/** The ACP tool-call kind for a Digby tool (display only). */
export function acpToolKind(name: string): string {
  if (name === 'read_file' || name === 'list_dir' || name === 'git_show' || name === 'git_log' || name === 'git_status' || name === 'git_diff') return 'read';
  if (name === 'write_file' || name === 'edit_file' || name === 'apply_patch' || name === 'git_commit') return 'edit';
  if (name === 'grep' || name === 'glob' || name === 'search_memory' || name === 'search_engine') return 'search';
  if (name === 'run_command') return 'execute';
  if (name === 'scrape_as_markdown' || name === 'web_pipe') return 'fetch';
  if (name === 'update_plan') return 'think';
  return 'other';
}

/** Prompt text from ACP content blocks: text, embedded resources (context) and resource links. */
export function promptText(blocks: unknown): string {
  if (!Array.isArray(blocks)) return '';
  const out: string[] = [];
  for (const b of blocks as Json[]) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'text' && typeof b.text === 'string') out.push(b.text);
    else if (b.type === 'resource' && b.resource && typeof b.resource.text === 'string') {
      out.push(`[context: ${String(b.resource.uri ?? 'resource')}]\n${b.resource.text}`);
    } else if (b.type === 'resource_link' && typeof b.uri === 'string') {
      out.push(`[file: ${b.uri}${b.name ? ` (${b.name})` : ''}]`);
    }
  }
  return out.join('\n\n').trim();
}

/** Writes JSON-RPC to the protocol stream (stdout) — one line per message. */
class Wire {
  private nextId = 1;
  private readonly pending = new Map<string | number, (m: RpcMessage) => void>();
  constructor(private readonly out: NodeJS.WritableStream) {}
  send(msg: Json): void { this.out.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`); }
  reply(id: RpcMessage['id'], result: unknown): void { this.send({ id, result }); }
  error(id: RpcMessage['id'], code: number, message: string): void { this.send({ id, error: { code, message } }); }
  notify(method: string, params: unknown): void { this.send({ method, params }); }
  /** A request TO the editor (session/request_permission); resolves with its response or immediately on abort. */
  request(method: string, params: unknown, signal?: AbortSignal): Promise<RpcMessage> {
    if (signal?.aborted) return Promise.resolve({ error: { code: -32000, message: 'cancelled' } });
    const id = `digby-${this.nextId++}`;
    return new Promise((resolve) => {
      const onAbort = () => {
        if (!this.pending.delete(id)) return;
        resolve({ error: { code: -32000, message: 'cancelled' } });
      };
      const finish = (msg: RpcMessage) => {
        signal?.removeEventListener('abort', onAbort);
        resolve(msg);
      };
      this.pending.set(id, finish);
      signal?.addEventListener('abort', onAbort, { once: true });
      this.send({ id, method, params });
    });
  }
  /** Route a response from the editor; true when it answered one of ours. */
  settle(msg: RpcMessage): boolean {
    if (msg.method !== undefined || msg.id === undefined || msg.id === null) return false;
    const resolve = this.pending.get(msg.id);
    if (!resolve) return false;
    this.pending.delete(msg.id);
    resolve(msg);
    return true;
  }
  /** Fail every outstanding request (the editor went away). */
  drain(): void {
    for (const resolve of this.pending.values()) resolve({ error: { code: -32000, message: 'closed' } });
    this.pending.clear();
  }
}

/** Maps one session's run events onto ACP session/update notifications. Never writes stdout itself. */
export class AcpRenderer extends Renderer {
  private seq = 0;
  private readonly openCalls = new Map<string, string[]>();
  private streamed = false;
  constructor(private readonly wire: { notify(method: string, params: unknown): void }, private readonly sessionId: string, log: NodeJS.WritableStream, env: NodeJS.ProcessEnv, verbose: boolean) {
    super({ out: log, err: log, env, json: false, noColor: true, verbose });
  }
  private update(update: Json): void { this.wire.notify('session/update', { sessionId: this.sessionId, update }); }
  override startTurn(): void { this.streamed = false; this.openCalls.clear(); }
  override event(e: RunEvent): void {
    const d = e.data ?? {};
    switch (e.type) {
      case 'text':
        if (typeof d.delta === 'string' && d.delta) {
          this.streamed = true;
          this.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: d.delta } });
        }
        return;
      case 'tool_call': {
        const name = String(d.name ?? 'tool');
        const id = `digby-tc-${++this.seq}`;
        const q = this.openCalls.get(name) ?? [];
        q.push(id);
        this.openCalls.set(name, q);
        const detail = summarizeArgs(name, d.args);
        this.update({ sessionUpdate: 'tool_call', toolCallId: id, title: detail ? `${name}: ${detail}` : name, kind: acpToolKind(name), status: 'pending', ...(d.args !== undefined ? { rawInput: d.args } : {}) });
        return;
      }
      case 'tool_result': {
        const name = String(d.name ?? 'tool');
        const id = this.openCalls.get(name)?.shift();
        if (!id) return;
        const r = summarizeResult(d.result);
        const text = typeof d.result === 'string' ? d.result.slice(0, 4000) : '';
        this.update({ sessionUpdate: 'tool_call_update', toolCallId: id, status: r.failed ? 'failed' : 'completed', ...(text ? { content: [{ type: 'content', content: { type: 'text', text } }] } : {}) });
        return;
      }
      case 'progress':
        if (typeof d.message === 'string' && d.message.trim()) {
          this.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: `${d.message.trim().slice(0, 500)}\n` } });
        }
        return;
      case 'complete':
        if (!this.streamed && typeof d.finalText === 'string' && d.finalText.trim()) {
          this.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: d.finalText.trim() } });
        }
        this.streamed = false;
        return;
      default:
        return;
    }
  }
}

/** Ask the EDITOR (session/request_permission) instead of a terminal. */
export class AcpApprover extends Approver {
  constructor(
    render: Renderer,
    private readonly wire: { request(method: string, params: unknown, signal?: AbortSignal): Promise<RpcMessage>; notify(method: string, params: unknown): void },
    private readonly sessionId: string,
    private readonly signal?: AbortSignal,
  ) {
    super(render, null);
  }
  override get interactive(): boolean { return true; }
  override async decide(req: PermissionRequest): Promise<Decision> {
    const detail = summarizeArgs(req.tool, req.args);
    const res = await this.wire.request('session/request_permission', {
      sessionId: this.sessionId,
      toolCall: {
        toolCallId: `digby-ap-${req.approvalId}`,
        title: `${req.tool}${detail ? `: ${detail}` : ''}${req.note ? ` (${req.note})` : ''}`,
        kind: acpToolKind(req.tool),
        status: 'pending',
        ...(req.args !== undefined ? { rawInput: req.args } : {}),
      },
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'always', name: 'Always allow this tool (this run)', kind: 'allow_always' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
    }, this.signal);
    const outcome = res.result?.outcome;
    if (outcome?.outcome === 'selected' && (outcome.optionId === 'allow' || outcome.optionId === 'always')) return outcome.optionId;
    return 'deny'; // cancelled, an unknown option, or no editor — never an implicit approval
  }
  override async answer(q: UserQuestion): Promise<string | null> {
    if (this.signal?.aborted) return null;
    const opts = Array.isArray(q.options) ? q.options.filter((o) => typeof o === 'string' && o.trim()) : [];
    if (opts.length) {
      const res = await this.wire.request('session/request_permission', {
        sessionId: this.sessionId,
        toolCall: { toolCallId: `digby-q-${q.questionId}`, title: q.question.slice(0, 500), kind: 'other', status: 'pending' },
        options: opts.slice(0, 12).map((o, i) => ({ optionId: `opt-${i}`, name: o.slice(0, 120), kind: 'allow_once' })),
      }, this.signal);
      if (this.signal?.aborted || res.error) return null;
      const picked = res.result?.outcome?.outcome === 'selected' ? /^opt-(\d+)$/.exec(String(res.result.outcome.optionId)) : null;
      if (picked) return opts[Number(picked[1])] ?? null;
    }
    if (this.signal?.aborted) return null;
    // ACP has no free-text question request: show it, and let the agent proceed on its judgement.
    this.wire.notify('session/update', { sessionId: this.sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: `Digby asked: ${q.question}\n` } } });
    return 'The user is working in an editor that cannot answer this inline. Proceed with the most reasonable choice and say which one you picked; the user can correct it in the next message.';
  }
}

interface AcpSession {
  id: string;
  mode: PermissionMode;
  local: LocalContext;
  current: AbortController | null;
}

const ACP_MODES = [
  { id: 'ask', name: 'Ask', description: 'Ask editor permission before every file edit or shell command.' },
  { id: 'plan', name: 'Plan', description: 'Read-only planning mode (no edits or shell execution).' },
  { id: 'auto', name: 'Auto', description: 'Execute edits and commands without asking (requires --yes).' },
] as const;

const ACP_COMMANDS = [
  { name: 'diff', description: 'Show working-tree git diff.' },
  { name: 'status', description: 'Show session mode, workspace root, and sandbox status.' },
] as const;

function gitOut(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, timeout: 5_000 }, (err, stdout) => resolve(err ? '' : String(stdout).trim()));
  });
}

function displayPath(p: string, home = os.homedir()): string {
  if (home && (p === home || p.startsWith(home + path.sep))) return `~${p.slice(home.length).split(path.sep).join('/')}`;
  return p;
}

/**
 * Run the ACP server until stdin closes. Resolves with the exit code.
 * `deps.connect` is a test seam (default: the saved CLI credentials).
 */
export async function acpCommand(opts: AcpOptions, io: Io, deps: { connect?: typeof connect } = {}): Promise<number> {
  const mode: PermissionMode = opts.mode ?? 'ask';
  if (mode === 'auto' && !opts.yes) {
    throw new UsageError('--mode auto lets Digby edit files and run commands in the editor\'s project WITHOUT asking — pass --yes to confirm (the default is ask: every edit and command needs the editor\'s approval)');
  }
  const log = io.stderr;
  const say = (s: string) => log.write(`digby acp: ${s}\n`);
  const wire = new Wire(io.stdout);
  const sessions = new Map<string, AcpSession>();
  let api: DigbyApi | null = null;
  let config: Awaited<ReturnType<typeof connect>>['config'] | null = null;

  const ensureApi = async (): Promise<DigbyApi> => {
    if (api) return api;
    const c = await (deps.connect ?? connect)(io);
    api = c.api;
    config = c.config;
    return api;
  };

  const buildLocalContext = async (cwd: string, sessionMode: PermissionMode): Promise<{ local: LocalContext; root: string; label: string; branch: string }> => {
    if (!cwd || !path.isAbsolute(cwd)) throw new UsageError('session needs an absolute cwd (the project the editor has open)');
    const allow = [...(config?.local?.allow ?? []), ...opts.allow];
    const deny = [...(opts.noDefaultDeny ? [] : DEFAULT_DENY), ...(config?.local?.deny ?? []), ...opts.deny];
    const bad = validatePatterns([...allow, ...deny]);
    if (bad) throw new UsageError(bad);
    const opTimeoutSec = Math.min(600, Math.max(1, opts.opTimeoutSec ?? config?.local?.opTimeoutSec ?? 300));
    let executor: LocalExecutor;
    try {
      executor = await LocalExecutor.create({
        root: cwd,
        policy: { allow, deny },
        opTimeoutMs: opTimeoutSec * 1000,
        sandbox: opts.sandbox ?? 'auto',
        trustProjectHooks: opts.trustProjectHooks === true,
        hooksDisabled: sessionMode === 'plan',
      });
      if ((opts.sandbox ?? 'auto') === 'on' && !executor.sandboxStatus.active) {
        throw new UsageError(`--sandbox on requested, but no kernel OS sandbox is available: ${executor.sandboxStatus.reason}`);
      }
    } catch (err: any) {
      throw new UsageError(err?.message ?? String(err));
    }
    const root = executor.root;
    const label = displayPath(root);
    const branch = await gitOut(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
    const binding: ClientBinding = {
      v: 1, clientId: randomUUID().replace(/-/g, ''), root: label, name: path.basename(root) || label,
      platform: process.platform, shell: executor.shellLabel, permissionAck: sessionMode, opTimeoutMs: opTimeoutSec * 1000,
    };
    return { local: { executor, binding }, root, label, branch };
  };

  const emitAvailableCommands = (sessionId: string) => {
    wire.notify('session/update', {
      sessionId,
      update: { sessionUpdate: 'available_commands_update', availableCommands: ACP_COMMANDS },
    });
  };

  const newSession = async (params: Json): Promise<Json> => {
    const cwd = typeof params?.cwd === 'string' ? params.cwd : '';
    const a = await ensureApi();
    const { local, root, label, branch } = await buildLocalContext(cwd, mode);
    const created = await a.createSession({
      title: `${local.binding.name} (editor)`, permissionMode: mode,
      local: {
        root: label, name: local.binding.name, platform: process.platform, hostname: os.hostname(),
        fingerprint: createHash('sha256').update(`${os.hostname()}:${root}`).digest('hex'),
        ...(branch && branch !== 'HEAD' ? { gitBranch: branch } : {}),
      },
    });
    sessions.set(created.id, { id: created.id, mode, local, current: null });
    say(`session ${created.id.slice(0, 8)} on ${label} (${mode} mode, sandbox: ${local.executor.sandboxStatus.reason})`);
    emitAvailableCommands(created.id);
    return {
      sessionId: created.id,
      modes: { currentModeId: mode, availableModes: ACP_MODES },
    };
  };

  const loadSession = async (params: Json): Promise<Json> => {
    const sessionId = String(params?.sessionId ?? '').trim();
    const cwd = typeof params?.cwd === 'string' ? params.cwd : '';
    if (!sessionId) throw Object.assign(new Error('session/load requires sessionId'), { rpcCode: -32602 });
    const a = await ensureApi();
    const existing = await a.getSession(sessionId);
    const sessionMode: PermissionMode = (PERMISSION_MODES as readonly string[]).includes(existing.permissionMode)
      ? (existing.permissionMode as PermissionMode)
      : mode;
    if (sessionMode === 'auto' && !opts.yes) {
      throw new UsageError('cannot load an auto-mode session without --yes');
    }
    const { local, label } = await buildLocalContext(cwd, sessionMode);
    sessions.set(existing.id, { id: existing.id, mode: sessionMode, local, current: null });
    say(`loaded session ${existing.id.slice(0, 8)} on ${label} (${sessionMode} mode)`);
    emitAvailableCommands(existing.id);
    return {
      sessionId: existing.id,
      modes: { currentModeId: sessionMode, availableModes: ACP_MODES },
    };
  };

  const setSessionMode = async (params: Json): Promise<Json> => {
    const sessionId = String(params?.sessionId ?? '').trim();
    const nextMode = String(params?.modeId ?? '').trim() as PermissionMode;
    const s = sessions.get(sessionId);
    if (!s) throw Object.assign(new Error(`unknown session ${sessionId}`), { rpcCode: -32602 });
    if (!(PERMISSION_MODES as readonly string[]).includes(nextMode)) {
      throw Object.assign(new Error(`invalid modeId "${nextMode}" (expected: ${PERMISSION_MODES.join(', ')})`), { rpcCode: -32602 });
    }
    if (nextMode === 'auto' && !opts.yes) {
      throw Object.assign(new Error('auto mode requires launching digby acp with --yes'), { rpcCode: -32602 });
    }
    s.mode = nextMode;
    s.local.binding.permissionAck = nextMode;
    s.local.executor.setHooksDisabled(nextMode === 'plan');
    wire.notify('session/update', {
      sessionId: s.id,
      update: { sessionUpdate: 'current_mode_update', currentModeId: nextMode },
    });
    return {};
  };

  const prompt = async (params: Json): Promise<Json> => {
    const a = await ensureApi();
    const s = sessions.get(String(params?.sessionId ?? ''));
    if (!s) throw Object.assign(new Error(`unknown session ${String(params?.sessionId ?? '')}`), { rpcCode: -32602 });
    if (s.current) throw Object.assign(new Error('a prompt is already running in this session — cancel it first'), { rpcCode: -32000 });
    const text = promptText(params?.prompt);
    if (!text) return { stopReason: 'end_turn' };
    // Handle advertised ACP slash commands locally instead of forwarding them to the LLM.
    const trimmedCmd = text.trim();
    if (trimmedCmd === '/status') {
      const statusText = [
        `Session: ${s.id}`,
        `Mode: ${s.mode}`,
        `Workspace: ${s.local.binding.root}`,
        `Sandbox: ${s.local.executor.sandboxStatus.reason} (active=${s.local.executor.sandboxStatus.active})`,
      ].join('\n');
      wire.notify('session/update', {
        sessionId: s.id,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: statusText } },
      });
      return { stopReason: 'end_turn' };
    }
    if (trimmedCmd === '/diff') {
      const diffOut = await gitOut(s.local.executor.root, ['diff', '--stat', '--patch']);
      const untracked = await gitOut(s.local.executor.root, ['ls-files', '--others', '--exclude-standard']);
      const parts: string[] = [];
      if (diffOut) parts.push(diffOut);
      if (untracked) parts.push(`Untracked:\n${untracked}`);
      const diffText = parts.length ? parts.join('\n\n') : '(working tree clean — no changes)';
      wire.notify('session/update', {
        sessionId: s.id,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: diffText } },
      });
      return { stopReason: 'end_turn' };
    }
    const ac = new AbortController();
    const render = new AcpRenderer(wire, s.id, log, io.env, opts.verbose);
    const approver = new AcpApprover(render, wire, s.id, ac.signal);
    s.current = ac;
    try {
      const r = await runTurn({ api: a, sessionId: s.id, message: text, render, approver, local: s.local, signal: ac.signal });
      if (r.ok) return { stopReason: 'end_turn' };
      if (r.status === 'stopped') return { stopReason: 'cancelled' };
      throw Object.assign(new Error(r.message || `the run ended: ${r.status}`), { rpcCode: -32000 });
    } finally {
      s.current = null;
    }
  };

  const shutdown = async () => {
    wire.drain();
    const list = [...sessions.values()];
    sessions.clear();
    await Promise.allSettled(list.map(async (s) => {
      s.current?.abort();
      s.local.executor.killAll();
      if (api) await api.releaseClient(s.id, s.local.binding.clientId).catch(() => undefined);
    }));
  };

  const handle = (msg: RpcMessage): void => {
    if (wire.settle(msg)) return;
    const { id, method, params } = msg;
    if (typeof method !== 'string') return;
    const isRequest = id !== undefined && id !== null;
    const run = (fn: () => Promise<unknown>) => {
      fn().then(
        (result) => { if (isRequest) wire.reply(id, result); },
        (err: any) => {
          if (!isRequest) return;
          const code = typeof err?.rpcCode === 'number'
            ? err.rpcCode
            : err instanceof UsageError
              ? -32602
              : err instanceof AuthError || (err instanceof ApiError && (err.status === 401 || err.status === 403))
                ? -32001
                : -32603;
          wire.error(id, code, String(err?.message ?? err));
        },
      );
    };
    switch (method) {
      case 'initialize':
        run(async () => ({
          protocolVersion: ACP_PROTOCOL_VERSION,
          agentCapabilities: { loadSession: true, promptCapabilities: { image: false, audio: false, embeddedContext: true } },
          agentInfo: { name: 'digby', title: 'Digby Code', version: VERSION },
          authMethods: [],
        }));
        return;
      case 'session/new':
        run(() => newSession(params));
        return;
      case 'session/load':
        run(() => loadSession(params));
        return;
      case 'session/set_mode':
        run(() => setSessionMode(params));
        return;
      case 'session/prompt':
        run(() => prompt(params));
        return;
      case 'session/cancel': {
        const s = sessions.get(String(params?.sessionId ?? ''));
        s?.current?.abort();
        return;
      }
      default:
        if (isRequest) wire.error(id, -32601, `method ${method} is not implemented (digby acp: initialize, session/new, session/load, session/set_mode, session/prompt, session/cancel)`);
    }
  };

  say(`ready (protocol ${ACP_PROTOCOL_VERSION}, ${mode} mode) — speaking ACP on stdio`);
  await new Promise<void>((resolve) => {
    const lines = readline.createInterface({ input: io.stdin, terminal: false });
    lines.on('line', (line) => {
      const t = line.trim();
      if (!t) return;
      let msg: RpcMessage;
      try { msg = JSON.parse(t); } catch { wire.error(null, -32700, 'parse error'); return; }
      if (!msg || typeof msg !== 'object') return;
      handle(msg);
    });
    lines.on('close', () => resolve());
  });
  await shutdown();
  return EXIT.ok;
}

/** A writable that swallows everything (tests / quiet logs). */
export const nullStream = (): NodeJS.WritableStream => new Writable({ write(_c, _e, cb) { cb(); } });

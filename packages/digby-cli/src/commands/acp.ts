/**
 * digby acp — Full-Spec Agent Client Protocol (agentclientprotocol.com) over stdio,
 * bridged onto Digby Code LOCAL-CHECKOUT sessions.
 *
 * Methods:
 *   initialize · session/new · session/load · session/list · session/resume ·
 *   session/fork · session/close · session/set_mode · session/set_model ·
 *   session/prompt (text, resources, images, concurrent queue/steer) · session/cancel
 *
 * Security & UX:
 *   - Pre-edit inline diff approval (`buildEditDiffContent`) on write_file/edit_file/apply_patch
 *   - Fail-closed sensitive-path guard (`isSensitiveAutoApprovePath`) checking BOTH literal
 *     path segments AND symlink-resolved targets (.git, .ssh, .env*, id_rsa, id_ed25519)
 *   - Structured `elicitation/create` JSON Schema form elicitation with clean fallback to
 *     `session/request_permission` when the editor doesn't advertise `elicitation.form`
 *   - `available_commands_update` + `usage_update` context telemetry
 *   - Token rides ONLY in the Authorization header, never in URLs.
 */

import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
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
import { probeLocalWorkspaceHints } from '../local/hints';
import { DEFAULT_DENY, validatePatterns } from '../local/policy';
import { TurnSnapshotStore } from '../local/snapshots';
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
  profile?: string;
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

export interface AcpImageBlock {
  mimeType: string;
  data: string;
  uri?: string;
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

/** Extract text + image content blocks from an ACP `session/prompt` payload. Pure. */
export function extractPromptBlocks(blocks: unknown): { text: string; images: AcpImageBlock[] } {
  const text = promptText(blocks);
  const images: AcpImageBlock[] = [];
  if (Array.isArray(blocks)) {
    for (const b of blocks as Json[]) {
      if (!b || typeof b !== 'object' || b.type !== 'image') continue;
      const data = typeof b.data === 'string' ? b.data.trim() : '';
      const uri = typeof b.uri === 'string' ? b.uri.trim() : undefined;
      if (!data && !uri) continue;
      const mimeType = typeof b.mimeType === 'string' && b.mimeType.trim() ? b.mimeType.trim() : 'image/png';
      images.push({ mimeType, data, ...(uri ? { uri } : {}) });
    }
  }
  return { text, images };
}

// ── Pre-edit inline diff approval & fail-closed sensitive-path guard ─────────

const SENSITIVE_DIR_SEGMENTS = new Set(['.git', '.ssh']);
const SENSITIVE_EXACT_NAMES = new Set(['id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa', 'authorized_keys', 'known_hosts']);

function lexicalPathIsSensitive(candidate: string): boolean {
  const normalized = candidate.replace(/\\/g, '/');
  const parts = normalized.split('/').filter(Boolean);
  for (const seg of parts) {
    const lower = seg.toLowerCase();
    if (SENSITIVE_DIR_SEGMENTS.has(lower)) return true;
  }
  const base = (parts[parts.length - 1] ?? '').toLowerCase();
  if (!base) return false;
  if (SENSITIVE_EXACT_NAMES.has(base)) return true;
  if (base === '.env' || base.startsWith('.env.')) return true;
  return false;
}

function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  return p;
}

/**
 * Fail-closed sensitive-path guard for edit auto-approval.
 * Checks BOTH the literal path as written AND the symlink-resolved target (or
 * nearest existing ancestor for not-yet-created files). Any unresolvable or
 * cyclic symlink fails CLOSED (`true`, meaning: never silently auto-approve).
 */
export function isSensitiveAutoApprovePath(targetPath: string, rootDir?: string): boolean {
  const raw = String(targetPath ?? '').trim();
  if (!raw || raw.includes('\0')) return true;
  const expanded = expandHome(raw);
  if (lexicalPathIsSensitive(expanded)) return true;

  const abs = rootDir ? path.resolve(rootDir, expanded) : path.resolve(expanded);
  if (lexicalPathIsSensitive(abs)) return true;

  try {
    const real = realpathSync(abs);
    return lexicalPathIsSensitive(real);
  } catch (err: any) {
    // Non-ENOENT errors (ELOOP cyclic symlink, EACCES, ENOTDIR) fail closed.
    if (err?.code !== 'ENOENT') return true;
    // Check if the final component itself is a dangling symlink — fail closed!
    try {
      const lst = lstatSync(abs);
      if (lst.isSymbolicLink()) return true;
    } catch { /* truly absent */ }
    // Resolve the nearest existing ancestor to catch symlinked parent dirs (e.g. `link/.env` or `link -> ~/.ssh`).
    let dir = path.dirname(abs);
    const tail: string[] = [path.basename(abs)];
    for (;;) {
      try {
        const realDir = realpathSync(dir);
        return lexicalPathIsSensitive(path.join(realDir, ...tail.reverse()));
      } catch (e: any) {
        if (e?.code !== 'ENOENT') return true;
        try {
          if (lstatSync(dir).isSymbolicLink()) return true;
        } catch { /* absent */ }
        const parent = path.dirname(dir);
        if (parent === dir) return true;
        tail.push(path.basename(dir));
        dir = parent;
      }
    }
  }
}

export interface AcpDiffContent {
  type: 'diff';
  path: string;
  oldText: string | null;
  newText: string;
}

const EDIT_DIFF_TOOLS = new Set(['write_file', 'edit_file', 'apply_patch']);

/**
 * Build an ACP inline diff content payload `{ type: 'diff', path, oldText, newText }`
 * for `write_file`, `edit_file`, and `apply_patch` permission requests.
 * Returns `null` for non-edit tools or when no proposed edit content is available.
 */
export function buildEditDiffContent(tool: string, args: any, workspaceRoot?: string): AcpDiffContent | null {
  if (!EDIT_DIFF_TOOLS.has(tool) || !args || typeof args !== 'object') return null;

  const readExisting = (relOrAbs: string): { displayPath: string; oldText: string | null } => {
    const abs = workspaceRoot ? path.resolve(workspaceRoot, relOrAbs) : path.resolve(relOrAbs);
    let oldText: string | null = null;
    try {
      if (existsSync(abs) && lstatSync(abs).isFile()) {
        oldText = readFileSync(abs, 'utf8');
      }
    } catch {
      oldText = null;
    }
    return { displayPath: abs, oldText };
  };

  if (tool === 'write_file') {
    const rawPath = typeof args.path === 'string' ? args.path.trim() : '';
    if (!rawPath || typeof args.content !== 'string') return null;
    const { displayPath, oldText } = readExisting(rawPath);
    return { type: 'diff', path: displayPath, oldText, newText: args.content };
  }

  if (tool === 'edit_file') {
    const rawPath = typeof args.path === 'string' ? args.path.trim() : '';
    const oldStr = typeof args.old_string === 'string' ? args.old_string : typeof args.oldText === 'string' ? args.oldText : null;
    const newStr = typeof args.new_string === 'string' ? args.new_string : typeof args.newText === 'string' ? args.newText : null;
    if (!rawPath || oldStr === null || newStr === null) return null;
    const { displayPath, oldText } = readExisting(rawPath);
    if (oldText !== null && oldText.includes(oldStr)) {
      const updated = args.replace_all === true ? oldText.split(oldStr).join(newStr) : oldText.replace(oldStr, newStr);
      return { type: 'diff', path: displayPath, oldText, newText: updated };
    }
    return { type: 'diff', path: displayPath, oldText: oldStr, newText: newStr };
  }

  if (tool === 'apply_patch') {
    const patchBody = typeof args.patch === 'string' ? args.patch : '';
    const firstEdit = Array.isArray(args.edits) && args.edits[0] && typeof args.edits[0] === 'object' ? args.edits[0] : null;
    const rawPath = typeof args.path === 'string' && args.path.trim()
      ? args.path.trim()
      : typeof firstEdit?.path === 'string'
        ? firstEdit.path.trim()
        : '';
    if (!rawPath) return null;
    const { displayPath, oldText } = readExisting(rawPath);
    const newText = patchBody || (typeof firstEdit?.new_string === 'string' ? firstEdit.new_string : JSON.stringify(args.edits ?? []));
    return { type: 'diff', path: displayPath, oldText, newText };
  }

  return null;
}

/** Extract all file paths an edit tool call intends to touch. */
function extractEditTargetPaths(tool: string, args: any): string[] {
  if (!args || typeof args !== 'object') return [];
  const out: string[] = [];
  if (typeof args.path === 'string' && args.path.trim()) out.push(args.path.trim());
  if (tool === 'apply_patch' && Array.isArray(args.edits)) {
    for (const e of args.edits) {
      if (e && typeof e.path === 'string' && e.path.trim()) out.push(e.path.trim());
    }
  }
  return out;
}

/**
 * Determine whether an edit permission request may be auto-approved under `mode`.
 * Always returns `false` in `ask`/`plan` mode OR whenever ANY target path triggers
 * `isSensitiveAutoApprovePath` (fail-closed against secrets/.git/.ssh/.env*).
 */
export function shouldAutoApproveEdit(
  req: { tool: string; args?: any },
  mode: PermissionMode | 'accept_edits',
  workspaceRoot?: string,
): boolean {
  if (mode !== 'auto' && mode !== 'accept_edits') return false;
  if (!EDIT_DIFF_TOOLS.has(req.tool)) return mode === 'auto';
  const targets = extractEditTargetPaths(req.tool, req.args);
  if (!targets.length) return false;
  return targets.every((t) => !isSensitiveAutoApprovePath(t, workspaceRoot));
}

// ── Structured `elicitation/create` JSON Schema form elicitation ─────────────

export const ACP_ELICITATION_METHOD = 'elicitation/create';

/** True when the ACP editor advertised `elicitation.form` in `initialize`. Pure. */
export function clientSupportsFormElicitation(initializeParams: unknown): boolean {
  if (!initializeParams || typeof initializeParams !== 'object') return false;
  const p = initializeParams as Record<string, unknown>;
  for (const key of ['clientCapabilities', 'capabilities']) {
    const caps = p[key];
    if (!caps || typeof caps !== 'object') continue;
    const elic = (caps as Record<string, unknown>).elicitation;
    if (elic && typeof elic === 'object' && (elic as Record<string, unknown>).form !== undefined && (elic as Record<string, unknown>).form !== null) {
      return true;
    }
  }
  return false;
}

/** Build an ACP `elicitation/create` JSON Schema form request for a `UserQuestion`. Pure. */
export function buildElicitationRequest(sessionId: string, q: UserQuestion & { multiSelect?: boolean }): Json {
  const opts = Array.isArray(q.options) ? q.options.filter((o): o is string => typeof o === 'string' && Boolean(o.trim())) : [];
  let answerSchema: Json = { type: 'string' };
  if (opts.length) {
    answerSchema = q.multiSelect
      ? { type: 'array', items: { type: 'string', enum: opts } }
      : { type: 'string', enum: opts };
  }
  return {
    sessionId,
    mode: 'form',
    message: q.question,
    requestedSchema: {
      type: 'object',
      properties: { answer: answerSchema },
      required: ['answer'],
    },
  };
}

/** Decode an editor's `elicitation/create` response. Returns string answer, `''` on decline/cancel, or `null` if invalid. Pure. */
export function parseElicitationResponse(response: unknown): string | null {
  if (!response || typeof response !== 'object') return null;
  const r = response as Record<string, unknown>;
  const action = r.action;
  if (action !== 'accept' && action !== 'decline' && action !== 'cancel') return null;
  if (action !== 'accept') return '';
  const content = r.content;
  if (!content || typeof content !== 'object') return null;
  const ans = (content as Record<string, unknown>).answer;
  if (typeof ans === 'string') return ans;
  if (Array.isArray(ans) && ans.every((item) => typeof item === 'string')) return ans.join(', ');
  return null;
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
  /** A request TO the editor (session/request_permission, elicitation/create); resolves with its response or immediately on abort. */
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
  private emitUsage(raw: Json): void {
    const used = typeof raw.usedTokens === 'number' ? raw.usedTokens
      : typeof raw.used === 'number' ? raw.used
      : typeof raw.totalTokens === 'number' ? raw.totalTokens
      : (typeof raw.inputTokens === 'number' || typeof raw.outputTokens === 'number')
        ? (Number(raw.inputTokens ?? 0) + Number(raw.outputTokens ?? 0))
        : null;
    const size = typeof raw.contextSize === 'number' ? raw.contextSize
      : typeof raw.maxTokens === 'number' ? raw.maxTokens
      : typeof raw.size === 'number' ? raw.size
      : null;
    if (used === null && size === null) return;
    this.update({
      sessionUpdate: 'usage_update',
      ...(used !== null ? { used } : {}),
      ...(size !== null ? { size } : {}),
      ...(typeof raw.cost === 'number' ? { cost: { amount: raw.cost, currency: 'USD' } } : {}),
    });
  }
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
      case 'context':
      case 'usage':
        this.emitUsage(d);
        return;
      case 'complete':
        if (d.usage && typeof d.usage === 'object') this.emitUsage(d.usage);
        else this.emitUsage(d);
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

/** Ask the EDITOR (`session/request_permission` + `elicitation/create`) instead of a terminal. */
export class AcpApprover extends Approver {
  constructor(
    render: Renderer,
    private readonly wire: { request(method: string, params: unknown, signal?: AbortSignal): Promise<RpcMessage>; notify(method: string, params: unknown): void },
    private readonly sessionId: string,
    private readonly signal?: AbortSignal,
    private readonly opts: { workspaceRoot?: string; supportsFormElicitation?: boolean; mode?: PermissionMode } = {},
  ) {
    super(render, null);
  }
  override get interactive(): boolean { return true; }
  override async decide(req: PermissionRequest): Promise<Decision> {
    // Auto-approve non-sensitive edits only when explicitly in auto mode; sensitive paths ALWAYS prompt!
    if (this.opts.mode === 'auto' && shouldAutoApproveEdit(req, 'auto', this.opts.workspaceRoot)) {
      return 'allow';
    }
    const detail = summarizeArgs(req.tool, req.args);
    const diff = buildEditDiffContent(req.tool, req.args, this.opts.workspaceRoot);
    const sensitiveNote = EDIT_DIFF_TOOLS.has(req.tool) && extractEditTargetPaths(req.tool, req.args).some((p) => isSensitiveAutoApprovePath(p, this.opts.workspaceRoot))
      ? ' [sensitive path]'
      : '';
    const res = await this.wire.request('session/request_permission', {
      sessionId: this.sessionId,
      toolCall: {
        toolCallId: `digby-ap-${req.approvalId}`,
        title: `${req.tool}${detail ? `: ${detail}` : ''}${req.note ? ` (${req.note})` : ''}${sensitiveNote}`,
        kind: acpToolKind(req.tool),
        status: 'pending',
        ...(diff ? { content: [diff] } : {}),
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
    // Structured JSON Schema form elicitation when the editor advertises `elicitation.form`.
    if (this.opts.supportsFormElicitation) {
      const formRes = await this.wire.request(ACP_ELICITATION_METHOD, buildElicitationRequest(this.sessionId, q), this.signal);
      if (this.signal?.aborted) return null;
      if (!formRes.error) {
        const parsed = parseElicitationResponse(formRes.result);
        if (parsed !== null) return parsed;
      }
      // Fall through cleanly to session/request_permission if editor rejected elicitation/create.
    }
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
    this.wire.notify('session/update', { sessionId: this.sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: `Digby asked: ${q.question}\n` } } });
    return 'The user is working in an editor that cannot answer this inline. Proceed with the most reasonable choice and say which one you picked; the user can correct it in the next message.';
  }
}

interface QueuedPrompt {
  params: Json;
  steer: boolean;
  resolve: (result: Json) => void;
  reject: (err: unknown) => void;
}

interface AcpSession {
  id: string;
  title: string;
  cwd: string;
  mode: PermissionMode;
  model: string;
  updatedAt: string;
  local: LocalContext;
  snapshots: TurnSnapshotStore;
  current: AbortController | null;
  queue: QueuedPrompt[];
}

const ACP_MODES = [
  { id: 'ask', name: 'Ask', description: 'Ask editor permission before every file edit or shell command.' },
  { id: 'plan', name: 'Plan', description: 'Read-only planning mode (no edits or shell execution).' },
  { id: 'auto', name: 'Auto', description: 'Execute edits and commands without asking (requires --yes; sensitive paths still ask).' },
] as const;

export const ACP_COMMANDS = [
  { name: 'help', description: 'Show available ACP slash commands.' },
  { name: 'model', description: 'Show or switch the active coding model.' },
  { name: 'mode', description: 'Show or switch the permission mode (ask | plan | auto).' },
  { name: 'diff', description: 'Show working-tree git diff.' },
  { name: 'rewind', description: 'Restore files to a pre-turn snapshot (/rewind [list|N]).' },
  { name: 'status', description: 'Show session mode, model, workspace root, and sandbox status.' },
  { name: 'steer', description: 'Prioritize a steering instruction ahead of queued prompts.' },
  { name: 'queue', description: 'Inspect queued prompts waiting for the current turn.' },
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
  let supportsFormElicitation = false;

  const ensureApi = async (): Promise<DigbyApi> => {
    if (api) return api;
    const c = await (deps.connect ?? connect)(io, { profile: opts.profile });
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
    const localHints = probeLocalWorkspaceHints(root);
    const binding: ClientBinding = {
      v: 1, clientId: randomUUID().replace(/-/g, ''), root: label, name: path.basename(root) || label,
      platform: process.platform, shell: executor.shellLabel, permissionAck: sessionMode, opTimeoutMs: opTimeoutSec * 1000,
      ...(localHints ? { localHints } : {}),
    };
    return { local: { executor, binding }, root, label, branch };
  };

  const emitAvailableCommands = (sessionId: string) => {
    wire.notify('session/update', {
      sessionId,
      update: { sessionUpdate: 'available_commands_update', availableCommands: ACP_COMMANDS },
    });
  };

  const sendTextChunk = (sessionId: string, text: string) => {
    wire.notify('session/update', {
      sessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
    });
  };

  const newSession = async (params: Json): Promise<Json> => {
    const cwd = typeof params?.cwd === 'string' ? params.cwd : '';
    const requestedModel = typeof params?.model === 'string' ? params.model.trim() : '';
    const a = await ensureApi();
    const { local, root, label, branch } = await buildLocalContext(cwd, mode);
    const created = await a.createSession({
      title: `${local.binding.name} (editor)`, permissionMode: mode,
      ...(requestedModel ? { model: requestedModel } : {}),
      local: {
        root: label, name: local.binding.name, platform: process.platform, hostname: os.hostname(),
        fingerprint: createHash('sha256').update(`${os.hostname()}:${root}`).digest('hex'),
        ...(branch && branch !== 'HEAD' ? { gitBranch: branch } : {}),
      },
    });
    const sessionModel = created.model || requestedModel || 'default';
    sessions.set(created.id, {
      id: created.id,
      title: created.title || `${local.binding.name} (editor)`,
      cwd: root,
      mode,
      model: sessionModel,
      updatedAt: created.updatedAt || new Date().toISOString(),
      local,
      snapshots: new TurnSnapshotStore(root),
      current: null,
      queue: [],
    });
    say(`session ${created.id.slice(0, 8)} on ${label} (${mode} mode, sandbox: ${local.executor.sandboxStatus.reason})`);
    emitAvailableCommands(created.id);
    return {
      sessionId: created.id,
      modes: { currentModeId: mode, availableModes: ACP_MODES },
      models: { currentModelId: sessionModel },
    };
  };

  const attachExistingSession = async (params: Json, verb: 'load' | 'resume'): Promise<Json> => {
    const sessionId = String(params?.sessionId ?? '').trim();
    const cwd = typeof params?.cwd === 'string' ? params.cwd : '';
    if (!sessionId) throw Object.assign(new Error(`session/${verb} requires sessionId`), { rpcCode: -32602 });
    const a = await ensureApi();
    const existing = await a.getSession(sessionId);
    const sessionMode: PermissionMode = (PERMISSION_MODES as readonly string[]).includes(existing.permissionMode)
      ? (existing.permissionMode as PermissionMode)
      : mode;
    if (sessionMode === 'auto' && !opts.yes) {
      throw new UsageError(`cannot ${verb} an auto-mode session without --yes`);
    }
    const { local, root, label } = await buildLocalContext(cwd, sessionMode);
    const sessionModel = existing.model || 'default';
    sessions.set(existing.id, {
      id: existing.id,
      title: existing.title || `${local.binding.name} (editor)`,
      cwd: root,
      mode: sessionMode,
      model: sessionModel,
      updatedAt: existing.updatedAt || new Date().toISOString(),
      local,
      snapshots: new TurnSnapshotStore(root),
      current: null,
      queue: [],
    });
    say(`${verb === 'load' ? 'loaded' : 'resumed'} session ${existing.id.slice(0, 8)} on ${label} (${sessionMode} mode)`);
    emitAvailableCommands(existing.id);
    return {
      sessionId: existing.id,
      modes: { currentModeId: sessionMode, availableModes: ACP_MODES },
      models: { currentModelId: sessionModel },
    };
  };

  const listSessions = async (params: Json): Promise<Json> => {
    const cwdFilter = typeof params?.cwd === 'string' && params.cwd.trim() ? params.cwd.trim() : undefined;
    const rawLimit = typeof params?.limit === 'number' && Number.isFinite(params.limit) ? Math.floor(params.limit) : 20;
    const limit = Math.max(1, Math.min(100, rawLimit));
    const offset = typeof params?.cursor === 'string' && /^\d+$/.test(params.cursor) ? Number(params.cursor) : 0;

    const byId = new Map<string, { sessionId: string; cwd: string; title: string; updatedAt: string; mode: string; model: string }>();
    for (const s of sessions.values()) {
      byId.set(s.id, { sessionId: s.id, cwd: s.cwd, title: s.title, updatedAt: s.updatedAt, mode: s.mode, model: s.model });
    }
    try {
      const a = await ensureApi();
      const remote = await a.listSessions({ limit: 100, local: true });
      for (const rs of remote.sessions ?? []) {
        if (!byId.has(rs.id)) {
          byId.set(rs.id, {
            sessionId: rs.id,
            cwd: rs.clientWorkspace?.root ?? '',
            title: rs.title,
            updatedAt: rs.updatedAt,
            mode: rs.permissionMode,
            model: rs.model || 'default',
          });
        }
      }
    } catch { /* return active in-memory sessions even if remote list fails */ }

    let items = [...byId.values()].sort((a, b) => Date.parse(b.updatedAt || '0') - Date.parse(a.updatedAt || '0'));
    if (cwdFilter) {
      const normFilter = path.resolve(cwdFilter);
      const dispFilter = displayPath(normFilter);
      items = items.filter((it) => it.cwd === cwdFilter || it.cwd === normFilter || it.cwd === dispFilter || displayPath(it.cwd) === dispFilter);
    }
    const page = items.slice(offset, offset + limit);
    const nextCursor = offset + limit < items.length ? String(offset + limit) : undefined;
    return { sessions: page, ...(nextCursor ? { nextCursor } : {}) };
  };

  const forkSession = async (params: Json): Promise<Json> => {
    const sourceId = String(params?.sessionId ?? '').trim();
    if (!sourceId) throw Object.assign(new Error('session/fork requires sessionId'), { rpcCode: -32602 });
    const a = await ensureApi();
    const active = sessions.get(sourceId);
    const sourceRemote = active ? null : await a.getSession(sourceId);
    const cwd = typeof params?.cwd === 'string' && params.cwd.trim() ? params.cwd.trim() : active?.cwd ?? '';
    const forkMode: PermissionMode = active?.mode
      ?? ((PERMISSION_MODES as readonly string[]).includes(sourceRemote?.permissionMode ?? '') ? (sourceRemote!.permissionMode as PermissionMode) : mode);
    if (forkMode === 'auto' && !opts.yes) {
      throw new UsageError('cannot fork an auto-mode session without --yes');
    }
    const forkModel = typeof params?.model === 'string' && params.model.trim()
      ? params.model.trim()
      : active?.model ?? sourceRemote?.model ?? 'default';
    const { local, root, label, branch } = await buildLocalContext(cwd, forkMode);
    const baseTitle = active?.title ?? sourceRemote?.title ?? local.binding.name;
    const title = typeof params?.title === 'string' && params.title.trim() ? params.title.trim() : `${baseTitle} (fork)`;
    const created = await a.createSession({
      title,
      permissionMode: forkMode,
      ...(forkModel && forkModel !== 'default' ? { model: forkModel } : {}),
      local: {
        root: label, name: local.binding.name, platform: process.platform, hostname: os.hostname(),
        fingerprint: createHash('sha256').update(`${os.hostname()}:${root}`).digest('hex'),
        ...(branch && branch !== 'HEAD' ? { gitBranch: branch } : {}),
      },
    });
    sessions.set(created.id, {
      id: created.id,
      title: created.title || title,
      cwd: root,
      mode: forkMode,
      model: created.model || forkModel,
      updatedAt: created.updatedAt || new Date().toISOString(),
      local,
      snapshots: new TurnSnapshotStore(root),
      current: null,
      queue: [],
    });
    say(`forked session ${sourceId.slice(0, 8)} → ${created.id.slice(0, 8)} on ${label}`);
    emitAvailableCommands(created.id);
    return {
      sessionId: created.id,
      parentSessionId: sourceId,
      modes: { currentModeId: forkMode, availableModes: ACP_MODES },
      models: { currentModelId: created.model || forkModel },
    };
  };

  const closeSession = async (params: Json): Promise<Json> => {
    const sessionId = String(params?.sessionId ?? '').trim();
    const s = sessions.get(sessionId);
    if (!s) throw Object.assign(new Error(`unknown session ${sessionId}`), { rpcCode: -32602 });
    sessions.delete(sessionId);
    s.current?.abort();
    for (const q of s.queue.splice(0)) q.resolve({ stopReason: 'cancelled' });
    s.local.executor.killAll();
    if (api) await api.releaseClient(s.id, s.local.binding.clientId).catch(() => undefined);
    say(`closed session ${s.id.slice(0, 8)}`);
    return { closed: true };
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

  const setSessionModel = async (params: Json): Promise<Json> => {
    const sessionId = String(params?.sessionId ?? '').trim();
    const modelId = String(params?.modelId ?? '').trim();
    const s = sessions.get(sessionId);
    if (!s) throw Object.assign(new Error(`unknown session ${sessionId}`), { rpcCode: -32602 });
    if (!modelId || modelId.length > 120) {
      throw Object.assign(new Error('session/set_model requires a non-empty modelId'), { rpcCode: -32602 });
    }
    s.model = modelId;
    wire.notify('session/update', {
      sessionId: s.id,
      update: { sessionUpdate: 'current_model_update', currentModelId: modelId },
    });
    return { modelId };
  };

  const executePromptNow = async (s: AcpSession, params: Json): Promise<Json> => {
    const a = await ensureApi();
    const { text, images } = extractPromptBlocks(params?.prompt);
    if (!text && !images.length) return { stopReason: 'end_turn' };

    const trimmedCmd = text.trim();
    // Local slash commands handled immediately without burning an LLM turn.
    if (trimmedCmd === '/help') {
      sendTextChunk(s.id, ACP_COMMANDS.map((c) => `/${c.name} — ${c.description}`).join('\n'));
      return { stopReason: 'end_turn' };
    }
    if (trimmedCmd === '/status') {
      const statusText = [
        `Session: ${s.id}`,
        `Mode: ${s.mode}`,
        `Model: ${s.model}`,
        `Workspace: ${s.local.binding.root}`,
        `Sandbox: ${s.local.executor.sandboxStatus.reason} (active=${s.local.executor.sandboxStatus.active})`,
        `Snapshots: ${s.snapshots.count} · Queued prompts: ${s.queue.length}`,
      ].join('\n');
      sendTextChunk(s.id, statusText);
      return { stopReason: 'end_turn' };
    }
    if (trimmedCmd === '/queue') {
      const msg = s.queue.length
        ? s.queue.map((q, idx) => `${idx + 1}. ${q.steer ? '[steer] ' : ''}${extractPromptBlocks(q.params?.prompt).text.slice(0, 120)}`).join('\n')
        : '(no queued prompts)';
      sendTextChunk(s.id, msg);
      return { stopReason: 'end_turn' };
    }
    if (trimmedCmd === '/mode' || trimmedCmd.startsWith('/mode ')) {
      const arg = trimmedCmd.slice('/mode'.length).trim();
      if (!arg) {
        sendTextChunk(s.id, `Current mode: ${s.mode} (available: ${PERMISSION_MODES.join(', ')})`);
        return { stopReason: 'end_turn' };
      }
      await setSessionMode({ sessionId: s.id, modeId: arg });
      sendTextChunk(s.id, `Switched mode to ${s.mode}.`);
      return { stopReason: 'end_turn' };
    }
    if (trimmedCmd === '/model' || trimmedCmd.startsWith('/model ')) {
      const arg = trimmedCmd.slice('/model'.length).trim();
      if (!arg) {
        sendTextChunk(s.id, `Current model: ${s.model}`);
        return { stopReason: 'end_turn' };
      }
      await setSessionModel({ sessionId: s.id, modelId: arg });
      sendTextChunk(s.id, `Switched model to ${s.model}.`);
      return { stopReason: 'end_turn' };
    }
    if (trimmedCmd === '/diff') {
      const diffOut = await gitOut(s.local.executor.root, ['diff', '--stat', '--patch']);
      const untracked = await gitOut(s.local.executor.root, ['ls-files', '--others', '--exclude-standard']);
      const parts: string[] = [];
      if (diffOut) parts.push(diffOut);
      if (untracked) parts.push(`Untracked:\n${untracked}`);
      sendTextChunk(s.id, parts.length ? parts.join('\n\n') : '(working tree clean — no changes)');
      return { stopReason: 'end_turn' };
    }
    if (trimmedCmd === '/rewind' || trimmedCmd.startsWith('/rewind ')) {
      const arg = trimmedCmd.slice('/rewind'.length).trim();
      if (arg === 'list') {
        const items = s.snapshots.list();
        sendTextChunk(s.id, items.length ? items.map((it) => `#${it.turn}  ${it.createdAt}  ${it.label}`).join('\n') : '(no snapshots yet)');
        return { stopReason: 'end_turn' };
      }
      const turnNum = arg ? Number(arg) : undefined;
      if (arg && (!Number.isInteger(turnNum) || (turnNum as number) < 1)) {
        sendTextChunk(s.id, 'Usage: /rewind [turn-number | list]');
        return { stopReason: 'end_turn' };
      }
      const res = await s.snapshots.rewind(turnNum);
      sendTextChunk(s.id, res.message);
      return { stopReason: 'end_turn' };
    }

    const imageNotes = images.map((img, i) => {
      const approxBytes = img.data ? Math.floor((img.data.length * 3) / 4) : 0;
      const meta = img.uri ? `${img.uri}, ${img.mimeType}` : `${img.mimeType}, ~${approxBytes} bytes base64`;
      return `[image ${i + 1}: ${meta}]`;
    });
    const normalizedText = trimmedCmd.startsWith('/steer ') ? `[Steering note] ${trimmedCmd.slice('/steer '.length).trim()}` : text;
    const message = [normalizedText, ...imageNotes].filter(Boolean).join('\n\n');

    await s.snapshots.capture(message).catch(() => undefined);
    const ac = new AbortController();
    const render = new AcpRenderer(wire, s.id, log, io.env, opts.verbose);
    const approver = new AcpApprover(render, wire, s.id, ac.signal, {
      workspaceRoot: s.local.executor.root,
      supportsFormElicitation,
      mode: s.mode,
    });
    s.current = ac;
    s.updatedAt = new Date().toISOString();
    try {
      const r = await runTurn({ api: a, sessionId: s.id, message, render, approver, local: s.local, signal: ac.signal });
      if (r.ok) return { stopReason: 'end_turn' };
      if (r.status === 'stopped') return { stopReason: 'cancelled' };
      throw Object.assign(new Error(r.message || `the run ended: ${r.status}`), { rpcCode: -32000 });
    } finally {
      s.current = null;
      drainQueue(s);
    }
  };

  const drainQueue = (s: AcpSession): void => {
    if (s.current || !s.queue.length || !sessions.has(s.id)) return;
    const next = s.queue.shift()!;
    executePromptNow(s, next.params).then(next.resolve, next.reject);
  };

  const prompt = async (params: Json): Promise<Json> => {
    await ensureApi();
    const s = sessions.get(String(params?.sessionId ?? ''));
    if (!s) throw Object.assign(new Error(`unknown session ${String(params?.sessionId ?? '')}`), { rpcCode: -32602 });
    const { text, images } = extractPromptBlocks(params?.prompt);
    if (!text && !images.length) return { stopReason: 'end_turn' };

    // Allow read-only `/queue` inspection even while a turn is busy.
    if (s.current && text.trim() === '/queue') {
      const msg = s.queue.length
        ? s.queue.map((q, idx) => `${idx + 1}. ${q.steer ? '[steer] ' : ''}${extractPromptBlocks(q.params?.prompt).text.slice(0, 120)}`).join('\n')
        : '(no queued prompts — 1 turn currently running)';
      sendTextChunk(s.id, msg);
      return { stopReason: 'end_turn' };
    }

    // Queue or steer concurrent prompts when a turn is busy instead of throwing -32000!
    if (s.current) {
      const isSteer = text.trim().startsWith('/steer ');
      return new Promise<Json>((resolve, reject) => {
        const entry: QueuedPrompt = { params, steer: isSteer, resolve, reject };
        if (isSteer) s.queue.unshift(entry);
        else s.queue.push(entry);
        wire.notify('session/update', {
          sessionId: s.id,
          update: {
            sessionUpdate: 'agent_thought_chunk',
            content: {
              type: 'text',
              text: isSteer
                ? `Steering prompt prioritized next (queue depth: ${s.queue.length}).\n`
                : `Prompt queued (#${s.queue.length}) — will run when the current turn finishes.\n`,
            },
          },
        });
      });
    }

    return executePromptNow(s, params);
  };

  const shutdown = async () => {
    wire.drain();
    const list = [...sessions.values()];
    sessions.clear();
    await Promise.allSettled(list.map(async (s) => {
      s.current?.abort();
      for (const q of s.queue.splice(0)) q.resolve({ stopReason: 'cancelled' });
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
        supportsFormElicitation = clientSupportsFormElicitation(params);
        run(async () => ({
          protocolVersion: ACP_PROTOCOL_VERSION,
          agentCapabilities: {
            loadSession: true,
            // Image blocks are only summarized as `[image N: meta]` text notes
            // in session/prompt — image content is never forwarded to the model,
            // so the capability is advertised truthfully as false.
            promptCapabilities: { image: false, audio: false, embeddedContext: true },
            sessionCapabilities: { list: {}, resume: {}, fork: {}, close: {} },
          },
          agentInfo: { name: 'digby', title: 'Digby Code', version: VERSION },
          authMethods: [],
        }));
        return;
      case 'session/new':
        run(() => newSession(params));
        return;
      case 'session/load':
        run(() => attachExistingSession(params, 'load'));
        return;
      case 'session/resume':
        run(() => attachExistingSession(params, 'resume'));
        return;
      case 'session/list':
        run(() => listSessions(params));
        return;
      case 'session/fork':
        run(() => forkSession(params));
        return;
      case 'session/close':
        run(() => closeSession(params));
        return;
      case 'session/set_mode':
        run(() => setSessionMode(params));
        return;
      case 'session/set_model':
        run(() => setSessionModel(params));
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
        if (isRequest) {
          wire.error(
            id,
            -32601,
            `method ${method} is not implemented (digby acp: initialize, session/new, session/load, session/list, session/resume, session/fork, session/close, session/set_mode, session/set_model, session/prompt, session/cancel)`,
          );
        }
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

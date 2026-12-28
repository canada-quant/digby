/**
 * CHAT-10 — the chat code interpreter: the `run_python` chat tool.
 *
 * Runs Python 3 in the chat's own sandbox container (coding/chat-python-sandbox.ts:
 * no network, non-root, read-only root, 2 GB / 1 CPU / 256 pids, a tmpfs /work
 * that lasts for the chat until the idle reap). Each call is a fresh python
 * process with a wall-clock limit (default 60 s, max 300 s, killed on expiry);
 * stdout and stderr are capped (20,000 characters each, the cap stated).
 *
 * INPUTS: `files` ids are the user's own chat uploads, generated files or
 * staging uploads, resolved under generate_image's access rules (a generated
 * file must belong to the caller; a chat upload needs read access to its chat,
 * no uploader bypass; a staging upload owned by another account reads as
 * missing). The BYTES are copied in full into /work/input/<name> — never the
 * 50,000-character text the upload path extracts for the model's context.
 *
 * OUTPUTS: files the call writes (new or changed) directly in /work/output/
 * become GeneratedFile rows through the tool executor's storage seam (the
 * per-user quota and owner-FK containment every generated file has), capped in
 * count and size and limited to png/jpg/svg/csv/xlsx/json/txt/md/pdf. PNG/JPEG
 * render inline in the chat (an attached image part, like generate_image);
 * everything else is a file card.
 *
 * WHEN IT IS OFFERED (codeInterpreterOffer — agent.ts filters the schema):
 * a signed-in adult's chat-lead run on a process whose container runtime
 * answers, unless an admin set CHAT_CODE_INTERPRETER_DISABLED=1. Never a guest,
 * never a Digby Kids account, never a worker. Without the container runtime the
 * tool is not offered, and a by-name call is refused: code never runs on the host.
 *
 * GHOST CHATS: the tool works, its outputs are delivered (and are deleted with
 * the chat), and the sandbox is removed at the end of the turn
 * (settleChatPythonTurn, from chat-agent.service runChatAgentTurn).
 *
 * PRODUCTION (port 2026-11-20 of public b0e2d93 / #106): the web boxes that run
 * chat turns have NO Docker by design, so "the container runtime answers" means
 * box C's worker advertises a ready sandbox host (coding/chat-python-remote.ts).
 * A process WITH Docker (dev, self-host, box C itself) runs the sandbox in
 * place; a process without it hands the WHOLE call to that host over Redis —
 * the host re-applies every gate below, resolves the input files and stores
 * the outputs itself, and returns the result text plus the saved image ids.
 * Code never runs on the web box, and nothing falls back to the host.
 */

import logger from '../../utils/logger';
import prisma from '../../config/database';
import { getUserIsChildCached } from './platform/user-child-flag';
import { loadAttachment } from './upload.controller';
import { markGhostPythonTurn, takeGhostPythonTurn, __resetGhostPythonTurnsForTest, PYTHON_OUTPUT_MARKER } from './code-interpreter-turns';
import {
  ensureChatPythonContainer, chatPythonExec, chatPythonContainerGone, chatPythonContainerRunning, chatPythonSandboxAvailable,
  removeChatPythonSandbox, noteChatPythonUse, CHAT_PYTHON_LIMITS, CHAT_PYTHON_IDLE_MS,
} from './coding/chat-python-sandbox';
import {
  remotePythonHostAvailable, requestRemotePythonRun, requestRemotePythonRemove,
  type RemoteRunResult, type RemoteRunImage,
} from './coding/chat-python-remote';

export const RUN_PYTHON_TOOL = 'run_python';

export const RUN_PYTHON_DEFAULT_TIMEOUT_SEC = 60;
export const RUN_PYTHON_MAX_TIMEOUT_SEC = 300;
/** Per stream (stdout, stderr) — characters the model and the card see. */
export const RUN_PYTHON_OUTPUT_CAP_CHARS = 20_000;
export const RUN_PYTHON_MAX_CODE_CHARS = 100_000;
export const RUN_PYTHON_MAX_INPUT_FILES = 10;
/** Total bytes copied into /work/input by one call (the tmpfs /work is 1 GB). */
export const RUN_PYTHON_MAX_INPUT_BYTES = 256 * 1024 * 1024;
/** Recent chat uploads auto-mounted into /work/input when the caller didn't list them explicitly. */
export const RUN_PYTHON_AUTO_MOUNT_WINDOW_MS = 15 * 60_000;
export const RUN_PYTHON_AUTO_MOUNT_MAX_BYTES = 50 * 1024 * 1024;
export const RUN_PYTHON_MAX_OUTPUT_FILES = 10;
export const RUN_PYTHON_MAX_OUTPUT_FILE_BYTES = 20 * 1024 * 1024;
export const RUN_PYTHON_MAX_OUTPUT_TOTAL_BYTES = 50 * 1024 * 1024;
/** Every GeneratedFile row this tool writes opens its textContent with this marker (deleteChat's ghost cleanup keys on it). */
export { PYTHON_OUTPUT_MARKER };
/** textContent stored for a text output, past the marker line (read_document pages it). */
const OUTPUT_TEXT_CONTENT_CAP = 1_000_000;

/** The output types that are saved — extension → stored format / mime; `inline` ones render as pictures in the chat. */
export const RUN_PYTHON_OUTPUT_TYPES: Readonly<Record<string, { format: string; mimeType: string; inline?: boolean; text?: boolean }>> = Object.freeze({
  png: { format: 'png', mimeType: 'image/png', inline: true },
  jpg: { format: 'jpg', mimeType: 'image/jpeg', inline: true },
  jpeg: { format: 'jpg', mimeType: 'image/jpeg', inline: true },
  // svg is scripting-capable: never rendered inline (the generated-file inline route refuses it) — a file card.
  svg: { format: 'svg', mimeType: 'image/svg+xml', text: true },
  csv: { format: 'csv', mimeType: 'text/csv', text: true },
  xlsx: { format: 'xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
  json: { format: 'json', mimeType: 'application/json', text: true },
  txt: { format: 'txt', mimeType: 'text/plain', text: true },
  md: { format: 'md', mimeType: 'text/markdown', text: true },
  pdf: { format: 'pdf', mimeType: 'application/pdf' },
});

const onFlag = (v: unknown): boolean => {
  const s = String(v ?? '').trim().toLowerCase();
  return s === '1' || s === 'true' || s === 'on';
};

/** Admin switch (ops): CHAT_CODE_INTERPRETER_DISABLED=1 turns the code interpreter off instance-wide. */
export function codeInterpreterDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return onFlag(env.CHAT_CODE_INTERPRETER_DISABLED);
}

// ── Model-facing refusals (one sentence each, no retry loops) ────────────────

export const RUN_PYTHON_MSG = Object.freeze({
  disabled: 'The code interpreter is turned off on this Digby (an admin switch). The code was NOT run — answer without running it and say so; do not retry.',
  signIn: 'The code interpreter needs a signed-in account. The code was NOT run — answer without it; a free account unlocks it.',
  child: 'The code interpreter is not available on this account. The code was NOT run — answer without it; do not retry.',
  noChat: 'The code interpreter runs inside a chat, and this run has no chat, so there is no sandbox for it. The code was NOT run — answer without it.',
  noSandbox: 'The code interpreter needs its sandbox (the container runtime), which is not available on this server right now. The code was NOT run and will never be run on the server itself — answer without running it, say so, and do not retry this turn.',
  capacity: 'The code interpreter is at capacity on this server (too many sandboxes are running). The code was NOT run — tell the user to try again in a few minutes; do not retry this turn.',
  remoteLost: 'The code interpreter\'s sandbox host stopped answering before this run finished, so its result is unknown — the program may or may not have completed (any file it saved is on the Files page). Tell the user; do not retry this turn.',
});

// ── When the tool is offered ─────────────────────────────────────────────────

export type CodeInterpreterOffer =
  | { offered: true }
  | { offered: false; reason: 'disabled' | 'guest' | 'worker' | 'no_sandbox' | 'child_account' | 'lookup_failed' };

/** A guest run's user sentinels (the tool executor's normalizeToolUserId rule). */
function isGuestUserId(userId: string | null | undefined): boolean {
  const id = typeof userId === 'string' ? userId.trim() : '';
  return !id || id === 'anonymous' || id.startsWith('anon-');
}

/** Digby Kids account? null when the lookup failed (callers fail closed). */
async function isChildAccount(userId: string): Promise<boolean | null> {
  return getUserIsChildCached(userId, prisma as any);
}

/**
 * Is run_python offered on this run? Never throws. Cheap checks first: the
 * switch, a guest, a worker — then the container runtime (the coding plane's
 * memoized probe) — then the account (one indexed read).
 */
export async function codeInterpreterOffer(input: { userId?: string | null; sessionId: string; role?: string | null; peerResearch?: boolean }): Promise<CodeInterpreterOffer> {
  try {
    if (codeInterpreterDisabled()) return { offered: false, reason: 'disabled' };
    if (isGuestUserId(input.userId) || String(input.sessionId ?? '').startsWith('anon-')) return { offered: false, reason: 'guest' };
    if (input.role && !input.peerResearch) return { offered: false, reason: 'worker' };
    // Production: this process (a web box) has no Docker — the tool is offered only while
    // a sandbox host (box C's worker, capability-probed) advertises itself.
    if (!(await chatPythonSandboxAvailable()) && !(await remotePythonHostAvailable())) return { offered: false, reason: 'no_sandbox' };
    const child = await isChildAccount(String(input.userId));
    if (child === null) return { offered: false, reason: 'lookup_failed' };
    if (child) return { offered: false, reason: 'child_account' };
    return { offered: true };
  } catch {
    return { offered: false, reason: 'lookup_failed' };
  }
}

// ── Ghost turns ──────────────────────────────────────────────────────────────

/** Is this chat in ghost mode right now (the run seam's own rule: the row flag, unless ghost mode is switched off)? */
async function chatIsGhost(chatId: string): Promise<boolean> {
  try {
    const { ghostModeDisabled, isGhostChatRow } = await import('./chat-agent/ghost-runtime');
    if (ghostModeDisabled()) return false;
    const row = await prisma.crossModelChat.findUnique({ where: { id: chatId }, select: { ghostMode: true } });
    return isGhostChatRow(row);
  } catch {
    return false;
  }
}

/**
 * The end of a chat turn (chat-agent.service runChatAgentTurn). A ghost chat
 * that used the sandbox this turn has it removed now — inputs, intermediate
 * files and all; the outputs were already delivered. Never throws.
 */
export async function settleChatPythonTurn(chatId: string | null | undefined): Promise<void> {
  if (!takeGhostPythonTurn(chatId)) return;
  await removeChatPythonSandboxAnywhere(String(chatId)).catch(() => false);
}

/**
 * Remove a chat's sandbox wherever it lives: in place when this process has
 * Docker, else on the sandbox host (chat-python-remote). Never throws; false =
 * nothing removed (or nobody answered — the host's idle reaper and its
 * "chat deleted" check remove it within CHAT_PYTHON_REAP_INTERVAL_MS anyway).
 */
export async function removeChatPythonSandboxAnywhere(chatId: string): Promise<boolean> {
  try {
    if (await chatPythonSandboxAvailable()) return await removeChatPythonSandbox(chatId);
    return (await requestRemotePythonRemove(chatId)) === true;
  } catch {
    return false;
  }
}

/** Test seam. */
export function __resetCodeInterpreterForTest(): void {
  __resetGhostPythonTurnsForTest();
  chatLocks.clear();
}

// ── Argument validation ──────────────────────────────────────────────────────

export interface RunPythonArgs { code: string; files: string[]; timeoutSec: number }

export function validateRunPythonArgs(args: Record<string, any>): { ok: true; value: RunPythonArgs } | { ok: false; message: string } {
  const code = typeof args?.code === 'string' ? args.code : '';
  if (!code.trim()) return { ok: false, message: 'run_python needs `code`: the complete Python 3 program to run.' };
  if (code.length > RUN_PYTHON_MAX_CODE_CHARS) {
    return { ok: false, message: `run_python: the program is ${code.length} characters — keep it under ${RUN_PYTHON_MAX_CODE_CHARS} (read big data from a file instead of pasting it into the code).` };
  }
  let files: string[] = [];
  if (args?.files !== undefined && args?.files !== null) {
    if (!Array.isArray(args.files)) return { ok: false, message: 'run_python: `files` must be a list of file ids (from list_files or an attachment\'s uploadId).' };
    files = args.files.filter((f: unknown): f is string => typeof f === 'string' && f.trim().length > 0).map((f: string) => f.trim());
    files = [...new Set(files)];
    if (files.length > RUN_PYTHON_MAX_INPUT_FILES) return { ok: false, message: `run_python: at most ${RUN_PYTHON_MAX_INPUT_FILES} files per call (got ${files.length}).` };
  }
  let timeoutSec = RUN_PYTHON_DEFAULT_TIMEOUT_SEC;
  if (args?.timeoutSec !== undefined && args?.timeoutSec !== null && String(args.timeoutSec).trim() !== '') {
    const t = Number(args.timeoutSec);
    if (!Number.isFinite(t) || t < 1 || t > RUN_PYTHON_MAX_TIMEOUT_SEC) {
      return { ok: false, message: `run_python: timeoutSec must be 1–${RUN_PYTHON_MAX_TIMEOUT_SEC} seconds (default ${RUN_PYTHON_DEFAULT_TIMEOUT_SEC}).` };
    }
    timeoutSec = Math.round(t);
  }
  return { ok: true, value: { code, files, timeoutSec } };
}

// ── Input files ──────────────────────────────────────────────────────────────

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A safe single-segment filename for the sandbox (no path, no hidden dot, ASCII word chars). */
export function sandboxFileName(name: string | null | undefined, fallback = 'file'): string {
  const base = String(name ?? '').split(/[\\/]/).pop() ?? '';
  let s = base.normalize('NFKC').replace(/[^\w.\- ()]/g, '_').replace(/\s+/g, ' ').trim().replace(/^\.+/, '');
  if (!s) s = fallback;
  return s.slice(0, 120);
}

/** The read rule of the chat-files byte routes (generate_image's chatFileReadable): read access to the chat, fail closed. */
async function canReadChat(chatId: string, userId: string): Promise<boolean> {
  try {
    const cm: any = (await import('./digby.service')).default;
    const { chatReadAccessGranted } = await import('./chat-agent/chat-gate');
    const r = await cm.getChatAccess(chatId, userId);
    return chatReadAccessGranted({ userId, access: r.access, exists: r.exists });
  } catch (err: any) {
    logger.warn(`run_python: chat access check failed for chat ${chatId}: ${err?.message ?? err}`);
    return false;
  }
}

export type ResolvedInput = { ok: true; filename: string; bytes: Buffer; source: 'generated' | 'chat_upload' | 'staging_upload' };

/** Not found and not yours are the same answer — no existence leak. */
const notFound = (ref: string) => ({
  ok: false as const,
  message: `No file "${ref}" was found for this user. Pass an id from list_files (a chat upload id or a generated File id) or an attachment's uploadId.`,
});

async function chatFileBytes(where: Record<string, unknown>, userId: string, budget: number):
  Promise<ResolvedInput | { ok: false; message: string } | null> {
  const meta: any = await prisma.chatFile.findFirst({ where: where as any, orderBy: { createdAt: 'desc' }, select: { id: true, chatId: true, filename: true, sizeBytes: true } }).catch(() => null);
  if (!meta) return null;
  if (!(await canReadChat(meta.chatId, userId))) return null;
  if (meta.sizeBytes > budget) return { ok: false, message: `${meta.filename} is ${(meta.sizeBytes / 1024 / 1024).toFixed(1)} MB — one call copies at most ${Math.round(RUN_PYTHON_MAX_INPUT_BYTES / 1024 / 1024)} MB of input.` };
  const row: any = await prisma.chatFile.findUnique({ where: { id: meta.id }, select: { data: true } }).catch(() => null);
  if (!row?.data) return null;
  return { ok: true, filename: meta.filename, bytes: Buffer.from(row.data), source: 'chat_upload' };
}

/**
 * Resolve one `files` entry to bytes. Order: a generated file this user owns →
 * a durable chat upload the user can read → a live staging upload (another
 * account's reads as missing) → this chat's durable copy of a staging upload
 * whose 15-minute blob expired → a filename among this chat's uploads.
 */
export async function resolveRunPythonInput(
  userId: string, chatId: string | null, ref: string, budget = RUN_PYTHON_MAX_INPUT_BYTES,
): Promise<ResolvedInput | { ok: false; message: string }> {
  const id = String(ref ?? '').trim();
  if (!id) return notFound(id);
  if (UUID_RE.test(id)) {
    const gen: any = await prisma.generatedFile.findFirst({ where: { id, userId }, select: { filename: true, size: true, data: true } }).catch(() => null);
    if (gen) {
      if (typeof gen.size === 'number' && gen.size > budget) return { ok: false, message: `${gen.filename} is too large to copy (input budget ${Math.round(RUN_PYTHON_MAX_INPUT_BYTES / 1024 / 1024)} MB per call).` };
      return { ok: true, filename: gen.filename, bytes: Buffer.from(String(gen.data ?? ''), 'base64'), source: 'generated' };
    }
    const durable = await chatFileBytes({ id }, userId, budget);
    if (durable) return durable;
    const raw = await loadAttachment(id).catch(() => null);
    // generate_image's M2 rule: an upload stamped with ANOTHER owner is treated exactly like a missing one.
    const upload = raw && raw.ownerUserId != null && raw.ownerUserId !== userId ? null : raw;
    if (upload) {
      const bytes = upload.base64 ? Buffer.from(upload.base64, 'base64') : upload.extractedText ? Buffer.from(upload.extractedText, 'utf8') : null;
      if (bytes) {
        if (bytes.length > budget) return { ok: false, message: `${upload.filename} is too large to copy (input budget ${Math.round(RUN_PYTHON_MAX_INPUT_BYTES / 1024 / 1024)} MB per call).` };
        return { ok: true, filename: upload.filename || `${id}.bin`, bytes, source: 'staging_upload' };
      }
    }
    if (chatId) {
      const copy = await chatFileBytes({ uploadId: id, chatId }, userId, budget);
      if (copy) return copy;
    }
    return notFound(id);
  }
  // A bare filename: the most recent upload of that name in THIS chat.
  if (chatId && /\.[a-z0-9]{1,8}$/i.test(id) && !/[\\/]/.test(id)) {
    const byName = await chatFileBytes({ chatId, filename: id }, userId, budget);
    if (byName) return byName;
  }
  return notFound(id);
}

// ── Running ──────────────────────────────────────────────────────────────────

export interface RunPythonSavedFile { filename: string; format: string; size: number; fileId: string; inline: boolean }

export interface RunPythonOutcome {
  status: 'ok' | 'error' | 'timeout' | 'killed';
  exitCode: number | null;
  elapsedMs: number;
  timeoutSec: number;
  stdout: string;
  /** Characters the program printed (before the cap). */
  stdoutChars: number;
  stdoutCapped: boolean;
  stderr: string;
  stderrChars: number;
  stderrCapped: boolean;
  saved: RunPythonSavedFile[];
  skipped: Array<{ filename: string; reason: string }>;
  inputs: Array<{ path: string; size: number }>;
  notes: string[];
  ghost: boolean;
}

/** Cap one stream to RUN_PYTHON_OUTPUT_CAP_CHARS: the first 70 % and the last 30 %, with the cut marked. */
export function capOutput(text: string, cap = RUN_PYTHON_OUTPUT_CAP_CHARS, alreadyClipped = false): { text: string; capped: boolean } {
  if (text.length <= cap && !alreadyClipped) return { text, capped: false };
  if (text.length <= cap) return { text, capped: true };
  const head = Math.floor(cap * 0.7);
  const tail = cap - head;
  return { text: `${text.slice(0, head)}\n…[output cut here — capped at ${cap.toLocaleString('en-US')} characters]…\n${text.slice(-tail)}`, capped: true };
}

function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** Relative download route of a generated file — the shape every document tool returns ("render as-is"). */
export const runPythonDownloadPath = (fileId: string) => `/api/digby/generated-files/${fileId}/download`;

/**
 * The model-facing result (also what the chat's "Ran Python" card parses —
 * frontend/lib/python-run.ts — so the layout is a contract: the header line,
 * then the saved-file lines, then the stream sections). On a failure, stderr
 * comes before stdout so the traceback survives the transcript's display cut.
 */
export function formatRunPythonResult(o: RunPythonOutcome): string {
  const secs = `${(o.elapsedMs / 1000).toFixed(1)} s`;
  const lines: string[] = [];
  if (o.status === 'ok') lines.push(`Python finished — exit code 0 · ${secs}.`);
  else if (o.status === 'error') lines.push(`Python failed — exit code ${o.exitCode ?? 'unknown'} · ${secs}. Read the error below, fix the code and run it again.`);
  else if (o.status === 'timeout') lines.push(`Python timed out — stopped after ${o.timeoutSec} s, the limit for this call. Make the code faster, or pass a larger timeoutSec (up to ${RUN_PYTHON_MAX_TIMEOUT_SEC}).`);
  else lines.push(`Python was stopped — exit code ${o.exitCode ?? 'unknown'} · ${secs}: the process was killed, most likely because it ran out of memory (the sandbox has ${CHAT_PYTHON_LIMITS.memory.replace(/g$/, ' GB')}). Work in chunks or load fewer columns.`);
  lines.push(o.ghost
    ? 'Sandbox: no network. This is a ghost chat: /work is removed at the end of this turn.'
    : `Sandbox: no network; files in /work stay for this chat until it has been idle ${Math.round(CHAT_PYTHON_IDLE_MS / 60_000)} minutes.`);
  for (const n of o.notes) lines.push(n);
  if (o.inputs.length) lines.push(`Inputs: ${o.inputs.map((i) => `${i.path} (${humanSize(i.size)})`).join(', ')}`);
  if (o.saved.length) {
    lines.push(`Saved files (${o.saved.length}) — already shown to the user under this call (images inline, the rest as file cards); never embed them again. If you link one, use its path exactly:`);
    for (const f of o.saved) lines.push(`- ${f.filename} (${f.format}, ${humanSize(f.size)}${f.inline ? ', shown inline' : ''}) · File id ${f.fileId} · ${runPythonDownloadPath(f.fileId)}`);
  }
  for (const s of o.skipped) lines.push(`Not saved: ${s.filename} — ${s.reason}`);
  const section = (label: 'stdout' | 'stderr', text: string, chars: number, capped: boolean): string => {
    if (!chars) return `--- ${label} (empty) ---`;
    const head = `--- ${label} (${chars.toLocaleString('en-US')} chars${capped ? `; capped at ${RUN_PYTHON_OUTPUT_CAP_CHARS.toLocaleString('en-US')}` : ''}) ---`;
    return `${head}\n${text.replace(/\s+$/, '')}`;
  };
  const out = section('stdout', o.stdout, o.stdoutChars, o.stdoutCapped);
  const err = section('stderr', o.stderr, o.stderrChars, o.stderrCapped);
  lines.push(...(o.status === 'ok' ? [out, err] : [err, out]));
  return lines.join('\n');
}

/** What the tool executor hands the run (its storage seam + the inline-image queue). */
export interface RunPythonDeps {
  userId: string;
  chatId: string | null;
  /** Persist one output as a GeneratedFile row (quota + owner FK containment live in the executor). */
  storeOutput(file: { filename: string; format: string; mimeType: string; bytes: Buffer; textContent: string }): Promise<{ ok: true; id: string } | { ok: false; message: string }>;
  /** Queue a saved PNG/JPEG for the inline image part under the tool card. */
  attachImage(img: { mediaType: string; data: string; name: string; fileId: string }): void;
  /**
   * eefc1c60 (cb8f86ba doctrine): whether the ORIGINATING run's tool set can
   * execute delete_document. The ToolCache passes its quotaRemedy flag; the
   * remote hand-off rides it to the sandbox host (chat-python-remote's request)
   * so the HOST's store-time quota refusal names only a remedy the run that
   * CALLED it can execute. Undefined (an old web box, a caller that cannot
   * know) keeps the historical message.
   */
  deleteDocumentExecutable?: boolean;
}

/** One run_python call at a time per chat (they share /work). */
const chatLocks = new Map<string, Promise<unknown>>();
function withChatLock<T>(chatId: string, work: () => Promise<T>): Promise<T> {
  const prev = chatLocks.get(chatId) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(work);
  chatLocks.set(chatId, next);
  void next.finally(() => { if (chatLocks.get(chatId) === next) chatLocks.delete(chatId); }).catch(() => undefined);
  return next;
}

/** Parse `find -printf '%P\0%s\0%T@\0'` output → name → "size:mtime". Names with control characters are skipped. */
export function parseOutputListing(raw: Buffer | string): Map<string, { size: number; stamp: string }> {
  const parts = Buffer.isBuffer(raw) ? raw.toString('utf8').split('\0') : String(raw).split('\0');
  const out = new Map<string, { size: number; stamp: string }>();
  for (let i = 0; i + 2 < parts.length; i += 3) {
    const name = parts[i];
    const size = Number(parts[i + 1]);
    if (!name || /[\u0000-\u001f\u007f/]/.test(name) || !Number.isFinite(size)) continue;
    out.set(name, { size, stamp: `${size}:${parts[i + 2]}` });
  }
  return out;
}

/** The script that stamps "last used", makes the dirs, and lists /work/output (top level, regular files). */
const LIST_OUTPUT_SCRIPT = 'mkdir -p /work/input /work/output && date +%s > /tmp/.digby-last-used && cd /work/output && find . -maxdepth 1 -type f -printf "%P\\0%s\\0%T@\\0"';

async function listOutputs(chatId: string) {
  const r = await chatPythonExec(chatId, ['sh', '-c', LIST_OUTPUT_SCRIPT], { timeoutMs: 30_000, maxBytes: 4 * 1024 * 1024 });
  return { ok: r.code === 0, gone: chatPythonContainerGone(r), files: r.code === 0 ? parseOutputListing(r.stdout) : new Map<string, { size: number; stamp: string }>() };
}

/** Magic-byte check for the two inline image types. */
function sniffInline(bytes: Buffer, mimeType: string): boolean {
  if (mimeType === 'image/png') return bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  if (mimeType === 'image/jpeg') return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  return true;
}

/**
 * Run one run_python call. Returns the model-facing text (never throws for an
 * expected condition — every refusal is one plain sentence).
 */
export async function runPythonTool(args: Record<string, any>, deps: RunPythonDeps): Promise<string> {
  const gate = await runPythonGate(args, deps);
  if (!gate.ok) return gate.message;
  const chatId = deps.chatId as string;
  const out = await (await chatPythonSandboxAvailable()
    ? withChatLock(chatId, () => runLocked(chatId, gate.value, deps, { markGhost: true }))
    : withChatLock(chatId, () => runOnSandboxHost(chatId, gate.value, deps)));
  return out;
}

/** The gates every run passes, wherever it executes (the remote host re-applies them). */
async function runPythonGate(args: Record<string, any>, deps: Pick<RunPythonDeps, 'userId' | 'chatId'>): Promise<{ ok: true; value: RunPythonArgs } | { ok: false; message: string }> {
  if (codeInterpreterDisabled()) return { ok: false, message: RUN_PYTHON_MSG.disabled };
  if (isGuestUserId(deps.userId)) return { ok: false, message: RUN_PYTHON_MSG.signIn };
  if (!deps.chatId) return { ok: false, message: RUN_PYTHON_MSG.noChat };
  const parsed = validateRunPythonArgs(args);
  if (!parsed.ok) return parsed;
  const child = await isChildAccount(deps.userId);
  if (child !== false) return { ok: false, message: RUN_PYTHON_MSG.child };
  return parsed;
}

/** The web box's wait for one remote run: the program's own limit plus input copy, output collection and a container start. */
export function remoteRunBudgetMs(timeoutSec: number): number {
  return timeoutSec * 1000 + 150_000;
}

/** Hand one call to the sandbox host (coding/chat-python-remote.ts) and lend its result to this run. */
async function runOnSandboxHost(chatId: string, a: RunPythonArgs, deps: RunPythonDeps): Promise<string> {
  // eefc1c60: the run's remedy flag rides the request — the host's store-time
  // quota refusal must match the run that called it, not the host's own shape.
  // OMITTED entirely when unset (the requester's spread-omit wire idiom,
  // expressed at call arity): a flagless caller keeps the historical
  // 4-argument call shape byte-identical — pinned by the remote-run arity
  // tests in code-interpreter.chat10.test.ts.
  const outcome = deps.deleteDocumentExecutable === undefined
    ? await requestRemotePythonRun(deps.userId, chatId, { code: a.code, files: a.files, timeoutSec: a.timeoutSec }, remoteRunBudgetMs(a.timeoutSec))
    : await requestRemotePythonRun(deps.userId, chatId, { code: a.code, files: a.files, timeoutSec: a.timeoutSec }, remoteRunBudgetMs(a.timeoutSec), { deleteDocumentExecutable: deps.deleteDocumentExecutable });
  if (outcome.kind === 'unavailable') return RUN_PYTHON_MSG.noSandbox;
  if (outcome.kind === 'lost') return RUN_PYTHON_MSG.remoteLost;
  const { result } = outcome;
  // The host ran in a ghost chat: this process owns the turn, so it settles the sandbox at turn end.
  if (result.ghost) markGhostPythonTurn(chatId);
  await attachRemoteImages(deps, result.images);
  return result.text;
}

/** Inline images the host saved: their bytes are read back from generated_files, scoped to the caller. */
async function attachRemoteImages(deps: RunPythonDeps, images: RemoteRunImage[]): Promise<void> {
  for (const img of images.slice(0, RUN_PYTHON_MAX_OUTPUT_FILES)) {
    if (img.mediaType !== 'image/png' && img.mediaType !== 'image/jpeg') continue;
    const row: any = await prisma.generatedFile.findFirst({ where: { id: img.fileId, userId: deps.userId }, select: { data: true } }).catch(() => null);
    if (row && typeof row.data === 'string' && row.data) deps.attachImage({ mediaType: img.mediaType, data: row.data, name: img.name, fileId: img.fileId });
  }
}

/**
 * The SANDBOX HOST's side of a remote call (chat-python-remote's responder):
 * the same gates, then the run in this process's own Docker. Outputs are
 * stored here through the tool executor's generated-file seam; images come
 * back as ids. Never throws for an expected condition.
 */
export async function serveRemotePythonRun(req: { userId: string; chatId: string; args: Record<string, any>; deleteDocumentExecutable?: boolean }): Promise<RemoteRunResult> {
  const images: RemoteRunImage[] = [];
  let ghost = false;
  const te: any = await import('./tool-executor');
  const deps: RunPythonDeps = {
    userId: req.userId,
    chatId: req.chatId,
    // eefc1c60: the ORIGINATING run's remedy flag, off the pyexec request —
    // the refusal this host mints must be honest for the run that CALLED it.
    deleteDocumentExecutable: req.deleteDocumentExecutable,
    storeOutput: async (file) => {
      if (typeof te.storeRunPythonOutput === 'function') {
        return te.storeRunPythonOutput(req.userId, req.chatId, file, { deleteDocumentExecutable: req.deleteDocumentExecutable });
      }
      try {
        const quotaErr = await te.generatedFileQuotaError(req.userId, file.bytes.length, {
          newRow: true,
          ...(req.deleteDocumentExecutable !== undefined ? { deleteDocumentExecutable: req.deleteDocumentExecutable } : {}),
        });
        if (quotaErr) return { ok: false as const, message: quotaErr };
        const record = await te.createGeneratedFileRow({
          userId: req.userId,
          chatId: req.chatId,
          filename: file.filename,
          format: file.format,
          mimeType: file.mimeType,
          size: file.bytes.length,
          data: file.bytes.toString('base64'),
          textContent: file.textContent,
        });
        return { ok: true as const, id: record.id };
      } catch (err: any) {
        if (err?.code === 'owner_unresolved' || (typeof te.GeneratedFileOwnerError === 'function' && err instanceof te.GeneratedFileOwnerError)) {
          return { ok: false as const, message: 'file storage is unavailable for this session (its account could not be resolved) — signing in again fixes it' };
        }
        return { ok: false as const, message: err?.message ?? 'failed to save generated file' };
      }
    },
    attachImage: (img) => { images.push({ mediaType: img.mediaType, name: img.name, fileId: img.fileId }); },
  };
  const gate = await runPythonGate(req.args, deps);
  if (!gate.ok) return { text: gate.message, ghost, images };
  if (!(await chatPythonSandboxAvailable())) return { text: RUN_PYTHON_MSG.noSandbox, ghost, images };
  const text = await withChatLock(req.chatId, () => runLocked(req.chatId, gate.value, deps, { markGhost: false, onGhost: () => { ghost = true; } }));
  return { text, ghost, images };
}

/** Where a run's ghost-turn mark goes: this process (it owns the turn) or the requester (a remote call). */
interface RunHostOptions { markGhost: boolean; onGhost?: () => void }

async function runLocked(chatId: string, a: RunPythonArgs, deps: RunPythonDeps, host: RunHostOptions): Promise<string> {
  const ghost = await chatIsGhost(chatId);
  // Resolve every explicit input BEFORE touching the sandbox: a bad id costs nothing.
  const inputs: Array<{ name: string; bytes: Buffer }> = [];
  let budget = RUN_PYTHON_MAX_INPUT_BYTES;
  const taken = new Set<string>();
  const resolvedRefs = new Set<string>(a.files.map((f) => f.toLowerCase()));
  const addInput = (filename: string, bytes: Buffer) => {
    let name = sandboxFileName(filename, `file-${inputs.length + 1}`);
    if (taken.has(name.toLowerCase())) {
      const dot = name.lastIndexOf('.');
      const stem = dot > 0 ? name.slice(0, dot) : name;
      const ext = dot > 0 ? name.slice(dot) : '';
      let n = 2;
      while (taken.has(`${stem} (${n})${ext}`.toLowerCase())) n++;
      name = `${stem} (${n})${ext}`;
    }
    taken.add(name.toLowerCase());
    inputs.push({ name, bytes });
  };
  for (const ref of a.files) {
    const r = await resolveRunPythonInput(deps.userId, chatId, ref, budget);
    if (!r.ok) return `run_python: ${r.message} The code was NOT run.`;
    budget -= r.bytes.length;
    addInput(r.filename, r.bytes);
  }
  // Auto-mount recent chat uploads (last 15 min) that weren't explicitly named
  // in `files` so dropping an .xlsx/.csv/.pdf into chat works on the very first
  // run_python call without a wasted missing-file roundtrip. Best-effort &
  // fail-open: skips oversized/duplicate files and never aborts the run.
  if (
    chatId &&
    inputs.length < RUN_PYTHON_MAX_INPUT_FILES &&
    typeof (prisma.chatFile as any)?.findMany === 'function'
  ) {
    try {
      if (await canReadChat(chatId, deps.userId)) {
        const since = new Date(Date.now() - RUN_PYTHON_AUTO_MOUNT_WINDOW_MS);
        const recent: Array<{ id: string; uploadId?: string | null; filename: string; sizeBytes: number }> = await (prisma.chatFile as any).findMany({
          where: { chatId, createdAt: { gte: since } },
          orderBy: { createdAt: 'desc' },
          take: RUN_PYTHON_MAX_INPUT_FILES,
          select: { id: true, uploadId: true, filename: true, sizeBytes: true },
        });
        let autoBudget = Math.min(budget, RUN_PYTHON_AUTO_MOUNT_MAX_BYTES);
        for (const meta of recent) {
          if (inputs.length >= RUN_PYTHON_MAX_INPUT_FILES) break;
          const idLow = String(meta.id || '').toLowerCase();
          const upLow = meta.uploadId ? String(meta.uploadId).toLowerCase() : '';
          const safeLow = sandboxFileName(meta.filename, '').toLowerCase();
          if (resolvedRefs.has(idLow) || (upLow && resolvedRefs.has(upLow)) || (safeLow && taken.has(safeLow))) continue;
          if (!Number.isFinite(meta.sizeBytes) || meta.sizeBytes <= 0 || meta.sizeBytes > autoBudget) continue;
          const row: any = await prisma.chatFile.findUnique({ where: { id: meta.id }, select: { data: true } }).catch(() => null);
          if (!row?.data) continue;
          const bytes = Buffer.from(row.data);
          if (bytes.length > autoBudget) continue;
          autoBudget -= bytes.length;
          budget -= bytes.length;
          resolvedRefs.add(idLow);
          addInput(meta.filename, bytes);
        }
      }
    } catch { /* best-effort auto-mount never fails the run */ }
  }

  const notes: string[] = [];
  let ensured = await ensureChatPythonContainer(chatId);
  if (!ensured.ok) return sandboxRefusal(ensured);
  if (ghost) {
    if (host.markGhost) markGhostPythonTurn(chatId);
    host.onGhost?.();
  }

  // One bounded retry when the container vanished under the call (reaped / removed): the code provably never ran.
  for (let attempt = 0; attempt < 2; attempt++) {
    const before = await listOutputs(chatId);
    if (before.gone && attempt === 0) {
      ensured = await ensureChatPythonContainer(chatId);
      if (!ensured.ok) return sandboxRefusal(ensured);
      notes.push('Note: the sandbox had been cleared, so files from earlier calls in this chat are gone.');
      continue;
    }
    let copyLostSandbox = false;
    const unpackedNotes: string[] = [];
    const takenUnpackDirs = new Set<string>();
    for (const f of inputs) {
      const w = await chatPythonExec(chatId, ['sh', '-c', 'cat > "$1"', 'sh', `/work/input/${f.name}`], { input: f.bytes, timeoutMs: 120_000, maxBytes: 64 * 1024 });
      if (w.code !== 0) {
        if (chatPythonContainerGone(w) && attempt === 0) { copyLostSandbox = true; break; }
        return `run_python: copying ${f.name} into the sandbox failed (${w.stderr.toString('utf8').trim().slice(0, 200) || `exit ${w.code}`}). The code was NOT run.`;
      }
      // Phase 1 consolidation: auto-unpack sanitized uploaded folder/ZIP archives
      // into /work/input/<folderName>/ inside the isolated sandbox so Python can
      // walk the real directory tree directly without manual zipfile boilerplate.
      if (f.name.toLowerCase().endsWith('.zip')) {
        try {
          const { listCleanArchiveEntries, readCleanArchiveEntry } = await import('./archive-upload.service');
          const { normalizeUploadRelPath, classifyUploadPath } = await import('./upload-path-policy');
          const listing = listCleanArchiveEntries(f.bytes, f.name);
          const AUTO_UNPACK_MAX_FILES = 200;
          const AUTO_UNPACK_MAX_BYTES = 32 * 1024 * 1024;
          if (listing.entries.length > AUTO_UNPACK_MAX_FILES || listing.totalBytes > AUTO_UNPACK_MAX_BYTES) {
            unpackedNotes.push(
              `Uploaded archive /work/input/${f.name} (${listing.entries.length} files, ${humanSize(listing.totalBytes)}) was not auto-extracted (auto-extract cap: ${AUTO_UNPACK_MAX_FILES} files / 32 MB); read entries directly with Python's zipfile module.`,
            );
          } else if (listing.entries.length > 0) {
            let dirName = listing.rootName;
            if (takenUnpackDirs.has(dirName.toLowerCase())) {
              let n = 2;
              while (takenUnpackDirs.has(`${listing.rootName}-${n}`.toLowerCase())) n++;
              dirName = `${listing.rootName}-${n}`;
            }
            takenUnpackDirs.add(dirName.toLowerCase());
            const rootDir = `/work/input/${dirName}`;
            const safeEntries: Array<{ relPath: string; stripped: string[] }> = [];
            const dirSet = new Set<string>([rootDir]);
            for (const entry of listing.entries) {
              const norm = normalizeUploadRelPath(entry.path);
              if (!norm.ok || classifyUploadPath(norm.segments, false).action !== 'allow') continue;
              const stripped = norm.segments.length > 1 && norm.segments[0] === listing.rootName
                ? norm.segments.slice(1)
                : norm.segments;
              if (!stripped.length) continue;
              safeEntries.push({ relPath: norm.relPath, stripped });
              if (stripped.length > 1) {
                dirSet.add(`${rootDir}/${stripped.slice(0, -1).join('/')}`);
              }
            }
            // Remove any pre-existing directory or symlink at rootDir (defeats
            // symlink planted by an earlier run_python turn AND clears stale files).
            await chatPythonExec(chatId, ['rm', '-rf', '--', rootDir], { timeoutMs: 15_000, maxBytes: 16 * 1024 });
            const mk = await chatPythonExec(chatId, ['mkdir', '-p', '--', ...dirSet], { timeoutMs: 15_000, maxBytes: 16 * 1024 });
            if (mk.code !== 0 && chatPythonContainerGone(mk) && attempt === 0) {
              copyLostSandbox = true;
              break;
            }
            if (mk.code === 0) {
              let extracted = 0;
              for (const entry of safeEntries) {
                const decoded = readCleanArchiveEntry(f.bytes, entry.relPath);
                if (!decoded.ok) continue;
                const dest = `${rootDir}/${entry.stripped.join('/')}`;
                const ew = await chatPythonExec(chatId, ['sh', '-c', 'cat > "$1"', 'sh', dest], { input: decoded.bytes, timeoutMs: 15_000, maxBytes: 16 * 1024 });
                if (ew.code !== 0 && chatPythonContainerGone(ew) && attempt === 0) {
                  copyLostSandbox = true;
                  break;
                }
                if (ew.code === 0) extracted++;
              }
              if (copyLostSandbox) break;
              if (extracted > 0) {
                const partial = extracted < listing.entries.length ? `${extracted}/${listing.entries.length}` : `${extracted}`;
                unpackedNotes.push(`Uploaded folder extracted to ${rootDir}/ (${partial} files).`);
              } else {
                unpackedNotes.push(`Uploaded archive /work/input/${f.name} could not be auto-extracted; read it directly with Python's zipfile module.`);
              }
            }
          }
        } catch {
          unpackedNotes.push(`Uploaded archive /work/input/${f.name} was not auto-extracted; read it directly with Python's zipfile module.`);
        }
      }
    }
    for (const n of unpackedNotes) notes.push(n);
    if (copyLostSandbox) {
      ensured = await ensureChatPythonContainer(chatId);
      if (!ensured.ok) return sandboxRefusal(ensured);
      notes.push('Note: the sandbox had been cleared, so files from earlier calls in this chat are gone.');
      continue;
    }
    noteChatPythonUse(chatId);
    const t0 = Date.now();
    const run = await chatPythonExec(
      chatId,
      ['timeout', '-k', '3', String(a.timeoutSec), 'python3', '-u', '-'],
      // The runner's own limit is a backstop: `timeout` kills the program INSIDE the
      // container (a killed docker CLI would leave it running).
      { input: a.code, timeoutMs: a.timeoutSec * 1000 + 20_000, headTail: { head: 256 * 1024, tail: 128 * 1024 } },
    );
    const elapsedMs = Date.now() - t0;
    // The program's own stderr could carry the daemon's words: retry only when the
    // container is really not running (the code provably never started).
    if (chatPythonContainerGone(run) && run.stdoutBytes === 0 && attempt === 0 && !(await chatPythonContainerRunning(chatId))) {
      ensured = await ensureChatPythonContainer(chatId);
      if (!ensured.ok) return sandboxRefusal(ensured);
      notes.push('Note: the sandbox had been cleared, so files from earlier calls in this chat are gone.');
      continue;
    }
    const exitCode = run.timedOut ? null : run.code;
    const status: RunPythonOutcome['status'] = run.timedOut || exitCode === 124
      ? 'timeout'
      : exitCode === 137 && elapsedMs >= a.timeoutSec * 1000 ? 'timeout'
        : exitCode === 137 ? 'killed'
          : exitCode === 0 ? 'ok' : 'error';
    const stdoutText = run.stdout.toString('utf8');
    const stderrText = run.stderr.toString('utf8');
    const out = capOutput(stdoutText, RUN_PYTHON_OUTPUT_CAP_CHARS, run.stdoutClipped);
    const err = capOutput(stderrText, RUN_PYTHON_OUTPUT_CAP_CHARS, run.stderrClipped);
    const saved: RunPythonSavedFile[] = [];
    const skipped: Array<{ filename: string; reason: string }> = [];
    const after = await listOutputs(chatId);
    if (after.ok) await collectOutputs(chatId, before.files, after.files, deps, saved, skipped);
    else skipped.push({ filename: '/work/output', reason: 'the output folder could not be read after the run' });
    const outcome: RunPythonOutcome = {
      status, exitCode, elapsedMs, timeoutSec: a.timeoutSec,
      stdout: out.text, stdoutChars: run.stdoutClipped ? Math.max(run.stdoutBytes, stdoutText.length) : stdoutText.length, stdoutCapped: out.capped,
      stderr: err.text, stderrChars: run.stderrClipped ? Math.max(run.stderrBytes, stderrText.length) : stderrText.length, stderrCapped: err.capped,
      saved, skipped, inputs: inputs.map((f) => ({ path: `/work/input/${f.name}`, size: f.bytes.length })), notes, ghost,
    };
    logger.info(`run_python: chat ${chatId} — ${status} (exit ${exitCode ?? 'n/a'}, ${elapsedMs} ms, ${inputs.length} input(s), ${saved.length} saved, ${skipped.length} skipped)${ghost ? ' [ghost]' : ''}`);
    return formatRunPythonResult(outcome);
  }
  return RUN_PYTHON_MSG.noSandbox;
}

function sandboxRefusal(r: { ok: false; reason: 'unavailable' | 'capacity' | 'create_failed'; detail?: string }): string {
  if (r.reason === 'capacity') return RUN_PYTHON_MSG.capacity;
  if (r.reason === 'create_failed') {
    return `The code interpreter's sandbox could not be started (${(r.detail || 'unknown error').slice(0, 200)}). The code was NOT run — tell the user and do not retry this turn.`;
  }
  return RUN_PYTHON_MSG.noSandbox;
}

/** Save the files this call wrote (new or changed) in /work/output, within the type / count / size caps. */
async function collectOutputs(
  chatId: string,
  before: Map<string, { size: number; stamp: string }>,
  after: Map<string, { size: number; stamp: string }>,
  deps: RunPythonDeps,
  saved: RunPythonSavedFile[],
  skipped: Array<{ filename: string; reason: string }>,
): Promise<void> {
  const changed = [...after.entries()].filter(([name, v]) => before.get(name)?.stamp !== v.stamp).sort(([x], [y]) => x.localeCompare(y));
  let total = 0;
  for (const [name, meta] of changed) {
    const ext = (name.split('.').pop() || '').toLowerCase();
    const type = name.includes('.') ? RUN_PYTHON_OUTPUT_TYPES[ext] : undefined;
    if (!type) { skipped.push({ filename: name, reason: `unsupported type — save png, jpg, svg, csv, xlsx, json, txt, md or pdf` }); continue; }
    if (saved.length >= RUN_PYTHON_MAX_OUTPUT_FILES) { skipped.push({ filename: name, reason: `more than ${RUN_PYTHON_MAX_OUTPUT_FILES} files in one call` }); continue; }
    if (meta.size === 0) { skipped.push({ filename: name, reason: 'empty file' }); continue; }
    if (meta.size > RUN_PYTHON_MAX_OUTPUT_FILE_BYTES) { skipped.push({ filename: name, reason: `${humanSize(meta.size)} is over the ${humanSize(RUN_PYTHON_MAX_OUTPUT_FILE_BYTES)} per-file cap` }); continue; }
    if (total + meta.size > RUN_PYTHON_MAX_OUTPUT_TOTAL_BYTES) { skipped.push({ filename: name, reason: `over the ${humanSize(RUN_PYTHON_MAX_OUTPUT_TOTAL_BYTES)} per-call total` }); continue; }
    const read = await chatPythonExec(chatId, ['cat', '--', `/work/output/${name}`], { timeoutMs: 60_000, maxBytes: RUN_PYTHON_MAX_OUTPUT_FILE_BYTES });
    if (read.code !== 0 || read.overflow) { skipped.push({ filename: name, reason: read.overflow ? 'grew past the per-file cap while it was being read' : 'could not be read' }); continue; }
    const bytes = read.stdout;
    if (type.inline && !sniffInline(bytes, type.mimeType)) { skipped.push({ filename: name, reason: `is not really a ${type.format.toUpperCase()} image` }); continue; }
    total += bytes.length;
    const filename = sandboxFileName(name, `output.${type.format}`);
    const header = `${PYTHON_OUTPUT_MARKER} ${filename} — written by run_python in chat ${chatId}`;
    const textContent = type.text ? `${header}\n${bytes.toString('utf8').slice(0, OUTPUT_TEXT_CONTENT_CAP)}` : header;
    const stored = await deps.storeOutput({ filename, format: type.format, mimeType: type.mimeType, bytes, textContent });
    if (!stored.ok) { skipped.push({ filename: name, reason: stored.message }); continue; }
    saved.push({ filename, format: type.format, size: bytes.length, fileId: stored.id, inline: !!type.inline });
    if (type.inline) deps.attachImage({ mediaType: type.mimeType, data: bytes.toString('base64'), name: filename, fileId: stored.id });
  }
}

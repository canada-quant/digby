/**
 * Disk-backed tool-result spillover, lossless Pass-1 duplicate dedup,
 * unread tail excerpts, and provider-billed context char floor.
 *
 * Security & durability invariants:
 *   - Symlink-safe private spill directories (`ensureOwnedPrivateDir`: `lstat`
 *     real-directory + owner-uid check + `0o700` mode).
 *   - Exclusive file creation (`writeSpillFileExclusive`: `O_CREAT | O_EXCL |
 *     O_NOFOLLOW`, `0o600`, content-hashed filename, ANSI-stripped +
 *     secret-redacted before persisting, read-back byte verification).
 *   - 40% head / 60% tail inline previews so trailing stderr / test failure
 *     summaries are preserved alongside an exact `read_file` recovery pointer.
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { redactUrlCredentials } from '../../../utils/redact-credentials';
import { redactInboundSecrets } from '../platform/secret-scan';

/** Head/tail split for inline spillover previews: 40% head, 60% tail. */
export const SPILL_HEAD_RATIO = 0.4;
export const SPILL_TAIL_RATIO = 0.6;

/** Head and tail edge size kept for unread tool results demoted under pressure. */
export const UNREAD_EXCERPT_EDGE_CHARS = 600;

/** Conservative chars-per-token floor matching provider token billing (protects CJK/code). */
export const CHARS_PER_TOKEN_FLOOR = 4;

/** Prefix marking a lossless Pass-1 duplicate tool-result back-reference. */
export const DEDUP_TOOL_RESULT_PREFIX = '[duplicate tool output:';

/** Marker introducing an archived spill-file pointer inside previews/stubs. */
export const SPILL_POINTER_LABEL = 'Full output archived at:';

/** Deterministic heading appended to compaction recaps to preserve spill pointers. */
export const SPILL_LIST_HEADING = 'Archived tool output (inspect with read_file):';

/** Default minimum tool-result length for Pass-1 duplicate deduplication. */
export const DEFAULT_DEDUP_MIN_CHARS = 200;

const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;

/** ANSI CSI, OSC, and single-character terminal escape sequences. */
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\)|[@-Z\\-_])/g;

/** Match archived spill paths inside tool previews, stubs, or prior recaps. */
const SPILL_POINTER_RE = /Full output archived at:\s*([^\s)\]]+)/g;
const SPILL_LIST_LINE_RE = /^- ([^\s]+)$/gm;

export interface SpillMessage {
  role: string;
  content?: any;
  tool_call_id?: string;
  [k: string]: any;
}

export interface SpillWriteOptions {
  /** Safe filename prefix (e.g. tool name). */
  prefix?: string;
  /** File extension without leading dot (default 'txt'). */
  ext?: string;
  /** Strip ANSI & redact secrets before writing (default true). */
  sanitize?: boolean;
}

export interface SpillWriteResult {
  path: string;
  sha256: string;
  bytes: number;
  reused: boolean;
  redacted: boolean;
}

export interface SpillToolOutputOptions extends SpillWriteOptions {
  spillDir: string;
  maxInlineChars: number;
}

export interface SpillToolOutputResult {
  content: string;
  spilled: boolean;
  spillPath?: string;
  sha256?: string;
  originalChars: number;
  redacted: boolean;
}

export interface DedupToolResultsOutcome<T extends SpillMessage = SpillMessage> {
  messages: T[];
  deduplicated: number;
  freedChars: number;
  deduplicatedIds: string[];
}

/** UTF-16 surrogate-pair-safe prefix slice (never ends on a lone high surrogate). */
export function safeHeadSlice(s: string, len: number): string {
  if (len <= 0) return '';
  if (len >= s.length) return s;
  let end = len;
  const last = s.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return s.slice(0, end);
}

/** UTF-16 surrogate-pair-safe suffix slice (never starts on a lone low surrogate). */
export function safeTailSlice(s: string, len: number): string {
  if (len <= 0) return '';
  if (len >= s.length) return s;
  let start = s.length - len;
  const first = s.charCodeAt(start);
  if (first >= 0xdc00 && first <= 0xdfff) start += 1;
  return s.slice(start);
}

/** Strip ANSI terminal escape sequences. Pure. */
export function stripAnsi(text: string): string {
  if (!text) return '';
  return String(text).replace(ANSI_ESCAPE_RE, '');
}

/**
 * Prepare raw tool output for disk spillover: strip ANSI escape codes, redact
 * URL credentials & structured/assignment secrets, and remove NUL bytes.
 * Fail-open: never throws on unusual text.
 */
export function sanitizeForSpill(text: string): { text: string; redacted: boolean } {
  const raw = String(text ?? '');
  const noAnsi = stripAnsi(raw).replace(/\u0000/g, '');
  let cleaned = noAnsi;
  try {
    cleaned = redactInboundSecrets(cleaned);
    cleaned = redactUrlCredentials(cleaned);
  } catch {
    cleaned = noAnsi;
  }
  return { text: cleaned, redacted: cleaned !== noAnsi };
}

function makePermissionError(message: string): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = 'EPERM';
  return err;
}

/**
 * Create `dirPath` with `0o700` permissions and prove it is a real directory
 * owned by the current user (never following a pre-planted symlink or adopting
 * another user's directory in a shared temp root).
 */
export function ensureOwnedPrivateDir(dirPath: string): string {
  const resolved = path.resolve(String(dirPath || ''));
  if (!resolved) {
    throw makePermissionError('Spill directory path must be non-empty');
  }

  // Pre-check existing leaf before mkdirSync so a pre-planted symlink fails
  // explicitly with EPERM instead of adopting the symlink target.
  let existingStat: fs.Stats | null = null;
  try {
    existingStat = fs.lstatSync(resolved);
  } catch (err: any) {
    if (err?.code !== 'ENOENT') throw err;
  }

  if (existingStat) {
    if (existingStat.isSymbolicLink() || !existingStat.isDirectory()) {
      throw makePermissionError(`Refusing to use spill directory ${resolved}: not a real directory (symlink?)`);
    }
  } else {
    fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
  }

  const st = fs.lstatSync(resolved);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw makePermissionError(`Refusing to use spill directory ${resolved}: not a real directory (symlink?)`);
  }

  if (typeof process.getuid === 'function') {
    const uid = process.getuid();
    if (st.uid !== uid) {
      throw makePermissionError(`Refusing to use spill directory ${resolved}: owned by uid ${st.uid}, expected ${uid}`);
    }
    if ((st.mode & 0o077) !== 0) {
      fs.chmodSync(resolved, 0o700);
    }
  }

  return resolved;
}

function safeToken(raw: string | undefined, fallback: string, maxLen: number): string {
  const clean = String(raw ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '')
    .slice(0, maxLen);
  return clean || fallback;
}

/**
 * Write `content` to a content-hashed file inside `spillDir` using exclusive
 * symlink-refusing creation (`O_CREAT | O_EXCL | O_NOFOLLOW`, `0o600`), with
 * ANSI stripping & secret redaction applied before persisting and full
 * read-back byte verification.
 *
 * If an identical content-hashed regular file owned by this user already exists,
 * verifies its SHA-256 and reuses it losslessly; if a symlink or foreign file
 * sits at the path, fails closed with `EPERM`.
 */
export function writeSpillFileExclusive(
  spillDir: string,
  content: string,
  opts: SpillWriteOptions = {},
): SpillWriteResult {
  const dir = ensureOwnedPrivateDir(spillDir);
  const doSanitize = opts.sanitize !== false;
  const prepared = doSanitize ? sanitizeForSpill(content) : { text: String(content ?? ''), redacted: false };
  const payload = prepared.text.endsWith('\n') ? prepared.text : `${prepared.text}\n`;
  const data = Buffer.from(payload, 'utf8');
  const sha256 = crypto.createHash('sha256').update(data).digest('hex');

  const prefix = opts.prefix ? `${safeToken(opts.prefix, 'tool', 32)}-` : '';
  const ext = safeToken(opts.ext, 'txt', 8);
  const baseStem = `${prefix}${sha256.slice(0, 24)}`;

  const maxAttempts = 16;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const filename = attempt === 0 ? `${baseStem}.${ext}` : `${baseStem}-${attempt}.${ext}`;
    const filePath = path.join(dir, filename);

    try {
      const fd = fs.openSync(
        filePath,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW,
        0o600,
      );
      let wrote = false;
      try {
        fs.writeFileSync(fd, data);
        wrote = true;
      } finally {
        fs.closeSync(fd);
      }

      if (wrote) {
        if (typeof process.getuid === 'function') {
          const st = fs.lstatSync(filePath);
          if ((st.mode & 0o177) !== 0) {
            fs.chmodSync(filePath, 0o600);
          }
        }
        const readBack = fs.readFileSync(filePath);
        if (readBack.length !== data.length || !readBack.equals(data)) {
          try { fs.unlinkSync(filePath); } catch { /* best-effort cleanup */ }
          throw new Error(`Spill file verification failed for ${filePath}`);
        }
      }

      return {
        path: filePath,
        sha256,
        bytes: data.length,
        reused: false,
        redacted: prepared.redacted,
      };
    } catch (err: any) {
      if (err?.code === 'ELOOP') {
        throw makePermissionError(`Refusing to write spill file ${filePath}: path is a symlink`);
      }
      if (err?.code !== 'EEXIST') {
        throw err;
      }

      // Inspect existing path without following symlinks.
      const st = fs.lstatSync(filePath);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw makePermissionError(`Refusing to write spill file ${filePath}: existing path is a symlink or non-file`);
      }
      if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
        throw makePermissionError(`Refusing to reuse spill file ${filePath}: owned by uid ${st.uid}`);
      }
      if (typeof process.getuid === 'function' && (st.mode & 0o177) !== 0) {
        fs.chmodSync(filePath, 0o600);
      }
      const existingBytes = fs.readFileSync(filePath);
      if (existingBytes.length === data.length && existingBytes.equals(data)) {
        return {
          path: filePath,
          sha256,
          bytes: data.length,
          reused: true,
          redacted: prepared.redacted,
        };
      }
      // Rare prefix collision with different content — continue loop to next suffix.
    }
  }

  throw new Error(`Failed to allocate unique spill filename after ${maxAttempts} attempts in ${dir}`);
}

/**
 * Format an inline head+tail preview retaining **40% head and 60% tail** so
 * trailing stderr / test failure summaries survive alongside the exact disk
 * spill path readable via `read_file`. Pure & UTF-16 surrogate-pair safe.
 */
export function formatHeadTailSpillPreview(
  text: string,
  maxInlineChars: number,
  spillPath: string,
): string {
  const s = String(text ?? '');
  const cap = Math.max(0, Math.floor(maxInlineChars));
  if (s.length <= cap) return s;

  const pointer = spillPath
    ? ` ${SPILL_POINTER_LABEL} ${spillPath} (inspect with read_file)`
    : '';
  const buildNotice = (omitted: number) =>
    `\n\n... [TOOL OUTPUT TRUNCATED — ${omitted.toLocaleString('en-US')} chars omitted out of ${s.length.toLocaleString('en-US')} total.${pointer}] ...\n\n`;

  const worstNotice = buildNotice(s.length);
  if (cap <= worstNotice.length + 10) {
    const compact = spillPath
      ? `[truncated ${s.length.toLocaleString('en-US')} chars; ${SPILL_POINTER_LABEL} ${spillPath} (inspect with read_file)]`
      : `[truncated ${s.length.toLocaleString('en-US')} chars]`;
    if (cap <= compact.length) return compact;
    const rem = cap - compact.length - 1;
    const headLen = Math.floor(rem * SPILL_HEAD_RATIO);
    const tailLen = rem - headLen;
    return `${safeHeadSlice(s, headLen)}${compact}\n${safeTailSlice(s, tailLen)}`;
  }

  const keepBudget = cap - worstNotice.length;
  const headBudget = Math.floor(keepBudget * SPILL_HEAD_RATIO);
  const tailBudget = keepBudget - headBudget;

  const head = safeHeadSlice(s, headBudget);
  const tail = safeTailSlice(s, tailBudget);
  const omitted = Math.max(1, s.length - head.length - tail.length);
  return `${head}${buildNotice(omitted)}${tail}`;
}

/**
 * Convenience pipeline: when `text` exceeds `maxInlineChars`, persist the
 * sanitized full output to `spillDir` and return a 40%/60% head+tail preview
 * pointing to the exact file. Fail-open on disk errors (still returns a
 * bounded 40%/60% preview without throwing).
 */
export function spillToolOutput(text: string, opts: SpillToolOutputOptions): SpillToolOutputResult {
  const s = String(text ?? '');
  if (s.length <= opts.maxInlineChars) {
    return { content: s, spilled: false, originalChars: s.length, redacted: false };
  }

  const prepared = opts.sanitize === false ? { text: s, redacted: false } : sanitizeForSpill(s);
  let spillPath = '';
  let sha256: string | undefined;
  try {
    const written = writeSpillFileExclusive(opts.spillDir, prepared.text, {
      prefix: opts.prefix,
      ext: opts.ext,
      sanitize: false, // already sanitized above
    });
    spillPath = written.path;
    sha256 = written.sha256;
  } catch {
    spillPath = '';
  }

  const preview = formatHeadTailSpillPreview(prepared.text, opts.maxInlineChars, spillPath);
  return {
    content: preview,
    spilled: Boolean(spillPath),
    ...(spillPath ? { spillPath } : {}),
    ...(sha256 ? { sha256 } : {}),
    originalChars: s.length,
    redacted: prepared.redacted,
  };
}

/**
 * Pass-1 lossless deduplication of byte-identical tool results across history.
 * Keeps the **newest** full copy intact and replaces older identical tool
 * results with a compact back-reference stub naming the newer `tool_call_id`.
 * Never mutates input messages or alters message order/roles/pairing. Pure.
 */
export function dedupIdenticalToolResults<T extends SpillMessage>(
  messages: ReadonlyArray<T>,
  opts: { minChars?: number } = {},
): DedupToolResultsOutcome<T> {
  const minChars = Math.max(1, Math.floor(opts.minChars ?? DEFAULT_DEDUP_MIN_CHARS));
  const out = messages.slice();
  const seen = new Map<string, { newestIndex: number; toolCallId: string }>();
  const deduplicatedIds: string[] = [];
  let deduplicated = 0;
  let freedChars = 0;

  for (let i = out.length - 1; i >= 0; i--) {
    const m = out[i];
    if (m?.role !== 'tool' || typeof m.content !== 'string') continue;
    const body = m.content;
    if (body.length < minChars) continue;
    if (body.startsWith(DEDUP_TOOL_RESULT_PREFIX) || body.startsWith('[cleared to save context')) continue;

    const hash = crypto.createHash('sha256').update(body, 'utf8').digest('hex');
    const existing = seen.get(hash);
    if (!existing) {
      seen.set(hash, {
        newestIndex: i,
        toolCallId: typeof m.tool_call_id === 'string' && m.tool_call_id ? m.tool_call_id : `msg_${i}`,
      });
      continue;
    }

    const stub = `${DEDUP_TOOL_RESULT_PREFIX} identical to more recent call ${existing.toolCallId} (${body.length.toLocaleString('en-US')} chars)]`;
    if (stub.length >= body.length) continue;

    out[i] = { ...m, content: stub };
    deduplicated += 1;
    freedChars += body.length - stub.length;
    if (typeof m.tool_call_id === 'string' && m.tool_call_id) {
      deduplicatedIds.push(m.tool_call_id);
    }
  }

  deduplicatedIds.reverse();
  return { messages: out, deduplicated, freedChars, deduplicatedIds };
}

/**
 * Unread tail pressure stub: keeps a 600-char head + 600-char tail excerpt
 * plus an optional disk spill pointer so a huge unread tool output demoted
 * under tail pressure never leaves the model answering blind or blindly
 * re-running side-effecting commands. Pure & UTF-16 surrogate-pair safe.
 */
export function unreadExcerptStub(
  text: string,
  spillPath?: string | null,
  opts: { edgeChars?: number; toolName?: string } = {},
): string {
  const s = String(text ?? '');
  const edge = Math.max(1, Math.floor(opts.edgeChars ?? UNREAD_EXCERPT_EDGE_CHARS));
  if (s.length <= edge * 2) return s;

  const head = safeHeadSlice(s, edge);
  const tail = safeTailSlice(s, edge);
  const label = opts.toolName ? `[${opts.toolName}] ` : '';
  const recovery = spillPath
    ? `${SPILL_POINTER_LABEL} ${spillPath} (inspect with read_file instead of re-running the call).`
    : 'Page the rest with a narrower read/command rather than re-running side-effecting calls.';

  return [
    `${label}Unread tool output (${s.length.toLocaleString('en-US')} chars) demoted under context pressure; first ${head.length} and last ${tail.length} chars follow. ${recovery}`,
    '--- begin head excerpt ---',
    head,
    '--- end of head / start of tail ---',
    tail,
    '--- end excerpt ---',
  ].join('\n');
}

/**
 * Floor a rough character-based context estimate using the provider's real
 * billed `lastRealPromptTokens * 4` so CJK / dense code / non-ASCII token
 * ratios never under-estimate actual context pressure. Pure.
 */
export function effectiveContextChars(
  charEstimate: number,
  lastRealPromptTokens?: number | null,
): number {
  const est = typeof charEstimate === 'number' && Number.isFinite(charEstimate) && charEstimate > 0
    ? Math.floor(charEstimate)
    : 0;
  const realTokens =
    typeof lastRealPromptTokens === 'number' && Number.isFinite(lastRealPromptTokens) && lastRealPromptTokens > 0
      ? Math.floor(lastRealPromptTokens)
      : 0;
  return Math.max(est, realTokens * CHARS_PER_TOKEN_FLOOR);
}

/** True when `content` already carries an archived spill-file pointer. Pure. */
export function hasSpillPointer(content: unknown): boolean {
  return typeof content === 'string' && content.includes(SPILL_POINTER_LABEL);
}

/**
 * Extract every unique archived spill file path referenced across a list of
 * messages or raw strings, preserving first-seen order. Pure.
 */
export function extractSpillPointers(inputs: ReadonlyArray<SpillMessage | string | null | undefined>): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const add = (p: string) => {
    const clean = p.replace(/[.,;:'"`)\]]+$/, '').trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      found.push(clean);
    }
  };

  for (const item of inputs) {
    let text = '';
    if (typeof item === 'string') {
      text = item;
    } else if (item && typeof item === 'object') {
      if (typeof item.content === 'string') text = item.content;
      else if (Array.isArray(item.content)) {
        text = item.content
          .map((p: any) => (p?.type === 'text' ? String(p.text ?? '') : ''))
          .join('\n');
      }
    }
    if (!text) continue;

    SPILL_POINTER_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = SPILL_POINTER_RE.exec(text)) !== null) {
      add(m[1]);
    }

    const headingIdx = text.indexOf(SPILL_LIST_HEADING);
    if (headingIdx >= 0) {
      const section = text.slice(headingIdx + SPILL_LIST_HEADING.length);
      SPILL_LIST_LINE_RE.lastIndex = 0;
      while ((m = SPILL_LIST_LINE_RE.exec(section)) !== null) {
        if (m[1].includes('/') || m[1].includes('\\')) {
          add(m[1]);
        }
      }
    }
  }
  return found;
}

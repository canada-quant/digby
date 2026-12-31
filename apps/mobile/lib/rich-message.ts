/**
 * rich-message — pure parsing, preprocessing, link classification, and structured
 * transcript helpers for Digby mobile Frontier chat rendering.
 *
 * Covers web parity across:
 *   - Math delimiters (\[...\] / \(...\) → $$...$$ / $...$, leaving currency untouched)
 *   - Leaked <tool_call> markup stripping & trailing harness verification chrome peeling
 *   - file:<uuid> link rewriting + Digby authed file/image/audio/video link detection
 *   - Internal chat/note/entity-ref deep link parsing
 *   - Python run result parser (run_python), Note edit diff parser (edit_note)
 *   - Task card event parser, state reducer, and redundant handoff filter
 *   - ask_user PendingQuestion parser & multi-select answer composer
 *   - Canvas message attachment & live SSE canvas upsert
 *   - OwnerInbox card & ProjectStatus card structured parsers
 *   - Follow-up suggestion sanitizer & Google redirect URL unwrapper
 *   - Live Browser Agent run cards reducer (credential_request, saved_login_confirm)
 */

import type { CanvasDocumentSummary, TaskArtifact, TaskEventPayload, TaskUpdateEntry } from '@digby/api';

// ── 1. Math Delimiter Normalization ─────────────────────────────────────────

const LATEX_LIKE_RE = /\\[a-zA-Z]+|[\^_=]/;

/**
 * Split markdown into code-protected vs prose segments (fenced ``` / ~~~ blocks
 * and inline `...` spans) so text transforms never corrupt code.
 */
function mapOutsideCode(input: string, fn: (segment: string) => string): string {
  if (!input) return '';
  const tokenRe = /(^|\n)([ \t]{0,3}(?:`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]{0,3}(?:`{3,}|~{3,})[ \t]*(?=\n|$)|$))|(`+[^`\n]*?`+)/g;
  let out = '';
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(input)) !== null) {
    if (m.index > last) out += fn(input.slice(last, m.index));
    out += m[0];
    last = m.index + m[0].length;
  }
  if (last < input.length) out += fn(input.slice(last));
  return out;
}

/**
 * Convert LaTeX `\[...\]` → `\n$$\n...\n$$\n` and `\(...\)` → `$...$` when
 * the inner expression looks like LaTeX (contains a `\command`, `^`, `_`, or `=`).
 * Plain currency like `$10 and $20` and bracketed citations like `\[1\]` stay untouched.
 */
export function normalizeMathDelimiters(markdown: string): string {
  if (!markdown || (!markdown.includes('\\[') && !markdown.includes('\\('))) return markdown || '';
  return mapOutsideCode(markdown, (seg) => {
    let s = seg.replace(/\\\[([\s\S]+?)\\\]/g, (full, inner: string) => {
      const body = inner.trim();
      if (!body || !LATEX_LIKE_RE.test(body)) return full;
      return `\n$$\n${body}\n$$\n`;
    });
    s = s.replace(/\\\(([^\n]+?)\\\)/g, (full, inner: string) => {
      const body = inner.trim();
      if (!body || !LATEX_LIKE_RE.test(body)) return full;
      return `$${body}$`;
    });
    return s;
  });
}

// ── 2. Leaked Tool Markup & Harness Chrome ──────────────────────────────────

const TOOL_LEAK_RE =
  /<\|?tool_calls?_section_(?:begin|end)\|?>|<\|?tool_call_(?:begin|end)\|?>|<tool_call>[\s\S]*?<\/tool_call>|<function_calls>[\s\S]*?<\/function_calls>/gi;

export function stripToolMarkupForRender(markdown: string): string {
  if (!markdown || (!markdown.includes('<') && !markdown.includes('tool_call'))) return markdown || '';
  return mapOutsideCode(markdown, (seg) => seg.replace(TOOL_LEAK_RE, '').replace(/\n{3,}/g, '\n\n'));
}

const HARNESS_CHROME_MARKERS = [
  /\n+```claims\b[\s\S]*$/i,
  /\n+\[HARNESS EVIDENCE GUARD\][\s\S]*$/i,
  /\n+🔍\s*Harness (?:claim|push-claim) verification[\s\S]*$/i,
  /\n+ACTIONS TAKEN \(harness\):[\s\S]*$/i,
  /\n+---\n+\*\*Harness verification\*\*[\s\S]*$/i,
];

const SUPERVISOR_RECEIPTS_HEAD_RE = /^(?:\*{1,2}|_{1,2})?Receipts(?:\s*\([^)\n]{1,40}\))?:(?:\*{1,2}|_{1,2})?\s+(.+)$/i;
const SUPERVISOR_RECEIPT_TOKEN_RE = /\b(?:(?:chat|msg|message|sched|schedule|goal|to-?do|ticket|session|lane|hook|run|deploy|receipt)\s+(?:[0-9a-f]{6,12}|oq_[0-9a-f]{6,12}|cf_[0-9a-f]{6,12}|\d{6,})|oq\s+oq_[0-9a-f]{6,12}|cf\s+cf_[0-9a-f]{6,12}|(?:oq|cf)_[0-9a-f]{6,12}|pr\s*#\d+)\b/gi;
const SUPERVISOR_EXPLICIT_RECEIPT_ID_RE = /\b(?:receipt\s+[0-9a-f]{6,12}|(?:oq|cf)_[0-9a-f]{6,12})\b/i;
const KPI_OF_RECORD_FOOTER_RE = /^\(KPI of record\s*[—–:-][^\n]+\)$/;
const TRAILING_WAKE_NOOP_LINE_RE = /^(?:WAKE|SWEEP):\s*no-op(?:\s*[—–-][^\n]*)?$/;

function isSupervisorReceiptsLine(line: string): boolean {
  const m = SUPERVISOR_RECEIPTS_HEAD_RE.exec(line.trim());
  if (!m) return false;
  const body = m[1].trim();
  const matches = body.match(SUPERVISOR_RECEIPT_TOKEN_RE) ?? [];
  return matches.length >= 2 || (matches.length >= 1 && SUPERVISOR_EXPLICIT_RECEIPT_ID_RE.test(body));
}

function isTrailingSupervisorTrailerLine(line: string): boolean {
  const trimmed = line.trim();
  return (
    isSupervisorReceiptsLine(trimmed)
    || KPI_OF_RECORD_FOOTER_RE.test(trimmed)
    || TRAILING_WAKE_NOOP_LINE_RE.test(trimmed)
  );
}

export function splitHarnessChrome(markdown: string): { body: string; verification: string | null } {
  if (!markdown) return { body: '', verification: null };
  let working = markdown.replace(/\s+$/, '');
  const peeled: string[] = [];

  for (let round = 0; round < 6 && working.length > 0; round++) {
    let matched = false;
    for (const re of HARNESS_CHROME_MARKERS) {
      const m = re.exec(working);
      if (m && m.index >= 0) {
        const nextBody = working.slice(0, m.index).trimEnd();
        const nextVerif = working.slice(m.index).trim();
        if (nextBody.length > 0 && nextVerif.length > 0) {
          peeled.unshift(nextVerif);
          working = nextBody;
          matched = true;
          break;
        }
      }
    }
    if (matched) continue;

    // Peel trailing machine-receipt, KPI-of-record, and WAKE: no-op trailers (only when prose precedes them)
    const nl = working.lastIndexOf('\n');
    if (nl > 0) {
      const lastLine = working.slice(nl + 1).trim();
      if (isTrailingSupervisorTrailerLine(lastLine)) {
        const nextBody = working.slice(0, nl).trimEnd();
        if (nextBody.length > 0) {
          peeled.unshift(lastLine);
          working = nextBody;
          continue;
        }
      }
    }
    break;
  }

  if (peeled.length > 0) {
    return { body: working, verification: peeled.join('\n\n') };
  }
  return { body: markdown, verification: null };
}

// ── 3. File Links, Media Classification & Internal Deep Links ───────────────

const FILE_SCHEME_INLINE_RE = /\]\(file:(?:\/\/)?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\)/gi;
const FILE_SCHEME_REF_RE = /^(\[[^\]]+\]:\s*)file:(?:\/\/)?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s*$/gim;

export function rewriteFileSchemeLinks(markdown: string): string {
  if (!markdown || !/file:/i.test(markdown)) return markdown || '';
  return mapOutsideCode(markdown, (seg) =>
    seg
      .replace(FILE_SCHEME_INLINE_RE, '](/api/digby/generated-files/$1/download)')
      .replace(FILE_SCHEME_REF_RE, '$1/api/digby/generated-files/$2/download')
  );
}

const DIGBY_FILE_HREF_RE =
  /^(?:https?:\/\/[^/]+)?(\/api\/(?:digby|crossmodel)\/(files|generated-files)\/([0-9a-f-]{36})\/(download|inline))(?:\?.*)?$/i;

const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|avif|heic|heif|bmp)(?:$|\?|#)/i;
const AUDIO_EXT_RE = /\.(?:mp3|wav|m4a|aac|ogg|oga|opus|flac)(?:$|\?|#)/i;
const VIDEO_EXT_RE = /\.(?:mp4|mov|m4v|webm)(?:$|\?|#)/i;
const GENERIC_EXT_RE = /\.[a-z0-9]{2,5}(?:$|\?|#)/i;

export interface ParsedDigbyFileLink {
  path: string;
  bucket: 'files' | 'generated-files';
  id: string;
  disposition: 'download' | 'inline';
  kind: 'image' | 'audio' | 'video' | 'file';
  filename: string;
  /**
   * True when `/inline` had no recognizable file extension on either the URL
   * or label (e.g. `[Watch clip](/api/digby/generated-files/<uuid>/inline)`).
   * Callers should probe the server's `Content-Type` (`AuthedMediaBlock`) so
   * video/audio/PDF files are never misrouted into an image view.
   */
  ambiguousInline?: boolean;
}

export function parseDigbyFileHref(url: string, label?: string): ParsedDigbyFileLink | null {
  const trimmed = (url || '').trim();
  const m = DIGBY_FILE_HREF_RE.exec(trimmed);
  if (!m) return null;
  const path = m[1];
  const bucket = m[2].toLowerCase() === 'files' ? 'files' : 'generated-files';
  const id = m[3];
  const disposition = m[4].toLowerCase() === 'inline' ? 'inline' : 'download';
  const cleanLabel = (label || '').trim();
  const looksLikeRawUrl = !cleanLabel || /^\/api\//i.test(cleanLabel) || /^https?:\/\//i.test(cleanLabel);
  const filename = looksLikeRawUrl ? `file-${id.slice(0, 8)}` : cleanLabel;

  let kind: ParsedDigbyFileLink['kind'] = 'file';
  let ambiguousInline = false;
  if (VIDEO_EXT_RE.test(filename) || VIDEO_EXT_RE.test(trimmed)) {
    kind = 'video';
  } else if (AUDIO_EXT_RE.test(filename) || AUDIO_EXT_RE.test(trimmed)) {
    kind = 'audio';
  } else if (IMAGE_EXT_RE.test(filename) || IMAGE_EXT_RE.test(trimmed)) {
    kind = 'image';
  } else if (disposition === 'inline' && !GENERIC_EXT_RE.test(filename)) {
    // Keep kind='image' for backwards compatibility with callers that expect a
    // default media kind, while flagging ambiguousInline so UI components probe
    // Content-Type before committing to image vs video vs audio vs file.
    kind = 'image';
    ambiguousInline = true;
  }
  return { path, bucket, id, disposition, kind, filename, ...(ambiguousInline ? { ambiguousInline: true } : {}) };
}

export function isExternalInlineImageUrl(url: string): boolean {
  const trimmed = (url || '').trim();
  if (!/^https?:\/\//i.test(trimmed)) return false;
  return IMAGE_EXT_RE.test(trimmed);
}

export function isExternalInlineVideoUrl(url: string): boolean {
  const trimmed = (url || '').trim();
  if (!/^https?:\/\//i.test(trimmed)) return false;
  return VIDEO_EXT_RE.test(trimmed);
}

export function isExternalInlineAudioUrl(url: string): boolean {
  const trimmed = (url || '').trim();
  if (!/^https?:\/\//i.test(trimmed)) return false;
  return AUDIO_EXT_RE.test(trimmed);
}

export type InternalLinkTarget =
  | { kind: 'chat'; chatId: string }
  | { kind: 'note'; noteId: string }
  | { kind: 'entity_ref'; refKind: string; refId: string }
  | { kind: 'digby_file'; file: ParsedDigbyFileLink };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseInternalChatLink(url: string, label?: string): InternalLinkTarget | null {
  const trimmed = (url || '').trim();
  if (!trimmed) return null;

  const digbyFile = parseDigbyFileHref(trimmed, label);
  if (digbyFile) return { kind: 'digby_file', file: digbyFile };

  const refMatch = /^#ref:([a-z]+):([0-9a-f-]{6,36})$/i.exec(trimmed);
  if (refMatch) {
    return { kind: 'entity_ref', refKind: refMatch[1].toLowerCase(), refId: refMatch[2] };
  }

  // Strip server origin if present so same-app relative or absolute paths work identically
  let pathPart = trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      pathPart = `${u.pathname}${u.search}`;
    } catch {
      return null;
    }
  }

  const chatQuery = /[?&]chatId=([0-9a-f-]{36})\b/i.exec(pathPart);
  if (chatQuery && UUID_RE.test(chatQuery[1])) {
    return { kind: 'chat', chatId: chatQuery[1] };
  }
  const chatPath = /^\/chat\/([0-9a-f-]{36})(?:[/?#]|$)/i.exec(pathPart);
  if (chatPath && UUID_RE.test(chatPath[1])) {
    return { kind: 'chat', chatId: chatPath[1] };
  }
  const noteQuery = /^\/notes\?[^#]*\bnote=([0-9a-f-]{36})\b/i.exec(pathPart);
  if (noteQuery && UUID_RE.test(noteQuery[1])) {
    return { kind: 'note', noteId: noteQuery[1] };
  }
  return null;
}

/**
 * Full preprocessing pipeline for assistant markdown before EnrichedMarkdownText.
 */
export function prepareAssistantMarkdown(raw: string): string {
  if (!raw) return '';
  let out = raw.replace(/<br\s*\/?>/gi, '\n');
  out = stripToolMarkupForRender(out);
  out = rewriteFileSchemeLinks(out);
  out = normalizeMathDelimiters(out);
  return out;
}

// ── 4. Python Run Card Parser (CHAT-10) ─────────────────────────────────────

export type PythonRunStatus = 'ok' | 'error' | 'timeout' | 'killed' | 'refused';

export interface PythonRunFile {
  filename: string;
  format: string;
  sizeLabel: string;
  fileId: string;
  href: string;
  inline: boolean;
}

export interface PythonRunStream {
  chars: number;
  capped: boolean;
  text: string;
}

export interface ParsedPythonRun {
  status: PythonRunStatus;
  headline: string;
  exitCode: number | null;
  elapsed: string | null;
  files: PythonRunFile[];
  skipped: Array<{ filename: string; reason: string }>;
  stdout: PythonRunStream | null;
  stderr: PythonRunStream | null;
  truncatedView: boolean;
}

const PY_HEADERS: ReadonlyArray<[PythonRunStatus, RegExp]> = [
  ['ok', /^Python finished — exit code (\d+) · ([\d.]+ s)\./],
  ['error', /^Python failed — exit code (-?\d+|unknown) · ([\d.]+ s)\./],
  ['timeout', /^Python timed out — stopped after (\d+) s/],
  ['killed', /^Python was stopped — exit code (\d+|unknown) · ([\d.]+ s)/],
];
const PY_FILE_RE =
  /^- (.+) \(([a-z0-9]+), ([\d.]+ (?:B|KB|MB))(, shown inline)?\) · File id (\S+) · (\/api\/(?:digby|crossmodel)\/generated-files\/\S+\/download)$/;
const PY_SKIPPED_RE = /^Not saved: (.+?) — (.+)$/;
const PY_SECTION_RE = /^--- (stdout|stderr) \((empty|([\d,]+) chars(; capped at [\d,]+)?)\) ---$/;
const PY_DISPLAY_CUT_RE = /\n…\[truncated \d+ chars[^\]]*\]\s*$/;

export function parsePythonRunResult(raw: string | null | undefined): ParsedPythonRun {
  let text = String(raw ?? '');
  const truncatedView = PY_DISPLAY_CUT_RE.test(text);
  if (truncatedView) text = text.replace(PY_DISPLAY_CUT_RE, '');
  const lines = text.split('\n');
  const first = lines[0] ?? '';
  const base: ParsedPythonRun = {
    status: 'refused',
    headline: text.trim(),
    exitCode: null,
    elapsed: null,
    files: [],
    skipped: [],
    stdout: null,
    stderr: null,
    truncatedView,
  };
  const header = PY_HEADERS.find(([, re]) => re.test(first));
  if (!header) return base;
  const [status, re] = header;
  const m = re.exec(first)!;
  const out: ParsedPythonRun = { ...base, status, headline: first };
  if (status === 'timeout') {
    out.exitCode = null;
  } else {
    out.exitCode = m[1] === 'unknown' ? null : Number(m[1]);
    out.elapsed = m[2] ?? null;
  }

  let section: { name: 'stdout' | 'stderr'; stream: PythonRunStream; body: string[] } | null = null;
  const close = () => {
    if (!section) return;
    section.stream.text = section.body.join('\n');
    out[section.name] = section.stream;
    section = null;
  };
  for (const line of lines.slice(1)) {
    const s = PY_SECTION_RE.exec(line);
    if (s) {
      close();
      section = {
        name: s[1] as 'stdout' | 'stderr',
        stream: {
          chars: s[2] === 'empty' ? 0 : Number(String(s[3]).replace(/,/g, '')),
          capped: !!s[4],
          text: '',
        },
        body: [],
      };
      continue;
    }
    if (section) {
      section.body.push(line);
      continue;
    }
    const f = PY_FILE_RE.exec(line);
    if (f) {
      out.files.push({
        filename: f[1],
        format: f[2],
        sizeLabel: f[3],
        inline: !!f[4],
        fileId: f[5],
        href: f[6],
      });
      continue;
    }
    const k = PY_SKIPPED_RE.exec(line);
    if (k) out.skipped.push({ filename: k[1], reason: k[2] });
  }
  close();
  return out;
}

export function pythonRunLabel(
  p: Pick<ParsedPythonRun, 'status' | 'exitCode'> | null,
  opts: { running?: boolean } = {}
): string {
  if (opts.running) return 'Running Python…';
  if (!p) return 'Ran Python';
  switch (p.status) {
    case 'ok':
      return 'Ran Python';
    case 'error':
      return `Ran Python — failed${p.exitCode !== null ? ` (exit ${p.exitCode})` : ''}`;
    case 'timeout':
      return 'Ran Python — timed out';
    case 'killed':
      return 'Ran Python — stopped (out of memory)';
    default:
      return 'Python did not run';
  }
}

// ── 5. Note Edit Diff Parser (CHAT-15) ──────────────────────────────────────

export interface ParsedNoteEdit {
  title: string;
  noteId: string;
  version: number;
  summary: string;
  diff: Array<{ type: 'add' | 'del' | 'hunk'; text: string }>;
}

const NOTE_EDIT_HEADER_RE = /^Edited note "(.*)" · id ([0-9a-f-]{36}) · now version (\d+) \(([^)]*)\)\./i;

export function parseNoteEditResult(result: unknown): ParsedNoteEdit | null {
  if (typeof result !== 'string') return null;
  const lines = result.split('\n');
  const m = NOTE_EDIT_HEADER_RE.exec(lines[0] ?? '');
  if (!m) return null;
  const diff: ParsedNoteEdit['diff'] = [];
  for (const line of lines.slice(1)) {
    if (line.startsWith('--- ') || line.startsWith('+++ ')) continue;
    if (line.startsWith('@@')) diff.push({ type: 'hunk', text: line.replace(/^@@\s*|\s*@@$/g, '') });
    else if (line.startsWith('+')) diff.push({ type: 'add', text: line.slice(1) });
    else if (line.startsWith('-')) diff.push({ type: 'del', text: line.slice(1) });
  }
  return { title: m[1], noteId: m[2], version: Number(m[3]), summary: m[4], diff };
}

// ── 6. Task Card Parser & Reducer ───────────────────────────────────────────

export function parseTaskEvent(raw: unknown): TaskEventPayload | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const inner = (obj.task && typeof obj.task === 'object' ? obj.task : obj) as Record<string, unknown>;
  const taskId = typeof inner.taskId === 'string' ? inner.taskId : typeof inner.id === 'string' ? inner.id : '';
  const title =
    (typeof inner.title === 'string' && inner.title.trim()) ||
    (typeof inner.summary === 'string' && inner.summary.trim()) ||
    '';
  if (!taskId && !title) return null;
  const status = typeof inner.status === 'string' ? inner.status : 'running';
  const note = typeof inner.note === 'string' && inner.note.trim() ? inner.note.trim() : undefined;
  const summary =
    typeof inner.summary === 'string' && inner.summary.trim()
      ? inner.summary.trim()
      : note;
  const updates: TaskUpdateEntry[] = Array.isArray(inner.updates)
    ? inner.updates
        .filter((u): u is Record<string, unknown> => !!u && typeof u === 'object')
        .map((u) => {
          const text =
            typeof u.text === 'string' && u.text.trim()
              ? u.text.trim()
              : typeof u.message === 'string' && u.message.trim()
                ? u.message.trim()
                : typeof u.summary === 'string' && u.summary.trim()
                  ? u.summary.trim()
                  : '';
          return {
            at: typeof u.at === 'string' ? u.at : '',
            text,
            ...(typeof u.summary === 'string' && u.summary.trim() ? { summary: u.summary.trim() } : {}),
          };
        })
        .filter((u) => !!u.text)
    : [];
  const artifacts: TaskArtifact[] = Array.isArray(inner.artifacts)
    ? inner.artifacts
        .filter((a): a is Record<string, unknown> => !!a && typeof a === 'object')
        .map((a) => ({
          kind: (typeof a.kind === 'string' ? a.kind : 'link') as TaskArtifact['kind'],
          label: typeof a.label === 'string' ? a.label : typeof a.name === 'string' ? a.name : 'Artifact',
          url: typeof a.url === 'string' ? a.url : undefined,
          fileId: typeof a.fileId === 'string' ? a.fileId : undefined,
          canvasId: typeof a.canvasId === 'string' ? a.canvasId : undefined,
          mimeType: typeof a.mimeType === 'string' ? a.mimeType : undefined,
        }))
    : [];
  return {
    taskId: taskId || `task-${title.slice(0, 16)}`,
    kind: typeof inner.kind === 'string' ? inner.kind : undefined,
    title: title || 'Background task',
    status,
    summary,
    note,
    stage: typeof inner.stage === 'string' ? inner.stage : undefined,
    etaText: typeof inner.etaText === 'string' ? inner.etaText : undefined,
    startedAt: typeof inner.startedAt === 'string' ? inner.startedAt : undefined,
    completedAt: typeof inner.completedAt === 'string' ? inner.completedAt : undefined,
    chatId: typeof inner.chatId === 'string' ? inner.chatId : undefined,
    childChatId:
      typeof inner.childChatId === 'string' && inner.childChatId.trim()
        ? inner.childChatId.trim()
        : undefined,
    sessionId: typeof inner.sessionId === 'string' ? inner.sessionId : undefined,
    resultMessageId: typeof inner.resultMessageId === 'string' ? inner.resultMessageId : undefined,
    updates: updates.length ? updates : undefined,
    artifacts: artifacts.length ? artifacts : undefined,
    error: typeof inner.error === 'string' ? inner.error : undefined,
  };
}

export function normalizeTaskStatus(status: string | undefined): 'running' | 'done' | 'failed' | 'waiting_user' {
  const s = (status || '').toLowerCase();
  if (s === 'done' || s === 'completed' || s === 'complete') return 'done';
  if (s === 'failed' || s === 'error' || s === 'cancelled') return 'failed';
  if (s === 'waiting_user' || s === 'waiting' || s === 'needs_input') return 'waiting_user';
  return 'running';
}

// ── 7. ask_user Interactive Question Helpers ────────────────────────────────

export interface PendingQuestionOption {
  label: string;
  description?: string;
  recommended?: boolean;
}

export interface PendingQuestionItem {
  id: string;
  header?: string;
  question: string;
  options: string[];
  optionDetails?: PendingQuestionOption[];
  multiSelect?: boolean;
}

export interface PendingQuestion {
  questionId: string;
  question: string;
  options: string[];
  optionDetails?: PendingQuestionOption[];
  multiSelect?: boolean;
  questions?: PendingQuestionItem[];
  expiresAt?: number;
  source?: 'chat' | 'coding';
}

function parseMobileOptionDetails(
  options: readonly string[],
  rawDetails: unknown,
  recommendedIndex?: unknown,
): PendingQuestionOption[] | undefined {
  const byLabel = new Map<string, { description?: string; recommended?: boolean }>();
  if (Array.isArray(rawDetails)) {
    for (const item of rawDetails) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const label = typeof obj.label === 'string' ? obj.label : '';
      if (!label) continue;
      const desc = typeof obj.description === 'string' ? obj.description.trim() : '';
      const rec = obj.recommended === true;
      if (desc || rec) {
        byLabel.set(label, { ...(desc ? { description: desc } : {}), ...(rec ? { recommended: true } : {}) });
      }
    }
  }
  const recIdx = typeof recommendedIndex === 'number' && Number.isInteger(recommendedIndex) ? recommendedIndex : -1;
  if (recIdx >= 0 && recIdx < options.length) {
    const label = options[recIdx];
    byLabel.set(label, { ...(byLabel.get(label) ?? {}), recommended: true });
  }
  if (!byLabel.size) return undefined;
  return options.map((label) => {
    const entry = byLabel.get(label);
    return entry ? { label, ...entry } : { label };
  });
}

function parseMobileQuestionItems(raw: unknown): PendingQuestionItem[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const items: PendingQuestionItem[] = [];
  const seenIds = new Set<string>();
  for (let i = 0; i < raw.length && items.length < 5; i++) {
    const entry = raw[i];
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const question = typeof obj.question === 'string' ? obj.question.trim() : '';
    if (!question) continue;
    const rawId = typeof obj.id === 'string' ? obj.id.trim() : '';
    let id = rawId || `q${items.length + 1}`;
    if (seenIds.has(id)) id = `q${items.length + 1}`;
    seenIds.add(id);
    const header = typeof obj.header === 'string' && obj.header.trim() ? obj.header.trim().slice(0, 40) : undefined;
    const rawOpts = Array.isArray(obj.options) ? obj.options : Array.isArray(obj.labels) ? obj.labels : [];
    const options = rawOpts
      .map((o) => (typeof o === 'string' ? o.trim() : o && typeof o === 'object' ? String((o as Record<string, unknown>).label ?? '').trim() : ''))
      .filter(Boolean);
    const inlineDetails = rawOpts.some((o) => o && typeof o === 'object') ? rawOpts : undefined;
    const rawDetails = Array.isArray(obj.optionDetails) ? obj.optionDetails : Array.isArray(obj.details) ? obj.details : inlineDetails;
    const optionDetails = parseMobileOptionDetails(options, rawDetails, obj.recommendedIndex);
    items.push({
      id,
      ...(header ? { header } : {}),
      question,
      options,
      ...(optionDetails ? { optionDetails } : {}),
      ...(obj.multiSelect === true && options.length > 1 ? { multiSelect: true } : {}),
    });
  }
  return items.length > 0 ? items : undefined;
}

export function pendingQuestionFromEvent(data: unknown, now = Date.now()): PendingQuestion | null {
  if (!data || typeof data !== 'object') return null;
  const d = data as Record<string, unknown>;
  const questionId = typeof d.questionId === 'string' ? d.questionId.trim() : '';
  const questions = parseMobileQuestionItems(d.questions);
  const first = questions?.[0];
  const question = (typeof d.question === 'string' ? d.question.trim() : '') || (first?.question ?? '');
  if (!questionId || !question) return null;
  const options: string[] = Array.isArray(d.options)
    ? d.options.map((o) => String(o)).filter(Boolean)
    : (first ? [...first.options] : []);
  const optionDetails = parseMobileOptionDetails(options, d.optionDetails, d.recommendedIndex)
    ?? (questions?.length === 1 ? first?.optionDetails : undefined);
  const rawExp = typeof d.expiresAt === 'number' ? d.expiresAt : typeof d.expiresAt === 'string' ? Date.parse(d.expiresAt) : NaN;
  const multiSelect = (d.multiSelect === true || (questions?.length === 1 && first?.multiSelect === true)) && options.length > 1;
  return {
    questionId,
    question,
    options,
    ...(optionDetails ? { optionDetails } : {}),
    ...(multiSelect ? { multiSelect: true } : {}),
    ...(questions ? { questions } : {}),
    expiresAt: Number.isFinite(rawExp) && rawExp > 0 ? rawExp : now + 3_600_000,
    source: d.source === 'coding' ? 'coding' : 'chat',
  };
}

export function formatStructuredAnswers(
  questions: readonly PendingQuestionItem[],
  answers: Record<string, string | string[]>,
): string {
  const lines: string[] = [];
  for (const q of questions) {
    const raw = answers[q.id];
    const val = Array.isArray(raw)
      ? raw.map((s) => String(s).trim()).filter(Boolean).join(', ')
      : typeof raw === 'string'
        ? raw.trim()
        : '';
    if (!val) continue;
    lines.push(`${q.header || q.question}: ${val}`);
  }
  return lines.join('\n');
}

export function recommendedDefaultsForQuestion(q: PendingQuestion): string | null {
  if (q.questions && q.questions.length > 1) {
    const answers: Record<string, string> = {};
    for (const item of q.questions) {
      const rec = item.optionDetails?.find((o) => o.recommended)?.label;
      if (!rec) return null;
      answers[item.id] = rec;
    }
    return formatStructuredAnswers(q.questions, answers) || null;
  }
  const details = q.questions?.length === 1 ? q.questions[0].optionDetails : q.optionDetails;
  return details?.find((o) => o.recommended)?.label ?? null;
}

export function composeMultiSelectAnswer(
  options: readonly string[],
  picked: ReadonlySet<string>,
  note: string
): string {
  const picks = options.filter((o) => picked.has(o)).join(', ');
  const extra = note.trim();
  if (picks && extra) return `${picks} — ${extra}`;
  return picks || extra;
}

// ── 8. Canvas Message Attachment & Live Upsert ──────────────────────────────

export const CANVAS_ATTACH_WINDOW_MS = 30 * 60 * 1000;
const CANVAS_SKEW_MS = 5_000;

export function attachCanvasesToMessages(
  messages: ReadonlyArray<{ id?: string; key: string; role: string; timestamp?: string; text?: string }>,
  canvases: ReadonlyArray<CanvasDocumentSummary>
): Map<string, CanvasDocumentSummary[]> {
  const out = new Map<string, CanvasDocumentSummary[]>();
  if (!canvases.length || !messages.length) return out;

  const answers = messages
    .filter((m) => m.role === 'assistant')
    .map((m) => ({
      key: m.id ?? m.key,
      t: m.timestamp && Number.isFinite(Date.parse(m.timestamp)) ? Date.parse(m.timestamp) : NaN,
      content: m.text ?? '',
    }));

  const timedAnswers = answers.filter((a) => Number.isFinite(a.t)).sort((a, b) => a.t - b.t);

  const addUnique = (msgKey: string, c: CanvasDocumentSummary) => {
    const list = out.get(msgKey) ?? [];
    if (list.some((x) => x.id === c.id)) return;
    list.push(c);
    out.set(msgKey, list);
  };

  const attachByTimestamp = (stamp: string | null | undefined, c: CanvasDocumentSummary) => {
    if (!stamp) return;
    const ct = Date.parse(stamp);
    if (!Number.isFinite(ct)) return;
    const hit = timedAnswers.find((a) => a.t >= ct - CANVAS_SKEW_MS);
    if (!hit || hit.t - ct > CANVAS_ATTACH_WINDOW_MS) return;
    addUnique(hit.key, c);
  };

  for (const c of canvases) {
    attachByTimestamp(c.createdAt, c);
    if (c.updatedAt && c.updatedAt !== c.createdAt) {
      attachByTimestamp(c.updatedAt, c);
    }
    if (typeof c.id === 'string' && c.id.length >= 16) {
      const lower = c.id.toLowerCase();
      for (const a of answers) {
        if (a.content && a.content.toLowerCase().includes(lower)) {
          addUnique(a.key, c);
        }
      }
    }
  }
  return out;
}

export function upsertCanvasItem(
  prev: ReadonlyArray<CanvasDocumentSummary>,
  incoming: {
    id?: string;
    title?: string;
    type?: string;
    language?: string | null;
    content?: string;
    version?: number;
    createdAt?: string;
    updatedAt?: string;
  },
  fallbackId: string,
  nowIso: string = new Date().toISOString()
): { canvases: CanvasDocumentSummary[]; id: string } {
  const id = (typeof incoming.id === 'string' && incoming.id.trim()) || fallbackId;
  const idx = prev.findIndex((c) => c.id === id);
  if (idx !== -1) {
    const cur = prev[idx];
    const next = prev.slice();
    next[idx] = {
      ...cur,
      title: typeof incoming.title === 'string' && incoming.title.trim() ? incoming.title : cur.title,
      type: incoming.type || cur.type,
      language: incoming.language !== undefined ? incoming.language : cur.language,
      content: typeof incoming.content === 'string' ? incoming.content : cur.content,
      version:
        typeof incoming.version === 'number' && Number.isFinite(incoming.version)
          ? incoming.version
          : cur.version + 1,
      updatedAt: incoming.updatedAt || nowIso,
    };
    return { canvases: next, id };
  }
  const created: CanvasDocumentSummary = {
    id,
    title: incoming.title || 'Untitled',
    type: incoming.type || 'document',
    language: incoming.language ?? null,
    content: incoming.content || '',
    version: typeof incoming.version === 'number' && Number.isFinite(incoming.version) ? incoming.version : 1,
    createdAt: incoming.createdAt || nowIso,
    updatedAt: incoming.updatedAt || incoming.createdAt || nowIso,
  };
  return { canvases: [...prev, created], id };
}

// ── 9. Owner Inbox Note & Project Status Structured Parsers ─────────────────

export interface ParsedOwnerInboxNote {
  summary: string;
  question?: string;
  answer?: string;
  answeredBy?: string;
  rationale?: string;
  note?: string;
}

export function parseOwnerInboxNote(
  text: string,
  metadata?: Record<string, unknown>
): ParsedOwnerInboxNote | null {
  const isOwnerInbox =
    metadata?.origin === 'owner-inbox' || /^\[Owner inbox\]/i.test((text || '').trimStart());
  if (!isOwnerInbox) return null;

  const lines = (text || '').replace(/^\[Owner inbox\]\s*/i, '').split('\n');
  const fields: Record<string, string> = {};
  for (const line of lines) {
    const m = /^(Question|Answer|Answered by|Rationale|Note)\s*:\s*(.+)$/i.exec(line.trim());
    if (m) fields[m[1].toLowerCase()] = m[2].trim();
  }
  const question = fields.question;
  const answer = fields.answer;
  const summary =
    answer && question
      ? `${question.slice(0, 48)} → ${answer.slice(0, 48)}`
      : answer || question || lines.find((l) => l.trim())?.trim() || 'Owner inbox update';
  return {
    summary,
    question,
    answer,
    answeredBy: fields['answered by'],
    rationale: fields.rationale,
    note: fields.note,
  };
}

export interface ParsedProjectStatus {
  state?: string;
  summary?: string;
  progressPct?: number;
  sinceLast?: string[];
  needsYou?: string[];
  unchanged?: boolean;
}

export function parseProjectStatus(metadata?: Record<string, unknown>): ParsedProjectStatus | null {
  if (!metadata) return null;
  const origin = typeof metadata.origin === 'string' ? metadata.origin : '';
  const kind = typeof metadata.kind === 'string' ? metadata.kind : '';
  if (
    origin !== 'project_status' &&
    origin !== 'session_status' &&
    kind !== 'project_status' &&
    kind !== 'session_status'
  ) {
    return null;
  }
  if (metadata.unchanged === true) {
    return { unchanged: true, summary: typeof metadata.summary === 'string' ? metadata.summary : undefined };
  }
  const update = metadata.update && typeof metadata.update === 'object' ? (metadata.update as Record<string, unknown>) : null;
  if (!update) return null;
  const pct = typeof update.progressPct === 'number' && Number.isFinite(update.progressPct)
    ? Math.max(0, Math.min(100, Math.round(update.progressPct)))
    : undefined;
  return {
    state: typeof update.state === 'string' ? update.state : undefined,
    summary: typeof update.summary === 'string' ? update.summary : undefined,
    progressPct: pct,
    sinceLast: Array.isArray(update.sinceLast) ? update.sinceLast.map(String).filter(Boolean) : undefined,
    needsYou: Array.isArray(update.needsYou) ? update.needsYou.map(String).filter(Boolean) : undefined,
  };
}

// ── 10. Source URL Unwrapper & Follow-Up Sanitizer ──────────────────────────

export function resolveSourceUrl(rawUrl: string): string {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return '';
  try {
    const u = new URL(trimmed);
    // Unwrap Google / Vertex AI grounding redirect URLs when target query is present
    if (
      (u.hostname === 'www.google.com' || u.hostname === 'google.com') &&
      u.pathname === '/url'
    ) {
      const target = u.searchParams.get('q') || u.searchParams.get('url');
      if (target && /^https?:\/\//i.test(target)) return target;
    }
  } catch {
    // keep raw
  }
  return trimmed;
}

export function sanitizeFollowUps(items: ReadonlyArray<string>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of items) {
    let s = (raw || '').trim();
    if (!s) continue;
    // Rewrite assistant-voice offers ("Would you like me to..." / "Do you want me to...")
    // into clean user-voice prompts ("Please..." / imperative).
    s = s
      .replace(/^(?:would you like me to|do you want me to|shall i|should i|want me to)\s+/i, '')
      .replace(/\?+$/, '')
      .trim();
    if (!s) continue;
    s = s[0].toUpperCase() + s.slice(1);
    const key = s.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
  }
  return out;
}

// ── 11. Live Browser Run Interactive Cards (AGT-4) ──────────────────────────

export interface BrowserSavedLoginPrompt {
  confirmationId: string;
  host: string;
  username: string;
}

export interface BrowserCredentialPrompt {
  runId: string;
  requestId: string;
  token: string;
  host: string;
  fields: Array<'username' | 'email' | 'password' | 'otp'>;
  reason?: string;
}

export interface BrowserRunCardsState {
  savedLogin: BrowserSavedLoginPrompt | null;
  credential: BrowserCredentialPrompt | null;
}

export function reduceBrowserRunCards(
  prev: BrowserRunCardsState,
  data: Record<string, unknown> | undefined
): BrowserRunCardsState {
  if (!data || typeof data !== 'object') return prev;
  const action = typeof data.action === 'string' ? data.action : '';
  if (action === 'saved_login_confirm') {
    const confirmationId = typeof data.confirmationId === 'string' ? data.confirmationId : '';
    const host = typeof data.host === 'string' ? data.host : '';
    const username = typeof data.username === 'string' ? data.username : '';
    if (confirmationId && host) {
      return { ...prev, savedLogin: { confirmationId, host, username } };
    }
  } else if (action === 'saved_login_resolved') {
    return { ...prev, savedLogin: null };
  } else if (action === 'credential_request') {
    const runId = typeof data.runId === 'string' ? data.runId : '';
    const requestId = typeof data.requestId === 'string' ? data.requestId : '';
    const token = typeof data.token === 'string' ? data.token : '';
    const host = typeof data.host === 'string' ? data.host : '';
    const rawFields = Array.isArray(data.fields) ? data.fields : ['username', 'password'];
    const fields = rawFields
      .map((f) => String(f).toLowerCase())
      .filter((f): f is 'username' | 'email' | 'password' | 'otp' =>
        f === 'username' || f === 'email' || f === 'password' || f === 'otp'
      );
    if (runId && requestId && token) {
      return {
        ...prev,
        credential: {
          runId,
          requestId,
          token,
          host: host || 'this site',
          fields: fields.length ? fields : ['username', 'password'],
          reason: typeof data.reason === 'string' ? data.reason : undefined,
        },
      };
    }
  } else if (action === 'credential_resolved' || action === 'credential_cancelled') {
    return { ...prev, credential: null };
  }
  return prev;
}

/**
 * Extract an optional secret payload `{ secret: { label, value } }` from a
 * staged confirmation execution result so mobile can surface a copyable receipt.
 */
export function extractConfirmationSecret(result: unknown): { label: string; value: string } | null {
  if (!result) return null;
  let obj: Record<string, unknown> | null = null;
  if (typeof result === 'string') {
    const trimmed = result.trim();
    if (!trimmed.startsWith('{')) return null;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') obj = parsed as Record<string, unknown>;
    } catch {
      return null;
    }
  } else if (typeof result === 'object') {
    obj = result as Record<string, unknown>;
  }
  const secret = obj?.secret;
  if (!secret || typeof secret !== 'object') return null;
  const s = secret as Record<string, unknown>;
  if (typeof s.value === 'string' && s.value.trim()) {
    return {
      label: typeof s.label === 'string' && s.label.trim() ? s.label.trim() : 'Secret',
      value: s.value,
    };
  }
  return null;
}

/**
 * Chat export / import formats (CHAT-5) — PURE: no I/O, no imports.
 *
 * EXPORT renders one chat as
 *   - Markdown (title, timestamps, `## User` / `## Assistant` turns, message
 *     bodies verbatim so code blocks survive), or
 *   - the versioned Digby JSON document (`{ format: 'digby-chat', version: 1 }`,
 *     shape below and in docs/api-reference.md), which Digby re-imports.
 *
 * IMPORT turns an uploaded file into normalized conversations. Three formats,
 * auto-detected from the parsed JSON:
 *   - 'digby'   — our own v1 document (one, or an array of them);
 *   - 'chatgpt' — ChatGPT's `conversations.json`: an array of conversations,
 *                 each a `mapping` node tree. The ACTIVE branch is the path
 *                 from `current_node` up through `parent` links (edits and
 *                 regenerations leave sibling branches we must not import);
 *                 only visible user/assistant text survives;
 *   - 'claude'  — Claude's `conversations.json`: an array of
 *                 `{ name, created_at, chat_messages[] }`, each message with
 *                 `sender` 'human' | 'assistant' and `text` or `content[]`.
 *
 * HOSTILE-INPUT POSTURE. The file is untrusted: it is parsed with JSON.parse
 * only (never evaluated), every field is read through `own()` (own enumerable
 * data properties of plain objects — a node id of "constructor" or "__proto__"
 * can never reach Object.prototype), nothing is merged into another object,
 * and every dimension is bounded (conversations, messages per conversation,
 * total messages, characters per message, tree-walk hops). No id from the file
 * is ever returned: the caller mints fresh ids. Attachments, images and tool
 * traffic are dropped, leaving a short bracketed note in the text.
 */

// ── Contract constants ────────────────────────────────────────────────────────

export const DIGBY_CHAT_FORMAT = 'digby-chat' as const;
export const DIGBY_CHAT_VERSION = 1 as const;

/** Upload ceiling for one import file (multer enforces it before parsing). */
export const CHAT_IMPORT_MAX_BYTES = 25 * 1024 * 1024;
/** Conversations per import file — more is refused (400), never half-imported. */
export const CHAT_IMPORT_MAX_CONVERSATIONS = 500;
/** Messages kept per conversation — the rest are dropped and reported. */
export const CHAT_IMPORT_MAX_MESSAGES_PER_CONVERSATION = 2_000;
/** Messages across the whole import (after the per-conversation cap) — more is refused. */
export const CHAT_IMPORT_MAX_TOTAL_MESSAGES = 50_000;
/** Characters kept per message — the tail is replaced by a bracketed note. */
export const CHAT_IMPORT_MAX_MESSAGE_CHARS = 100_000;
/** Chat titles are capped like createChatSchema (200). */
export const CHAT_TITLE_MAX_CHARS = 200;
/** Hop guard for the ChatGPT parent walk (also cycle-guarded by a seen-set). */
export const CHATGPT_MAX_BRANCH_HOPS = 100_000;
/** Attachment notes per message (a hostile file could list millions). */
const MAX_NOTES_PER_MESSAGE = 50;
/** Fallback title for an untitled conversation. */
export const UNTITLED_CHAT_TITLE = 'Imported chat';

export type ImportFormat = 'digby' | 'chatgpt' | 'claude';
export type TransferRole = 'user' | 'assistant';

/** One normalized message ready to persist (createdAt is an ISO string or null when the file had none). */
export interface TransferMessage {
  role: TransferRole;
  content: string;
  createdAt: string | null;
}

/** One normalized conversation. */
export interface TransferConversation {
  title: string;
  createdAt: string | null;
  updatedAt: string | null;
  messages: TransferMessage[];
  /** Messages dropped by the per-conversation cap (0 when none). */
  truncatedMessages: number;
}

export interface ParsedImport {
  format: ImportFormat;
  conversations: TransferConversation[];
  /** Entries that were malformed or held no importable message. */
  skippedConversations: number;
}

/** A refusal the HTTP layer maps to a status (400 unless stated) with this message. */
export class ChatImportError extends Error {
  constructor(message: string, public readonly statusCode = 400) {
    super(message);
    this.name = 'ChatImportError';
    Object.setPrototypeOf(this, ChatImportError.prototype);
  }
}

// ── Defensive readers ─────────────────────────────────────────────────────────

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Own data property only — never an inherited one (prototype-safe lookup). */
function own(o: unknown, key: string): unknown {
  if (!isObj(o)) return undefined;
  return Object.prototype.hasOwnProperty.call(o, key) ? o[key] : undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

// Lone UTF-16 surrogates cannot be encoded as UTF-8 (Postgres rejects them);
// NUL is not storable in a Postgres text column at all.
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const NUL_RE = /\u0000/g;

/** Make a string storable: drop NUL, replace lone surrogates with U+FFFD. */
export function storableText(s: string): string {
  return s.replace(NUL_RE, '').replace(LONE_SURROGATE_RE, '\uFFFD');
}

/** Cap a message body, leaving a note that says how much was cut. */
function capMessage(s: string): string {
  if (s.length <= CHAT_IMPORT_MAX_MESSAGE_CHARS) return s;
  const cut = s.length - CHAT_IMPORT_MAX_MESSAGE_CHARS;
  return `${s.slice(0, CHAT_IMPORT_MAX_MESSAGE_CHARS)}\n\n[message truncated: ${cut} more characters not imported]`;
}

/** A single-line, bounded title; empty → the fallback. */
export function cleanTitle(v: unknown): string {
  const raw = typeof v === 'string' ? v : '';
  const flat = storableText(raw).replace(/[\u0000-\u001F\u007F]+/g, ' ').replace(/\s+/g, ' ').trim();
  return flat ? flat.slice(0, CHAT_TITLE_MAX_CHARS).trim() : UNTITLED_CHAT_TITLE;
}

/** A short, single-line name for a bracketed note (filenames come from the file). */
function noteName(v: unknown): string {
  const s = typeof v === 'string' ? storableText(v).replace(/[\r\n[\]]+/g, ' ').trim() : '';
  return s.slice(0, 120);
}

export function attachmentNote(name?: unknown): string {
  const n = noteName(name);
  return n ? `[attachment not imported: ${n}]` : '[attachment not imported]';
}

const MIN_TS_MS = Date.UTC(1990, 0, 1);
const MAX_TS_MS = Date.UTC(2200, 0, 1);

/**
 * Timestamp → ISO, or null. Numbers are epoch SECONDS (ChatGPT's float
 * create_time) unless they are clearly milliseconds; strings go through
 * Date.parse. Anything outside 1990..2200 is treated as absent.
 */
export function normalizeTimestamp(v: unknown): string | null {
  let ms: number | null = null;
  if (typeof v === 'number' && Number.isFinite(v)) ms = v > 1e11 ? v : v * 1000;
  else if (typeof v === 'string' && v.trim()) {
    const parsed = Date.parse(v);
    if (Number.isFinite(parsed)) ms = parsed;
  }
  if (ms === null || ms < MIN_TS_MS || ms > MAX_TS_MS) return null;
  return new Date(Math.floor(ms)).toISOString();
}

/** Body text + de-duplicated, bounded notes → the stored message content. */
function composeContent(pieces: string[], notes: string[]): string {
  // Bodies stay verbatim (a Digby round-trip must not reflow them); only
  // whitespace-only pieces are dropped.
  const body = pieces.filter((p) => p.trim()).join('\n\n');
  const uniqNotes = Array.from(new Set(notes)).slice(0, MAX_NOTES_PER_MESSAGE);
  const joined = [body, uniqNotes.join('\n')].filter(Boolean).join('\n\n');
  return capMessage(storableText(joined));
}

// ── Detection ─────────────────────────────────────────────────────────────────

/** Which importer understands this parsed JSON, or null. Shape-based, never trusts a declared name except Digby's own `format`. */
export function detectImportFormat(value: unknown): ImportFormat | null {
  const classify = (item: unknown): ImportFormat | null => {
    if (!isObj(item)) return null;
    if (own(item, 'format') === DIGBY_CHAT_FORMAT) return 'digby';
    if (isObj(own(item, 'mapping'))) return 'chatgpt';
    if (Array.isArray(own(item, 'chat_messages'))) return 'claude';
    return null;
  };
  if (Array.isArray(value)) {
    // The first recognizable entry decides; a few malformed leaders are tolerated.
    for (const item of value.slice(0, 20)) {
      const f = classify(item);
      if (f) return f;
    }
    return null;
  }
  return classify(value);
}

// ── ChatGPT ───────────────────────────────────────────────────────────────────

/** Content types that are hidden machinery (reasoning, tool output, custom-instruction context), never visible turns. */
const CHATGPT_SKIP_CONTENT_TYPES = new Set([
  'thoughts', 'reasoning_recap', 'user_editable_context', 'model_editable_context',
  'execution_output', 'tether_browsing_display', 'tether_quote', 'system_error',
  'computer_output', 'super_widget',
]);

/**
 * The active branch of a ChatGPT mapping, root first: walk from `current_node`
 * up through `parent`. Without a usable current_node, descend from the root by
 * LAST child (ChatGPT appends the newest branch last). Cycle- and hop-guarded.
 */
export function chatGptActiveBranch(mapping: Obj, currentNode: unknown): Obj[] {
  let leaf: string | null = typeof currentNode === 'string' && isObj(own(mapping, currentNode)) ? currentNode : null;
  if (!leaf) leaf = chatGptFallbackLeaf(mapping);
  const chain: Obj[] = [];
  const seen = new Set<string>();
  let id: unknown = leaf;
  while (typeof id === 'string' && !seen.has(id) && chain.length < CHATGPT_MAX_BRANCH_HOPS) {
    seen.add(id);
    const node = own(mapping, id);
    if (!isObj(node)) break;
    chain.push(node);
    id = own(node, 'parent');
  }
  return chain.reverse();
}

function chatGptFallbackLeaf(mapping: Obj): string | null {
  const ids = Object.keys(mapping);
  const rootId = ids.find((k) => {
    const p = own(own(mapping, k), 'parent');
    return typeof p !== 'string' || !isObj(own(mapping, p));
  });
  if (!rootId) return null;
  let id = rootId;
  const seen = new Set<string>([id]);
  for (let hop = 0; hop < CHATGPT_MAX_BRANCH_HOPS; hop += 1) {
    const children = own(own(mapping, id), 'children');
    if (!Array.isArray(children)) break;
    let next: string | null = null;
    for (let i = children.length - 1; i >= 0; i -= 1) {
      const c = children[i];
      if (typeof c === 'string' && !seen.has(c) && isObj(own(mapping, c))) { next = c; break; }
    }
    if (!next) break;
    seen.add(next);
    id = next;
  }
  return id;
}

/** Note for a non-string `parts` entry (images, audio, files), or the text it carries (voice transcripts). */
function chatGptPart(part: Obj): { text?: string; note?: string } {
  const ct = str(own(part, 'content_type')) ?? '';
  if (ct === 'audio_transcription') {
    const t = str(own(part, 'text'));
    return t ? { text: t } : {};
  }
  if (ct === 'image_asset_pointer') return { note: '[image not imported]' };
  if (ct.includes('audio') || ct.includes('video')) return { note: '[audio not imported]' };
  return { note: attachmentNote(own(part, 'name')) };
}

function chatGptMessage(node: Obj): TransferMessage | null {
  const msg = own(node, 'message');
  if (!isObj(msg)) return null;
  const role = own(own(msg, 'author'), 'role');
  if (role !== 'user' && role !== 'assistant') return null; // system / tool / unknown
  const meta = own(msg, 'metadata');
  if (own(meta, 'is_visually_hidden_from_conversation') === true || own(meta, 'is_user_system_message') === true) return null;
  // An assistant message addressed to a tool (python, browser, …) is a tool call, not a reply.
  const recipient = own(msg, 'recipient');
  if (role === 'assistant' && typeof recipient === 'string' && recipient !== 'all') return null;

  const content = own(msg, 'content');
  const contentType = str(own(content, 'content_type')) ?? '';
  if (CHATGPT_SKIP_CONTENT_TYPES.has(contentType)) return null;

  const pieces: string[] = [];
  const partNotes: string[] = [];
  if (contentType === 'code') {
    const code = str(own(content, 'text'));
    const lang = (str(own(content, 'language')) ?? '').replace(/[^\w+#.-]/g, '').slice(0, 20);
    if (code && code.trim()) pieces.push(`\`\`\`${lang === 'unknown' ? '' : lang}\n${code}\n\`\`\``);
  } else {
    const parts = own(content, 'parts');
    if (Array.isArray(parts)) {
      for (const p of parts) {
        if (typeof p === 'string') pieces.push(p);
        else if (isObj(p)) {
          const r = chatGptPart(p);
          if (r.text) pieces.push(r.text);
          if (r.note) partNotes.push(r.note);
        }
      }
    } else {
      const t = str(own(content, 'text'));
      if (t) pieces.push(t);
    }
  }

  // Named attachments describe uploads better than an unnamed image part does.
  const named: string[] = [];
  const atts = own(meta, 'attachments');
  if (Array.isArray(atts)) {
    for (const a of atts.slice(0, MAX_NOTES_PER_MESSAGE)) named.push(attachmentNote(own(a, 'name')));
  }
  const notes = named.length ? [...named, ...partNotes.filter((n) => n.startsWith('[attachment') || n.startsWith('[audio'))] : partNotes;

  const text = composeContent(pieces, notes);
  if (!text) return null;
  return { role, content: text, createdAt: normalizeTimestamp(own(msg, 'create_time')) };
}

function parseChatGptConversation(conv: unknown): TransferConversation | null {
  const mapping = own(conv, 'mapping');
  if (!isObj(mapping)) return null;
  const messages: TransferMessage[] = [];
  for (const node of chatGptActiveBranch(mapping, own(conv, 'current_node'))) {
    const m = chatGptMessage(node);
    if (!m) continue;
    // ChatGPT splits one visible reply across several assistant nodes around
    // tool calls — fold consecutive same-role turns into one message.
    const prev = messages[messages.length - 1];
    if (prev && prev.role === m.role) prev.content = capMessage(`${prev.content}\n\n${m.content}`);
    else messages.push(m);
  }
  return {
    title: cleanTitle(own(conv, 'title')),
    createdAt: normalizeTimestamp(own(conv, 'create_time')),
    updatedAt: normalizeTimestamp(own(conv, 'update_time')),
    messages,
    truncatedMessages: 0,
  };
}

// ── Claude ────────────────────────────────────────────────────────────────────

function claudeMessage(m: unknown): TransferMessage | null {
  const sender = own(m, 'sender');
  const role: TransferRole | null = sender === 'human' ? 'user' : sender === 'assistant' ? 'assistant' : null;
  if (!role) return null;
  const pieces: string[] = [];
  const notes: string[] = [];
  let hadTextBlock = false;
  const content = own(m, 'content');
  if (Array.isArray(content)) {
    for (const block of content) {
      const type = str(own(block, 'type'));
      if (type === 'text') {
        const t = str(own(block, 'text'));
        if (t !== undefined) { pieces.push(t); hadTextBlock = true; }
      } else if (type === 'tool_use') {
        const name = noteName(own(block, 'name'));
        notes.push(name ? `[tool use not imported: ${name}]` : '[tool use not imported]');
      } else if (type === 'tool_result') {
        notes.push('[tool result not imported]');
      } else if (type === 'image') {
        notes.push('[image not imported]');
      } else if (type === 'document') {
        notes.push(attachmentNote(own(own(block, 'source'), 'file_name')));
      }
      // thinking / redacted_thinking / unknown blocks: hidden machinery — dropped silently.
    }
  }
  if (!hadTextBlock) {
    const t = str(own(m, 'text'));
    if (t) pieces.push(t);
  }
  for (const key of ['attachments', 'files']) {
    const list = own(m, key);
    if (Array.isArray(list)) for (const a of list.slice(0, MAX_NOTES_PER_MESSAGE)) notes.push(attachmentNote(own(a, 'file_name')));
  }
  const text = composeContent(pieces, notes);
  if (!text) return null;
  return { role, content: text, createdAt: normalizeTimestamp(own(m, 'created_at')) };
}

function parseClaudeConversation(conv: unknown): TransferConversation | null {
  const list = own(conv, 'chat_messages');
  if (!Array.isArray(list)) return null;
  const messages: TransferMessage[] = [];
  for (const m of list) {
    const msg = claudeMessage(m);
    if (msg) messages.push(msg);
  }
  return {
    title: cleanTitle(own(conv, 'name')),
    createdAt: normalizeTimestamp(own(conv, 'created_at')),
    updatedAt: normalizeTimestamp(own(conv, 'updated_at')),
    messages,
    truncatedMessages: 0,
  };
}

// ── Digby (round-trip) ────────────────────────────────────────────────────────

function parseDigbyDocument(doc: unknown): TransferConversation | null {
  if (own(doc, 'format') !== DIGBY_CHAT_FORMAT) return null;
  const version = own(doc, 'version');
  if (version !== DIGBY_CHAT_VERSION) {
    const shown = typeof version === 'number' || typeof version === 'string' ? String(version).slice(0, 20) : 'unknown';
    throw new ChatImportError(`This Digby chat file is version ${shown}; this Digby imports version ${DIGBY_CHAT_VERSION}.`);
  }
  const chat = own(doc, 'chat');
  const list = own(chat, 'messages');
  if (!Array.isArray(list)) return null;
  const messages: TransferMessage[] = [];
  for (const m of list) {
    const role = own(m, 'role');
    if (role !== 'user' && role !== 'assistant') continue;
    const notes: string[] = [];
    const atts = own(m, 'attachments');
    if (Array.isArray(atts)) for (const a of atts.slice(0, MAX_NOTES_PER_MESSAGE)) notes.push(attachmentNote(own(a, 'filename')));
    const text = composeContent([str(own(m, 'content')) ?? ''], notes);
    if (!text) continue;
    messages.push({ role, content: text, createdAt: normalizeTimestamp(own(m, 'createdAt')) });
  }
  return {
    title: cleanTitle(own(chat, 'title')),
    createdAt: normalizeTimestamp(own(chat, 'createdAt')),
    updatedAt: normalizeTimestamp(own(chat, 'updatedAt')),
    messages,
    truncatedMessages: 0,
  };
}

// ── Import entry points ───────────────────────────────────────────────────────

const ZIP_MAGIC = 'PK\u0003\u0004';

/**
 * Parse an uploaded file's TEXT. Throws ChatImportError (400) for non-JSON,
 * an unknown shape, too many conversations/messages, or nothing importable.
 */
export function parseChatImportText(text: string): ParsedImport {
  if (text.startsWith(ZIP_MAGIC)) {
    throw new ChatImportError('That file is a .zip archive. Unzip your ChatGPT or Claude export and import the conversations.json file inside it.');
  }
  let value: unknown;
  try {
    value = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    throw new ChatImportError('That file is not valid JSON. Import a Digby chat export (.json) or the conversations.json from a ChatGPT or Claude export.');
  }
  return parseChatImportValue(value);
}

/** Parse an already-decoded JSON value (see parseChatImportText). */
export function parseChatImportValue(value: unknown): ParsedImport {
  const format = detectImportFormat(value);
  if (!format) {
    throw new ChatImportError('Unrecognized file. Digby imports its own chat exports (.json) and the conversations.json from ChatGPT and Claude exports.');
  }
  const entries: unknown[] = Array.isArray(value) ? value : [value];
  if (entries.length > CHAT_IMPORT_MAX_CONVERSATIONS) {
    throw new ChatImportError(`That file holds ${entries.length} conversations; Digby imports at most ${CHAT_IMPORT_MAX_CONVERSATIONS} per file.`);
  }
  const parseOne = format === 'chatgpt' ? parseChatGptConversation : format === 'claude' ? parseClaudeConversation : parseDigbyDocument;

  const conversations: TransferConversation[] = [];
  let skipped = 0;
  let total = 0;
  for (const entry of entries) {
    const conv = parseOne(entry);
    if (!conv || conv.messages.length === 0) { skipped += 1; continue; }
    if (conv.messages.length > CHAT_IMPORT_MAX_MESSAGES_PER_CONVERSATION) {
      conv.truncatedMessages = conv.messages.length - CHAT_IMPORT_MAX_MESSAGES_PER_CONVERSATION;
      conv.messages = conv.messages.slice(0, CHAT_IMPORT_MAX_MESSAGES_PER_CONVERSATION);
    }
    total += conv.messages.length;
    if (total > CHAT_IMPORT_MAX_TOTAL_MESSAGES) {
      throw new ChatImportError(`That file holds more than ${CHAT_IMPORT_MAX_TOTAL_MESSAGES} messages; split it and import it in parts.`);
    }
    conversations.push(conv);
  }
  if (!conversations.length) {
    throw new ChatImportError('No messages to import were found in that file.');
  }
  return { format, conversations, skippedConversations: skipped };
}

/**
 * Persisted createdAt for each message: the file's own timestamp when it has
 * one, otherwise 1 ms after the previous message (the first falls back to the
 * conversation's createdAt, then `now`). Never later than `now` from the file,
 * and STRICTLY increasing so the transcript order (createdAt ASC) is exactly
 * the file's order. The strict step may push the tail past `now` by at most
 * one millisecond per message.
 */
export function assignMessageTimes(conv: Pick<TransferConversation, 'createdAt' | 'messages'>, now: Date): Date[] {
  const nowMs = now.getTime();
  const base = conv.createdAt ? Math.min(Date.parse(conv.createdAt), nowMs) : nowMs;
  const out: Date[] = [];
  let prev = -Infinity;
  for (const m of conv.messages) {
    const fileMs = m.createdAt ? Math.min(Date.parse(m.createdAt), nowMs) : null;
    let t = fileMs ?? (prev === -Infinity ? base : prev + 1);
    if (t <= prev) t = prev + 1;
    out.push(new Date(t));
    prev = t;
  }
  return out;
}

// ── Export ────────────────────────────────────────────────────────────────────

export interface ExportMessageInput {
  role: string;
  content: string;
  createdAt: Date | string;
  metadata?: unknown;
}

export interface ExportChatInput {
  title: string;
  createdAt: Date | string;
  updatedAt: Date | string;
  messages: ExportMessageInput[];
}

export interface DigbyChatAttachmentV1 {
  filename: string;
  type?: string;
}

export interface DigbyChatMessageV1 {
  role: TransferRole;
  content: string;
  createdAt: string;
  /** Names only — file bytes are never exported (re-import leaves a note). */
  attachments?: DigbyChatAttachmentV1[];
}

/** The versioned Digby chat document (docs/api-reference.md, "Chat export and import"). */
export interface DigbyChatDocumentV1 {
  format: typeof DIGBY_CHAT_FORMAT;
  version: typeof DIGBY_CHAT_VERSION;
  exportedAt: string;
  chat: {
    title: string;
    createdAt: string;
    updatedAt: string;
    messages: DigbyChatMessageV1[];
  };
}

function iso(d: Date | string): string {
  const t = d instanceof Date ? d.getTime() : Date.parse(d);
  return Number.isFinite(t) ? new Date(t).toISOString() : new Date(0).toISOString();
}

/** Attachment chips stamped on a stored message (metadata.attachments), names only. */
export function messageAttachments(metadata: unknown): DigbyChatAttachmentV1[] {
  const list = own(metadata, 'attachments');
  if (!Array.isArray(list)) return [];
  const out: DigbyChatAttachmentV1[] = [];
  for (const a of list) {
    const filename = str(own(a, 'filename'));
    if (!filename) continue;
    const type = str(own(a, 'type'));
    out.push(type ? { filename, type } : { filename });
  }
  return out;
}

function exportable(chat: ExportChatInput): Array<ExportMessageInput & { role: TransferRole }> {
  return chat.messages.filter((m): m is ExportMessageInput & { role: TransferRole } => m.role === 'user' || m.role === 'assistant');
}

/** One chat as the Digby v1 JSON document. No ids — a re-import mints fresh ones. */
export function toDigbyChatDocument(chat: ExportChatInput, now: Date = new Date()): DigbyChatDocumentV1 {
  return {
    format: DIGBY_CHAT_FORMAT,
    version: DIGBY_CHAT_VERSION,
    exportedAt: now.toISOString(),
    chat: {
      title: chat.title,
      createdAt: iso(chat.createdAt),
      updatedAt: iso(chat.updatedAt),
      messages: exportable(chat).map((m) => {
        const attachments = messageAttachments(m.metadata);
        return {
          role: m.role,
          content: m.content ?? '',
          createdAt: iso(m.createdAt),
          ...(attachments.length ? { attachments } : {}),
        };
      }),
    },
  };
}

/** `2026-11-19 10:04 UTC` — compact, unambiguous. */
function humanTime(d: Date | string): string {
  return `${iso(d).slice(0, 16).replace('T', ' ')} UTC`;
}

/**
 * A message body that ends inside an open ``` / ~~~ fence would swallow every
 * later heading of the export. Close it. Bodies are otherwise verbatim.
 */
export function closeOpenFence(body: string): string {
  let open: string | null = null;
  for (const line of body.split('\n')) {
    const m = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (!m) continue;
    const fence = m[1];
    if (open === null) open = fence;
    else if (fence[0] === open[0] && fence.length >= open.length && line.trim() === fence) open = null;
  }
  return open === null ? body : `${body}\n${open}`;
}

/** One chat as Markdown: title, timestamps, then `## User` / `## Assistant` turns. */
export function toChatMarkdown(chat: ExportChatInput, now: Date = new Date()): string {
  const title = chat.title.replace(/\s+/g, ' ').trim() || 'Untitled chat';
  const lines: string[] = [
    `# ${title}`,
    '',
    `- Created: ${humanTime(chat.createdAt)}`,
    `- Updated: ${humanTime(chat.updatedAt)}`,
    `- Exported from Digby: ${humanTime(now)}`,
    '',
  ];
  for (const m of exportable(chat)) {
    lines.push('---', '', m.role === 'user' ? '## User' : '## Assistant', '', `_${humanTime(m.createdAt)}_`, '');
    const body = (m.content ?? '').replace(/\r\n/g, '\n').replace(/\s+$/, '');
    if (body) lines.push(closeOpenFence(body), '');
    const attachments = messageAttachments(m.metadata);
    if (attachments.length) lines.push(`_Attachments: ${attachments.map((a) => a.filename).join(', ')}_`, '');
  }
  return `${lines.join('\n').replace(/\n+$/, '')}\n`;
}

/** Download filename: `<slug>-<YYYY-MM-DD>.<ext>` (ASCII; `chat` when the title has no letters/digits). */
export function exportFilename(title: string, ext: 'md' | 'json', now: Date = new Date()): string {
  const slug = title
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/g, '') || 'chat';
  return `${slug}-${now.toISOString().slice(0, 10)}.${ext}`;
}

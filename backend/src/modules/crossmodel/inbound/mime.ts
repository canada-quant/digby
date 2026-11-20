/**
 * AGT-2 — a minimal, dependency-free RFC 822 / MIME parser for inbound email.
 *
 * Scope is deliberately what an assistant needs from a person's email, not a
 * full mail library:
 *   - headers: unfolding, repeated headers, RFC 2047 encoded words (B and Q)
 *     in Subject and display names;
 *   - bodies: 7bit / 8bit / binary / base64 / quoted-printable, any charset
 *     the runtime's TextDecoder knows (UTF-8 fallback);
 *   - multipart (nested, bounded depth and part count): text/plain is
 *     preferred, text/html is the fallback and is stripped to text;
 *   - attachments: filename (Content-Disposition / Content-Type name, RFC 2231
 *     `filename*=`), type, decoded size, and the text of small text parts;
 *   - threading ids: Message-ID, In-Reply-To, References.
 *
 * It never throws on malformed input: the worst case is an empty body. Pure —
 * no I/O, no env.
 */

export interface MailAddress {
  address: string;
  name?: string;
}

export interface ParsedAttachment {
  filename: string;
  contentType: string;
  size: number;
  /** Decoded text for small text/* (and JSON) attachments only. */
  text?: string;
}

export interface ParsedEmail {
  headers: Map<string, string[]>;
  from: MailAddress | null;
  to: MailAddress[];
  subject: string;
  messageId: string | null;
  inReplyTo: string | null;
  references: string[];
  date: Date | null;
  /** The best text body: text/plain if present, else the stripped text/html. */
  text: string;
  /** Which part the text came from. */
  textSource: 'plain' | 'html' | 'none';
  attachments: ParsedAttachment[];
}

const MAX_DEPTH = 8;
const MAX_PARTS = 200;
const MAX_ATTACHMENT_TEXT = 20_000;

// ── Low-level helpers ────────────────────────────────────────────────────────

function splitHeaderBody(buf: Buffer): { head: string; body: Buffer } {
  const crlf = buf.indexOf('\r\n\r\n');
  const lf = buf.indexOf('\n\n');
  let cut = -1;
  let sep = 0;
  if (crlf !== -1 && (lf === -1 || crlf <= lf)) { cut = crlf; sep = 4; } else if (lf !== -1) { cut = lf; sep = 2; }
  if (cut === -1) return { head: buf.toString('latin1'), body: Buffer.alloc(0) };
  return { head: buf.subarray(0, cut).toString('latin1'), body: buf.subarray(cut + sep) };
}

/** Parse a header block → lowercased name → values (in order). Folded lines are unfolded. */
export function parseHeaders(head: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const lines = head.split(/\r?\n/);
  let current: string | null = null;
  const flush = () => {
    if (current === null) return;
    const idx = current.indexOf(':');
    if (idx > 0) {
      const name = current.slice(0, idx).trim().toLowerCase();
      const value = current.slice(idx + 1).trim();
      if (name && /^[!-9;-~]+$/.test(name)) {
        const list = out.get(name) ?? [];
        list.push(value);
        out.set(name, list);
      }
    }
    current = null;
  };
  for (const line of lines) {
    if (/^[ \t]/.test(line) && current !== null) {
      current += ` ${line.trim()}`;
    } else {
      flush();
      current = line;
    }
  }
  flush();
  return out;
}

const first = (h: Map<string, string[]>, name: string): string => h.get(name)?.[0] ?? '';

/** Decode bytes in a declared charset; unknown labels fall back to UTF-8. */
export function decodeCharset(bytes: Buffer, charset?: string | null): string {
  const label = String(charset ?? 'utf-8').trim().replace(/^"|"$/g, '').toLowerCase() || 'utf-8';
  try {
    return new TextDecoder(label as any, { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }
}

/** Quoted-printable → bytes (RFC 2045 §6.7). `header` = RFC 2047 Q rules (underscore is a space). */
export function decodeQuotedPrintable(input: string, header = false): Buffer {
  const src = header ? input.replace(/_/g, ' ') : input.replace(/=\r?\n/g, '');
  const bytes: number[] = [];
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === '=' && /^[0-9A-Fa-f]{2}$/.test(src.slice(i + 1, i + 3))) {
      bytes.push(parseInt(src.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      const code = src.charCodeAt(i);
      if (code < 256) bytes.push(code);
      else for (const b of Buffer.from(ch, 'utf8')) bytes.push(b);
    }
  }
  return Buffer.from(bytes);
}

function decodeBase64(input: string): Buffer {
  return Buffer.from(input.replace(/[^A-Za-z0-9+/=]/g, ''), 'base64');
}

/** RFC 2047 encoded words (`=?charset?B|Q?text?=`); whitespace between adjacent words is dropped. */
export function decodeEncodedWords(value: string): string {
  if (!value || value.indexOf('=?') === -1) return value;
  const joined = value.replace(/(\?=)\s+(?==\?)/g, '$1');
  return joined.replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_m, charset: string, enc: string, text: string) => {
    try {
      const bytes = enc.toUpperCase() === 'B' ? decodeBase64(text) : decodeQuotedPrintable(text, true);
      return decodeCharset(bytes, charset.split('*')[0]);
    } catch {
      return text;
    }
  });
}

/** `type/subtype; a=b; c="d"` → { type, params } (params lowercased keys; RFC 2231 `*` forms decoded). */
export function parseParamHeader(value: string): { value: string; params: Record<string, string> } {
  const params: Record<string, string> = {};
  const parts: string[] = [];
  let buf = '';
  let inQuote = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === '"' && value[i - 1] !== '\\') inQuote = !inQuote;
    if (ch === ';' && !inQuote) { parts.push(buf); buf = ''; continue; }
    buf += ch;
  }
  parts.push(buf);
  const main = (parts.shift() ?? '').trim().toLowerCase();
  const continuations: Record<string, Array<{ n: number; v: string; ext: boolean }>> = {};
  for (const p of parts) {
    const eq = p.indexOf('=');
    if (eq <= 0) continue;
    const rawKey = p.slice(0, eq).trim().toLowerCase();
    let v = p.slice(eq + 1).trim();
    if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) v = v.slice(1, -1).replace(/\\(.)/g, '$1');
    const m = rawKey.match(/^([^*]+)\*(\d+)?(\*)?$/);
    if (m) {
      const [, key, n, star] = m;
      const ext = !!star || (n === undefined);
      (continuations[key] ??= []).push({ n: n === undefined ? 0 : Number(n), v, ext });
    } else {
      params[rawKey] = v;
    }
  }
  for (const [key, segs] of Object.entries(continuations)) {
    segs.sort((a, b) => a.n - b.n);
    let charset = 'utf-8';
    const bytes: Buffer[] = [];
    segs.forEach((s, i) => {
      let v = s.v;
      if (s.ext && i === 0) {
        const m = v.match(/^([^']*)'[^']*'(.*)$/);
        if (m) { charset = m[1] || 'utf-8'; v = m[2]; }
      }
      bytes.push(s.ext ? Buffer.from(v.replace(/%([0-9A-Fa-f]{2})/g, (_x, h) => String.fromCharCode(parseInt(h, 16))), 'latin1') : Buffer.from(v, 'utf8'));
    });
    params[key] = decodeCharset(Buffer.concat(bytes), charset);
  }
  return { value: main, params };
}

/** Parse one address-list header into addresses (best-effort, not full RFC 5322). */
export function parseAddressList(value: string): MailAddress[] {
  const out: MailAddress[] = [];
  if (!value) return out;
  const items: string[] = [];
  let buf = '';
  let inQuote = false;
  let depth = 0;
  for (const ch of value) {
    if (ch === '"') inQuote = !inQuote;
    if (!inQuote && ch === '<') depth++;
    if (!inQuote && ch === '>') depth = Math.max(0, depth - 1);
    if (ch === ',' && !inQuote && depth === 0) { items.push(buf); buf = ''; continue; }
    buf += ch;
  }
  items.push(buf);
  for (const raw of items) {
    const item = raw.replace(/\([^)]*\)/g, ' ').trim();
    if (!item) continue;
    const angle = item.match(/<\s*([^<>\s]+@[^<>\s]+)\s*>/);
    if (angle) {
      const name = decodeEncodedWords(item.slice(0, item.indexOf('<')).trim().replace(/^"|"$/g, '').trim());
      out.push({ address: angle[1].toLowerCase(), ...(name ? { name } : {}) });
      continue;
    }
    const bare = item.match(/([^\s<>"]+@[^\s<>"]+)/);
    if (bare) out.push({ address: bare[1].toLowerCase() });
  }
  return out;
}

/** All `<msg-id>` tokens in a header value, in order. */
export function parseMessageIds(value: string): string[] {
  return (value.match(/<[^<>\s]+>/g) ?? []).map((s) => s.trim());
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };

/** HTML → readable text: drops script/style/head, keeps line structure, decodes entities. */
export function htmlToText(html: string): string {
  let s = String(html ?? '');
  s = s.replace(/<!--[\s\S]*?-->/g, '');
  s = s.replace(/<(script|style|head|title)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '');
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<\/(p|div|li|tr|h[1-6]|blockquote|section|article|table)\s*>/gi, '\n');
  s = s.replace(/<li\b[^>]*>/gi, '• ');
  s = s.replace(/<[^>]+>/g, '');
  s = s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+[0-9]*|#39);/gi, (m, ent: string) => {
    const e = ent.toLowerCase();
    if (e.startsWith('#x')) { const n = parseInt(e.slice(2), 16); return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m; }
    if (e.startsWith('#')) { const n = parseInt(e.slice(1), 10); return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m; }
    return ENTITIES[e] ?? m;
  });
  s = s.replace(/[ \t ]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n');
  return s.trim();
}

/**
 * Cut the quoted history off a reply ("On Tue, … wrote:", an Outlook
 * "-----Original Message-----" block, or a trailing run of `>` lines), so the
 * run sees what the person just wrote. Conservative: when nothing matches, the
 * text is returned unchanged; a reply that is ONLY quote keeps its text.
 */
export function stripQuotedReply(text: string): string {
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n');
  let cut = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].trim();
    const two = `${l} ${(lines[i + 1] ?? '').trim()}`;
    if (/^-{2,}\s*Original Message\s*-{2,}$/i.test(l) || /^_{5,}$/.test(l)) { cut = i; break; }
    if (/^On .{4,200} wrote:$/i.test(l) || (/^On .{4,200}$/i.test(l) && /wrote:$/i.test(two) && two.length < 300)) { cut = i; break; }
    if (/^From: .+/i.test(l) && /^(Sent|Date): .+/i.test((lines[i + 1] ?? '').trim())) { cut = i; break; }
  }
  let kept = lines.slice(0, cut);
  // Trailing `>` quote block (bottom-posted history).
  let end = kept.length;
  while (end > 0 && (/^\s*>/.test(kept[end - 1]) || !kept[end - 1].trim())) end--;
  if (end < kept.length && kept.slice(end).some((l) => /^\s*>/.test(l))) kept = kept.slice(0, end);
  const out = kept.join('\n').trim();
  return out || String(text ?? '').trim();
}

// ── The part walk ───────────────────────────────────────────────────────────

interface Part {
  headers: Map<string, string[]>;
  body: Buffer;
}

function decodeTransfer(body: Buffer, cte: string): Buffer {
  const enc = cte.trim().toLowerCase();
  if (enc === 'base64') return decodeBase64(body.toString('latin1'));
  if (enc === 'quoted-printable') return decodeQuotedPrintable(body.toString('latin1'));
  return body;
}

function splitMultipart(body: Buffer, boundary: string): Buffer[] {
  const out: Buffer[] = [];
  if (!boundary) return out;
  const delim = Buffer.from(`--${boundary}`, 'latin1');
  let pos = body.indexOf(delim);
  while (pos !== -1 && out.length < MAX_PARTS) {
    let start = pos + delim.length;
    // Closing delimiter "--boundary--".
    if (body[start] === 0x2d && body[start + 1] === 0x2d) break;
    // Skip transport padding up to and including the line break.
    while (start < body.length && (body[start] === 0x20 || body[start] === 0x09)) start++;
    if (body[start] === 0x0d) start++;
    if (body[start] === 0x0a) start++;
    const next = body.indexOf(delim, start);
    if (next === -1) { out.push(body.subarray(start)); break; }
    let end = next;
    if (body[end - 1] === 0x0a) end--;
    if (body[end - 1] === 0x0d) end--;
    out.push(body.subarray(start, Math.max(start, end)));
    pos = next;
  }
  return out;
}

function parsePart(buf: Buffer): Part {
  const { head, body } = splitHeaderBody(buf);
  return { headers: parseHeaders(head), body };
}

interface WalkState {
  plain: string | null;
  html: string | null;
  attachments: ParsedAttachment[];
  parts: number;
}

function isTextLike(type: string): boolean {
  return type.startsWith('text/') || type === 'application/json' || type === 'application/xml';
}

function walk(part: Part, depth: number, state: WalkState): void {
  if (depth > MAX_DEPTH || state.parts >= MAX_PARTS) return;
  state.parts++;
  const ct = parseParamHeader(first(part.headers, 'content-type') || 'text/plain; charset=us-ascii');
  const type = ct.value || 'text/plain';
  const disp = parseParamHeader(first(part.headers, 'content-disposition'));
  const filename = decodeEncodedWords(disp.params.filename || ct.params.name || '');
  const isAttachment = disp.value === 'attachment' || (!!filename && !type.startsWith('multipart/'));

  if (type.startsWith('multipart/')) {
    for (const child of splitMultipart(part.body, ct.params.boundary || '')) walk(parsePart(child), depth + 1, state);
    return;
  }

  const decoded = decodeTransfer(part.body, first(part.headers, 'content-transfer-encoding'));

  if (!isAttachment && type === 'text/plain' && state.plain === null) {
    state.plain = decodeCharset(decoded, ct.params.charset);
    return;
  }
  if (!isAttachment && type === 'text/html' && state.html === null) {
    state.html = decodeCharset(decoded, ct.params.charset);
    return;
  }
  // A second inline text part with no filename (e.g. a signature split) is appended to the plain body.
  if (!isAttachment && type === 'text/plain' && state.plain !== null) {
    state.plain = `${state.plain}\n${decodeCharset(decoded, ct.params.charset)}`;
    return;
  }
  if (!isAttachment && type === 'text/html') return; // later html alternatives add nothing

  const att: ParsedAttachment = {
    filename: filename || (type === 'message/rfc822' ? 'message.eml' : `attachment.${(type.split('/')[1] || 'bin').replace(/[^a-z0-9.+-]/gi, '')}`),
    contentType: type,
    size: decoded.length,
  };
  if (isTextLike(type) && decoded.length <= MAX_ATTACHMENT_TEXT * 4) {
    att.text = decodeCharset(decoded, ct.params.charset).slice(0, MAX_ATTACHMENT_TEXT);
  }
  state.attachments.push(att);
}

/** Parse a raw RFC 822 message. Never throws. */
export function parseEmail(raw: Buffer | string): ParsedEmail {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw ?? ''), 'utf8');
  const top = parsePart(buf);
  const state: WalkState = { plain: null, html: null, attachments: [], parts: 0 };
  try { walk(top, 0, state); } catch { /* best-effort: keep what was collected */ }
  const h = top.headers;
  const dateRaw = first(h, 'date');
  const date = dateRaw ? new Date(dateRaw) : null;
  let text = '';
  let textSource: ParsedEmail['textSource'] = 'none';
  if (state.plain !== null && state.plain.trim()) { text = state.plain.replace(/\r\n/g, '\n').trim(); textSource = 'plain'; }
  else if (state.html !== null) { text = htmlToText(state.html); textSource = text ? 'html' : 'none'; }
  const fromList = parseAddressList(decodeHeaderLatin(first(h, 'from')));
  return {
    headers: h,
    from: fromList[0] ?? null,
    to: parseAddressList(decodeHeaderLatin(first(h, 'to'))),
    subject: decodeEncodedWords(decodeHeaderLatin(first(h, 'subject'))).trim(),
    messageId: parseMessageIds(first(h, 'message-id'))[0] ?? null,
    inReplyTo: parseMessageIds(first(h, 'in-reply-to'))[0] ?? null,
    references: parseMessageIds((h.get('references') ?? []).join(' ')),
    date: date && !Number.isNaN(date.getTime()) ? date : null,
    text,
    textSource,
    attachments: state.attachments,
  };
}

/** Headers were read as latin1 (byte-preserving); raw UTF-8 bytes in a header (RFC 6532) are re-decoded. */
function decodeHeaderLatin(v: string): string {
  if (!/[\x80-\xff]/.test(v)) return v;
  return decodeCharset(Buffer.from(v, 'latin1'), 'utf-8');
}

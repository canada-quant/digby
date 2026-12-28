/**
 * SUP-4 meetings — PURE logic shared by the browser service and the backend.
 *
 * MIRRORED, BYTE FOR BYTE:
 *   browser-service/src/meeting/shared.ts
 *   backend/src/modules/digby/meetings/meeting-shared.ts
 * The browser service builds from its own directory (its Docker context has no
 * backend), so the file is copied rather than imported. Backend jest pins the
 * two copies identical (meeting-shared.parity.test.ts) and covers this logic
 * in CI; the browser-service tests cover it again next to the adapters. Edit
 * one, copy it over the other.
 *
 * What lives here:
 *   - platform detection and URL parsing for Google Meet, Zoom and Microsoft
 *     Teams (safelinks / Google redirect unwrapping included);
 *   - URL REDACTION: a join link carries the meeting code and often a
 *     passcode or token. The full URL is stored and opened; anything logged or
 *     listed carries the redacted form;
 *   - the guest display name;
 *   - "Digby leave" detection (typed in the chat, or spoken in captions) and
 *     addressed-question detection ("Digby, …" / "@Digby …");
 *   - speaker attribution and the caption-line MERGER that turns the rolling,
 *     self-revising caption region into finished transcript lines.
 *
 * No imports, no I/O, no Node or DOM globals.
 */

export type RemoteMeetingPlatform = 'meet' | 'zoom' | 'teams';

export type MeetingPlatform = RemoteMeetingPlatform | 'local';

export const MEETING_PLATFORMS: readonly RemoteMeetingPlatform[] = ['meet', 'zoom', 'teams'];

export const MEETING_PLATFORM_LABEL: Readonly<Record<MeetingPlatform, string>> = {
  meet: 'Google Meet',
  zoom: 'Zoom',
  teams: 'Microsoft Teams',
  local: 'Local audio',
};

export interface ParsedMeetingUrl {
  platform: RemoteMeetingPlatform;
  /** The link as the agent opens it: https, normalised, tracking noise dropped. */
  url: string;
  /** Safe to log or list: the meeting code shortened, passcodes and tokens removed. */
  redacted: string;
  /** The meeting code or number when the link shape carries one. */
  meetingId: string | null;
}

const MAX_URL_LENGTH = 2048;

function safeUrl(raw: string): URL | null {
  const s = String(raw ?? '').trim();
  if (!s || s.length > MAX_URL_LENGTH) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`;
  try {
    const u = new URL(withScheme);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    if (u.username || u.password) return null;
    return u;
  } catch {
    return null;
  }
}

/** Outlook safelinks and Google's /url redirect wrap the real link; unwrap (one level each, bounded). */
function unwrap(u: URL): URL {
  let cur = u;
  for (let i = 0; i < 3; i += 1) {
    const host = cur.hostname.toLowerCase();
    let inner: string | null = null;
    if (host.endsWith('safelinks.protection.outlook.com')) inner = cur.searchParams.get('url');
    else if ((host === 'www.google.com' || host === 'google.com') && cur.pathname === '/url') inner = cur.searchParams.get('q') || cur.searchParams.get('url');
    if (!inner) return cur;
    const next = safeUrl(inner);
    if (!next) return cur;
    cur = next;
  }
  return cur;
}

const ZOOM_HOST = /(^|\.)zoom\.us$|(^|\.)zoomgov\.com$/i;
const TEAMS_HOSTS = new Set(['teams.microsoft.com', 'teams.live.com', 'teams.microsoft.us', 'gov.teams.microsoft.us', 'dod.teams.microsoft.us']);
const MEET_CODE = /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/;

function shortCode(code: string): string {
  if (code.length <= 6) return '…';
  return `${code.slice(0, 3)}…${code.slice(-3)}`;
}

/** Recognise and normalise a Meet, Zoom or Teams join link. null = not one of them. Pure. */
export function parseMeetingUrl(raw: string): ParsedMeetingUrl | null {
  const first = safeUrl(raw);
  if (!first) return null;
  const u = unwrap(first);
  const host = u.hostname.toLowerCase();
  const path = u.pathname.replace(/\/+$/, '');

  if (host === 'meet.google.com') {
    const code = path.replace(/^\//, '').toLowerCase();
    if (!MEET_CODE.test(code)) return null;
    return {
      platform: 'meet',
      url: `https://meet.google.com/${code}`,
      redacted: `https://meet.google.com/${code.slice(0, 3)}-…-${code.slice(-3)}`,
      meetingId: code,
    };
  }

  if (ZOOM_HOST.test(host)) {
    const m = path.match(/^\/(?:j|w|wc\/join|s)\/(\d{9,12})$/) || path.match(/^\/wc\/(\d{9,12})\/(?:join|start)$/);
    const pwd = u.searchParams.get('pwd');
    if (m) {
      const id = m[1];
      const q = pwd ? `?pwd=${encodeURIComponent(pwd)}` : '';
      return {
        platform: 'zoom',
        url: `https://${host}/j/${id}${q}`,
        redacted: `https://${host}/j/${shortCode(id)}${pwd ? '?pwd=[redacted]' : ''}`,
        meetingId: id,
      };
    }
    const vanity = path.match(/^\/my\/([a-z0-9._-]{1,64})$/i);
    if (vanity) {
      const q = pwd ? `?pwd=${encodeURIComponent(pwd)}` : '';
      return {
        platform: 'zoom',
        url: `https://${host}/my/${vanity[1]}${q}`,
        redacted: `https://${host}/my/${shortCode(vanity[1])}${pwd ? '?pwd=[redacted]' : ''}`,
        meetingId: null,
      };
    }
    return null;
  }

  if (TEAMS_HOSTS.has(host)) {
    if (/^\/l\/meetup-join\//i.test(path)) {
      // The whole meetup-join path + context names the thread, tenant and organiser.
      return {
        platform: 'teams',
        url: `https://${host}${u.pathname}${u.search}`,
        redacted: `https://${host}/l/meetup-join/[redacted]`,
        meetingId: null,
      };
    }
    const meet = path.match(/^\/meet\/(\d{6,20})$/i);
    if (meet) {
      const p = u.searchParams.get('p');
      return {
        platform: 'teams',
        url: `https://${host}/meet/${meet[1]}${p ? `?p=${encodeURIComponent(p)}` : ''}`,
        redacted: `https://${host}/meet/${shortCode(meet[1])}${p ? '?p=[redacted]' : ''}`,
        meetingId: meet[1],
      };
    }
    return null;
  }
  return null;
}

/** Which platform a link is for, or null. Pure. */
export function detectMeetingPlatform(raw: string): RemoteMeetingPlatform | null {
  return parseMeetingUrl(raw)?.platform ?? null;
}

/**
 * A log-safe form of ANY url: a meeting link becomes its redacted form; any
 * other URL keeps only its scheme and host. Never throws. Pure.
 */
export function redactMeetingUrl(raw: string): string {
  const parsed = parseMeetingUrl(raw);
  if (parsed) return parsed.redacted;
  const u = safeUrl(raw);
  return u ? `${u.protocol}//${u.hostname}/[redacted]` : '[redacted url]';
}

const URL_IN_TEXT = /\bhttps?:\/\/[^\s<>"'`)\]]+/gi;

/** Replace every URL in free text with its redacted form (for log lines and errors). Pure. */
export function redactUrlsInText(text: string): string {
  return String(text ?? '').replace(URL_IN_TEXT, (m) => redactMeetingUrl(m.replace(/[.,;:!?]+$/, '')));
}

/** Every distinct Meet / Zoom / Teams join link in a block of text (calendar location, description), normalised. Pure. */
export function findMeetingLinks(text: string, max = 5): ParsedMeetingUrl[] {
  const out: ParsedMeetingUrl[] = [];
  const seen = new Set<string>();
  const src = String(text ?? '').slice(0, 50_000);
  for (const m of src.matchAll(URL_IN_TEXT)) {
    const p = parseMeetingUrl(m[0].replace(/[.,;:!?]+$/, ''));
    if (p && !seen.has(p.url)) {
      seen.add(p.url);
      out.push(p);
      if (out.length >= max) break;
    }
  }
  return out;
}

/** Zoom's browser client for a parsed Zoom link (the /j/ page pushes the desktop app). Pure. */
export function zoomWebClientUrl(parsed: ParsedMeetingUrl): string {
  if (parsed.platform !== 'zoom' || !parsed.meetingId) return parsed.url;
  const u = new URL(parsed.url);
  const pwd = u.searchParams.get('pwd');
  return `https://${u.hostname}/wc/join/${parsed.meetingId}${pwd ? `?pwd=${encodeURIComponent(pwd)}` : ''}`;
}

// ── The guest name ───────────────────────────────────────────────────────────

/** "Digby (notes for Ana)". Owner name reduced to a first name, clipped, no brackets. Pure. */
export function botDisplayName(ownerName: string | null | undefined, base = 'Digby'): string {
  const first = String(ownerName ?? '').replace(/[()[\]{}<>@"]/g, ' ').trim().split(/\s+/)[0] ?? '';
  const clipped = first.slice(0, 24);
  return clipped ? `${base} (notes for ${clipped})` : `${base} (notes)`;
}

// ── Commands typed or spoken in the meeting ──────────────────────────────────

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function wakeAlternation(wakeWords: readonly string[]): string {
  const words = wakeWords.map((w) => String(w ?? '').trim()).filter(Boolean);
  return (words.length ? words : ['digby']).map((w) => escapeRe(w).replace(/\s+/g, '\\s+')).join('|');
}

/** An optional "(notes for Ana)" right after the wake word — how a mention of the guest renders. */
const PAREN = '(?:\\s*\\([^)]{0,60}\\))?';

/**
 * "Digby leave". In the CHAT it must open the message ("Digby leave",
 * "@Digby, leave", "Digby (notes for Ana) leave please" — not "don't tell
 * Digby leave yet"); SPOKEN (captions) it may sit anywhere in the line, since
 * caption lines run sentences together. "leaves" / "leaving" never match. Pure.
 */
export function isLeaveCommand(text: string, opts: { spoken?: boolean; wakeWords?: readonly string[] } = {}): boolean {
  const t = String(text ?? '').slice(0, 2000);
  if (!t.trim()) return false;
  const wake = wakeAlternation(opts.wakeWords ?? ['digby']);
  const tail = `\\b${PAREN}[\\s,.:;!-]*(?:please[\\s,]+)?(?:leave|go away|get out)\\b(?!['’]?s\\b)`;
  const re = opts.spoken
    ? new RegExp(`\\b(?:${wake})${tail}`, 'i')
    : new RegExp(`^\\s*(?:@\\s*)?(?:hey\\s+|ok\\s+)?(?:${wake})${tail}`, 'i');
  return re.test(t);
}

const QUESTION_START = /^(?:(?:what|whats|what's|who|whos|who's|when|where|why|how|which|please|tell|summari[sz]e|recap|list|remind|give)\b|(?:can|could|would|will|should|is|are|do|does|did|have|has)\s+(?:you|we|i|they|it|there|someone|anyone)\b)/i;

/**
 * The question in a chat message addressed to the agent, or null.
 * "Digby, what did we decide?" / "@Digby what's next" / "Hey Digby: recap".
 * Without punctuation after the name ("Digby what …") it counts only when the
 * rest reads as a question. A leave command is never a question. Pure.
 */
export function addressedQuestion(text: string, wakeWords: readonly string[] = ['digby']): string | null {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 2000);
  if (!t || isLeaveCommand(t, { wakeWords })) return null;
  const wake = wakeAlternation(wakeWords);
  const punct = new RegExp(`^(?:@\\s*)?(?:hey\\s+|hi\\s+|ok\\s+)?(?:${wake})${PAREN}\\s*[,:;!—–-]\\s*(.+)$`, 'i');
  const mention = new RegExp(`^@\\s*(?:${wake})${PAREN}\\s+(.+)$`, 'i');
  const bare = new RegExp(`^(?:hey\\s+|hi\\s+|ok\\s+)?(?:${wake})${PAREN}\\s+(.+)$`, 'i');
  const m = t.match(punct) || t.match(mention);
  let q = m ? m[1] : null;
  if (!q) {
    const b = t.match(bare);
    if (b && (QUESTION_START.test(b[1]) || /\?\s*$/.test(b[1]))) q = b[1];
  }
  q = (q ?? '').trim();
  return q.length >= 2 ? q.slice(0, 1000) : null;
}

// ── Speakers ─────────────────────────────────────────────────────────────────

export const UNKNOWN_SPEAKER = 'Unknown speaker';

/**
 * Clean a caption / chat sender name: whitespace collapsed, platform suffixes
 * ("(Guest)", "(External)", "(Unverified)", "- Presenting") dropped, clipped.
 * A missing name continues the previous speaker (caption UIs omit the name on
 * a continuation block), else "Unknown speaker". Pure.
 */
export function normalizeSpeaker(raw: string | null | undefined, previous?: string | null): string {
  let s = String(raw ?? '').replace(/\s+/g, ' ').trim();
  s = s.replace(/\s*\((?:guest|external|unverified|organizer|organiser|host|co-host|me)\)\s*$/i, '').replace(/\s*[-–—]\s*presenting$/i, '').trim();
  if (!s) return previous && previous.trim() ? previous : UNKNOWN_SPEAKER;
  return s.slice(0, 80);
}

/** The guest's own lines ("You", or its display name) — the agent never speaks, so these are dropped. Pure. */
export function isSelfSpeaker(name: string, botName: string): boolean {
  const n = String(name ?? '').trim().toLowerCase();
  if (!n) return false;
  if (n === 'you' || n === 'you (presentation)' || n === 'me') return true;
  const b = String(botName ?? '').trim().toLowerCase();
  return !!b && (n === b || n.startsWith(`${b} `));
}

/** "S1" (a diarizer label) → "Speaker 1"; anything else passes through normalizeSpeaker. Pure. */
export function diarizedSpeakerName(label: string | null | undefined): string {
  const m = String(label ?? '').trim().match(/^(?:S|SPEAKER_?)(\d{1,3})$/i);
  if (m) return `Speaker ${Number(m[1]) + (/^SPEAKER/i.test(String(label)) ? 1 : 0)}`;
  return normalizeSpeaker(label);
}

// ── The caption merger ───────────────────────────────────────────────────────

export interface CaptionEntry {
  speaker: string | null;
  text: string;
}

export interface CaptionLine {
  speaker: string;
  text: string;
  startedAt: number;
  endedAt: number;
}

interface Tok { disp: string; norm: string }

function tokens(text: string): Tok[] {
  const out: Tok[] = [];
  for (const disp of String(text ?? '').split(/\s+/)) {
    if (!disp) continue;
    const norm = disp.toLowerCase().replace(/[^\p{L}\p{N}']/gu, '').replace(/^'+|'+$/g, '');
    if (norm) out.push({ disp, norm });
  }
  return out;
}

const normsOf = (t: Tok[]) => t.map((x) => x.norm);

function startsWith(a: string[], prefix: string[]): boolean {
  if (prefix.length > a.length) return false;
  for (let i = 0; i < prefix.length; i += 1) if (a[i] !== prefix[i]) return false;
  return true;
}

function contains(hay: string[], needle: string[]): boolean {
  if (!needle.length) return true;
  outer: for (let i = 0; i + needle.length <= hay.length; i += 1) {
    for (let j = 0; j < needle.length; j += 1) if (hay[i + j] !== needle[j]) continue outer;
    return true;
  }
  return false;
}

/** The largest k with a's last k words == b's first k words. */
function suffixPrefixOverlap(a: string[], b: string[]): number {
  for (let k = Math.min(a.length, b.length); k > 0; k -= 1) {
    let ok = true;
    for (let j = 0; j < k; j += 1) if (a[a.length - k + j] !== b[j]) { ok = false; break; }
    if (ok) return k;
  }
  return 0;
}

export type CaptionRelation =
  | { kind: 'same' }
  | { kind: 'extends'; remainder: number }
  | { kind: 'stale' }
  | { kind: 'overlap'; overlap: number }
  | { kind: 'revision' }
  | { kind: 'new' };

/**
 * How a freshly scraped caption text `next` relates to the line `cur` already
 * held for the same speaker (both as word lists, case and punctuation
 * folded — captions re-punctuate and re-capitalise as they settle). Pure.
 */
export function relateCaption(cur: string[], next: string[]): CaptionRelation {
  if (!next.length) return { kind: 'stale' };
  if (cur.length === next.length && startsWith(cur, next)) return { kind: 'same' };
  if (startsWith(next, cur)) return { kind: 'extends', remainder: next.length - cur.length };
  if (contains(cur, next)) return { kind: 'stale' };
  const k = suffixPrefixOverlap(cur, next);
  if (k >= 3 || (k >= 2 && k >= next.length / 2)) return { kind: 'overlap', overlap: k };
  let cp = 0;
  while (cp < cur.length && cp < next.length && cur[cp] === next[cp]) cp += 1;
  if (cp >= 3 && cp / Math.min(cur.length, next.length) >= 0.6) return { kind: 'revision' };
  return { kind: 'new' };
}

interface OpenLine {
  speaker: string;
  toks: Tok[];
  startedAt: number;
  updatedAt: number;
}

export interface CaptionMergerOptions {
  /** A line with no change for this long is finished. */
  stableMs?: number;
  /** A line longer than this is cut and finished (captions of a monologue). */
  maxChars?: number;
  /** How many finished lines per speaker are remembered to suppress re-reads. */
  memory?: number;
}

/**
 * Turns the caption region, read once a tick, into finished transcript lines.
 *
 * A caption UI shows a few blocks (speaker + text); the newest block GROWS as
 * the person speaks, re-punctuates as recognition settles, and long blocks are
 * trimmed at the FRONT. Each tick `push` gets the blocks visible now (oldest
 * first). Per speaker one OPEN line is kept and each block is related to it
 * (relateCaption): an extension or revision replaces it, an overlap with a
 * front-trimmed block appends only the new words, a block it already holds is
 * stale, anything else starts a new line (the open one is finished). A line
 * is finished when it has been stable for `stableMs`, when it exceeds
 * `maxChars`, or on `flush`. Text still on screen after its line was finished
 * is recognised against the speaker's recent lines, so nothing is emitted
 * twice and a continuation emits only its new words. Deterministic: the clock
 * is the caller's.
 */
export class CaptionMerger {
  private readonly open = new Map<string, OpenLine>();
  private readonly recent = new Map<string, string[][]>();
  private readonly stableMs: number;
  private readonly maxChars: number;
  private readonly memory: number;

  constructor(opts: CaptionMergerOptions = {}) {
    this.stableMs = opts.stableMs ?? 2500;
    this.maxChars = opts.maxChars ?? 600;
    this.memory = opts.memory ?? 8;
  }

  private remember(speaker: string, norms: string[]): void {
    const list = this.recent.get(speaker) ?? [];
    list.push(norms);
    while (list.length > this.memory) list.shift();
    this.recent.set(speaker, list);
  }

  /** What is new in `toks` against what this speaker already said; null = nothing new. */
  private unseen(speaker: string, toks: Tok[]): Tok[] | null {
    const n = normsOf(toks);
    let best: Tok[] | null = toks;
    for (const prev of this.recent.get(speaker) ?? []) {
      const rel = relateCaption(prev, n);
      if (rel.kind === 'same' || rel.kind === 'stale') return null;
      if (rel.kind === 'extends') {
        const rest = toks.slice(prev.length);
        if (!best || rest.length < best.length) best = rest;
      } else if (rel.kind === 'overlap') {
        const rest = toks.slice(rel.overlap);
        if (!best || rest.length < best.length) best = rest;
      }
    }
    return best && best.length ? best : null;
  }

  private finish(line: OpenLine, now: number): CaptionLine | null {
    this.open.delete(line.speaker);
    if (!line.toks.length) return null;
    this.remember(line.speaker, normsOf(line.toks));
    return { speaker: line.speaker, text: line.toks.map((t) => t.disp).join(' '), startedAt: line.startedAt, endedAt: Math.max(line.updatedAt, line.startedAt) };
  }

  push(entries: readonly CaptionEntry[], now: number): CaptionLine[] {
    const out: CaptionLine[] = [];
    let previous: string | null = null;
    for (const e of entries ?? []) {
      const speaker = normalizeSpeaker(e?.speaker, previous);
      previous = speaker;
      const toks = tokens(String(e?.text ?? '').slice(0, 5000));
      if (!toks.length) continue;
      const cur = this.open.get(speaker);
      const rel: CaptionRelation = cur ? relateCaption(normsOf(cur.toks), normsOf(toks)) : { kind: 'new' };
      if (!cur) {
        const fresh = this.unseen(speaker, toks);
        if (fresh) this.open.set(speaker, { speaker, toks: fresh, startedAt: now, updatedAt: now });
      } else switch (rel.kind) {
        case 'same':
          // Same words; keep the newest punctuation without counting it as speech.
          cur.toks = toks;
          break;
        case 'stale':
          break;
        case 'extends':
        case 'revision':
          cur.toks = toks;
          cur.updatedAt = now;
          break;
        case 'overlap':
          cur.toks = [...cur.toks, ...toks.slice(rel.overlap)];
          cur.updatedAt = now;
          break;
        case 'new': {
          const fresh = this.unseen(speaker, toks);
          if (!fresh) break;
          const done = this.finish(cur, now);
          if (done) out.push(done);
          this.open.set(speaker, { speaker, toks: fresh, startedAt: now, updatedAt: now });
          break;
        }
      }
      const line = this.open.get(speaker);
      if (line && line.toks.map((t) => t.disp).join(' ').length > this.maxChars) {
        const done = this.finish(line, now);
        if (done) out.push(done);
      }
    }
    for (const line of [...this.open.values()]) {
      if (now - line.updatedAt >= this.stableMs) {
        const done = this.finish(line, now);
        if (done) out.push(done);
      }
    }
    return out.sort((a, b) => a.startedAt - b.startedAt);
  }

  /** Finish every open line (leaving the meeting). */
  flush(now: number): CaptionLine[] {
    const out: CaptionLine[] = [];
    for (const line of [...this.open.values()]) {
      const done = this.finish(line, now);
      if (done) out.push(done);
    }
    return out.sort((a, b) => a.startedAt - b.startedAt);
  }

  /** The words currently open per speaker (for a spoken "Digby leave" before the line settles). */
  openText(): Array<{ speaker: string; text: string }> {
    return [...this.open.values()].map((l) => ({ speaker: l.speaker, text: l.toks.map((t) => t.disp).join(' ') }));
  }
}

// ── Chat de-duplication ──────────────────────────────────────────────────────

export interface ChatEntry {
  sender: string | null;
  text: string;
}

/**
 * The chat panel is re-read every tick; only messages not seen before are
 * new. Identity is (sender, text, occurrence among identical messages in the
 * visible list), so a repeated "ok" still counts once per time it was sent.
 * Pure apart from its own memory (bounded).
 */
export class ChatDeduper {
  private readonly seen = new Set<string>();
  private readonly order: string[] = [];

  constructor(private readonly max = 2000) {}

  push(entries: readonly ChatEntry[]): Array<{ sender: string; text: string }> {
    const counts = new Map<string, number>();
    const out: Array<{ sender: string; text: string }> = [];
    let previous: string | null = null;
    for (const e of entries ?? []) {
      const sender = normalizeSpeaker(e?.sender, previous);
      previous = sender;
      const text = String(e?.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 4000);
      if (!text) continue;
      const base = `${sender.toLowerCase()}\u0000${text}`;
      const n = (counts.get(base) ?? 0) + 1;
      counts.set(base, n);
      const key = `${base}\u0000${n}`;
      if (this.seen.has(key)) continue;
      this.seen.add(key);
      this.order.push(key);
      while (this.order.length > this.max) this.seen.delete(this.order.shift() as string);
      out.push({ sender, text });
    }
    return out;
  }
}

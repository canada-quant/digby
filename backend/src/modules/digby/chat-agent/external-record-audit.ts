/**
 * G09 — External-Record Live Read-Back Verification for Double Checker.
 *
 * Clean leaf module (zero DB / Redis / config / connector top-level imports so
 * pure unit tests run keyless without pulling in the chat-agent or connector
 * import graphs). Runtime connector adapters load lazily on demand.
 *
 * Performs deterministic, strictly READ-ONLY, time-bounded (4s default)
 * post-execution read-back for supported external writes:
 *   - `calendar_create_event` / `calendar_update_event`
 *   - `gmail_create_draft` (read-only draft inspection — NEVER sends)
 *   - `asana_create_task`
 *
 * Fail-soft contract:
 *   - Timeout, API hiccup, missing auth, or blank/unreadable response degrades
 *     to `status: 'unverifiable'` — never throws, never stalls a turn, never
 *     marks `'verified'` from prose alone, and never marks `'mismatch'` without
 *     reading an actual external record that contradicts requested fields.
 *   - All raw 36-char UUIDs and credential patterns are scrubbed from summaries
 *     and mismatch details before reaching users or Double Checker context.
 */

import { extractExternalReceipt } from '../../crossmodel/action-rules/approval-preview';
import { redactInboundSecrets } from '../platform/secret-scan';

export const AUDITABLE_EXTERNAL_WRITE_TOOLS = [
  'calendar_create_event',
  'calendar_update_event',
  'gmail_create_draft',
  'asana_create_task',
] as const;

export type AuditableExternalWriteTool = (typeof AUDITABLE_EXTERNAL_WRITE_TOOLS)[number];

const AUDITABLE_SET: ReadonlySet<string> = new Set(AUDITABLE_EXTERNAL_WRITE_TOOLS);

/** Hard per-read-back timeout so external API latency never stalls a turn. */
export const DEFAULT_READBACK_TIMEOUT_MS = 4_000;

export type ExternalRecordAuditStatus = 'verified' | 'mismatch' | 'unverifiable';

export interface ExternalRecordAuditResult {
  tool: string;
  status: ExternalRecordAuditStatus;
  url?: string;
  summary: string;
  mismatches?: string[];
  checkedAt: string;
}

export interface VerifiedExternalReceipt {
  tool: string;
  status: ExternalRecordAuditStatus;
  label: string;
  url?: string;
  summary: string;
  mismatches?: string[];
  checkedAt: string;
}

export interface ExternalWriteAuditInput {
  userId?: string | null;
  tool: string;
  args?: Record<string, unknown>;
  output: string;
  timeoutMs?: number;
  now?: Date;
}

// ── Read-back record shapes (structured or raw MCP text) ─────────────────────

export interface CalendarReadbackRecord {
  eventId?: string;
  summary?: string;
  start?: string;
  end?: string;
  attendees?: string[];
  url?: string;
}

export interface GmailDraftReadbackRecord {
  draftId?: string;
  to?: string;
  subject?: string;
  url?: string;
}

export interface AsanaTaskReadbackRecord {
  gid?: string;
  name?: string;
  assignee?: string | null;
  assigneeGid?: string | null;
  projects?: string[];
  projectGids?: string[];
  dueOn?: string | null;
  url?: string;
}

export interface ExternalRecordAuditDeps {
  readCalendarEvents?: (params: {
    userId: string;
    eventId?: string;
    timeMin: string;
    timeMax: string;
    label?: string;
  }) => Promise<string | CalendarReadbackRecord[] | null>;
  readGmailDraft?: (params: {
    userId: string;
    draftId?: string;
    label?: string;
  }) => Promise<string | GmailDraftReadbackRecord | GmailDraftReadbackRecord[] | null>;
  readAsanaTask?: (params: {
    userId: string;
    taskId?: string;
    name?: string;
    workspace?: string;
  }) => Promise<string | AsanaTaskReadbackRecord | AsanaTaskReadbackRecord[] | null>;
}

// ── Sanitization & URL safety ────────────────────────────────────────────────

const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const BEARER_RE = /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const URL_CREDS_RE = /(https?:\/\/)([^/\s@:]+):([^/\s@]+)@/gi;
const URL_SECRET_QUERY_RE = /([?&])(token|access_token|id_token|refresh_token|api_key|apikey|key|secret|auth|password|passwd|pwd|client_secret|bearer|jwt)=([^&#\s]+)/gi;
const GENERIC_SK_RE = /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9_-]{8,}\b/g;
const GENERIC_PREFIX_TOKEN_RE = /\b(?:ghp|gho|ghu|ghs|ghr|glpat|xox[abprs]|dgt|pat)_[A-Za-z0-9_-]{6,}\b/gi;
const XOX_HYPHEN_RE = /\bxox[abprs]-[A-Za-z0-9-]{8,}\b/gi;
const SENSITIVE_QUERY_PARAM_RE = /^(?:token|access_token|id_token|refresh_token|api_key|apikey|key|secret|auth|authorization|password|passwd|pwd|sig|signature|session|session_id|jwt|bearer|client_secret)$/i;

/**
 * Scrub credentials, tokens, and raw 36-character UUIDs from audit text so
 * user-facing summaries and Double Checker context stay clean and safe.
 */
export function scrubAuditText(text: string, maxLen = 280): string {
  let out = String(text ?? '').replace(/\u0000/g, '');
  if (!out) return '';
  out = out.replace(URL_CREDS_RE, '$1[REDACTED]@');
  out = out.replace(URL_SECRET_QUERY_RE, '$1$2=[REDACTED]');
  out = out.replace(BEARER_RE, '$1 [REDACTED]');
  out = out.replace(JWT_RE, '[REDACTED]');
  out = out.replace(GENERIC_SK_RE, '[REDACTED]');
  out = out.replace(GENERIC_PREFIX_TOKEN_RE, '[REDACTED]');
  out = out.replace(XOX_HYPHEN_RE, '[REDACTED]');
  out = redactInboundSecrets(out);
  // Strip raw 36-char UUIDs completely (collapse extra punctuation/whitespace left behind).
  out = out.replace(UUID_RE, '');
  out = out.replace(/\(\s*\)/g, '').replace(/\s+/g, ' ').trim();
  const limit = Number.isFinite(maxLen) && maxLen > 0 ? Math.floor(maxLen) : 280;
  if (out.length <= limit) return out;
  if (limit === 1) return '…';
  let end = limit - 1;
  const lastCode = out.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) end -= 1;
  return `${out.slice(0, Math.max(1, end)).trimEnd()}…`;
}

function sanitizeSafeExternalUrl(raw: string | undefined | null): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  const candidate = raw.trim().replace(/[.,;:!?)\]}'"]+$/, '');
  if (!candidate || candidate.length > 512) return undefined;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'https:') return undefined;
    if (parsed.username || parsed.password) return undefined;
    const host = parsed.hostname.toLowerCase();
    if (
      !host
      || host === 'localhost'
      || host === '127.0.0.1'
      || host === '0.0.0.0'
      || host === '::1'
      || host === '[::1]'
      || host.endsWith('.local')
      || host.endsWith('.internal')
    ) {
      return undefined;
    }
    let mutated = false;
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (SENSITIVE_QUERY_PARAM_RE.test(key)) {
        parsed.searchParams.delete(key);
        mutated = true;
      }
    }
    const finalUrl = mutated ? parsed.toString() : candidate;
    if (
      redactInboundSecrets(finalUrl) !== finalUrl
      || finalUrl.replace(JWT_RE, '[REDACTED]') !== finalUrl
      || finalUrl.replace(GENERIC_SK_RE, '[REDACTED]') !== finalUrl
      || finalUrl.replace(GENERIC_PREFIX_TOKEN_RE, '[REDACTED]') !== finalUrl
      || finalUrl.replace(XOX_HYPHEN_RE, '[REDACTED]') !== finalUrl
    ) {
      return undefined;
    }
    return finalUrl;
  } catch {
    return undefined;
  }
}

export function isAuditableExternalWriteTool(tool: string): tool is AuditableExternalWriteTool {
  return AUDITABLE_SET.has(String(tool ?? '').trim());
}

// ── Timeout & error-shape guards ─────────────────────────────────────────────

class ReadbackTimeoutError extends Error {
  constructor(ms: number) {
    super(`read-back timed out after ${ms}ms`);
    this.name = 'ReadbackTimeoutError';
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  const bound = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, 10_000) : DEFAULT_READBACK_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ReadbackTimeoutError(bound)), bound);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function isErrorLikeReadText(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  if (/^\[(?:Google|Gmail|Calendar|Asana)[^\]]*error/i.test(t)) return true;
  const body = t.replace(/^\[(?:Google|Gmail|Calendar|Asana)[^\]]*\]\s*\n+/, '').trim();
  if (!body) return true;
  return /^(?:Error\b|Google is not connected|Asana is not connected|No connected Google account|The Google account\b.*\bwithout\b|Could not\b|Failed to\b|Unable to\b|NOT SENT\b|NOT DONE\b)/i.test(body);
}

// ── Write output parsing ─────────────────────────────────────────────────────

interface ParsedWriteOutput {
  ok: boolean;
  staged: boolean;
  recordId?: string;
  url?: string;
  label: string;
}

function parseWriteOutput(tool: string, output: string): ParsedWriteOutput {
  const raw = typeof output === 'string' ? output.trim() : '';
  const receipt = extractExternalReceipt(tool, raw);
  const label = receipt?.label ?? defaultLabelFor(tool);
  if (!raw) return { ok: false, staged: false, label };
  if (
    /^(?:Error|NOT SENT|NOT POSTED|NOT DONE|Cannot post)\b/i.test(raw)
    || isErrorLikeReadText(raw)
    || raw.toLowerCase().startsWith(`${tool.toLowerCase()} failed:`)
    || /^Tool\s+\S+\s+failed:/i.test(raw)
  ) {
    return { ok: false, staged: false, label };
  }
  if (raw.startsWith('{')) {
    try {
      const env = JSON.parse(raw) as Record<string, unknown>;
      if (env.needsConfirmation === true || env.handoff === true) {
        return { ok: false, staged: true, label };
      }
      if (
        env.ok === false
        || Boolean(env.error)
        || (typeof env.message === 'string' && isErrorLikeReadText(env.message))
      ) {
        return { ok: false, staged: false, label };
      }
      const ids = env.ids && typeof env.ids === 'object' ? (env.ids as Record<string, unknown>) : {};
      const explicitId =
        str(ids.eventId) || str(ids.draftId) || str(ids.taskId) || str(ids.gid) || receipt?.recordId;
      const explicitUrl = sanitizeSafeExternalUrl(str(ids.link) || str(ids.url) || receipt?.url);
      return {
        ok: true,
        staged: false,
        ...(explicitId ? { recordId: explicitId } : {}),
        ...(explicitUrl ? { url: explicitUrl } : {}),
        label,
      };
    } catch {
      // fall through to plain-text receipt
    }
  }
  return {
    ok: true,
    staged: false,
    ...(receipt?.recordId ? { recordId: receipt.recordId } : {}),
    ...(receipt?.url ? { url: sanitizeSafeExternalUrl(receipt.url) } : {}),
    label,
  };
}

function defaultLabelFor(tool: string): string {
  switch (tool) {
    case 'calendar_create_event':
    case 'calendar_update_event':
      return 'Google Calendar event';
    case 'gmail_create_draft':
      return 'Gmail draft';
    case 'asana_create_task':
      return 'Asana task';
    default:
      return 'External record';
  }
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

function normText(s: string): string {
  return s.replace(/\s+/g, ' ').trim().toLowerCase();
}

function extractEmails(input: unknown): string[] {
  const rawList: string[] = Array.isArray(input)
    ? input.map((v) => String(v ?? ''))
    : typeof input === 'string'
      ? input.split(/[,;]+/)
      : [];
  const out: string[] = [];
  for (const entry of rawList) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const angleMatch = /<([^<>\s@]+@[^<>\s@]+)>/.exec(trimmed);
    const bareMatch = /([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/.exec(trimmed);
    const email = (angleMatch?.[1] ?? bareMatch?.[1] ?? trimmed).toLowerCase();
    if (email && !out.includes(email)) out.push(email);
  }
  return out;
}

// ── Parsers for real Google MCP & Asana MCP read-back text ───────────────────

export function parseCalendarEventsText(raw: string): CalendarReadbackRecord[] {
  if (!raw) return [];
  const records: CalendarReadbackRecord[] = [];
  const blocks = raw.split(/(?=📅\s*\*\*)/);
  for (const block of blocks) {
    const titleMatch = /📅\s*\*\*(.+?)\*\*/.exec(block);
    if (!titleMatch) continue;
    const startMatch = /^\s*Start:\s*(.+)$/m.exec(block);
    const endMatch = /^\s*End:\s*(.+)$/m.exec(block);
    const idMatch = /^\s*Event ID:\s*(\S+)/m.exec(block);
    const attendeesMatch = /^\s*Attendees:\s*(.+)$/m.exec(block);
    const urlMatch = /(https:\/\/calendar\.google\.com\/\S+)/i.exec(block);
    const attendees = attendeesMatch
      ? attendeesMatch[1].split(/[,;]+/).map((s) => s.trim()).filter(Boolean)
      : undefined;
    records.push({
      summary: titleMatch[1].trim(),
      ...(startMatch ? { start: startMatch[1].trim() } : {}),
      ...(endMatch ? { end: endMatch[1].trim() } : {}),
      ...(idMatch ? { eventId: idMatch[1].trim() } : {}),
      ...(attendees ? { attendees } : {}),
      ...(urlMatch ? { url: sanitizeSafeExternalUrl(urlMatch[1]) } : {}),
    });
  }
  return records;
}

export function parseGmailDraftsText(raw: string): GmailDraftReadbackRecord[] {
  if (!raw) return [];
  const records: GmailDraftReadbackRecord[] = [];
  // Single-draft detailed format (google-mcp gmailListDrafts with draftId):
  //   Draft ID: r-123
  //   To: alice@example.com
  //   Subject: Hello
  const singleId = /^\s*Draft ID:\s*(\S+)/m.exec(raw);
  if (singleId) {
    const toMatch = /^\s*To:\s*(.+)$/m.exec(raw);
    const subjMatch = /^\s*Subject:\s*(.+)$/m.exec(raw);
    const urlMatch = /(https:\/\/mail\.google\.com\/\S+)/i.exec(raw);
    records.push({
      draftId: singleId[1].trim(),
      ...(toMatch ? { to: toMatch[1].trim() } : {}),
      ...(subjMatch ? { subject: subjMatch[1].trim() } : {}),
      ...(urlMatch ? { url: sanitizeSafeExternalUrl(urlMatch[1]) } : {}),
    });
    return records;
  }
  // Draft list format:
  //   - draftId r-123 | To: alice@example.com | Subject: Hello — snippet
  const lineRe = /^-\s*draftId\s+(\S+)(?:\s*\|\s*To:\s*([^|\n]+))?(?:\s*\|\s*Subject:\s*([^\n]+))?/gm;
  let m: RegExpExecArray | null;
  while ((m = lineRe.exec(raw)) !== null) {
    const rawSubj = m[3] ? m[3].replace(/\s+—\s+[\s\S]*$/, '').trim() : undefined;
    records.push({
      draftId: m[1].trim(),
      ...(m[2] ? { to: m[2].trim() } : {}),
      ...(rawSubj ? { subject: rawSubj } : {}),
    });
  }
  return records;
}

export function parseAsanaTasksText(raw: string): AsanaTaskReadbackRecord[] {
  if (!raw) return [];
  const records: AsanaTaskReadbackRecord[] = [];
  // Single-task format (`asanaGetTask`):
  //   # Task Name ⬜ incomplete
  //   **ID:** 120044
  //   **📅 Due:** 2026-12-10
  //   **👤 Assignee:** Jane Doe
  //   **📁 Projects:** Q4 Launch
  const cleaned = raw.replace(/^\[Asana[^\]]*\]\s*/i, '').trim();
  const headerSection = cleaned.split(/\n\*\*Notes:\*\*/)[0] ?? cleaned;
  const singleHeader = /^#\s+(.+?)\s+(?:✅\s*completed|⬜\s*incomplete)\s*$/m.exec(headerSection);
  if (singleHeader && /\*\*ID:\*\*/.test(headerSection)) {
    const idMatch = /\*\*ID:\*\*\s*(\S+)/.exec(headerSection);
    const dueMatch = /\*\*📅\s*Due:\*\*\s*(\S+)/.exec(headerSection);
    const assigneeMatch = /\*\*👤\s*Assignee:\*\*\s*(.+)$/m.exec(headerSection);
    const projectsMatch = /\*\*📁\s*Projects:\*\*\s*(.+)$/m.exec(headerSection);
    const urlMatch = /(https:\/\/app\.asana\.com\/\S+)/i.exec(headerSection);
    records.push({
      name: singleHeader[1].trim(),
      ...(idMatch ? { gid: idMatch[1].trim() } : {}),
      dueOn: dueMatch ? dueMatch[1].trim() : null,
      assignee: assigneeMatch ? assigneeMatch[1].trim() : null,
      projects: projectsMatch
        ? projectsMatch[1].split(',').map((s) => s.trim()).filter(Boolean)
        : [],
      ...(urlMatch ? { url: sanitizeSafeExternalUrl(urlMatch[1]) } : {}),
    });
    return records;
  }
  // List / search format (`formatTask`):
  //   ## Task Name ⬜ incomplete
  //     ID: 120044
  //     📅 Due: 2026-12-10
  //     👤 Assignee: Jane Doe
  //     📁 Projects: Q4 Launch
  const blocks = cleaned.split(/(?=^##\s+)/m);
  for (const block of blocks) {
    const h = /^##\s+(.+?)\s+(?:✅\s*completed|⬜\s*incomplete)\s*$/m.exec(block);
    if (!h) continue;
    const idMatch = /^\s*ID:\s*(\S+)/m.exec(block);
    const dueMatch = /^\s*📅\s*Due:\s*(\S+)/m.exec(block);
    const assigneeMatch = /^\s*👤\s*Assignee:\s*(.+)$/m.exec(block);
    const projectsMatch = /^\s*📁\s*Projects:\s*(.+)$/m.exec(block);
    const urlMatch = /(https:\/\/app\.asana\.com\/\S+)/i.exec(block);
    records.push({
      name: h[1].trim(),
      ...(idMatch ? { gid: idMatch[1].trim() } : {}),
      ...(dueMatch ? { dueOn: dueMatch[1].trim() } : {}),
      ...(assigneeMatch ? { assignee: assigneeMatch[1].trim() } : {}),
      ...(projectsMatch
        ? { projects: projectsMatch[1].split(',').map((s) => s.trim()).filter(Boolean) }
        : {}),
      ...(urlMatch ? { url: sanitizeSafeExternalUrl(urlMatch[1]) } : {}),
    });
  }
  return records;
}

// ── Date/time comparison for Calendar events ─────────────────────────────────

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function calendarStartMatches(requested: string, actual: string): boolean {
  const req = requested.trim();
  const act = actual.trim();
  if (!req || !act) return true;
  if (normText(req) === normText(act)) return true;

  // All-day date comparison: "2026-12-10" vs "2026-12-10 (All day)" or "Thu, Dec 10, 2026"
  const reqDateOnly = DATE_ONLY_RE.exec(req);
  if (reqDateOnly) {
    if (act.startsWith(req)) return true;
    const parsedAct = Date.parse(act.replace(/\s*\(All day\)\s*$/i, ''));
    if (!Number.isNaN(parsedAct)) {
      const d = new Date(parsedAct);
      const isoDay = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
      const localDay = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      if (isoDay === req || localDay === req) return true;
    }
    return false;
  }

  const reqMs = Date.parse(req);
  const actMs = Date.parse(act);
  if (!Number.isNaN(reqMs) && !Number.isNaN(actMs)) {
    // Allow 60s tolerance for sub-minute rounding in formatted strings.
    return Math.abs(reqMs - actMs) <= 60_000;
  }

  // Fallback for locale strings like "Tue, Mar 24, 2026, 2:00 PM EDT" when TZ abbreviation isn't parsed by Date.parse:
  // Strip trailing 2-5 letter TZ token and compare date + hour:minute against requested ISO local components.
  const reqIsoLocal = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(req);
  if (reqIsoLocal) {
    const strippedTz = act.replace(/\s+[A-Z]{2,5}$/, '');
    const parsedStripped = Date.parse(strippedTz);
    if (!Number.isNaN(parsedStripped)) {
      const d = new Date(parsedStripped);
      const sameDay =
        d.getFullYear() === Number(reqIsoLocal[1]) &&
        d.getMonth() + 1 === Number(reqIsoLocal[2]) &&
        d.getDate() === Number(reqIsoLocal[3]);
      const sameHm =
        d.getHours() === Number(reqIsoLocal[4]) &&
        d.getMinutes() === Number(reqIsoLocal[5]);
      if (sameDay && sameHm) return true;
    }
  }

  return false;
}

// ── Default lazy runtime connector adapters (strictly READ-ONLY) ─────────────

function defaultRuntimeDeps(): Required<ExternalRecordAuditDeps> {
  return {
    readCalendarEvents: async ({ userId, timeMin, timeMax }) => {
      const google = await import('../../crossmodel/google/google-mcp');
      return google.getCalendarEvents(userId, timeMin, timeMax, 25, 'UTC');
    },
    readGmailDraft: async ({ userId, draftId, label }) => {
      const google = await import('../../crossmodel/google/google-mcp');
      return google.listGmailDrafts(userId, 20, draftId, label);
    },
    readAsanaTask: async ({ userId, taskId, name }) => {
      const asana = await import('../../crossmodel/asana/asana-mcp');
      if (taskId) {
        const direct = await asana.getTask(userId, taskId);
        if (direct && !isErrorLikeReadText(direct)) return direct;
      }
      if (name) {
        return asana.searchTasks(userId, name);
      }
      return '';
    },
  };
}

// ── Per-tool audit routines ──────────────────────────────────────────────────

async function auditCalendarWrite(
  tool: 'calendar_create_event' | 'calendar_update_event',
  userId: string,
  args: Record<string, unknown>,
  parsedOut: ParsedWriteOutput,
  timeoutMs: number,
  checkedAt: string,
  now: Date,
  readCalendarEvents: NonNullable<ExternalRecordAuditDeps['readCalendarEvents']>,
): Promise<ExternalRecordAuditResult> {
  const eventId = str(args.eventId) || parsedOut.recordId;
  const reqSummary = str(args.summary);
  const reqStart = str(args.start);
  const reqEnd = str(args.end);
  const reqAttendees = extractEmails(args.attendees);
  const label = str(args.label) || undefined;

  // Bounded ±24h window around requested event start/end (never pulls huge calendars).
  const startMs = reqStart ? Date.parse(reqStart) : NaN;
  const endMs = reqEnd ? Date.parse(reqEnd) : NaN;
  const dayMs = 24 * 60 * 60 * 1000;
  const windowMinMs = !Number.isNaN(startMs)
    ? startMs - dayMs
    : !Number.isNaN(endMs)
      ? endMs - 2 * dayMs
      : now.getTime() - dayMs;
  const rawMaxMs = !Number.isNaN(endMs)
    ? endMs + dayMs
    : !Number.isNaN(startMs)
      ? startMs + 2 * dayMs
      : now.getTime() + 7 * dayMs;
  const windowMaxMs = Math.max(rawMaxMs, windowMinMs + 2 * dayMs);

  let rawResult: string | CalendarReadbackRecord[] | null;
  try {
    rawResult = await withTimeout(
      readCalendarEvents({
        userId,
        ...(eventId ? { eventId } : {}),
        timeMin: new Date(windowMinMs).toISOString(),
        timeMax: new Date(windowMaxMs).toISOString(),
        ...(label ? { label } : {}),
      }),
      timeoutMs,
    );
  } catch (err: any) {
    const reason = err instanceof ReadbackTimeoutError ? 'read-back timed out' : 'read-back failed';
    return {
      tool,
      status: 'unverifiable',
      ...(parsedOut.url ? { url: parsedOut.url } : {}),
      summary: scrubAuditText(`Could not verify Google Calendar event live (${reason}).`),
      checkedAt,
    };
  }

  let events: CalendarReadbackRecord[];
  if (Array.isArray(rawResult)) {
    events = rawResult;
  } else if (typeof rawResult === 'string') {
    if (isErrorLikeReadText(rawResult)) {
      return {
        tool,
        status: 'unverifiable',
        ...(parsedOut.url ? { url: parsedOut.url } : {}),
        summary: scrubAuditText('Could not verify Google Calendar event live (calendar read returned unavailable).'),
        checkedAt,
      };
    }
    events = parseCalendarEventsText(rawResult);
  } else {
    events = [];
  }

  // Locate target event: by eventId first; if eventId is known, fallback matching
  // only considers id-less records so sibling occurrences with a different eventId aren't matched.
  let matched: CalendarReadbackRecord | undefined;
  if (eventId) {
    matched = events.find((e) => e.eventId && e.eventId === eventId);
  }
  const fallbackEvents = eventId ? events.filter((e) => !e.eventId) : events;
  if (!matched && reqSummary) {
    const target = normText(reqSummary);
    matched = fallbackEvents.find((e) => e.summary && normText(e.summary) === target);
  }
  if (!matched && reqStart) {
    const byStart = fallbackEvents.filter((e) => e.start && calendarStartMatches(reqStart, e.start));
    if (byStart.length === 1) matched = byStart[0];
  }

  if (!matched) {
    return {
      tool,
      status: 'unverifiable',
      ...(parsedOut.url ? { url: parsedOut.url } : {}),
      summary: scrubAuditText('Could not locate the Google Calendar event during live read-back.'),
      checkedAt,
    };
  }

  const mismatches: string[] = [];
  if (reqSummary && matched.summary && normText(reqSummary) !== normText(matched.summary)) {
    mismatches.push(scrubAuditText(`Title mismatch: requested "${reqSummary}", found "${matched.summary}"`));
  }
  if (reqStart && matched.start && !calendarStartMatches(reqStart, matched.start)) {
    mismatches.push(scrubAuditText(`Start time mismatch: requested "${reqStart}", found "${matched.start}"`));
  }
  if (reqAttendees.length > 0 && !(typeof rawResult === 'string' && (matched.attendees?.length ?? 0) >= 5)) {
    const actualList = (matched.attendees ?? []).map((a) => a.toLowerCase());
    const actualEmails = extractEmails(matched.attendees ?? []);
    const missing = reqAttendees.filter((reqEmail) => {
      if (actualEmails.includes(reqEmail)) return false;
      const localPart = reqEmail.split('@')[0] ?? '';
      return !actualList.some((entry) => entry.includes(reqEmail) || (localPart.length >= 3 && entry.includes(localPart)));
    });
    if (missing.length > 0) {
      mismatches.push(scrubAuditText(`Missing attendee(s) on live event: ${missing.join(', ')}`));
    }
  }

  const finalUrl = sanitizeSafeExternalUrl(matched.url) ?? parsedOut.url;
  const titleLabel = scrubAuditText(matched.summary || reqSummary || 'calendar event', 80);

  if (mismatches.length > 0) {
    return {
      tool,
      status: 'mismatch',
      ...(finalUrl ? { url: finalUrl } : {}),
      summary: scrubAuditText(`Record mismatch detected on Google Calendar event "${titleLabel}": ${mismatches.join('; ')}.`),
      mismatches,
      checkedAt,
    };
  }

  return {
    tool,
    status: 'verified',
    ...(finalUrl ? { url: finalUrl } : {}),
    summary: scrubAuditText(`Verified Google Calendar event "${titleLabel}" via live read-back.`),
    checkedAt,
  };
}

async function auditGmailDraftWrite(
  userId: string,
  args: Record<string, unknown>,
  parsedOut: ParsedWriteOutput,
  timeoutMs: number,
  checkedAt: string,
  readGmailDraft: NonNullable<ExternalRecordAuditDeps['readGmailDraft']>,
): Promise<ExternalRecordAuditResult> {
  const draftId = parsedOut.recordId;
  const reqTo = extractEmails(args.to);
  const reqSubject = str(args.subject);
  const label = str(args.label) || undefined;

  let rawResult: string | GmailDraftReadbackRecord | GmailDraftReadbackRecord[] | null;
  try {
    rawResult = await withTimeout(
      readGmailDraft({
        userId,
        ...(draftId ? { draftId } : {}),
        ...(label ? { label } : {}),
      }),
      timeoutMs,
    );
  } catch (err: any) {
    const reason = err instanceof ReadbackTimeoutError ? 'read-back timed out' : 'read-back failed';
    return {
      tool: 'gmail_create_draft',
      status: 'unverifiable',
      ...(parsedOut.url ? { url: parsedOut.url } : {}),
      summary: scrubAuditText(`Could not verify Gmail draft live (${reason}).`),
      checkedAt,
    };
  }

  let drafts: GmailDraftReadbackRecord[];
  if (Array.isArray(rawResult)) {
    drafts = rawResult;
  } else if (rawResult && typeof rawResult === 'object') {
    drafts = [rawResult];
  } else if (typeof rawResult === 'string') {
    if (isErrorLikeReadText(rawResult)) {
      return {
        tool: 'gmail_create_draft',
        status: 'unverifiable',
        ...(parsedOut.url ? { url: parsedOut.url } : {}),
        summary: scrubAuditText('Could not verify Gmail draft live (draft read returned unavailable).'),
        checkedAt,
      };
    }
    drafts = parseGmailDraftsText(rawResult);
  } else {
    drafts = [];
  }

  let matched: GmailDraftReadbackRecord | undefined;
  if (draftId) {
    matched = drafts.find((d) => d.draftId && d.draftId === draftId);
  }
  const fallbackDrafts = draftId ? drafts.filter((d) => !d.draftId) : drafts;
  if (!matched && reqSubject) {
    const targetSubj = normText(reqSubject);
    matched = fallbackDrafts.find((d) => d.subject && normText(d.subject) === targetSubj);
  }
  if (!matched && reqTo.length > 0 && fallbackDrafts.length === 1) {
    matched = fallbackDrafts[0];
  }

  if (!matched) {
    return {
      tool: 'gmail_create_draft',
      status: 'unverifiable',
      ...(parsedOut.url ? { url: parsedOut.url } : {}),
      summary: scrubAuditText('Could not locate the Gmail draft during live read-back.'),
      checkedAt,
    };
  }

  const mismatches: string[] = [];
  if (reqTo.length > 0) {
    const actualTo = extractEmails(matched.to);
    const missingTo = reqTo.filter((r) => !actualTo.includes(r));
    if (missingTo.length > 0) {
      mismatches.push(
        scrubAuditText(`Recipient mismatch: requested ${reqTo.join(', ')}, found ${matched.to || '(none)'}`),
      );
    }
  }
  if (reqSubject && matched.subject !== undefined) {
    if (normText(reqSubject) !== normText(matched.subject)) {
      mismatches.push(
        scrubAuditText(`Subject mismatch: requested "${reqSubject}", found "${matched.subject}"`),
      );
    }
  }

  const finalUrl = sanitizeSafeExternalUrl(matched.url) ?? parsedOut.url;
  const subjLabel = scrubAuditText(matched.subject || reqSubject || 'email draft', 80);

  if (mismatches.length > 0) {
    return {
      tool: 'gmail_create_draft',
      status: 'mismatch',
      ...(finalUrl ? { url: finalUrl } : {}),
      summary: scrubAuditText(`Record mismatch detected on Gmail draft "${subjLabel}": ${mismatches.join('; ')}.`),
      mismatches,
      checkedAt,
    };
  }

  const toSuffix = reqTo.length ? ` for ${reqTo.join(', ')}` : '';
  return {
    tool: 'gmail_create_draft',
    status: 'verified',
    ...(finalUrl ? { url: finalUrl } : {}),
    summary: scrubAuditText(`Verified Gmail draft "${subjLabel}"${toSuffix} exists in Drafts (not sent).`),
    checkedAt,
  };
}

async function auditAsanaTaskWrite(
  userId: string,
  args: Record<string, unknown>,
  parsedOut: ParsedWriteOutput,
  timeoutMs: number,
  checkedAt: string,
  readAsanaTask: NonNullable<ExternalRecordAuditDeps['readAsanaTask']>,
): Promise<ExternalRecordAuditResult> {
  const taskId = parsedOut.recordId;
  const reqName = str(args.name);
  const reqAssignee = str(args.assignee);
  const reqProject = str(args.project);
  const reqDueOn = str(args.dueOn);
  const workspace = str(args.workspace) || undefined;

  let rawResult: string | AsanaTaskReadbackRecord | AsanaTaskReadbackRecord[] | null;
  try {
    rawResult = await withTimeout(
      readAsanaTask({
        userId,
        ...(taskId ? { taskId } : {}),
        ...(reqName ? { name: reqName } : {}),
        ...(workspace ? { workspace } : {}),
      }),
      timeoutMs,
    );
  } catch (err: any) {
    const reason = err instanceof ReadbackTimeoutError ? 'read-back timed out' : 'read-back failed';
    return {
      tool: 'asana_create_task',
      status: 'unverifiable',
      ...(parsedOut.url ? { url: parsedOut.url } : {}),
      summary: scrubAuditText(`Could not verify Asana task live (${reason}).`),
      checkedAt,
    };
  }

  let tasks: AsanaTaskReadbackRecord[];
  if (Array.isArray(rawResult)) {
    tasks = rawResult;
  } else if (rawResult && typeof rawResult === 'object') {
    tasks = [rawResult];
  } else if (typeof rawResult === 'string') {
    if (isErrorLikeReadText(rawResult)) {
      return {
        tool: 'asana_create_task',
        status: 'unverifiable',
        ...(parsedOut.url ? { url: parsedOut.url } : {}),
        summary: scrubAuditText('Could not verify Asana task live (Asana read returned unavailable).'),
        checkedAt,
      };
    }
    tasks = parseAsanaTasksText(rawResult);
  } else {
    tasks = [];
  }

  let matched: AsanaTaskReadbackRecord | undefined;
  if (taskId) {
    matched = tasks.find((t) => t.gid && t.gid === taskId);
  }
  if (!matched && reqName) {
    const targetName = normText(reqName);
    matched = tasks.find((t) => t.name && normText(t.name) === targetName);
  }
  if (!matched && tasks.length === 1 && taskId) {
    // Direct getTask returned a single task with a different gid — let mismatch check catch it!
    matched = tasks[0];
  }

  if (!matched) {
    return {
      tool: 'asana_create_task',
      status: 'unverifiable',
      ...(parsedOut.url ? { url: parsedOut.url } : {}),
      summary: scrubAuditText('Could not locate the Asana task during live read-back.'),
      checkedAt,
    };
  }

  const mismatches: string[] = [];
  if (taskId && matched.gid && taskId !== matched.gid) {
    mismatches.push(scrubAuditText(`Task ID mismatch: expected ${taskId}, found ${matched.gid}`));
  }
  if (reqName && matched.name && normText(reqName) !== normText(matched.name)) {
    mismatches.push(scrubAuditText(`Task name mismatch: requested "${reqName}", found "${matched.name}"`));
  }
  if (reqDueOn && matched.dueOn !== undefined && matched.dueOn !== reqDueOn) {
    mismatches.push(scrubAuditText(`Due date mismatch: requested ${reqDueOn}, found ${matched.dueOn || '(none)'}`));
  }
  if (reqAssignee && matched.assignee !== undefined) {
    const actualAssignee = str(matched.assignee);
    const actualAssigneeGid = str(matched.assigneeGid);
    const reqIsNumericGid = /^\d{4,}$/.test(reqAssignee);
    const reqIsEmail = reqAssignee.includes('@');
    if (reqAssignee.toLowerCase() === 'me') {
      if (!actualAssignee && !actualAssigneeGid) {
        mismatches.push('Assignee mismatch: requested "me", but task is unassigned');
      }
    } else if (reqIsNumericGid || reqIsEmail) {
      if (reqIsNumericGid && actualAssigneeGid) {
        if (actualAssigneeGid !== reqAssignee) {
          mismatches.push(
            scrubAuditText(`Assignee mismatch: requested "${reqAssignee}", found "${actualAssignee || actualAssigneeGid}"`),
          );
        }
      } else if (!actualAssignee && !actualAssigneeGid) {
        mismatches.push(
          scrubAuditText(`Assignee mismatch: requested "${reqAssignee}", but task is unassigned`),
        );
      }
    } else if (
      normText(actualAssignee) !== normText(reqAssignee) &&
      actualAssigneeGid !== reqAssignee &&
      !normText(actualAssignee).includes(normText(reqAssignee))
    ) {
      mismatches.push(
        scrubAuditText(`Assignee mismatch: requested "${reqAssignee}", found "${actualAssignee || '(unassigned)'}"`),
      );
    }
  }
  if (reqProject && (matched.projects !== undefined || matched.projectGids !== undefined)) {
    const actualProjects = (matched.projects ?? []).map((p) => normText(p));
    const actualProjectGids = matched.projectGids ?? [];
    const reqIsNumericGid = /^\d{4,}$/.test(reqProject);
    if (actualProjectGids.length > 0) {
      if (!actualProjectGids.includes(reqProject) && !actualProjects.includes(normText(reqProject))) {
        mismatches.push(
          scrubAuditText(`Project mismatch: requested "${reqProject}", found ${(matched.projects ?? actualProjectGids).join(', ') || '(none)'}`),
        );
      }
    } else if (reqIsNumericGid) {
      // Markdown read-back renders project names rather than numeric gids; confirm task is in at least one project.
      if (actualProjects.length === 0) {
        mismatches.push('Project mismatch: requested a project, but task has no project assigned');
      }
    } else if (!actualProjects.includes(normText(reqProject))) {
      mismatches.push(
        scrubAuditText(`Project mismatch: requested "${reqProject}", found ${(matched.projects ?? []).join(', ') || '(none)'}`),
      );
    }
  }

  const finalUrl = sanitizeSafeExternalUrl(matched.url) ?? parsedOut.url;
  const nameLabel = scrubAuditText(matched.name || reqName || 'Asana task', 80);

  if (mismatches.length > 0) {
    return {
      tool: 'asana_create_task',
      status: 'mismatch',
      ...(finalUrl ? { url: finalUrl } : {}),
      summary: scrubAuditText(`Record mismatch detected on Asana task "${nameLabel}": ${mismatches.join('; ')}.`),
      mismatches,
      checkedAt,
    };
  }

  return {
    tool: 'asana_create_task',
    status: 'verified',
    ...(finalUrl ? { url: finalUrl } : {}),
    summary: scrubAuditText(`Verified Asana task "${nameLabel}" via live read-back.`),
    checkedAt,
  };
}

// ── Public API ───────────────────────────────────────────────────────────────

/**
 * Deterministically read back and compare a single external write against live
 * API state. Always resolves (never throws) within `timeoutMs` (default 4s).
 */
export async function auditExternalWriteRecord(
  input: ExternalWriteAuditInput,
  deps?: ExternalRecordAuditDeps,
): Promise<ExternalRecordAuditResult> {
  const tool = String(input.tool ?? '').trim();
  const now = input.now ?? new Date();
  const checkedAt = now.toISOString();
  const timeoutMs = input.timeoutMs ?? DEFAULT_READBACK_TIMEOUT_MS;
  const args = input.args && typeof input.args === 'object' && !Array.isArray(input.args) ? input.args : {};
  const parsedOut = parseWriteOutput(tool, input.output);

  if (!isAuditableExternalWriteTool(tool)) {
    return {
      tool,
      status: 'unverifiable',
      ...(parsedOut.url ? { url: parsedOut.url } : {}),
      summary: scrubAuditText(`Live read-back is not supported for ${tool || 'this action'}.`),
      checkedAt,
    };
  }

  if (!parsedOut.ok || parsedOut.staged) {
    return {
      tool,
      status: 'unverifiable',
      ...(parsedOut.url ? { url: parsedOut.url } : {}),
      summary: scrubAuditText(
        parsedOut.staged
          ? `Action is awaiting confirmation; no external record exists yet.`
          : `Write did not succeed; skipped live read-back verification.`,
      ),
      checkedAt,
    };
  }

  const userId = str(input.userId);
  if (!userId) {
    return {
      tool,
      status: 'unverifiable',
      ...(parsedOut.url ? { url: parsedOut.url } : {}),
      summary: scrubAuditText(`Could not verify ${parsedOut.label} live (no signed-in user context).`),
      checkedAt,
    };
  }

  const resolved = deps ?? defaultRuntimeDeps();
  const fallback = defaultRuntimeDeps();

  try {
    if (tool === 'calendar_create_event' || tool === 'calendar_update_event') {
      return await auditCalendarWrite(
        tool,
        userId,
        args,
        parsedOut,
        timeoutMs,
        checkedAt,
        now,
        resolved.readCalendarEvents ?? fallback.readCalendarEvents,
      );
    }
    if (tool === 'gmail_create_draft') {
      return await auditGmailDraftWrite(
        userId,
        args,
        parsedOut,
        timeoutMs,
        checkedAt,
        resolved.readGmailDraft ?? fallback.readGmailDraft,
      );
    }
    return await auditAsanaTaskWrite(
      userId,
      args,
      parsedOut,
      timeoutMs,
      checkedAt,
      resolved.readAsanaTask ?? fallback.readAsanaTask,
    );
  } catch {
    return {
      tool,
      status: 'unverifiable',
      ...(parsedOut.url ? { url: parsedOut.url } : {}),
      summary: scrubAuditText(`Could not verify ${parsedOut.label} live (unexpected read-back error).`),
      checkedAt,
    };
  }
}

/**
 * Audit a bounded batch of external writes in parallel and return enriched
 * `VerifiedExternalReceipt` entries ready for message metadata, confirmation
 * responses, and Double Checker grounding.
 */
export async function auditExternalWriteBatch(
  writes: readonly ExternalWriteAuditInput[],
  deps?: ExternalRecordAuditDeps,
  maxItems = 5,
): Promise<VerifiedExternalReceipt[]> {
  const cap = Number.isFinite(maxItems) && maxItems > 0 ? Math.floor(maxItems) : 5;
  const slice = writes.filter((w) => isAuditableExternalWriteTool(w.tool)).slice(0, cap);
  if (slice.length === 0) return [];
  return Promise.all(
    slice.map(async (w) => {
      const receipt = extractExternalReceipt(w.tool, w.output);
      const audit = await auditExternalWriteRecord(w, deps);
      const url = sanitizeSafeExternalUrl(audit.url) ?? sanitizeSafeExternalUrl(receipt?.url);
      return {
        tool: audit.tool,
        status: audit.status,
        label: receipt?.label ?? defaultLabelFor(w.tool),
        ...(url ? { url } : {}),
        summary: audit.summary,
        ...(audit.mismatches?.length ? { mismatches: audit.mismatches } : {}),
        checkedAt: audit.checkedAt,
      };
    }),
  );
}

/**
 * Extract successful (non-staged, non-error) auditable external write calls
 * from a chat/agent run's `parts` stream by pairing `tool_call` + `tool_result`.
 */
export function extractAuditableExternalWritesFromParts(
  parts: readonly unknown[] | undefined | null,
): Array<{ tool: AuditableExternalWriteTool; args: Record<string, unknown>; output: string }> {
  if (!Array.isArray(parts) || parts.length === 0) return [];
  const pendingCalls = new Map<string, Array<Record<string, unknown>>>();
  const out: Array<{ tool: AuditableExternalWriteTool; args: Record<string, unknown>; output: string }> = [];

  for (const raw of parts) {
    if (!raw || typeof raw !== 'object') continue;
    const p = raw as Record<string, unknown>;
    const name = str(p.name);
    if (!isAuditableExternalWriteTool(name)) continue;

    if (p.type === 'tool_call') {
      const callArgs = p.args && typeof p.args === 'object' && !Array.isArray(p.args)
        ? (p.args as Record<string, unknown>)
        : {};
      const list = pendingCalls.get(name) ?? [];
      list.push(callArgs);
      pendingCalls.set(name, list);
    } else if (p.type === 'tool_result') {
      const output = typeof p.result === 'string' ? p.result : JSON.stringify(p.result ?? '');
      const list = pendingCalls.get(name);
      const args = list?.shift() ?? {};
      const parsed = parseWriteOutput(name, output);
      if (parsed.ok && !parsed.staged) {
        out.push({ tool: name, args, output });
      }
    }
  }
  return out;
}

/**
 * Format verified external read-back records into an objective grounding block
 * for Double Checker / reconciliation passes so verification relies on actual
 * live API state rather than prose alone.
 */
export function formatExternalRecordAuditContext(receipts: readonly VerifiedExternalReceipt[]): string {
  if (!Array.isArray(receipts) || receipts.length === 0) return '';
  const lines = receipts.map((r) => {
    const tag =
      r.status === 'verified'
        ? 'VERIFIED LIVE'
        : r.status === 'mismatch'
          ? 'MISMATCH DETECTED'
          : 'UNVERIFIABLE';
    const mismatchDetail = r.mismatches?.length ? ` | Mismatches: ${r.mismatches.join('; ')}` : '';
    const linkPart = r.url ? ` | URL: ${r.url}` : '';
    return `- [${tag}] ${r.label} (${r.tool}): ${r.summary}${mismatchDetail}${linkPart}`;
  });
  return (
    `[EXTERNAL RECORD LIVE READ-BACK AUDIT — objective post-write API state (do NOT override with prose guesses):\n` +
    `${lines.join('\n')}\n` +
    `If any record shows MISMATCH DETECTED, surface the discrepancy clearly and do NOT claim the write succeeded cleanly. If UNVERIFIABLE, note honestly that live confirmation could not be read back.]`
  );
}

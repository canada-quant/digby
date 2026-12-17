/**
 * Routines & Scheduled Jobs API client + pure scheduling helpers (Phase 2C / G12).
 *
 * Backs:
 *   - "Do this again" routine capture modal (`SaveRoutineModal.tsx`)
 *   - Account → Routines schedule manager (`RoutinesSection.tsx`)
 *   - Shareable starter routine install pages (`/try` and `/try/[slug]`)
 *
 * Backend routes (mounted under both `/api/digby` and `/api/crossmodel`, behind
 * app-level `authenticate` + `rejectChild`):
 *   GET    /crossmodel/jobs          → { jobs, schedules }
 *   POST   /crossmodel/jobs/preview  → { valid, error?, cronHuman, timezone, nextRuns, safetySummary }
 *   POST   /crossmodel/jobs          → { job, schedule } (201; auto-creates a chat if chatId is omitted)
 *   PATCH  /crossmodel/jobs/:id      → { job, schedule, warning? }
 *   DELETE /crossmodel/jobs/:id      → { cancelled: true }
 *   POST   /crossmodel/jobs/:id/run  → { job, schedule, started, queued, steered }
 */

import apiClient from '../api-client';

export interface RoutineJob {
  id: string;
  sessionId: string;
  kind: string;
  name: string | null;
  prompt: string;
  intervalSec: number | null;
  cronExpr: string | null;
  timezone: string | null;
  cronHuman: string | null;
  nextRunAt: string;
  enabled: boolean;
  runsCount: number;
  maxRuns: number | null;
  expiresAt: string | null;
  lastFiredAt: string | null;
  lastStatus: string | null;
  cancelledBy: string | null;
  disabledAt: string | null;
  consecFailures: number;
}

export interface RoutinePreviewRequest {
  cronExpr: string;
  timezone: string;
  prompt?: string;
}

export interface RoutinePreviewResult {
  valid: boolean;
  error?: string;
  cronHuman: string | null;
  timezone: string;
  nextRuns: string[];
  safetySummary: string;
}

export interface CreateRoutineInput {
  chatId?: string;
  name?: string | null;
  prompt: string;
  cronExpr: string;
  timezone: string;
  kind?: 'recurring' | 'once';
  maxRuns?: number;
}

export interface UpdateRoutineInput {
  enabled?: boolean;
  name?: string | null;
  prompt?: string;
  cronExpr?: string | null;
  timezone?: string | null;
}

export interface RunRoutineNowResult {
  job: RoutineJob;
  schedule: RoutineJob;
  started: boolean;
  queued: boolean;
  steered: boolean;
}

export type CadencePresetId =
  | 'weekdays_8am'
  | 'daily_8am'
  | 'monday_9am'
  | 'friday_4pm'
  | 'custom';

export interface CadencePreset {
  id: Exclude<CadencePresetId, 'custom'>;
  cronExpr: string;
}

export const CADENCE_PRESETS: readonly CadencePreset[] = [
  { id: 'weekdays_8am', cronExpr: '0 8 * * 1-5' },
  { id: 'daily_8am', cronExpr: '0 8 * * *' },
  { id: 'monday_9am', cronExpr: '0 9 * * 1' },
  { id: 'friday_4pm', cronExpr: '0 16 * * 5' },
] as const;

export const COMMON_TIMEZONES: readonly string[] = [
  'America/Vancouver',
  'America/Edmonton',
  'America/Winnipeg',
  'America/Toronto',
  'America/Halifax',
  'America/St_Johns',
  'America/New_York',
  'America/Chicago',
  'America/Denver',
  'America/Los_Angeles',
  'Europe/London',
  'Europe/Paris',
  'Europe/Berlin',
  'Asia/Tokyo',
  'Asia/Singapore',
  'Australia/Sydney',
  'UTC',
] as const;

export type CustomDaysMode = 'weekdays' | 'daily' | 'monday' | 'friday';

export const MIN_ROUTINE_CADENCE_MINUTES = 15;

export function detectBrowserTimezone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz && typeof tz === 'string') {
      new Intl.DateTimeFormat('en-US', { timeZone: tz });
      return tz;
    }
  } catch {
    // Fall back safely in constrained environments.
  }
  return 'UTC';
}

export function timezoneOptionsFor(currentTz: string): string[] {
  const list = [...COMMON_TIMEZONES];
  const trimmed = currentTz.trim();
  if (trimmed && !list.includes(trimmed)) {
    list.unshift(trimmed);
  }
  return list;
}

export function detectPresetId(cronExpr: string): CadencePresetId {
  const normalized = cronExpr.trim().replace(/\s+/g, ' ');
  const hit = CADENCE_PRESETS.find((p) => p.cronExpr === normalized);
  return hit ? hit.id : 'custom';
}

export function buildCronFromCustomTime(timeHHMM: string, daysMode: CustomDaysMode): string {
  const m = /^(\d{1,2}):(\d{2})$/.exec(timeHHMM.trim());
  const hour = m ? Math.min(23, Math.max(0, Number.parseInt(m[1], 10))) : 8;
  const minute = m ? Math.min(59, Math.max(0, Number.parseInt(m[2], 10))) : 0;
  const dow =
    daysMode === 'weekdays'
      ? '1-5'
      : daysMode === 'monday'
        ? '1'
        : daysMode === 'friday'
          ? '5'
          : '*';
  return `${minute} ${hour} * * ${dow}`;
}

export function extractTimeFromCron(cronExpr: string): { time: string; daysMode: CustomDaysMode } {
  const parts = cronExpr.trim().replace(/\s+/g, ' ').split(' ');
  if (parts.length === 5 && /^\d+$/.test(parts[0]) && /^\d+$/.test(parts[1])) {
    const min = Math.min(59, Math.max(0, Number.parseInt(parts[0], 10)));
    const hr = Math.min(23, Math.max(0, Number.parseInt(parts[1], 10)));
    const dow = parts[4];
    const daysMode: CustomDaysMode =
      dow === '1-5' ? 'weekdays' : dow === '1' ? 'monday' : dow === '5' ? 'friday' : 'daily';
    return {
      time: `${String(hr).padStart(2, '0')}:${String(min).padStart(2, '0')}`,
      daysMode,
    };
  }
  return { time: '08:00', daysMode: 'weekdays' };
}

// ── Local fallback dry-run preview (mirrors backend cron-next.ts) ────────────

const MONTH_ALIASES: Record<string, number> = {
  JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6,
  JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12,
};

const DOW_ALIASES: Record<string, number> = {
  SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6,
};

const WEEKDAY_SHORT: Record<string, number> = {
  Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6,
};

const DOW_NAMES_FULL = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;
const DOW_NAMES_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

interface ParsedLocalCron {
  minutes: number[];
  hours: number[];
  daysOfMonth: number[];
  months: number[];
  daysOfWeek: number[];
  domWildcard: boolean;
  dowWildcard: boolean;
  normalized: string;
}

function parseFieldAtom(
  raw: string,
  min: number,
  max: number,
  aliases?: Record<string, number>,
  isRangeEnd = false,
): number | null {
  const upper = raw.toUpperCase();
  if (aliases && Object.prototype.hasOwnProperty.call(aliases, upper)) {
    if (isRangeEnd && aliases === DOW_ALIASES && upper === 'SUN') return 7;
    return aliases[upper];
  }
  if (!/^\d+$/.test(raw)) return null;
  const n = Number.parseInt(raw, 10);
  if (!Number.isInteger(n) || n < min || n > max) return null;
  return n;
}

function parseLocalField(
  field: string,
  label: string,
  min: number,
  max: number,
  aliases?: Record<string, number>,
  normalize?: (v: number) => number,
): { ok: true; values: number[] } | { ok: false; error: string } {
  if (!field) return { ok: false, error: `Empty ${label} field in cron expression.` };
  const out = new Set<number>();
  for (const part of field.split(',')) {
    if (!part) return { ok: false, error: `Invalid list in ${label} field.` };
    const slash = part.split('/');
    if (slash.length > 2) return { ok: false, error: `Invalid step in ${label} field.` };
    const base = slash[0];
    let step = 1;
    if (slash.length === 2) {
      if (!/^\d+$/.test(slash[1])) return { ok: false, error: `Invalid step in ${label} field.` };
      step = Number.parseInt(slash[1], 10);
      if (step < 1) return { ok: false, error: `Step must be ≥ 1 in ${label} field.` };
    }
    let start: number;
    let end: number;
    if (base === '*') {
      start = min;
      end = normalize ? max - 1 : max;
    } else if (base.includes('-')) {
      const dash = base.split('-');
      if (dash.length !== 2) return { ok: false, error: `Invalid range in ${label} field.` };
      const a = parseFieldAtom(dash[0], min, max, aliases, false);
      const b = parseFieldAtom(dash[1], min, max, aliases, true);
      if (a === null || b === null || a > b) return { ok: false, error: `Invalid range in ${label} field.` };
      start = a;
      end = b;
    } else {
      const v = parseFieldAtom(base, min, max, aliases, false);
      if (v === null) return { ok: false, error: `Invalid value "${base}" in ${label} field.` };
      start = v;
      end = slash.length === 2 ? (normalize ? max - 1 : max) : v;
    }
    for (let v = start; v <= end; v += step) out.add(normalize ? normalize(v) : v);
  }
  if (out.size === 0) return { ok: false, error: `No values matched in ${label} field.` };
  return { ok: true, values: [...out].sort((a, b) => a - b) };
}

function parseLocalCron(cronExpr: string): { ok: true; parsed: ParsedLocalCron } | { ok: false; error: string } {
  const normalized = cronExpr.trim().replace(/\s+/g, ' ');
  if (!normalized) return { ok: false, error: 'Cron expression cannot be empty.' };
  const fields = normalized.split(' ');
  if (fields.length !== 5) {
    return {
      ok: false,
      error: `Cron expression must have 5 fields (minute hour day-of-month month day-of-week); got ${fields.length}.`,
    };
  }
  const [minRaw, hourRaw, domRaw, monthRaw, dowRaw] = fields;
  const minutes = parseLocalField(minRaw, 'minute', 0, 59);
  if (!minutes.ok) return minutes;
  const hours = parseLocalField(hourRaw, 'hour', 0, 23);
  if (!hours.ok) return hours;
  const daysOfMonth = parseLocalField(domRaw, 'day-of-month', 1, 31);
  if (!daysOfMonth.ok) return daysOfMonth;
  const months = parseLocalField(monthRaw, 'month', 1, 12, MONTH_ALIASES);
  if (!months.ok) return months;
  const daysOfWeek = parseLocalField(dowRaw, 'day-of-week', 0, 7, DOW_ALIASES, (v) => (v === 7 ? 0 : v));
  if (!daysOfWeek.ok) return daysOfWeek;
  return {
    ok: true,
    parsed: {
      minutes: minutes.values,
      hours: hours.values,
      daysOfMonth: daysOfMonth.values,
      months: months.values,
      daysOfWeek: daysOfWeek.values,
      domWildcard: domRaw === '*',
      dowWildcard: dowRaw === '*',
      normalized,
    },
  };
}

function dayMatchesLocal(parsed: ParsedLocalCron, month: number, day: number, weekday: number): boolean {
  if (!parsed.months.includes(month)) return false;
  const domMatch = parsed.daysOfMonth.includes(day);
  const dowMatch = parsed.daysOfWeek.includes(weekday);
  if (!parsed.domWildcard && !parsed.dowWildcard) return domMatch || dowMatch;
  return domMatch && dowMatch;
}

function localWallParts(at: Date, tz: string) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
  });
  const parts: Record<string, string> = {};
  for (const p of fmt.formatToParts(at)) parts[p.type] = p.value;
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour) % 24,
    minute: Number(parts.minute),
    weekday: WEEKDAY_SHORT[parts.weekday] ?? 0,
  };
}

function localTzOffsetMin(at: Date, tz: string): number {
  const p = localWallParts(at, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
  const atMin = Math.floor(at.getTime() / 60_000) * 60_000;
  return Math.round((asUtc - atMin) / 60_000);
}

function resolveWallDate(y: number, m: number, d: number, h: number, min: number, tz: string): Date {
  const utcWall = Date.UTC(y, m - 1, d, h, min);
  const roughOff = localTzOffsetMin(new Date(utcWall), tz);
  const approxUtc = utcWall - roughOff * 60_000;
  const exactOff = localTzOffsetMin(new Date(approxUtc), tz);
  return new Date(utcWall - exactOff * 60_000);
}

function formatClock12(hour: number, minute: number): string {
  const period = hour >= 12 ? 'PM' : 'AM';
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  return `${h12}:${String(minute).padStart(2, '0')} ${period}`;
}

export function humanizeLocalCron(cronExpr: string, timezone?: string | null): string {
  const res = parseLocalCron(cronExpr);
  const tzSuffix = timezone && timezone.trim() ? ` (${timezone.trim()})` : '';
  if (!res.ok) return `${cronExpr.trim()}${tzSuffix}`;
  const { minutes, hours, daysOfMonth, daysOfWeek, domWildcard, dowWildcard, normalized } = res.parsed;
  const [minRaw, hourRaw, domRaw, monthRaw, dowRaw] = normalized.split(' ');
  if (/^\*\/(\d+)$/.test(minRaw) && hourRaw === '*' && domRaw === '*' && monthRaw === '*' && dowRaw === '*') {
    return `Every ${Number.parseInt(minRaw.slice(2), 10)} minutes${tzSuffix}`;
  }
  if (minutes.length === 1 && hours.length === 1 && monthRaw === '*') {
    const timeStr = formatClock12(hours[0], minutes[0]);
    if (domWildcard && dowWildcard) return `Every day at ${timeStr}${tzSuffix}`;
    if (domWildcard && !dowWildcard) {
      const key = daysOfWeek.join(',');
      if (key === '1,2,3,4,5') return `Every weekday at ${timeStr}${tzSuffix}`;
      if (key === '0,6') return `Weekends at ${timeStr}${tzSuffix}`;
      if (daysOfWeek.length === 1) return `Every ${DOW_NAMES_FULL[daysOfWeek[0]]} at ${timeStr}${tzSuffix}`;
      return `${daysOfWeek.map((d) => DOW_NAMES_SHORT[d]).join(', ')} at ${timeStr}${tzSuffix}`;
    }
    if (!domWildcard && dowWildcard && daysOfMonth.length === 1) {
      return `Day ${daysOfMonth[0]} of every month at ${timeStr}${tzSuffix}`;
    }
  }
  return `Cron "${normalized}"${tzSuffix}`;
}

function buildLocalSafetySummary(prompt: string): string {
  const mentionsOutbound = /\b(send|email|reply|post|tweet|slack|message|delete|pay|charge|book|invite|cancel|transfer|publish)\b/i.test(prompt);
  return mentionsOutbound
    ? 'Unattended runs stay draft-only and honor your Approvals rules — external actions (such as sending emails or messages) are drafted or held for your confirmation before anything is sent.'
    : 'Unattended runs stay draft-only and honor your Approvals rules — Digby prepares updates and drafts without sending messages or changing external records unless you approve.';
}

/**
 * Pure client-side fallback preview for offline/error resilience (mirrors
 * POST /api/crossmodel/jobs/preview). Enforces the 15-minute minimum cadence
 * and projects the next 3 ISO timestamps in the requested IANA timezone.
 */
export function buildLocalFallbackPreview(
  cronExpr: string,
  timezone = 'UTC',
  prompt = '',
  afterDate: Date = new Date(),
): RoutinePreviewResult {
  const tz = timezone.trim() || 'UTC';
  const safetySummary = buildLocalSafetySummary(prompt);
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
  } catch {
    return {
      valid: false,
      error: `Invalid IANA timezone "${tz}".`,
      cronHuman: null,
      timezone: tz,
      nextRuns: [],
      safetySummary,
    };
  }

  const parsedRes = parseLocalCron(cronExpr);
  if (!parsedRes.ok) {
    return {
      valid: false,
      error: parsedRes.error,
      cronHuman: null,
      timezone: tz,
      nextRuns: [],
      safetySummary,
    };
  }
  const parsed = parsedRes.parsed;

  // Quick 15-minute minimum cadence check matching backend cron-next.ts
  let minGap = Infinity;
  for (let i = 0; i < parsed.minutes.length - 1; i++) {
    minGap = Math.min(minGap, parsed.minutes[i + 1] - parsed.minutes[i]);
  }
  for (let i = 0; i < parsed.hours.length - 1; i++) {
    const gap = (parsed.hours[i + 1] - parsed.hours[i]) * 60 - parsed.minutes[parsed.minutes.length - 1] + parsed.minutes[0];
    minGap = Math.min(minGap, gap);
  }
  if (minGap < MIN_ROUTINE_CADENCE_MINUTES) {
    return {
      valid: false,
      error: `Cron expression "${parsed.normalized}" fires every ${minGap} minute(s) — minimum cadence is ${MIN_ROUTINE_CADENCE_MINUTES} minutes.`,
      cronHuman: null,
      timezone: tz,
      nextRuns: [],
      safetySummary,
    };
  }

  const nextRuns: string[] = [];
  let cursor = afterDate;
  for (let n = 0; n < 3; n++) {
    const start = localWallParts(cursor, tz);
    const startNoon = Date.UTC(start.year, start.month - 1, start.day, 12);
    let found: Date | null = null;
    for (let dayOffset = 0; dayOffset <= 400 && !found; dayOffset++) {
      const dayNoon = new Date(startNoon + dayOffset * 86_400_000);
      const y = dayNoon.getUTCFullYear();
      const m = dayNoon.getUTCMonth() + 1;
      const d = dayNoon.getUTCDate();
      const weekday = dayNoon.getUTCDay();
      if (!dayMatchesLocal(parsed, m, d, weekday)) continue;
      for (const h of parsed.hours) {
        for (const min of parsed.minutes) {
          const candidate = resolveWallDate(y, m, d, h, min, tz);
          if (candidate.getTime() > cursor.getTime()) {
            found = candidate;
            break;
          }
        }
        if (found) break;
      }
    }
    if (!found) break;
    nextRuns.push(found.toISOString());
    cursor = found;
  }

  if (nextRuns.length === 0) {
    return {
      valid: false,
      error: `Cron expression "${parsed.normalized}" did not match any upcoming calendar date.`,
      cronHuman: null,
      timezone: tz,
      nextRuns: [],
      safetySummary,
    };
  }

  return {
    valid: true,
    cronHuman: humanizeLocalCron(parsed.normalized, tz),
    timezone: tz,
    nextRuns,
    safetySummary,
  };
}

export function formatLocalRunTime(iso: string, timezone: string, locale = 'en-CA'): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat(locale, {
      timeZone: timezone || 'UTC',
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZoneName: 'short',
    }).format(date);
  } catch {
    return date.toLocaleString(locale);
  }
}

export function suggestRoutineName(userPrompt?: string | null, assistantReply?: string | null): string {
  const raw = (userPrompt || '').trim() || (assistantReply || '').trim();
  if (!raw) return '';
  const firstLine = raw.split(/\r?\n/)[0].trim();
  const stripped = firstLine
    .replace(/^(?:please\s+|can you\s+(?:please\s+)?|could you\s+(?:please\s+)?|help me\s+)/i, '')
    .replace(/[.?!]+$/, '')
    .trim();
  const candidate = stripped || firstLine;
  const capitalized = candidate.charAt(0).toUpperCase() + candidate.slice(1);
  return capitalized.length <= 60 ? capitalized : `${capitalized.slice(0, 57).trimEnd()}…`;
}

export function buildRoutinePrompt(userPrompt?: string | null, assistantReply?: string | null): string {
  const prompt = (userPrompt || '').trim();
  const reply = (assistantReply || '').trim();
  if (!prompt && !reply) return '';
  if (!prompt) return reply.slice(0, 1500);
  // Extract markdown headings from the assistant's reply (if any) as a crisp output-format cue.
  const headings = reply
    .split(/\r?\n/)
    .map((line) => /^#{1,3}\s+(.+)$/.exec(line.trim())?.[1]?.trim())
    .filter((h): h is string => !!h && h.length <= 60)
    .slice(0, 5);
  if (headings.length >= 2) {
    return `${prompt}\n\nKeep the same structure (${headings.join(' · ')}) and keep external actions draft-only.`;
  }
  return prompt;
}

export function buildShareableRoutineUrl(
  origin: string,
  opts: { slug?: string | null; name?: string; cronExpr?: string; prompt?: string },
): string {
  const base = origin.replace(/\/+$/, '');
  if (opts.slug && /^[a-z0-9-]+$/i.test(opts.slug)) {
    return `${base}/try/${encodeURIComponent(opts.slug)}`;
  }
  const params = new URLSearchParams();
  if (opts.name?.trim()) params.set('name', opts.name.trim().slice(0, 120));
  if (opts.cronExpr?.trim()) params.set('cron', opts.cronExpr.trim().slice(0, 120));
  if (opts.prompt?.trim()) params.set('prompt', opts.prompt.trim().slice(0, 1200));
  const qs = params.toString();
  return qs ? `${base}/try?${qs}` : `${base}/try`;
}

export function routineApiErrorMessage(err: unknown, fallback: string): string {
  const data = (err as { response?: { data?: { error?: unknown; message?: unknown; details?: Array<{ message?: unknown }> } } })?.response?.data;
  if (data?.error === 'Validation error') {
    const detail = data.details?.find((d) => typeof d?.message === 'string')?.message;
    if (typeof detail === 'string' && detail) return detail;
  }
  if (typeof data?.error === 'string' && data.error) return data.error;
  if (typeof data?.message === 'string' && data.message) return data.message;
  return fallback;
}

export const routinesApi = {
  list: async (): Promise<RoutineJob[]> => {
    const res = await apiClient.get('/crossmodel/jobs');
    return (res.data?.data?.jobs ?? res.data?.data?.schedules ?? []) as RoutineJob[];
  },

  preview: async (input: RoutinePreviewRequest): Promise<RoutinePreviewResult> => {
    const res = await apiClient.post('/crossmodel/jobs/preview', input);
    return res.data.data as RoutinePreviewResult;
  },

  create: async (input: CreateRoutineInput): Promise<RoutineJob> => {
    const res = await apiClient.post('/crossmodel/jobs', input);
    return (res.data?.data?.job ?? res.data?.data?.schedule) as RoutineJob;
  },

  update: async (id: string, patch: UpdateRoutineInput): Promise<RoutineJob> => {
    const res = await apiClient.patch(`/crossmodel/jobs/${encodeURIComponent(id)}`, patch);
    return (res.data?.data?.job ?? res.data?.data?.schedule) as RoutineJob;
  },

  remove: async (id: string): Promise<void> => {
    await apiClient.delete(`/crossmodel/jobs/${encodeURIComponent(id)}`);
  },

  runNow: async (id: string): Promise<RunRoutineNowResult> => {
    const res = await apiClient.post(`/crossmodel/jobs/${encodeURIComponent(id)}/run`);
    return res.data.data as RunRoutineNowResult;
  },
};

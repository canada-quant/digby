/**
 * JS fatal-error report shaping — the device half of the iOS launch-crash
 * capture (2026-12-25).
 *
 * WHY (incident 22D8E15D, Digby iOS 1.0.4 (13), 2026-12-24 19:14:32 -0700):
 * the app aborted ~2 s after launch. The .ips showed expo-updates'
 * ErrorRecovery.crash() re-raising an EARLIER RCTFatal — the ORIGINAL JS
 * exception's text is nowhere in the .ips (`asi` is only "abort() called";
 * ErrorRecovery builds the exception NAME in crash() and never records it).
 * expo-updates' pipeline leaves the JS runtime alive for ~1–5 s between the
 * fatal and the abort (the remote-update check), which is enough time for a
 * SYNCHRONOUS persist.
 *
 * So: the ErrorUtils global handler (lib/fatal-error-reporter.ts) persists a
 * small record synchronously (App Group UserDefaults / SharedPreferences via
 * lib/widget-storage.ts — an async write would race the abort), fires a
 * best-effort POST immediately, and the NEXT launch flushes whatever is still
 * pending to the existing client-error ingest
 * (POST /api/digby/client-error → app_error_logs source 'client-error' → the
 * hourly log-signal-sweep auto-files). One ingestion path, no second filer.
 *
 * Pure leaf: no imports, no I/O, never throws (a crash reporter must not
 * become a second crash). The SERVER re-sanitizes everything
 * (backend/src/modules/digby/client-errors/client-error-sanitize.ts is the
 * authority: user text masked, credential shapes cut, every field capped);
 * this side bounds lengths too so a runaway stack never bloats the store.
 */

/** Sync storage key (lib/widget-storage.ts readSharedString/writeSharedString). */
export const FATAL_ERROR_STORAGE_KEY = 'digby.jsFatalErrors.v1';

/** The `source` the backend accepts for a device JS fatal report (added 2026-12-25). */
export const FATAL_ERROR_SOURCE = 'mobile-fatal';
/** The existing source for a render error caught by expo-router's ErrorBoundary. */
export const BOUNDARY_ERROR_SOURCE = 'error-boundary';

/** Mirrors the server caps (CLIENT_ERROR_MAX_MESSAGE / _STACK / _USER_AGENT / _BUILD_SHA). */
export const FATAL_ERROR_MAX_MESSAGE = 500;
export const FATAL_ERROR_MAX_STACK = 4_000;
export const FATAL_ERROR_MAX_USER_AGENT = 300;
export const FATAL_ERROR_MAX_BUILD_SHA = 64;
/** At most this many distinct pending reports are kept on-device. */
export const FATAL_ERROR_MAX_PENDING = 5;

/** Build identity read at fatal time (all fields optional — best-effort). */
export interface FatalErrorContext {
  appVersion?: string;
  buildNumber?: string;
  runtimeVersion?: string;
  updateId?: string | null;
  embedded?: boolean;
  /** e.g. "ios 26.7.3" */
  platform?: string;
}

/** One persisted/pending fatal-error record (the POST body is clientErrorPayload). */
export interface FatalErrorRecord {
  /** "TypeError: Cannot read properties of undefined (reading 'x')" */
  message: string;
  stack?: string;
  source: string;
  occurredAt: string;
  userAgent?: string;
  buildSha?: string;
}

function asString(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

function cap(s: string | undefined, max: number): string | undefined {
  if (!s) return undefined;
  return s.length > max ? s.slice(0, max) : s;
}

/** Pull name/message/stack out of anything a JS runtime can throw. Total. */
export function describeThrown(error: unknown): { name?: string; message: string; stack?: string } {
  try {
    if (typeof error === 'string') return { message: error.trim() || 'Unknown JS error' };
    if (error && typeof error === 'object') {
      const e = error as { name?: unknown; message?: unknown; stack?: unknown };
      const name = asString(e.name);
      const msg = asString(e.message);
      const stack = typeof e.stack === 'string' && e.stack.trim() ? e.stack : undefined;
      if (msg || name) return { name, message: msg ?? name ?? 'Unknown JS error', stack };
      try {
        const json = JSON.stringify(error);
        if (json && json !== '{}') return { message: json };
      } catch {
        /* circular / hostile object — fall through to String() */
      }
    }
    if (error === undefined || error === null) return { message: 'Unknown JS error' };
    return { message: String(error) };
  } catch {
    return { message: 'Unknown JS error' };
  }
}

/** "Name: message" — the JS convention (`String(new TypeError('x'))`). */
export function formatFatalMessage(name: string | undefined, message: string): string {
  const m = (message ?? '').trim() || 'Unknown JS error';
  const n = (name ?? '').trim();
  if (!n || m.startsWith(`${n}:`)) return m;
  return `${n}: ${m}`;
}

/** `Digby/1.0.4 (13) ios 26.7.3 rv=1.0.4 embedded` — the build identity a log row needs. */
export function buildUserAgent(ctx: FatalErrorContext): string | undefined {
  const parts: string[] = [];
  const app = ctx.appVersion
    ? `Digby/${ctx.appVersion}${ctx.buildNumber ? ` (${ctx.buildNumber})` : ''}`
    : 'Digby';
  parts.push(app);
  if (ctx.platform) parts.push(ctx.platform);
  if (ctx.runtimeVersion) parts.push(`rv=${ctx.runtimeVersion}`);
  if (ctx.embedded) parts.push('embedded');
  else if (ctx.updateId) parts.push(`upd=${String(ctx.updateId).slice(0, 8)}`);
  return cap(parts.join(' '), FATAL_ERROR_MAX_USER_AGENT);
}

/** `1.0.4-13` — the server keeps only `[A-Za-z0-9._-]{1,64}`. */
export function buildBuildSha(ctx: FatalErrorContext): string | undefined {
  if (!ctx.appVersion) return undefined;
  const raw = `${ctx.appVersion}${ctx.buildNumber ? `-${ctx.buildNumber}` : ''}`;
  const clean = raw.replace(/[^A-Za-z0-9._-]/g, '');
  return clean ? clean.slice(0, FATAL_ERROR_MAX_BUILD_SHA) : undefined;
}

/** Turn a thrown value into the bounded record that is persisted + posted. Total. */
export function createFatalErrorRecord(
  error: unknown,
  ctx: FatalErrorContext = {},
  opts: { source?: string; occurredAt?: string } = {},
): FatalErrorRecord {
  const { name, message, stack } = describeThrown(error);
  const record: FatalErrorRecord = {
    message: cap(formatFatalMessage(name, message), FATAL_ERROR_MAX_MESSAGE) ?? 'Unknown JS error',
    source: opts.source ?? FATAL_ERROR_SOURCE,
    occurredAt: opts.occurredAt ?? new Date().toISOString(),
  };
  const s = cap(stack, FATAL_ERROR_MAX_STACK);
  if (s) record.stack = s;
  const ua = buildUserAgent(ctx);
  if (ua) record.userAgent = ua;
  const sha = buildBuildSha(ctx);
  if (sha) record.buildSha = sha;
  return record;
}

/** The POST body for POST /api/digby/client-error (unknown keys are stripped server-side). */
export function clientErrorPayload(record: FatalErrorRecord): Record<string, string> {
  const body: Record<string, string> = { message: record.message, source: record.source };
  if (record.stack) body.stack = record.stack;
  if (record.userAgent) body.userAgent = record.userAgent;
  if (record.buildSha) body.buildSha = record.buildSha;
  return body;
}

function sameRecord(a: FatalErrorRecord, b: FatalErrorRecord): boolean {
  return (
    a.message === b.message &&
    (a.stack ?? '') === (b.stack ?? '') &&
    a.occurredAt === b.occurredAt
  );
}

/** Parse the persisted list tolerantly (garbage ⇒ []). Caps count + field lengths. */
export function pendingFromStorage(raw: string | null | undefined): FatalErrorRecord[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: FatalErrorRecord[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const it = item as Record<string, unknown>;
      const message = asString(it.message);
      if (!message) continue;
      const record: FatalErrorRecord = {
        message: cap(message, FATAL_ERROR_MAX_MESSAGE) ?? message,
        source: asString(it.source) ?? FATAL_ERROR_SOURCE,
        occurredAt: asString(it.occurredAt) ?? new Date().toISOString(),
      };
      const stack = cap(asString(it.stack), FATAL_ERROR_MAX_STACK);
      if (stack) record.stack = stack;
      const ua = cap(asString(it.userAgent), FATAL_ERROR_MAX_USER_AGENT);
      if (ua) record.userAgent = ua;
      const bs = cap(asString(it.buildSha), FATAL_ERROR_MAX_BUILD_SHA);
      if (bs) record.buildSha = bs;
      out.push(record);
    }
    return out.slice(-FATAL_ERROR_MAX_PENDING);
  } catch {
    return [];
  }
}

/**
 * Append one record to the persisted list. A relaunch loop throws the SAME
 * error every launch — it replaces its previous entry instead of stacking
 * copies — and the list keeps at most FATAL_ERROR_MAX_PENDING newest.
 */
export function appendPendingRecord(
  raw: string | null | undefined,
  record: FatalErrorRecord,
): string {
  const list = pendingFromStorage(raw).filter(
    (r) => !(r.message === record.message && (r.stack ?? '') === (record.stack ?? '')),
  );
  list.push(record);
  return JSON.stringify(list.slice(-FATAL_ERROR_MAX_PENDING));
}

/** Drop ONE delivered record (by identity) and keep the rest. */
export function removePendingRecord(
  raw: string | null | undefined,
  sent: FatalErrorRecord,
): string {
  return JSON.stringify(pendingFromStorage(raw).filter((r) => !sameRecord(r, sent)));
}

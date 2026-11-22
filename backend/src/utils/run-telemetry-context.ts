/**
 * Ambient TELEMETRY run id for chat-agent turns (audit 2026-10-06 T6-4,
 * crosscutting X7). A chat / supervisor turn has no agent_runs row, so every
 * row its agent loop wrote carried runId NULL (context_compaction: 222 rows in
 * 12 h on the Fleet Supervisor, one bucket) and every coding-tool failure log
 * runId "undefined" — per-wake cost / compaction attribution was impossible.
 *
 * runChatAgentTurn mints ONE id per turn (the turn's run_spend ledger uses the
 * same id) and runs the turn inside this AsyncLocalStorage context; the two
 * telemetry sinks fill a MISSING runId from it — loop_metrics rows
 * (loop-metrics.service toRow) and logger records (utils/logger
 * stampTelemetryRun) — only when the row's sessionId is the turn's own
 * session, so work the turn starts for ANOTHER chat (a send_chat_message that
 * wakes a lane in-process) is never attributed to it. An explicit runId always
 * wins; durable semantics (receipts, ToolContext.runId, checkpoints) are
 * untouched. Kill switch CHAT_RUN_TELEMETRY_ID_DISABLED=1 (read per call).
 *
 * LEAF — imports only node:async_hooks (the logger imports it).
 */
import { AsyncLocalStorage } from 'async_hooks';

export interface TelemetryRun {
  /** The turn's minted id (== its run_spend runId). */
  runId: string;
  /** The session the turn runs as (chat id, or the anon-/chatless- sentinel once bound); null until bound. */
  sessionId: string | null;
}

const store = new AsyncLocalStorage<TelemetryRun>();

export function chatRunTelemetryIdDisabled(): boolean {
  const v = String(process.env.CHAT_RUN_TELEMETRY_ID_DISABLED ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'on';
}

/** Run `fn` with `run` as the ambient telemetry run (nested calls shadow the outer one). */
export function runWithTelemetryRun<T>(run: TelemetryRun, fn: () => T): T {
  return store.run(run, fn);
}

/** Bind the session id once the turn knows it (a chatless / guest turn mints its sentinel inside the turn). First bind wins. */
export function bindTelemetryRunSession(sessionId: string | null | undefined): void {
  const s = store.getStore();
  if (s && !s.sessionId && typeof sessionId === 'string' && sessionId) s.sessionId = sessionId;
}

/** The ambient run id (any session) — for the turn's own bookkeeping (its run_spend ledger). */
export function currentTelemetryRunId(): string | undefined {
  if (chatRunTelemetryIdDisabled()) return undefined;
  return store.getStore()?.runId || undefined;
}

/**
 * The ambient run id for a row of `sessionId` — undefined when disabled, outside
 * a turn, or when the row belongs to another session (or names none).
 */
export function ambientTelemetryRunId(sessionId: unknown): string | undefined {
  if (chatRunTelemetryIdDisabled()) return undefined;
  const s = store.getStore();
  if (!s || !s.runId || !s.sessionId) return undefined;
  return typeof sessionId === 'string' && sessionId === s.sessionId ? s.runId : undefined;
}

/**
 * Ticket e225aad8 — the runId a run_tool_receipt persists under. A CHAT /
 * supervisor turn has no agent_runs row, so the agent loop's `input.runId`
 * is undefined there and every turn's receipts used to land runId NULL —
 * fusing all turns into ONE runId-less bucket in get_run_receipts (runs:[]
 * on supervisor chats; the chatTurns lane collapsed to a single '_' group).
 * The turn already mints an ambient telemetry id (chat-<uuid>, T6-4 — its
 * run_spend row keys on it); a receipt minted inside the turn takes that id
 * so each turn's rows group under their own id and a runId query for the
 * turn id resolves.
 *
 * A durable coding run's runId ALWAYS wins, and the ambient id is only taken
 * for the turn's OWN session — never another chat's. This promotes the
 * ambient id from observe-only telemetry to a RECEIPT column (receipts are
 * durable evidence, not telemetry); CHAT_RUN_TELEMETRY_ID_DISABLED=1 still
 * reverts receipts to the pre-fix null shape alongside the other sinks.
 */
export function resolveReceiptRunId(durableRunId: string | null | undefined, sessionId: string): string | null {
  if (durableRunId) return durableRunId;
  return ambientTelemetryRunId(sessionId) ?? null;
}

// ── Trace scope (roadmap SEC-6, 2026-11-20) ──────────────────────────────────
// OpenTelemetry / Langfuse correlation rides this leaf too: the ACTIVE trace +
// span ids for an HTTP request, a chat turn or a coding run, and the privacy
// facts every exporter must honour (utils/telemetry). A separate store from the
// run store above — an HTTP request is a trace scope but not a run, and nothing
// here changes what runId the existing sinks read. Nothing creates a scope
// while the exporters are off (no OTEL_EXPORTER_OTLP_ENDPOINT / LANGFUSE_HOST),
// so every reader below answers "no scope" and behaviour is unchanged.

/** What an exporter may export for the work running in a scope. */
export interface TracePrivacy {
  /** A ghost chat: nothing leaves beyond anonymous aggregate metrics. */
  ghost: boolean;
  /** A Digby Kids account: prompt / completion content never leaves. */
  kid: boolean;
  /** AGT-8: the work read synced work files — prompt / completion content never leaves from here on. Optional (absent = false). */
  workContent?: boolean;
  /** The acting user (hashed before export unless OTEL_EXPORT_USER_IDS=true). */
  userId: string | null;
}

export interface TraceScope {
  /** 32 lowercase hex chars (W3C / OTLP trace id). */
  traceId: string;
  /** 16 lowercase hex chars — the span this scope's work is a child of. */
  spanId: string;
  /** Head sampling decision, inherited by every child scope. */
  sampled: boolean;
  parent?: TraceScope;
  /** Sticky: set by bindTracePrivacy, which also marks every ancestor. */
  ghost?: boolean;
  kid?: boolean;
  /** AGT-8: sticky like `kid` — set when a tool returned synced work-file content. */
  workContent?: boolean;
  userId?: string | null;
  /** Lazily resolved facts — the HTTP scope reads req.user once auth has run. A throw is ignored. */
  resolve?: () => Partial<TracePrivacy> | undefined;
  /** True for a RUN scope (chat turn / coding run): its trace has its own Langfuse trace row. */
  run?: boolean;
}

const traceStore = new AsyncLocalStorage<TraceScope>();

/** Run `fn` inside `scope` (nested scopes shadow the outer one). */
export function runWithTraceScope<T>(scope: TraceScope, fn: () => T): T {
  return traceStore.run(scope, fn);
}

/** The active trace scope, or undefined outside one (always undefined while the exporters are off). */
export function currentTraceScope(): TraceScope | undefined {
  return traceStore.getStore();
}

/**
 * Record a privacy fact on the active scope. `ghost` and `kid` are sticky and
 * propagate to every ANCESTOR scope too (a ghost turn started inside an HTTP
 * request makes that request's span ghost as well — over-suppression is the
 * safe direction). `userId` fills the innermost scope only when it has none.
 * No-op outside a scope. Never throws.
 */
export function bindTracePrivacy(p: { ghost?: boolean; kid?: boolean; workContent?: boolean; userId?: string | null }): void {
  try {
    const s = traceStore.getStore();
    if (!s) return;
    if (typeof p.userId === 'string' && p.userId && !s.userId) s.userId = p.userId;
    for (let cur: TraceScope | undefined = s; cur; cur = cur.parent) {
      if (p.ghost === true) cur.ghost = true;
      if (p.kid === true) cur.kid = true;
      if (p.workContent === true) cur.workContent = true;
    }
  } catch { /* privacy binding never breaks the work it describes */ }
}

/**
 * Log correlation: the logger stamps the active SAMPLED scope's ids on each
 * record under this Symbol key (utils/logger stampTraceContext). Symbol keys
 * are invisible to the console printf and the app_error_logs context builder
 * (both walk string keys), so only the OTLP log transport ever reads them.
 */
export const TRACE_LOG_STAMP = Symbol.for('digby.telemetry.trace');

/**
 * What a log record logged NOW should carry for export: the active scope's ids
 * (only when sampled) and `withhold` when the work is a ghost chat or a kid
 * account's (that record must not be exported). Undefined outside a scope —
 * always, while telemetry export is off. Decided at log time, so a transport
 * that runs later still honours the scope the line was logged in.
 */
export function traceStampForLog(): { traceId?: string; spanId?: string; withhold: boolean } | undefined {
  const s = traceStore.getStore();
  if (!s) return undefined;
  const p = resolveTracePrivacy(s);
  return { ...(s.sampled ? { traceId: s.traceId, spanId: s.spanId } : {}), withhold: p.ghost || p.kid };
}

/** The merged privacy facts of `scope` and its ancestors (a fact set anywhere up the chain applies). Never throws. */
export function resolveTracePrivacy(scope: TraceScope | undefined = traceStore.getStore()): TracePrivacy {
  const out: TracePrivacy = { ghost: false, kid: false, userId: null };
  for (let cur: TraceScope | undefined = scope; cur; cur = cur.parent) {
    let lazy: Partial<TracePrivacy> | undefined;
    try { lazy = cur.resolve?.(); } catch { lazy = undefined; }
    if (cur.ghost === true || lazy?.ghost === true) out.ghost = true;
    if (cur.kid === true || lazy?.kid === true) out.kid = true;
    if (cur.workContent === true || lazy?.workContent === true) out.workContent = true;
    if (!out.userId) {
      const id = cur.userId || lazy?.userId;
      if (typeof id === 'string' && id) out.userId = id;
    }
  }
  return out;
}

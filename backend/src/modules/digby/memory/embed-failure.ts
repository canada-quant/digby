/**
 * Unified-memory embed failures — the cause, named, and a per-row retry.
 *
 * Telemetry-noise audit (PE-13): `unified-memory: embed failed, keyword-only
 * store: Request failed with status code 400` — 27 rows / 7 d with the cause
 * hidden (axios puts the provider body on `err.response.data`, the catch
 * logged only `err.message`), and a batch of up to 10 inputs de-embedded ALL
 * ten rows when ONE input was rejected. This leaf (import-free — pure
 * functions plus an injected embed call) names the cause so it can be logged
 * ONCE per cause per process and counted, and re-embeds row by row on a
 * rejected batch so the good rows keep their vectors.
 *
 * Knob: `UNIFIED_MEMORY_EMBED_ROW_RETRY_MAX` (rows re-tried per store,
 * default 20; 0 = no per-row retry — a failed batch stays keyword-only).
 */

export type EmbedFailureKind = 'http_4xx' | 'http_5xx' | 'timeout' | 'aborted' | 'network' | 'latched' | 'unknown';

/**
 * WHICH EMBED FLOW attempted the call — the `bucket` dimension (goal 4e432dff,
 * Fleet directive 501f9e2b residual limb 2).
 *
 * WHY THIS EXISTS. An embed failure row used to name HOW it failed (`kind`,
 * `status`, `code`) but never WHO was embedding, so 88 failed attempts in the
 * 2026-11-02 window could not be attributed to a flow: a store going
 * keyword-only, a query leg degrading recall, the repair cron failing to
 * converge and an ingestion job dropping vectors all write the same
 * `rag_embed_call` / `unified_memory_embed_failed` shape. The gateway's own
 * logs proved the provider side was clean (4 713/4 713 × 200) — which precisely
 * means the answer lived on OUR side, in a dimension we did not write.
 *
 * The value set is deliberately CLOSED and small: it is a grouping key an
 * operator reads on the failing rows, not a free-form label, and a closed set is
 * what lets a probe count "rows that carry no bucket" as a hard number.
 * `unknown` exists only so a call site that arrives without one is VISIBLE
 * (it is what the KPI counts) rather than silently correct.
 */
export type EmbedBucket = 'store' | 'query' | 'backfill' | 'ingest' | 'user_facts' | 'unknown';

/** Every bucket, for validators and the probe's zero-row denominators. */
export const EMBED_BUCKETS: readonly EmbedBucket[] = ['store', 'query', 'backfill', 'ingest', 'user_facts', 'unknown'];

/** True when a value really names a flow (i.e. is NOT the `unknown` sentinel
 *  and is one of the closed set). */
export function isKnownEmbedBucket(v: unknown): v is EmbedBucket {
  return typeof v === 'string' && v !== 'unknown' && (EMBED_BUCKETS as readonly string[]).includes(v);
}

/**
 * Which SIDE ended the attempt — readable from the error object alone, so every
 * emitter can type it without the caller's per-attempt bookkeeping.
 *
 * This is the sibling of `rag.service.ts`'s `RagAbortReason` (ticket b5f4d5e2)
 * for the paths that never reach the rag transport recorder. The distinction
 * that matters is unchanged: `caller_timeout` means WE aborted and no response
 * (hence no leg header) ever existed — that row is fully attributed by
 * bucket + abort, and counting it as "unattributed because there is no leg"
 * would make the zero-unattributed bar unreachable by construction.
 */
export type EmbedAbort = 'caller_timeout' | 'provider_error' | 'parse_failure' | 'network' | 'latched' | 'unknown';

/**
 * WHICH TRANSPORT carried the attempt — the positive "is there a gateway in
 * front of me?" fact (goal 4e432dff, supervisor ruling 2026-11-04 on the
 * residual `store|provider_error|NO-LEG` class).
 *
 * WHY A LANE, AND NOT JUST "no leg". The residual 6 rows proved the point: a
 * `provider_error` on a lane with no LiteLLM hop can never carry an
 * `x-litellm-*` header, so demanding a leg there makes bar 0 unreachable by
 * construction — the same argument `caller_timeout`/`network` already get. But
 * "the leg is absent" is an ABSENCE, and an absence cannot distinguish
 *   (a) a direct-to-provider lane with no gateway in front  → no leg CAN exist
 *   (b) a GATEWAYED lane whose gateway failed to emit headers → a leg SHOULD
 *       have existed and its absence is the real defect
 * Case (b) is exactly what this KPI exists to catch, so attributing on a
 * missing leg would silently exonerate it. The lane is the positive fact that
 * separates the two: it is written by the code that chose the URL, not inferred
 * at read time from what failed to arrive.
 *
 * The set is CLOSED, and only a lane whose URL is a hard-coded constant in this
 * repo can claim `gatewayless` — see `EMBED_GATEWAYLESS_LANES`. An operator
 * endpoint (`custom`/`pinned`) may or may not sit behind a gateway, and we
 * cannot tell, so it stays fail-closed (a leg is still required).
 */
export type EmbedLane = 'dashscope' | 'custom' | 'pinned' | 'unknown';

/**
 * The lanes that provably have NO gateway in front — the URL is the literal
 * `DASHSCOPE_EMBEDDING_URL` constant in rag.service.ts, not operator config, so
 * no LiteLLM hop can exist and no `x-litellm-*` header can ever arrive.
 *
 * Adding a lane here is a CLAIM about the transport, not a convenience: do it
 * only when the destination is a hard-coded constant in this repo. A registered
 * endpoint (`custom`/`pinned`) is configured through the Endpoints registry and
 * may be a LiteLLM base URL, so it must never appear here.
 */
export const EMBED_GATEWAYLESS_LANES: readonly EmbedLane[] = ['dashscope'];

/** True when this lane provably routes direct, with no gateway that could have
 *  emitted an attribution header. */
export function isGatewaylessEmbedLane(v: unknown): boolean {
  return typeof v === 'string' && (EMBED_GATEWAYLESS_LANES as readonly string[]).includes(v);
}

/**
 * The VALUE of the emitted `gwless` meta key — a transport's own assertion that
 * no gateway sat in front of the call.
 *
 * WHY A DEDICATED KEY, and not the existing `lane` meta key. `lane` on a
 * `rag_embed_call` row is a TRANSPORT-SELECTION LABEL chosen by the caller
 * ('dashscope' | 'custom' | 'pinned'), and 'pinned' covers BOTH the hard-coded
 * DashScope URL and an operator-registered endpoint — one of which is
 * gatewayless and one of which may be Gatewayed. Reading `lane` for this
 * question would therefore be wrong in one direction and unanswerable in the
 * other. `gwless:'direct'` is instead written by the code that owns the URL, so
 * it is a fact about the wire, not a label about the branch.
 *
 * Present ONLY when the assertion holds. Absent means "a gateway may exist", so
 * the row keeps needing its leg — fail-closed by default.
 */
export const EMBED_GWLESS_DIRECT = 'direct';

/** The meta spread that asserts a gatewayless transport — `{}` when the lane
 *  cannot prove it. Kept as a helper so both emit surfaces spell the key once. */
export function embedGatewaylessMeta(lane: unknown): Record<string, unknown> {
  return isGatewaylessEmbedLane(lane) ? { gwless: EMBED_GWLESS_DIRECT } : {};
}

/** Stamp the transport lane on an error as it leaves the embed path.
 *
 *  The lane is known only WHERE THE URL IS CHOSEN (rag.service.ts), which is
 *  deeper than `describeEmbedFailure` sits — the store path re-throws through
 *  `embedRowsWithRetry`, so by the time a cause is built the choice is already
 *  out of scope. Stamping it on the error keeps the fact attached to the
 *  failure it describes instead of re-deriving it later from a config read that
 *  may have changed in between. Never throws; non-objects pass through. */
export function markEmbedLane<T>(err: T, lane: EmbedLane): T {
  if (err && typeof err === 'object') {
    try { (err as any).embedLane = lane; } catch { /* frozen error — the cause reports `unknown` */ }
  }
  return err;
}

export interface EmbedFailureCause {
  kind: EmbedFailureKind;
  /** HTTP status when the provider answered. */
  status: number | null;
  /** The provider's own error code (DashScope `code`, OpenAI-compatible `error.code` / `error.type`). */
  code: string | null;
  /** The provider's message, bounded — never the input text. */
  providerMessage: string | null;
  /** The transport message (axios / node), bounded. */
  message: string;
  /** Seconds the provider asked us to wait (HTTP `Retry-After`, seconds or
   *  HTTP-date; DashScope 429s carry it). Null when absent/unparseable. */
  retryAfterSec: number | null;
  /**
   * The deployment/upstream that answered, read from the gateway's own
   * `x-litellm-*` response headers at WRITE time (the `leg` dimension).
   *
   * Null is a real, explained answer, not a gap: a caller-side abort has no
   * response at all, so no header exists at any layer. That case is named by
   * `abort` instead — see `embedAttributionComplete`.
   */
  leg: string | null;
  /** Who ended the attempt (see `EmbedAbort`). */
  abort: EmbedAbort;
  /**
   * The transport that carried it (see `EmbedLane`) — the POSITIVE half of the
   * attribution argument. `leg: null` says a header did not arrive; the lane
   * says whether one could have. `unknown` when nothing stamped it, which is
   * deliberately NOT gatewayless: an unstamped error must never be exonerated.
   */
  lane: EmbedLane;
}

/** Coerce anything to a known lane; anything unrecognized is `unknown`, never
 *  silently treated as gatewayless. */
export function normalizeEmbedLane(v: unknown): EmbedLane {
  return v === 'dashscope' || v === 'custom' || v === 'pinned' ? v : 'unknown';
}

/** The gateway header names that identify a leg — the wire contract, spelled once. */
const LEG_HEADER_API_BASE = 'x-litellm-model-api-base';
const LEG_HEADER_MODEL_ID = 'x-litellm-model-id';
const LEG_HEADER_MODEL_NAME = 'x-litellm-model-name';

/**
 * Case-insensitive header read that works for an axios response, a `Headers`
 * object and a plain object (tests, and gateways that do not send the header).
 * A genuine key scan rather than a `toUpperCase()` probe: axios lowercases, but
 * an error object or a hand-built response need not, and a silently-missed leg
 * on exactly the failing rows is the bug this exists to prevent.
 */
export function readAttributionHeader(headers: any, name: string): string | undefined {
  if (!headers) return undefined;
  let raw: unknown;
  if (typeof headers.get === 'function') {
    raw = headers.get(name); // Headers / axios AxiosHeaders
  } else if (typeof headers === 'object') {
    raw = headers[name];
    if (raw === undefined) {
      const lower = name.toLowerCase();
      const hit = Object.keys(headers).find((k) => k.toLowerCase() === lower);
      if (hit) raw = headers[hit];
    }
  }
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

/**
 * The leg a response says served it — THE definition, shared by the rag
 * transport rows and the memory failure rows so the two surfaces cannot name
 * the same deployment two different ways.
 *
 * Host-only for the api_base on purpose: the path and query say nothing about
 * WHICH deployment, and a full URL would spend a third of the 240-char visible
 * meta budget on a constant.
 *
 * The model-id fallback keeps 48 chars (adversarial review 2026-11-02, B5):
 * `model_id` is an operator-chosen string, not a uuid, so
 * `Qwen3-Embedding-8B-agx` and `...-spark` share their first 12 chars and a
 * 12-char prefix would report two deployments as ONE leg — on precisely the
 * provider_error path, where this header is the only one a failed attempt gets.
 *
 * Returns null when the response names nothing (a caller abort, or a
 * direct-to-provider lane with no gateway in front).
 */
export function legFromAttributionHeaders(headers: any): string | null {
  const apiBase = readAttributionHeader(headers, LEG_HEADER_API_BASE);
  const modelId = readAttributionHeader(headers, LEG_HEADER_MODEL_ID);
  const modelName = readAttributionHeader(headers, LEG_HEADER_MODEL_NAME);
  if (apiBase) {
    try {
      return new URL(apiBase).host.slice(0, 64);
    } catch {
      return apiBase.slice(0, 64); // not a URL — report it rather than drop it
    }
  }
  if (modelId) return `id:${modelId.slice(0, 48)}`;
  if (modelName) return `n:${modelName.slice(0, 40)}`;
  return null;
}

/**
 * Attribute a failure row: does it name BOTH the flow that attempted the call
 * and the side/leg it ended on?
 *
 * THE RULE (and why it is not simply `bucket && leg`): a caller-side abort has
 * no response, so no leg can exist at any layer — a `caller_timeout` is
 * attributed by `bucket` + the typed `abort` (+ `callId` where the emitter has
 * one). Requiring a leg there would make "zero unattributed failures" a bar
 * that no honest build can ever meet, which is a worse gate than no gate.
 * Everything else — a provider error, a parse failure, a network fault — must
 * name its leg, because a response (or a resolved host) existed.
 *
 * Exported so the KPI probe applies the SAME rule the emitters write by.
 */
export function embedAttributionComplete(meta: Record<string, unknown> | null | undefined): boolean {
  if (!meta || typeof meta !== 'object') return false;
  if (!isKnownEmbedBucket(meta.bucket)) return false;
  const leg = typeof meta.leg === 'string' && meta.leg.trim() ? meta.leg.trim() : null;
  if (leg) return true;
  const abort = typeof meta.abort === 'string' ? meta.abort : null;
  if (abort === 'caller_timeout') return true;
  // A LATCHED call (gate-saturation skip, 2026-12-29) issued NO request at all,
  // so no response — hence no leg — can exist at any layer: attributable by
  // bucket + the typed `latched` abort, exactly like our own abort above.
  if (abort === 'latched') return true;
  // A network fault can also resolve no response (ECONNRESET before headers) —
  // it is attributable by its typed reason the same way a caller abort is.
  if (abort === 'network') return true;
  // THE GATEWAYLESS CARVE-OUT (supervisor ruling 2026-11-04, option (a)).
  //
  // A `provider_error` on a lane with no LiteLLM hop in front can never carry
  // an `x-litellm-*` header, so demanding a leg there makes bar 0 unreachable
  // by construction — the identical structural argument `caller_timeout` and
  // `network` already get above. The 2026-11-04 residual proved it: all 6
  // unattributed rows were `store|provider_error|NO-LEG` on the built-in
  // DashScope lane, a URL that is a literal constant in rag.service.ts.
  //
  // WHAT KEEPS THIS HONEST. The exemption needs TWO positive facts, never an
  // absence:
  //   1. `gwless:'direct'` proves no gateway could have answered — written by
  //      the transport that owns the URL (see embedGatewaylessMeta). A bare
  //      `leg: null` would ALSO describe a GATEWAYED lane whose gateway failed
  //      to emit headers, and exonerating that row would delete the very defect
  //      this KPI exists to catch;
  //   2. `abort` must be TYPED. `unknown`/absent means the row cannot say how
  //      it ended, and bucket + a destination is not an attribution — it is a
  //      flow with no outcome.
  // Any other row (custom / pinned / unstamped) still requires its leg, so an
  // operator endpoint that may sit behind a gateway stays fail-closed.
  if (meta.gwless === EMBED_GWLESS_DIRECT && isTypedEmbedAbort(abort)) return true;
  return false;
}

/** A typed end reason — a real answer to "which side ended it", as opposed to
 *  the `unknown` sentinel or a missing key. */
export function isTypedEmbedAbort(v: unknown): v is Exclude<EmbedAbort, 'unknown'> {
  return v === 'caller_timeout' || v === 'provider_error' || v === 'parse_failure' || v === 'network' || v === 'latched';
}

const MESSAGE_CAP = 200;
/** Retry-After is bounded so a hostile/misconfigured header cannot park the
 *  embed path for hours (a 3600 s ask clamps to 120 s). */
const RETRY_AFTER_CAP_SEC = 120;

function bounded(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const s = typeof value === 'string' ? value : (() => { try { return JSON.stringify(value); } catch { return String(value); } })();
  const t = s.trim();
  return t ? t.slice(0, MESSAGE_CAP) : null;
}

/** Parse an HTTP `Retry-After` value (delta-seconds or HTTP-date) into bounded
 *  seconds. Never throws; null when absent or unparseable. */
export function parseRetryAfterSec(raw: unknown, now: Date = new Date()): number | null {
  if (raw === undefined || raw === null) return null;
  const s = typeof raw === 'number' ? String(raw) : typeof raw === 'string' ? raw.trim() : '';
  if (!s) return null;
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const n = parseFloat(s);
    if (!Number.isFinite(n) || n < 0) return null;
    return Math.min(Math.ceil(n), RETRY_AFTER_CAP_SEC);
  }
  const at = Date.parse(s);
  if (Number.isFinite(at)) {
    const delta = (at - now.getTime()) / 1000;
    if (!Number.isFinite(delta) || delta <= 0) return null;
    return Math.min(Math.ceil(delta), RETRY_AFTER_CAP_SEC);
  }
  return null;
}

/**
 * Which SIDE ended the attempt, from the error object alone (goal 4e432dff).
 *
 * The ordering is the whole judgement, and it mirrors `rag.service.ts`
 * `classifyAbortReason` deliberately: a timeout WINS over a present response
 * only when there IS no response (axios reports our own abort with
 * `code:'ECONNABORTED'` and no `response`) — a provider 504 arrives WITH a
 * response and a status, so it is a `provider_error` that happens to be slow.
 * Getting this backwards would relabel every provider 5xx as our own bound,
 * which is the exact misattribution the parent ticket is about.
 */
export function classifyEmbedAbort(err: unknown, kind?: EmbedFailureKind): EmbedAbort {
  const e = (err ?? {}) as any;
  const status = e?.response?.status;
  const msg = String(e?.message ?? '');
  const timedOut = e?.code === 'ECONNABORTED' || e?.code === 'ETIMEDOUT' || /\btimeout\b/i.test(msg);
  if (timedOut && status === undefined) return 'caller_timeout';
  if (typeof status === 'number' && status >= 400) return 'provider_error';
  if (/dimensions|empty (?:rerank )?results|no vector/i.test(msg)) return 'parse_failure';
  const resolvedKind = kind ?? describeEmbedFailure(err).kind;
  if (resolvedKind === 'network') return 'network';
  if (resolvedKind === 'timeout') return status === undefined ? 'caller_timeout' : 'provider_error';
  return 'unknown';
}

/**
 * Name the cause of a failed embedding call — including the two attribution
 * dimensions (goal 4e432dff): `leg` (which deployment answered, from the
 * gateway's own headers) and `abort` (which side ended it).
 *
 * `leg` is read from `err.response.headers`, the ONLY place it exists on a
 * failure: axios discards a successful response's headers on the error path,
 * but keeps the response object itself, which is why a provider error can still
 * name its upstream while a caller abort cannot (there is no response at all).
 * Never throws.
 */
export function describeEmbedFailure(err: unknown): EmbedFailureCause {
  const e = (err ?? {}) as any;
  const message = bounded(e?.message) ?? 'unknown error';
  const status: number | null = typeof e?.response?.status === 'number' ? e.response.status : null;
  const body = e?.response?.data;
  // DashScope compatible-mode answers `{error:{message,type,code}}`; the native
  // API answers `{code, message, request_id}` — read both shapes.
  const code = bounded(body?.error?.code ?? body?.error?.type ?? body?.code) ?? null;
  const providerMessage = bounded(body?.error?.message ?? body?.message) ?? null;
  const retryAfterSec = parseRetryAfterSec(e?.response?.headers?.['retry-after'] ?? e?.response?.headers?.['Retry-After']);
  let kind: EmbedFailureKind = 'unknown';
  if (status !== null) kind = status >= 500 ? 'http_5xx' : status >= 400 ? 'http_4xx' : 'unknown';
  else if (e?.code === 'ECONNABORTED' || /\btimeout\b/i.test(message)) kind = 'timeout';
  else if (e?.name === 'AbortError' || e?.name === 'CanceledError' || /\baborted\b|\bcanceled\b/i.test(message)) kind = 'aborted';
  else if (/^E[A-Z]+$/.test(String(e?.code || '')) || /ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up/i.test(message)) kind = 'network';
  return {
    kind, status, code, providerMessage, message, retryAfterSec,
    // Both dimensions are populated on EVERY failure by construction — the
    // caller cannot forget one, which is what makes "zero unattributed" a
    // property of the emitter rather than a habit of its call sites.
    leg: legFromAttributionHeaders(e?.response?.headers),
    abort: classifyEmbedAbort(err, kind),
    // The lane was stamped by the code that CHOSE the URL (see markEmbedLane).
    // `unknown` when nothing stamped it — never treated as gatewayless.
    lane: normalizeEmbedLane(e?.embedLane),
  };
}

/** The once-per-process log key for a cause: kind + status + provider code. */
export function embedFailureKey(cause: EmbedFailureCause): string {
  return `${cause.kind}:${cause.status ?? '-'}:${cause.code ?? '-'}`;
}

/** A provider RATE LIMIT is TRANSIENT: worth ONE same-call retry after a short
 *  backoff (the whole batch rides it, so 20 recovered rows cost 2 calls, not
 *  21). A provider REJECTION (400 / 413 / 422) is worth the per-ROW retry
 *  below. Everything else — 401/403 (auth), 5xx, timeout, network — fails the
 *  same way again and only burns calls. (Ticket d7bf73c2: DashScope 429s
 *  dropped whole stores to keyword-only with zero retries.) */
export function embedFailureRateLimited(cause: EmbedFailureCause): boolean {
  return cause.kind === 'http_4xx' && cause.status === 429;
}

/** Only a provider REJECTION of the request (400 / 413 / 422) is worth a
 *  per-row retry — a 401/403, a 5xx, a timeout or a network fault fails
 *  the retry rows the same way and would only burn calls. A 429 is NOT here:
 *  it is transient for the WHOLE batch and handled by the rate-limit retry
 *  above (per-row calls during a throttle window all 429 too). */
export function embedFailureRetryable(cause: EmbedFailureCause): boolean {
  return cause.kind === 'http_4xx' && (cause.status === 400 || cause.status === 413 || cause.status === 422);
}

export const EMBED_ROW_RETRY_MAX_DEFAULT = 20;

export function embedRowRetryMax(envSource: NodeJS.ProcessEnv = process.env): number {
  const n = parseInt(envSource.UNIFIED_MEMORY_EMBED_ROW_RETRY_MAX || '', 10);
  return Number.isFinite(n) && n >= 0 ? n : EMBED_ROW_RETRY_MAX_DEFAULT;
}

/** ── 429-aware backoff (ticket d7bf73c2) ─────────────────────────────────────
 * A throttled embed batch used to drop the WHOLE store keyword-only (Box C,
 * 2026-10-16: "0/7 row(s) stored keyword-only — http_4xx … Too many requests
 * … throttled") — 429 is transient for the entire batch, so the batch is
 * retried after a short backoff. The wait honours the provider's `Retry-After`
 * when it fits the in-call budget — a 10 s cap PER WAIT and CUMULATIVELY
 * across the retries (two Retry-After: 10 answers must not become a 20 s
 * wait in front of the INSERT; awaited memStore callers block on it); without
 * the header it backs off exponentially (0.75 s → 1.5 s), capped at 2 s so
 * the fire-and-forget store path never parks for long. A `Retry-After` LONGER
 * than the budget means the throttle window outlives it — no (further)
 * in-call retry (the rows
 * land NULL immediately and the memory-embed-backfill cron repairs them within
 * its 15-min cadence; holding the INSERT hostage to a minute-long window would
 * delay the keyword-only store too, since memStore inserts only after embed
 * resolves). `UNIFIED_MEMORY_EMBED_429_RETRY_DISABLED=1` is the kill switch
 * (the store still completes keyword-only, exactly as before). */
export const EMBED_429_BACKOFF_BASE_MS = 750;
export const EMBED_429_BACKOFF_MAX_MS = 2_000;
export const EMBED_429_RETRY_AFTER_HONOUR_MAX_MS = 10_000;

/** Bounded full-range jitter added on top of a 429 wait (2026-12-29 incident).
 *  The embed gateway answers 429 with a FIXED `Retry-After: 2`, so without
 *  jitter every concurrent caller wakes at the same instant and re-enters the
 *  same saturated FIFO queue — a synchronized retry wave that multiplies the
 *  429s. Jitter only ADDS time: the wait is never shorter than the provider's
 *  own Retry-After. */
export const EMBED_429_BACKOFF_JITTER_MS = 400;

/** Process-wide 429 cooldown (caller-side backpressure, 2026-12-29 incident):
 *  when ONE caller is told to back off from a saturated embed endpoint, every
 *  other embed call in this process waits the cooldown out before issuing its
 *  own request instead of piling into the same full queue. Set alongside the
 *  retry wait; read by embedRowsWithRetry before the first attempt. */
let embed429CooldownUntil = 0;

export function noteEmbed429Cooldown(waitMs: number, now: number = Date.now()): void {
  embed429CooldownUntil = Math.max(embed429CooldownUntil, now + Math.max(0, waitMs));
}

export function embed429CooldownRemainingMs(now: number = Date.now()): number {
  return Math.max(0, embed429CooldownUntil - now);
}

export function resetEmbed429CooldownForTests(): void {
  embed429CooldownUntil = 0;
}

export function embed429RetryDisabled(envSource: NodeJS.ProcessEnv = process.env): boolean {
  return envSource.UNIFIED_MEMORY_EMBED_429_RETRY_DISABLED === '1';
}

/** ── Gate-saturation latch (2026-12-29 incident) ─────────────────────────────
 * The sovereign embed gate answers 429 with a FIXED `Retry-After: 2` after its
 * 4.0 s slot-wait (WAIT_SLOT_S) expires, and its FIFO queue is only that deep.
 * Under saturation (rag_embed_call 23Z to 23:13Z: 297 attempts / 26 ok = 8.75 %,
 * 429 p50 4,022 ms) every attempt burns 4 s in the queue and still ends 429 —
 * and this lane's two in-call 429 retries turned ONE store op into three
 * doomed 4 s-wait attempts (observed failure rows: rateLimitRetries 2,
 * rateLimitWaitedMs 4,455, recovered 0). That is a self-sustaining congestion
 * loop: our own retries keep the queue full, so no caller ever gets a slot.
 *
 * Mirror of the rerank rung's transient half-open cooldown: after
 * EMBED_GATE_LATCH_THRESHOLD consecutive transient gate failures in THIS
 * process the lane latches for EMBED_GATE_LATCH_MS. While latched a call
 * short-circuits at 0 ms — the rows land keyword-only, the documented fallback
 * the memory-embed-backfill cron repairs — and after the window ONE caller
 * probes (single-flight); a success heals the lane at once and a failed probe
 * re-latches on that failure.
 */
export const EMBED_GATE_LATCH_THRESHOLD = 3;
export const EMBED_GATE_LATCH_MS = 20_000;
export const EMBED_GATE_PROBE_STALE_MS = 30_000;

let embedGateStreak = 0;
let embedGateLatchUntil = 0;
let embedGateProbing = false;
let embedGateProbeStartedAt = 0;

/** 'live' = the lane is open · 'probe' = half-open, THIS call claimed the one
 *  probe · 'latched' = short-circuit, issue NO request. */
export type EmbedGateClaim = 'live' | 'probe' | 'latched';

export function embedGateLatchRemainingMs(now: number = Date.now()): number {
  return Math.max(0, embedGateLatchUntil - now);
}

export function claimEmbedGateCall(now: number = Date.now()): EmbedGateClaim {
  if (embedGateLatchUntil === 0) return 'live';
  if (embedGateLatchUntil > now) return 'latched';
  // Half-open: one probe at a time; a probe whose outcome never landed (killed
  // request) goes stale after EMBED_GATE_PROBE_STALE_MS and frees the claim.
  if (embedGateProbing && now - embedGateProbeStartedAt < EMBED_GATE_PROBE_STALE_MS) return 'latched';
  embedGateProbing = true;
  embedGateProbeStartedAt = now;
  return 'probe';
}

/** A failure class that means GATE PRESSURE (worth the transient latch): the
 *  gate's 429 (slot-wait expiry), a 5xx (upstream failover timeout) or a
 *  timeout/network fault. A 400/401 is a caller/config defect — latching the
 *  lane for it would hide a real, always-reproducible error. */
export function embedFailureGatePressure(cause: EmbedFailureCause | null | undefined): boolean {
  if (!cause) return false;
  return embedFailureRateLimited(cause) || cause.kind === 'http_5xx' || cause.kind === 'timeout' || cause.kind === 'network';
}

/** Record the outcome of a call that was allowed through (`'live'` or `'probe'`):
 *  success heals the lane; a gate-pressure failure grows the streak and latches
 *  at the threshold; a failed PROBE re-latches on that failure (no fresh
 *  3-failure run). Non-pressure failures leave the latch untouched. */
export function noteEmbedGateOutcome(claim: EmbedGateClaim, ok: boolean, gatePressure: boolean = false, now: number = Date.now()): void {
  if (claim === 'probe') { embedGateProbing = false; embedGateProbeStartedAt = 0; }
  if (ok) { embedGateStreak = 0; embedGateLatchUntil = 0; return; }
  if (!gatePressure) return;
  embedGateStreak += 1;
  if (claim === 'probe' || embedGateStreak >= EMBED_GATE_LATCH_THRESHOLD) {
    embedGateStreak = 0;
    embedGateLatchUntil = now + EMBED_GATE_LATCH_MS;
  }
}

/** The cause a LATCHED call reports: no request was issued, so there is no leg
 *  and no provider status — attributable by bucket + the typed `latched` abort. */
export function embedGateLatchedCause(now: number = Date.now()): EmbedFailureCause {
  const waitS = Math.max(1, Math.ceil(embedGateLatchRemainingMs(now) / 1000));
  return {
    kind: 'latched',
    status: null,
    code: 'gate_latched',
    providerMessage: null,
    message: `embed gate latched (${waitS}s left) — attempt skipped; rows land keyword-only and the backfill cron repairs them`,
    retryAfterSec: null,
    leg: null,
    abort: 'latched',
    lane: 'unknown',
  };
}

export function resetEmbedGateLatchForTests(): void {
  embedGateStreak = 0;
  embedGateLatchUntil = 0;
  embedGateProbing = false;
  embedGateProbeStartedAt = 0;
}

/** The backoff before a rate-limit retry attempt (0-based): the provider's
 * `Retry-After` when it fits the in-call budget, else the exponential default.
 * -1 = the window outlives the budget — do not retry in-call at all. */
export function embed429BackoffMs(cause: EmbedFailureCause, attempt: number): number {
  if (cause.retryAfterSec !== null) {
    const asked = cause.retryAfterSec * 1000;
    return asked <= EMBED_429_RETRY_AFTER_HONOUR_MAX_MS ? asked : -1;
  }
  const exp = EMBED_429_BACKOFF_BASE_MS * Math.pow(2, Math.max(0, attempt));
  return Math.min(exp, EMBED_429_BACKOFF_MAX_MS);
}

export const EMBED_429_RETRY_ATTEMPTS_DEFAULT = 2;

export function embed429RetryAttempts(envSource: NodeJS.ProcessEnv = process.env): number {
  const n = parseInt(envSource.UNIFIED_MEMORY_EMBED_429_RETRIES || '', 10);
  return Number.isFinite(n) && n >= 0 ? n : EMBED_429_RETRY_ATTEMPTS_DEFAULT;
}

/** Tests inject a sub-millisecond sleeper so the exponential ladder is
 *  observable without wall-clock waits. */
export const embedTestHooks: { sleep?: (ms: number) => Promise<void>; random?: () => number; now?: () => number } = {};

export interface EmbedRowsResult {
  embeddings: (number[] | null)[];
  /** The batch failure, when the batch call threw (null = the batch succeeded). */
  cause: EmbedFailureCause | null;
  /** Rows re-embedded one by one after a rejected batch, and how many recovered. */
  retried: { attempted: number; recovered: number };
  /** Causes seen on the per-row retries that still failed (bounded, first 5). */
  rowCauses: EmbedFailureCause[];
  /** The 429 (or provider asked-to-wait) retries of the batch itself, when the
   *  throttle window closed and the batch went through on a later attempt. */
  rateLimitRetries: { attempted: number; recovered: number; waitedMs: number };
}

/**
 * RESUME POINT a mid-call embed failure may carry (`err.embedResume`,
 * 2026-12-30 G4 gate-saturation fix) — structural mirror of rag.service's
 * `EmbedResume`; this leaf stays import-free. A 429 retry passes it back to
 * the embed callback so the retry resumes from the failed batch instead of
 * re-sending every already-embedded batch into the saturated gate queue.
 */
export interface EmbedResumePoint {
  /** Leading outbound batches already embedded (their vectors are `vectors`). */
  batchesDone: number;
  /** Vectors for batches 0..batchesDone-1, flattened in input order. */
  vectors: number[][];
}

/**
 * Embed `texts` as one batch. Three failure classes, three policies:
 *  - 429 / provider asked-to-wait (ticket d7bf73c2): retry after a backoff
 *    (Retry-After honoured, else 0.75 s → 1.5 s, cap 2 s) — RESUME from the
 *    failed batch when the error carries an embedResume point (batches already
 *    embedded are not re-sent), else the whole batch — a throttle is transient
 *    for every row, and one retry recovers the whole store instead of dropping
 *    it keyword-only.
 *  - 400 / 413 / 422 (provider REJECTED the batch — often one bad input):
 *    re-embed row by row (up to `retryMax` rows) so one bad input does not
 *    de-embed the whole store.
 *  - anything else (401/403, 5xx, timeout, network): no retry — the rows land
 *    NULL and the memory-embed-backfill cron repairs them later.
 * Never throws — a row that cannot be embedded is null (keyword-only).
 */
export async function embedRowsWithRetry(
  texts: string[],
  embed: (batch: string[], resume?: EmbedResumePoint) => Promise<(number[] | null)[]>,
  opts?: { retryMax?: number; rateLimitRetries?: number },
): Promise<EmbedRowsResult> {
  const retryMax = opts?.retryMax ?? embedRowRetryMax();
  const rateLimitRetriesMax = opts?.rateLimitRetries ?? (embed429RetryDisabled() ? 0 : embed429RetryAttempts());
  const out: EmbedRowsResult = { embeddings: texts.map(() => null), cause: null, retried: { attempted: 0, recovered: 0 }, rowCauses: [], rateLimitRetries: { attempted: 0, recovered: 0, waitedMs: 0 } };
  if (!texts.length) return out;
  const sleep = embedTestHooks.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
  const gateNow = () => (embedTestHooks.now ? embedTestHooks.now() : Date.now());
  // GATE-SATURATION LATCH (2026-12-29 incident): while the lane is latched do
  // NOT queue into the gate — the rows land keyword-only (the backfill cron
  // repairs them) and one half-open probe re-opens the lane. A failed probe
  // re-latches on that failure, so a probe never rides the retry loop below.
  const gateClaim = claimEmbedGateCall(gateNow());
  if (gateClaim === 'latched') {
    out.cause = embedGateLatchedCause(gateNow());
    return out;
  }
  // Caller-side backpressure: if another embed call just took a 429, wait its
  // cooldown out before issuing ours (the gateway's queue is shared, so piling
  // into it only multiplies the 429s). Bounded by what was actually announced.
  const coolMs = embed429CooldownRemainingMs();
  if (coolMs > 0) await sleep(coolMs);
  let rateLimitAttempts = 0;
  let waitedTotalMs = 0;
  let resume: EmbedResumePoint | undefined;
  for (;;) {
    try {
      const batch = await embed(texts, resume);
      out.embeddings = texts.map((_, i) => (Array.isArray(batch?.[i]) && batch[i]!.length ? batch[i] : null));
      // Success — even after throttled attempts. A recovered throttle is NOT a
      // failure: cause is cleared (no false "keyword-only" report to memStore)
      // and the recovery ride-along tells the story. `recovered` counts rows
      // recovered BY a retry (0 when the first call succeeded — it must agree
      // with the failure branch, which also reports 0).
      out.cause = null;
      out.rateLimitRetries = { attempted: rateLimitAttempts, recovered: rateLimitAttempts > 0 ? out.embeddings.filter(e => !!e).length : 0, waitedMs: waitedTotalMs };
      noteEmbedGateOutcome(gateClaim, true, false, gateNow());
      return out;
    } catch (err) {
      out.cause = describeEmbedFailure(err);
      // RESUME (2026-12-30 G4 gate-saturation fix): a mid-call failure carries
      // the batches that already completed (`err.embedResume`); the 429 retry
      // resumes from the failed batch instead of re-sending completed batches
      // into the saturated gate queue.
      const partial = (err as any)?.embedResume as EmbedResumePoint | undefined;
      if (partial && Number.isFinite(partial.batchesDone) && partial.batchesDone > 0 && Array.isArray(partial.vectors)) resume = partial;
    }
    if (!embedFailureRateLimited(out.cause)) break;
    // A half-open probe that failed has re-latched the lane — retrying inside
    // the probe would just re-enter the queue the latch exists to keep empty.
    if (gateClaim === 'probe') break;
    if (rateLimitAttempts >= rateLimitRetriesMax) break;
    const backoffMs = embed429BackoffMs(out.cause, rateLimitAttempts);
    if (backoffMs < 0) break; // Retry-After outlives the remaining in-call budget — the backfill cron owns these rows
    if (waitedTotalMs + backoffMs > EMBED_429_RETRY_AFTER_HONOUR_MAX_MS) break; // the CUMULATIVE wait is capped too: two Retry-After: 10 answers must not become a 20 s stall in front of the INSERT
    // Jitter only ADDS time (never undercuts Retry-After) and desynchronises
    // concurrent callers who all received the same fixed Retry-After: 2.
    const rand = Math.max(0, Math.min(1, (embedTestHooks.random ?? Math.random)()));
    const jitterMs = Math.floor(rand * EMBED_429_BACKOFF_JITTER_MS);
    const waitMs = backoffMs + jitterMs;
    noteEmbed429Cooldown(waitMs);
    rateLimitAttempts++;
    waitedTotalMs += waitMs;
    await sleep(waitMs);
  }
  out.rateLimitRetries = { attempted: rateLimitAttempts, recovered: 0, waitedMs: waitedTotalMs };
  noteEmbedGateOutcome(gateClaim, false, embedFailureGatePressure(out.cause), gateNow());
  if (texts.length < 2 || retryMax <= 0 || !embedFailureRetryable(out.cause)) return out;
  const limit = Math.min(texts.length, retryMax);
  for (let i = 0; i < limit; i++) {
    out.retried.attempted++;
    try {
      const one = await embed([texts[i]]);
      const vec = Array.isArray(one?.[0]) && one[0]!.length ? one[0] : null;
      if (vec) { out.embeddings[i] = vec; out.retried.recovered++; }
    } catch (err) {
      if (out.rowCauses.length < 5) out.rowCauses.push(describeEmbedFailure(err));
    }
  }
  return out;
}

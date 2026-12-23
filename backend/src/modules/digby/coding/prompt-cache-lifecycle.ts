/**
 * Prompt-cache lifecycle primitives:
 *   1. `PromptCacheClock` — per-`(sessionKey, providerRoute)` TTL window tracking
 *      (`guaranteedUntil`, `estimatedUntil`, 5m / 30m / 1h / 12h tiers), cold-cache
 *      expiry detection, and route/upstream switch detection.
 *   2. `PromptPrefixDivergenceDetector` — SHA-256 hashing of rendered request
 *      pieces (`model`, `tools`, `system`, each message) ignoring `cache_control`
 *      markers, lone text-part wrappers, and JSON key order, locating the exact
 *      first diverged piece when `cachedTokens` unexpectedly drops.
 *   3. `canonicalizeToolCallArgs` — bounded-LRU (2,048 entries) deterministic
 *      key-sorted JSON serializer for byte-identical replayed tool call arguments.
 *   4. `computeSkillsIndexDelta` — compact per-turn user-channel delta note so
 *      mid-session skill changes reach the model without busting the frozen
 *      system prompt cache prefix.
 */

import crypto from 'crypto';

// ── 1. Prompt-Cache TTL Clock ────────────────────────────────────────────────

export type CacheTtlTier = '5m' | '30m' | '1h' | '12h';
export type CacheRouteStrategy = 'anthropic' | 'openai' | 'moonshot' | 'none';
export type CacheConfidence = 'proven' | 'declared' | 'assumed' | 'unknown';

export const CACHE_TTL_MS: Readonly<Record<CacheTtlTier, number>> = Object.freeze({
  '5m': 5 * 60 * 1_000,
  '30m': 30 * 60 * 1_000,
  '1h': 60 * 60 * 1_000,
  '12h': 12 * 60 * 60 * 1_000,
});

export interface CacheWindow {
  sessionKey: string;
  providerRoute: string;
  /** Whole cached prefix is guaranteed warm until this epoch ms (null = no guarantee). */
  guaranteedUntil: number | null;
  /** Prefix is treated as expired / cold at or after this epoch ms (null = unknown). */
  estimatedUntil: number | null;
  /** Earliest covered tier driving `guaranteedUntil`. */
  ttlTier: CacheTtlTier | null;
  /** Milliseconds of `ttlTier`, when known. */
  ttlMs: number | null;
  confidence: CacheConfidence;
  reason: string;
  refreshedAt: number;
  upstream: string | null;
  routeSwitched: boolean;
  /** Active per-tier expiry timestamps (epoch ms). */
  coverage: Partial<Record<CacheTtlTier, number>>;
}

export interface RecordCacheTurnInput {
  sessionKey: string;
  providerRoute: string;
  strategy?: CacheRouteStrategy;
  requestedTtl?: CacheTtlTier | null;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** Optional provider-reported per-tier write token counts (proves the tier). */
  writeByTier?: Partial<Record<CacheTtlTier, number>>;
  /** Optional upstream identifier (e.g. OpenRouter provider or response-id family). */
  upstream?: string | null;
  /** Optional extended retention estimate in ms (e.g. 24h retention). */
  retentionMs?: number | null;
  nowMs?: number;
}

const DEFAULT_CLOCK_MAX_ENTRIES = 1_024;
const TIER_ORDER: readonly CacheTtlTier[] = ['5m', '30m', '1h', '12h'];

function clockCompositeKey(sessionKey: string, providerRoute: string): string {
  return `${sessionKey}\u0000${providerRoute}`;
}

function provenTiersFrom(writeByTier?: Partial<Record<CacheTtlTier, number>>): CacheTtlTier[] {
  if (!writeByTier) return [];
  return TIER_ORDER.filter((t) => {
    const n = writeByTier[t];
    return typeof n === 'number' && Number.isFinite(n) && n > 0;
  });
}

function isUpstreamSwitched(before: string | null | undefined, after: string | null | undefined): boolean {
  return Boolean(before && after && before !== after);
}

/**
 * Tracks per-`(sessionKey, providerRoute)` prompt-cache windows and detects
 * TTL expiration and route/upstream switches for opportunistic cold-cache offload.
 */
export class PromptCacheClock {
  private readonly maxEntries: number;
  private readonly windows = new Map<string, CacheWindow>();
  private readonly lastRouteBySession = new Map<string, { route: string; upstream: string | null }>();
  private readonly invalidatedSessions = new Set<string>();

  constructor(opts: { maxEntries?: number } = {}) {
    this.maxEntries = Math.max(16, Math.floor(opts.maxEntries ?? DEFAULT_CLOCK_MAX_ENTRIES));
  }

  /** Fold one completed turn into the cache clock and return the resulting window. */
  recordTurn(input: RecordCacheTurnInput): CacheWindow {
    const nowMs = typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
    const sessionKey = String(input.sessionKey || '');
    const providerRoute = String(input.providerRoute || '');
    const strategy: CacheRouteStrategy = input.strategy ?? 'openai';
    const upstream = input.upstream ? String(input.upstream) : null;
    const readTokens = Math.max(0, Math.floor(Number(input.cacheReadTokens) || 0));
    const writeTokens = Math.max(0, Math.floor(Number(input.cacheWriteTokens) || 0));
    const touched = readTokens + writeTokens > 0;

    const prevRouteState = this.lastRouteBySession.get(sessionKey);
    const routeChanged = Boolean(prevRouteState && prevRouteState.route !== providerRoute);
    const upstreamChanged = Boolean(
      prevRouteState && prevRouteState.route === providerRoute && isUpstreamSwitched(prevRouteState.upstream, upstream),
    );
    const routeSwitched = routeChanged || upstreamChanged;

    const compKey = clockCompositeKey(sessionKey, providerRoute);
    const rawPrev = this.invalidatedSessions.has(sessionKey) || routeSwitched ? null : (this.windows.get(compKey) ?? null);
    this.invalidatedSessions.delete(sessionKey);

    // Determine governing tiers & confidence.
    const provenTiers = provenTiersFrom(input.writeByTier);
    let tiers: CacheTtlTier[] = [];
    let confidence: CacheConfidence = 'unknown';
    let reason = 'no_cache_activity';

    if (strategy === 'anthropic') {
      if (provenTiers.length > 0) {
        tiers = provenTiers;
        confidence = 'proven';
        reason = 'anthropic_usage_split';
      } else if (input.requestedTtl && CACHE_TTL_MS[input.requestedTtl]) {
        tiers = [input.requestedTtl];
        confidence = 'declared';
        reason = `anthropic_requested_${input.requestedTtl}`;
      } else if (touched) {
        tiers = ['5m'];
        confidence = 'declared';
        reason = 'anthropic_default_5m';
      }
    } else if (strategy === 'openai' || strategy === 'moonshot') {
      if (provenTiers.length > 0) {
        tiers = provenTiers;
        confidence = 'proven';
        reason = `${strategy}_proven_tier`;
      } else if (input.requestedTtl && CACHE_TTL_MS[input.requestedTtl]) {
        tiers = [input.requestedTtl];
        confidence = 'declared';
        reason = `${strategy}_requested_${input.requestedTtl}`;
      } else if (touched) {
        tiers = ['30m'];
        confidence = strategy === 'openai' ? 'declared' : 'assumed';
        reason = `${strategy}_prefix_30m`;
      }
    } else if (touched) {
      tiers = [input.requestedTtl && CACHE_TTL_MS[input.requestedTtl] ? input.requestedTtl : '30m'];
      confidence = 'assumed';
      reason = 'implicit_prefix_cache';
    }

    const coverage: Partial<Record<CacheTtlTier, number>> = {};
    let carried = false;

    if (readTokens > 0 && rawPrev) {
      for (const tier of TIER_ORDER) {
        const prevDeadline = rawPrev.coverage[tier];
        if (typeof prevDeadline !== 'number' || prevDeadline <= nowMs) continue;
        if (strategy === 'anthropic') {
          coverage[tier] = nowMs + CACHE_TTL_MS[tier];
        } else {
          // OpenAI/automatic cache: reads renew the 30m floor, never extend fixed 12h writes.
          coverage[tier] = Math.max(prevDeadline, nowMs + CACHE_TTL_MS['30m']);
        }
        carried = true;
      }
    }

    if (touched && (writeTokens > 0 || !carried)) {
      for (const tier of tiers) {
        const deadline = nowMs + CACHE_TTL_MS[tier];
        const existing = coverage[tier];
        coverage[tier] = existing !== undefined ? Math.min(existing, deadline) : deadline;
      }
    }

    const activeTiers = TIER_ORDER.filter((t) => typeof coverage[t] === 'number');
    let guaranteedUntil: number | null = null;
    let estimatedUntil: number | null = null;
    let ttlTier: CacheTtlTier | null = null;
    let ttlMs: number | null = null;

    if (activeTiers.length > 0) {
      let minDeadline = Infinity;
      let maxDeadline = -Infinity;
      for (const tier of activeTiers) {
        const d = coverage[tier]!;
        if (d < minDeadline) {
          minDeadline = d;
          ttlTier = tier;
        }
        if (d > maxDeadline) {
          maxDeadline = d;
        }
      }
      guaranteedUntil = minDeadline;
      estimatedUntil = maxDeadline;
      if (typeof input.retentionMs === 'number' && Number.isFinite(input.retentionMs) && input.retentionMs > 0) {
        estimatedUntil = Math.max(estimatedUntil, nowMs + input.retentionMs);
      }
      if (carried && rawPrev?.estimatedUntil != null) {
        estimatedUntil = Math.max(estimatedUntil, rawPrev.estimatedUntil);
      }
      ttlMs = ttlTier ? CACHE_TTL_MS[ttlTier] : null;
      if (carried && writeTokens === 0 && rawPrev) {
        confidence = rawPrev.confidence;
        reason = rawPrev.reason;
      }
    } else if (!touched && rawPrev && !routeSwitched) {
      // Turn reported no cache activity; keep prior window standing.
      return { ...rawPrev, routeSwitched: false };
    } else {
      confidence = 'unknown';
    }

    const win: CacheWindow = {
      sessionKey,
      providerRoute,
      guaranteedUntil,
      estimatedUntil,
      ttlTier,
      ttlMs,
      confidence,
      reason,
      refreshedAt: nowMs,
      upstream: upstream ?? (routeSwitched ? null : (rawPrev?.upstream ?? null)),
      routeSwitched,
      coverage,
    };

    this.setWindow(compKey, win);
    this.lastRouteBySession.set(sessionKey, { route: providerRoute, upstream: win.upstream });
    return win;
  }

  private setWindow(key: string, win: CacheWindow): void {
    if (this.windows.has(key)) {
      this.windows.delete(key);
    } else if (this.windows.size >= this.maxEntries) {
      const oldest = this.windows.keys().next().value;
      if (oldest !== undefined) this.windows.delete(oldest);
    }
    this.windows.set(key, win);
  }

  getWindow(sessionKey: string, providerRoute: string): CacheWindow | null {
    if (this.invalidatedSessions.has(sessionKey)) return null;
    return this.windows.get(clockCompositeKey(sessionKey, providerRoute)) ?? null;
  }

  /** True when the session switched provider routes or upstream gateway from its last turn. */
  didRouteSwitch(sessionKey: string, providerRoute: string, upstream?: string | null): boolean {
    const last = this.lastRouteBySession.get(sessionKey);
    if (!last) return false;
    if (last.route !== providerRoute) return true;
    return isUpstreamSwitched(last.upstream, upstream ?? null);
  }

  /** True when the entire cached prefix is guaranteed warm on `(sessionKey, providerRoute)`. */
  isCacheWarm(sessionKey: string, providerRoute: string, nowMs: number = Date.now()): boolean {
    if (this.invalidatedSessions.has(sessionKey)) return false;
    if (this.didRouteSwitch(sessionKey, providerRoute)) return false;
    const win = this.windows.get(clockCompositeKey(sessionKey, providerRoute));
    return Boolean(win && win.guaranteedUntil !== null && nowMs < win.guaranteedUntil);
  }

  /**
   * True when the provider cache is certainly cold (TTL expired, route switched,
   * or session explicitly invalidated by compaction) — meaning cold-cache pruning
   * can reclaim context without breaking any warm prefix.
   * Returns `false` for a brand-new unobserved session.
   */
  isCacheCold(sessionKey: string, providerRoute: string, nowMs: number = Date.now()): boolean {
    if (this.invalidatedSessions.has(sessionKey)) return true;
    if (this.didRouteSwitch(sessionKey, providerRoute)) return true;
    const win = this.windows.get(clockCompositeKey(sessionKey, providerRoute));
    if (!win) return false;
    if (win.estimatedUntil === null) return false;
    return nowMs >= win.estimatedUntil;
  }

  /** Mark a session's cached prefix invalidated (e.g. after compaction or history rewrite). */
  invalidateSession(sessionKey: string): void {
    this.invalidatedSessions.add(sessionKey);
    for (const key of [...this.windows.keys()]) {
      if (key.startsWith(`${sessionKey}\u0000`)) {
        this.windows.delete(key);
      }
    }
  }

  clear(): void {
    this.windows.clear();
    this.lastRouteBySession.clear();
    this.invalidatedSessions.clear();
  }
}

// ── 2. Prefix-Divergence Hasher ──────────────────────────────────────────────

export type PrefixPieceKind = 'model' | 'tools' | 'system' | 'user' | 'assistant' | 'tool' | 'other';

export interface PrefixPieceDigest {
  piece: PrefixPieceKind;
  /** 0-based index in the flattened rendered request piece list. */
  index: number;
  /** For message pieces, the 0-based index in `messages`. */
  messageIndex?: number;
  sha256: string;
}

export interface PrefixDivergenceResult {
  piece: PrefixPieceKind | 'truncated' | 'none' | 'unknown';
  index: number;
  messageIndex?: number;
  expectedSha256?: string;
  actualSha256?: string;
}

export interface PrefixInspectionReport {
  pieces: PrefixPieceDigest[];
  divergence: PrefixDivergenceResult;
  unexpectedCacheDrop: boolean;
  previousCachedTokens: number | null;
}

function isCacheMarkerEntry(key: string, value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  if (key === 'cache_control' && obj.type === 'ephemeral') return true;
  if (key === 'cachePoint' && 'type' in obj) return true;
  return false;
}

function isStandaloneCachePointBlock(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entries = Object.entries(value as Record<string, unknown>);
  return entries.length > 0 && entries.every(([k, v]) => isCacheMarkerEntry(k, v));
}

/**
 * Normalize a payload fragment to its provider-rendered form:
 *   - strips Anthropic `cache_control` and Bedrock `cachePoint` markers,
 *   - unwraps single-element `{ type: 'text', text }` content arrays to plain strings,
 *   - recursively sorts all object keys for deterministic JSON serialization.
 */
export function normalizeForPrefixHash(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      if (isStandaloneCachePointBlock(item)) continue;
      out.push(normalizeForPrefixHash(item));
    }
    return out;
  }
  if (typeof value === 'object') {
    const src = value as Record<string, unknown>;
    const keys = Object.keys(src).sort();
    const out: Record<string, unknown> = {};
    for (const k of keys) {
      const v = src[k];
      if (v === undefined || isCacheMarkerEntry(k, v)) continue;
      out[k] = normalizeForPrefixHash(v);
    }
    // Moving a cache breakpoint wraps string content into [{ type: 'text', text }].
    // Unwrap lone text-only part arrays so breakpoint moves do not register as divergence.
    const c = out.content;
    if (Array.isArray(c) && c.length === 1 && c[0] && typeof c[0] === 'object' && !Array.isArray(c[0])) {
      const part = c[0] as Record<string, unknown>;
      const partKeys = Object.keys(part);
      if (partKeys.length === 2 && part.type === 'text' && typeof part.text === 'string') {
        out.content = part.text;
      }
    }
    return out;
  }
  return value;
}

function sha256Rendered(value: unknown): string {
  const canonical = JSON.stringify(normalizeForPrefixHash(value));
  return crypto.createHash('sha256').update(canonical ?? 'null', 'utf8').digest('hex');
}

function messagePieceKind(msg: any): PrefixPieceKind {
  const role = typeof msg?.role === 'string' ? msg.role : typeof msg?.type === 'string' ? msg.type : '';
  if (role === 'system' || role === 'developer') return 'system';
  if (role === 'user') return 'user';
  if (role === 'assistant' || role === 'function_call' || role === 'reasoning') return 'assistant';
  if (role === 'tool' || role === 'function_call_output') return 'tool';
  return 'other';
}

export interface CacheableRequestShape {
  model?: unknown;
  modelId?: unknown;
  tools?: unknown[];
  toolConfig?: unknown;
  system?: unknown;
  instructions?: unknown;
  messages?: any[];
  input?: any[];
}

/**
 * Compute ordered SHA-256 digests for each prefix piece of an outbound model
 * request (`model`, `tools`, top-level `system`, and each message). Pure.
 */
export function hashRequestPrefixPieces(payload: CacheableRequestShape): PrefixPieceDigest[] {
  const pieces: PrefixPieceDigest[] = [];
  const push = (piece: PrefixPieceKind, value: unknown, messageIndex?: number) => {
    pieces.push({
      piece,
      index: pieces.length,
      ...(messageIndex !== undefined ? { messageIndex } : {}),
      sha256: sha256Rendered(value),
    });
  };

  push('model', payload?.model ?? payload?.modelId ?? null);

  if (Array.isArray(payload?.tools) && payload.tools.length > 0) {
    push('tools', payload.tools);
  } else if (payload?.toolConfig) {
    push('tools', payload.toolConfig);
  }

  if (payload?.system !== undefined && payload?.system !== null && payload?.system !== '') {
    push('system', payload.system);
  } else if (payload?.instructions !== undefined && payload?.instructions !== null && payload?.instructions !== '') {
    push('system', payload.instructions);
  }

  const body = Array.isArray(payload?.messages)
    ? payload.messages
    : Array.isArray(payload?.input)
      ? payload.input
      : [];

  for (let i = 0; i < body.length; i++) {
    const m = body[i];
    push(messagePieceKind(m), m, i);
  }
  return pieces;
}

/**
 * Find the exact first prefix piece where `current` stopped extending `previous`.
 * Returns `{ piece: 'none', index: -1 }` when `current` cleanly extends `previous`. Pure.
 */
export function findPrefixDivergence(
  previous: ReadonlyArray<PrefixPieceDigest> | null | undefined,
  current: ReadonlyArray<PrefixPieceDigest>,
): PrefixDivergenceResult {
  if (!previous || previous.length === 0) {
    return { piece: 'unknown', index: -1 };
  }
  for (let i = 0; i < previous.length; i++) {
    if (i >= current.length) {
      return { piece: 'truncated', index: i };
    }
    const prev = previous[i];
    const curr = current[i];
    if (prev.piece !== curr.piece || prev.sha256 !== curr.sha256) {
      return {
        piece: prev.piece,
        index: i,
        ...(prev.messageIndex !== undefined ? { messageIndex: prev.messageIndex } : {}),
        expectedSha256: prev.sha256,
        actualSha256: curr.sha256,
      };
    }
  }
  return { piece: 'none', index: -1 };
}

/**
 * Stateful per-session prefix-divergence detector. Compares consecutive rendered
 * requests ignoring `cache_control` markers and key ordering, and pinpoints the
 * exact first diverged piece when `cachedTokens` unexpectedly drops.
 */
export class PromptPrefixDivergenceDetector {
  private readonly maxSessions: number;
  private readonly snapshots = new Map<string, { pieces: PrefixPieceDigest[]; cachedTokens: number }>();

  constructor(opts: { maxSessions?: number } = {}) {
    this.maxSessions = Math.max(16, Math.floor(opts.maxSessions ?? 512));
  }

  /**
   * Compare `payload` against the last recorded turn for `sessionKey` and
   * update the stored snapshot.
   */
  inspectTurn(
    sessionKey: string,
    payload: CacheableRequestShape,
    observed?: { cachedTokens?: number | null },
  ): PrefixInspectionReport {
    const prev = this.snapshots.get(sessionKey) ?? null;
    const pieces = hashRequestPrefixPieces(payload);
    const divergence = findPrefixDivergence(prev?.pieces ?? null, pieces);

    const observedCached =
      typeof observed?.cachedTokens === 'number' && Number.isFinite(observed.cachedTokens)
        ? Math.max(0, Math.floor(observed.cachedTokens))
        : null;
    const previousCachedTokens = prev ? prev.cachedTokens : null;
    const unexpectedCacheDrop = Boolean(
      prev &&
      prev.cachedTokens > 0 &&
      observedCached !== null &&
      observedCached < prev.cachedTokens * 0.5,
    );

    if (this.snapshots.has(sessionKey)) {
      this.snapshots.delete(sessionKey);
    } else if (this.snapshots.size >= this.maxSessions) {
      const oldest = this.snapshots.keys().next().value;
      if (oldest !== undefined) this.snapshots.delete(oldest);
    }
    this.snapshots.set(sessionKey, {
      pieces,
      cachedTokens: observedCached ?? (prev?.cachedTokens ?? 0),
    });

    return { pieces, divergence, unexpectedCacheDrop, previousCachedTokens };
  }

  getLastPieces(sessionKey: string): PrefixPieceDigest[] | null {
    return this.snapshots.get(sessionKey)?.pieces ?? null;
  }

  resetSession(sessionKey: string): void {
    this.snapshots.delete(sessionKey);
  }

  clear(): void {
    this.snapshots.clear();
  }
}

// ── 3. Canonical Tool-Call Argument Replay (Bounded LRU) ─────────────────────

export const CANONICAL_TOOL_ARGS_LRU_MAX = 2_048;
const CANONICAL_ARGS_MAX_CACHEABLE_CHARS = 65_536;

const canonicalArgsLru = new Map<string, string>();

function sortJsonKeysDeep(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    return value.map(sortJsonKeysDeep);
  }
  if (typeof value === 'object') {
    const src = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(src).sort()) {
      const v = src[key];
      if (v !== undefined) {
        sorted[key] = sortJsonKeysDeep(v);
      }
    }
    return sorted;
  }
  return value;
}

function lruGet(key: string): string | undefined {
  const hit = canonicalArgsLru.get(key);
  if (hit === undefined) return undefined;
  canonicalArgsLru.delete(key);
  canonicalArgsLru.set(key, hit);
  return hit;
}

function lruSet(key: string, value: string): void {
  if (key.length > CANONICAL_ARGS_MAX_CACHEABLE_CHARS) return;
  if (canonicalArgsLru.has(key)) {
    canonicalArgsLru.delete(key);
  } else if (canonicalArgsLru.size >= CANONICAL_TOOL_ARGS_LRU_MAX) {
    const oldest = canonicalArgsLru.keys().next().value;
    if (oldest !== undefined) canonicalArgsLru.delete(oldest);
  }
  canonicalArgsLru.set(key, value);
}

/**
 * Deterministic key-sorted JSON serializer for `tool_calls[].function.arguments`
 * backed by a bounded 2,048-entry LRU cache. Keeps replayed tool calls
 * byte-identical across turns and restarts so prefix caches stay warm.
 * Unparseable strings are returned untouched (never throws).
 */
export function canonicalizeToolCallArgs(rawArgs: unknown): string {
  if (rawArgs === null || rawArgs === undefined) return '{}';
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim();
    if (!trimmed) return rawArgs;
    const cached = lruGet(rawArgs);
    if (cached !== undefined) return cached;
    try {
      const parsed = JSON.parse(rawArgs);
      const canonical = JSON.stringify(sortJsonKeysDeep(parsed));
      lruSet(rawArgs, canonical);
      return canonical;
    } catch {
      return rawArgs;
    }
  }
  if (typeof rawArgs === 'object') {
    try {
      return JSON.stringify(sortJsonKeysDeep(rawArgs));
    } catch {
      return '{}';
    }
  }
  return String(rawArgs);
}

/**
 * Return a copy of `messages` with every assistant `tool_calls[].function.arguments`
 * canonicalized. Untouched messages keep their original object references; if
 * nothing changes, returns the original array reference. Pure & non-mutating.
 */
export function canonicalizeMessageToolCalls<T extends { role?: string; tool_calls?: any[] }>(
  messages: ReadonlyArray<T>,
): T[] {
  let anyChanged = false;
  const next = messages.map((msg) => {
    if (!msg || msg.role !== 'assistant' || !Array.isArray(msg.tool_calls) || msg.tool_calls.length === 0) {
      return msg;
    }
    let msgChanged = false;
    const nextCalls = msg.tool_calls.map((tc: any) => {
      if (!tc || !tc.function || tc.function.arguments === undefined) return tc;
      const orig = tc.function.arguments;
      const canon = canonicalizeToolCallArgs(orig);
      if (canon === orig) return tc;
      msgChanged = true;
      return { ...tc, function: { ...tc.function, arguments: canon } };
    });
    if (!msgChanged) return msg;
    anyChanged = true;
    return { ...msg, tool_calls: nextCalls };
  });
  return anyChanged ? next : (messages as T[]);
}

export function getCanonicalToolArgsCacheSizeForTests(): number {
  return canonicalArgsLru.size;
}

export function resetCanonicalToolArgsCacheForTests(): void {
  canonicalArgsLru.clear();
}

// ── 4. Mid-Session `skills_index_delta` ──────────────────────────────────────

export const SKILLS_INDEX_DELTA_PREFIX = '[System: Available skills changed — ';

export interface SkillDeltaEntry {
  name: string;
  description?: string;
  scope?: string;
  /** Optional content fingerprint/version used to detect mid-session updates. */
  fingerprint?: string;
  /** Explicit hint that an existing skill's body/description changed mid-session. */
  updated?: boolean;
}

export interface SkillsIndexDeltaState {
  added: ReadonlySet<string>;
  updated: ReadonlyMap<string, string>;
  removed: ReadonlySet<string>;
}

export interface SkillsIndexDeltaResult {
  changed: boolean;
  note: string | null;
  added: string[];
  updated: string[];
  removed: string[];
  nextAnnounced: SkillsIndexDeltaState;
}

export type FrozenSkillsBaseline =
  | ReadonlySet<string>
  | ReadonlyArray<string>
  | ReadonlyMap<string, string>
  | Readonly<Record<string, string>>;

function normalizeFrozenBaseline(frozen: FrozenSkillsBaseline): Map<string, string | null> {
  const out = new Map<string, string | null>();
  if (frozen instanceof Map) {
    for (const [k, v] of frozen.entries()) {
      const name = String(k || '').trim().toLowerCase();
      if (name) out.set(name, typeof v === 'string' ? v : '');
    }
    return out;
  }
  if (frozen instanceof Set || Array.isArray(frozen)) {
    for (const raw of frozen) {
      const name = String(raw || '').trim().toLowerCase();
      if (name) out.set(name, null);
    }
    return out;
  }
  if (frozen && typeof frozen === 'object') {
    for (const [k, v] of Object.entries(frozen)) {
      const name = String(k || '').trim().toLowerCase();
      if (name) out.set(name, typeof v === 'string' ? v : '');
    }
  }
  return out;
}

function isReadonlyStringSet(
  val: SkillsIndexDeltaState | ReadonlySet<string>,
): val is ReadonlySet<string> {
  return val instanceof Set || (typeof (val as ReadonlySet<string>).has === 'function' && !('added' in val));
}

function normalizeAlreadyAnnounced(
  alreadyAnnounced?: SkillsIndexDeltaState | ReadonlySet<string> | null,
): { added: Set<string>; updated: Map<string, string>; removed: Set<string> } {
  const added = new Set<string>();
  const updated = new Map<string, string>();
  const removed = new Set<string>();
  if (!alreadyAnnounced) return { added, updated, removed };

  if (isReadonlyStringSet(alreadyAnnounced)) {
    for (const token of alreadyAnnounced) {
      const s = String(token || '').trim();
      if (!s) continue;
      if (s.startsWith('added:')) added.add(s.slice(6));
      else if (s.startsWith('removed:')) removed.add(s.slice(8));
      else if (s.startsWith('updated:')) {
        const rest = s.slice(8);
        const eq = rest.indexOf('=');
        if (eq >= 0) updated.set(rest.slice(0, eq), rest.slice(eq + 1));
        else updated.set(rest, '1');
      } else {
        added.add(s.toLowerCase());
      }
    }
    return { added, updated, removed };
  }

  for (const n of alreadyAnnounced.added ?? []) added.add(String(n).toLowerCase());
  for (const n of alreadyAnnounced.removed ?? []) removed.add(String(n).toLowerCase());
  if (alreadyAnnounced.updated instanceof Map) {
    for (const [k, v] of alreadyAnnounced.updated.entries()) {
      updated.set(String(k).toLowerCase(), String(v));
    }
  }
  return { added, updated, removed };
}

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const x of a) if (!b.has(x)) return false;
  return true;
}

function mapsEqual(a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>): boolean {
  if (a.size !== b.size) return false;
  for (const [k, v] of a.entries()) if (b.get(k) !== v) return false;
  return true;
}

function cleanDeltaToken(raw: string, maxLen: number): string {
  return String(raw ?? '')
    .replace(/[\u0000-\u001F\u007F\u202A-\u202E\u2066-\u2069]+/g, ' ')
    .replace(/[\[\]]/g, (ch) => (ch === '[' ? '(' : ')'))
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

/**
 * Compute a compact per-turn user-channel delta note describing mid-session
 * skill additions, updates, and removals relative to the frozen system-prompt
 * skill baseline. Emits `note: null` when nothing changed since `alreadyAnnounced`,
 * preserving the frozen system prompt cache prefix byte-for-byte. Pure.
 */
export function computeSkillsIndexDelta(
  frozenNames: FrozenSkillsBaseline,
  currentEntries: ReadonlyArray<SkillDeltaEntry>,
  alreadyAnnounced?: SkillsIndexDeltaState | ReadonlySet<string> | null,
): SkillsIndexDeltaResult {
  const baseline = normalizeFrozenBaseline(frozenNames);
  const currentByName = new Map<string, SkillDeltaEntry>();
  for (const entry of currentEntries ?? []) {
    const name = String(entry?.name ?? '').trim().toLowerCase();
    if (!name || currentByName.has(name)) continue;
    currentByName.set(name, { ...entry, name });
  }

  const addedSet = new Set<string>();
  const updatedMap = new Map<string, string>();
  const removedSet = new Set<string>();

  for (const [name, entry] of currentByName.entries()) {
    if (!baseline.has(name)) {
      addedSet.add(name);
      continue;
    }
    const baseFp = baseline.get(name);
    const currFp = entry.fingerprint ?? entry.description ?? '';
    if (entry.updated === true || (baseFp !== null && currFp && baseFp !== currFp)) {
      updatedMap.set(name, currFp || 'updated');
    }
  }

  for (const name of baseline.keys()) {
    if (!currentByName.has(name)) {
      removedSet.add(name);
    }
  }

  const prev = normalizeAlreadyAnnounced(alreadyAnnounced);
  const nextAnnounced: SkillsIndexDeltaState = {
    added: addedSet,
    updated: updatedMap,
    removed: removedSet,
  };

  const added = [...addedSet].sort();
  const updated = [...updatedMap.keys()].sort();
  const removed = [...removedSet].sort();

  const matchesPrevious =
    setsEqual(addedSet, prev.added) &&
    mapsEqual(updatedMap, prev.updated) &&
    setsEqual(removedSet, prev.removed);

  if (matchesPrevious) {
    return { changed: false, note: null, added, updated, removed, nextAnnounced };
  }

  if (added.length === 0 && updated.length === 0 && removed.length === 0) {
    return {
      changed: true,
      note: `${SKILLS_INDEX_DELTA_PREFIX}system prompt skill index is accurate again; earlier skill-change notes are superseded.]`,
      added,
      updated,
      removed,
      nextAnnounced,
    };
  }

  const formatItem = (name: string): string => {
    const entry = currentByName.get(name);
    const safeName = cleanDeltaToken(name, 64);
    const desc = entry?.description ? cleanDeltaToken(entry.description, 100) : '';
    return desc ? `${safeName} (${desc})` : safeName;
  };

  const clauses: string[] = [];
  if (added.length > 0) clauses.push(`added: ${added.map(formatItem).join(', ')}`);
  if (updated.length > 0) clauses.push(`updated: ${updated.map(formatItem).join(', ')}`);
  if (removed.length > 0) clauses.push(`removed: ${removed.map((n) => cleanDeltaToken(n, 64)).join(', ')}`);

  const note = `${SKILLS_INDEX_DELTA_PREFIX}${clauses.join('; ')}. Use load_skill({"name": "<name>"}) to read added or updated skills.]`;
  return { changed: true, note, added, updated, removed, nextAnnounced };
}

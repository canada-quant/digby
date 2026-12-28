/**
 * Same-provider multi-key rotation & failover pool.
 *
 * Self-hosted operators frequently hold multiple API keys for the same provider
 * (personal + team quota, multiple free-tier/budget keys, or multiple upstream
 * gateway keys). Setting comma- or newline-separated keys in an existing
 * `*_API_KEY` env var or custom endpoint `apiKey` field activates this pool
 * automatically with zero extra env vars:
 *
 *   - Round-robin selection across healthy (non-cooled) keys;
 *   - Automatic cooldown on HTTP 429 (rate limit, honoring `Retry-After` with
 *     strike escalation), HTTP 402 (quota/billing), and HTTP 401/403 (auth);
 *   - Immediate intra-turn failover to the next healthy key in the pool,
 *     draining failed stream handles and surfacing the most informative status
 *     when the whole pool is exhausted;
 *   - Single-key extraction (`pickProviderKey` / `providerAuthHeaders`) for
 *     non-pooled auth sites so a multi-key value never leaks as `"KEY1,KEY2"`;
 *   - Secret-safe telemetry (`providerKeyFingerprint`: 8-char SHA-256 prefix)
 *     and full-pool redaction (`redactProviderKeys`).
 *
 * Note: cooldown and round-robin state is process-local (in-memory per worker).
 */

import { createHash } from 'crypto';

export interface ProviderKeyState {
  cooldownUntil: number;
  strikes: number;
  lastStatus: number | null;
  lastUsedAt: number;
}

export interface ProviderKeyHealthEntry {
  index: number;
  fingerprint: string;
  healthy: boolean;
  cooldownUntil: number | null;
  strikes: number;
  lastStatus: number | null;
}

export interface ProviderKeyFailoverInfo {
  fingerprint: string;
  status: number;
  attempt: number;
  poolSize: number;
}

const MAX_KEYS_PER_POOL = 16;
const RATE_LIMIT_BASE_MS = 30_000;
export const RATE_LIMIT_MAX_MS = 5 * 60_000;
const BILLING_COOLDOWN_MS = 30 * 60_000;
const AUTH_COOLDOWN_MS = 60 * 60_000;
const POOL_FAILOVER_STATUSES = new Set([401, 402, 403, 429]);

const keyStates = new Map<string, ProviderKeyState>();
const roundRobinCursor = new Map<string, number>();

function stateKey(poolId: string, key: string): string {
  return `${poolId}::${providerKeyFingerprint(key)}`;
}

/** Deterministic 8-hex-char SHA-256 fingerprint — safe for logs & health UI. */
export function providerKeyFingerprint(key: string): string {
  return createHash('sha256').update(String(key || '')).digest('hex').slice(0, 8);
}

/**
 * Parse a single key or comma/newline-separated key list into a deduplicated,
 * bounded list of non-empty keys. Preserves exact order. Pure.
 */
export function parseProviderKeyPool(raw: string | readonly string[] | null | undefined): string[] {
  const parts = Array.isArray(raw)
    ? raw.flatMap((entry) => String(entry ?? '').split(/[,\r\n]+/))
    : String(raw ?? '').split(/[,\r\n]+/);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of parts) {
    const k = part.trim();
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(k);
    if (out.length >= MAX_KEYS_PER_POOL) break;
  }
  return out;
}

/** Parse HTTP `Retry-After` (delta seconds, array, or HTTP date) into bounded milliseconds. Pure. */
export function parseRetryAfterHeaderMs(raw: unknown, now: number = Date.now()): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  const first = Array.isArray(raw) ? raw[0] : raw;
  if (first === undefined || first === null) return undefined;
  const s = String(first).trim();
  if (!s) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const ms = Math.round(Number(s) * 1000);
    return Number.isFinite(ms) && ms > 0 ? Math.min(ms, RATE_LIMIT_MAX_MS) : undefined;
  }
  const parsed = Date.parse(s);
  if (Number.isFinite(parsed) && parsed > now) {
    return Math.min(parsed - now, RATE_LIMIT_MAX_MS);
  }
  return undefined;
}

/**
 * Pick the next healthy key from a pool using round-robin cursor advancement.
 * If every candidate is currently cooled, returns the non-excluded key whose
 * cooldown expires soonest so a transient outage recovers gracefully.
 */
export function selectProviderKey(
  poolId: string,
  rawKeys: string | readonly string[] | null | undefined,
  opts: { exclude?: ReadonlySet<string>; now?: number } = {},
): string | undefined {
  const keys = parseProviderKeyPool(rawKeys);
  if (keys.length === 0) return undefined;
  const exclude = opts.exclude;
  const eligible = exclude && exclude.size > 0 ? keys.filter((k) => !exclude.has(k)) : keys;
  if (eligible.length === 0) return undefined;
  if (eligible.length === 1) return eligible[0];

  const now = opts.now ?? Date.now();
  const start = (roundRobinCursor.get(poolId) ?? 0) % keys.length;

  // 1. Prefer the next healthy (non-cooled) key starting from the round-robin cursor.
  for (let offset = 0; offset < keys.length; offset += 1) {
    const idx = (start + offset) % keys.length;
    const candidate = keys[idx];
    if (exclude?.has(candidate)) continue;
    const st = keyStates.get(stateKey(poolId, candidate));
    if (!st || st.cooldownUntil <= now) {
      roundRobinCursor.set(poolId, (idx + 1) % keys.length);
      return candidate;
    }
  }

  // 2. All eligible keys are cooled: pick the one whose cooldown expires soonest.
  let bestKey = eligible[0];
  let bestUntil = keyStates.get(stateKey(poolId, bestKey))?.cooldownUntil ?? 0;
  for (let i = 1; i < eligible.length; i += 1) {
    const k = eligible[i];
    const until = keyStates.get(stateKey(poolId, k))?.cooldownUntil ?? 0;
    if (until < bestUntil) {
      bestKey = k;
      bestUntil = until;
    }
  }
  const chosenIdx = keys.indexOf(bestKey);
  if (chosenIdx >= 0) roundRobinCursor.set(poolId, (chosenIdx + 1) % keys.length);
  return bestKey;
}

/**
 * Pick one healthy key from a raw single-key or multi-key pool string.
 * Ensures non-streamed auth sites never send a raw `"KEY1,KEY2"` header.
 */
export function pickProviderKey(
  rawKeys: string | readonly string[] | null | undefined,
  poolId: string = 'default',
  opts?: { now?: number },
): string | undefined {
  const keys = parseProviderKeyPool(rawKeys);
  if (keys.length === 0) return undefined;
  if (keys.length === 1) return keys[0];
  return selectProviderKey(poolId, keys, opts) ?? keys[0];
}

/**
 * Build `Authorization: Bearer <singleKey>` plus optional extra headers from a
 * single key or multi-key pool. Keyless inputs omit Authorization cleanly.
 */
export function providerAuthHeaders(
  rawKeys: string | readonly string[] | null | undefined,
  poolId: string = 'default',
  extra?: Record<string, string>,
): Record<string, string> {
  const key = pickProviderKey(rawKeys, poolId);
  return {
    ...(key ? { Authorization: `Bearer ${key}` } : {}),
    ...(extra ?? {}),
  };
}

/**
 * Redact every key in a raw single-key or multi-key pool string (plus the raw
 * combined value and JSON-escaped variants) from diagnostic or error text. Pure.
 */
export function redactProviderKeys(
  text: string,
  rawKeys: string | null | undefined,
  replacement: string = '•••',
): string {
  if (!text || !rawKeys) return text;
  let out = text;
  const candidates = new Set<string>([rawKeys, ...parseProviderKeyPool(rawKeys)]);
  for (const key of candidates) {
    if (!key) continue;
    out = out.split(key).join(replacement);
    const escaped = JSON.stringify(key).slice(1, -1);
    if (escaped !== key) out = out.split(escaped).join(replacement);
  }
  return out;
}

/**
 * Record a rate-limit / billing / auth failure for one key in a pool.
 * On HTTP 429, respects `Retry-After` on strike 1 and escalates by strike
 * backoff (`Math.max(retryAfterMs, backoff)`) on repeat strikes so flapping
 * keys with tiny Retry-After headers still back off cleanly.
 */
export function noteProviderKeyFailure(
  poolId: string,
  key: string,
  status: number,
  retryAfterMs?: number,
  now: number = Date.now(),
): ProviderKeyState {
  const sk = stateKey(poolId, key);
  const prev = keyStates.get(sk);
  const strikes = (prev?.strikes ?? 0) + 1;

  let cooldownMs: number;
  if (status === 401 || status === 403) {
    cooldownMs = AUTH_COOLDOWN_MS;
  } else if (status === 402) {
    cooldownMs = BILLING_COOLDOWN_MS;
  } else {
    const backoff = Math.min(RATE_LIMIT_MAX_MS, RATE_LIMIT_BASE_MS * Math.pow(2, Math.min(strikes - 1, 4)));
    if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
      const clamped = Math.min(retryAfterMs, RATE_LIMIT_MAX_MS);
      cooldownMs = strikes > 1 ? Math.max(clamped, backoff) : Math.max(clamped, 1_000);
    } else {
      cooldownMs = backoff;
    }
  }

  const next: ProviderKeyState = {
    cooldownUntil: now + cooldownMs,
    strikes,
    lastStatus: status,
    lastUsedAt: now,
  };
  keyStates.set(sk, next);
  return next;
}

/** Clear strikes and cooldown once a key succeeds. */
export function noteProviderKeySuccess(poolId: string, key: string, now: number = Date.now()): void {
  const sk = stateKey(poolId, key);
  keyStates.set(sk, {
    cooldownUntil: 0,
    strikes: 0,
    lastStatus: 200,
    lastUsedAt: now,
  });
}

/**
 * Pick the most informative HTTP error when an entire key pool fails:
 * prefers HTTP 429 (largest Retry-After), then 402 (billing), then 5xx,
 * then 401/403, then the last error. Pure.
 */
export function selectBestPoolError(errors: readonly any[]): any {
  if (errors.length <= 1) return errors[0];
  const rank = (err: any): [number, number] => {
    const st = Number(err?.response?.status ?? 0);
    const ra = parseRetryAfterHeaderMs(err?.response?.headers?.['retry-after']) ?? 0;
    if (st === 429) return [4, ra];
    if (st === 402) return [3, ra];
    if (st >= 500 && st < 600) return [2, ra];
    if (st === 401 || st === 403) return [1, ra];
    return [0, ra];
  };
  let best = errors[0];
  let bestRank = rank(best);
  for (let i = 1; i < errors.length; i += 1) {
    const r = rank(errors[i]);
    if (r[0] > bestRank[0] || (r[0] === bestRank[0] && r[1] > bestRank[1])) {
      best = errors[i];
      bestRank = r;
    }
  }
  return best;
}

function drainFailedResponseStream(err: any): void {
  const data = err?.response?.data;
  if (!data || typeof data !== 'object') return;
  try {
    if (typeof data.destroy === 'function') data.destroy();
    else if (typeof data.resume === 'function') data.resume();
  } catch {
    // best-effort cleanup of failed stream handle
  }
}

async function executePooled<T>(
  keys: string[],
  opts: {
    poolId: string;
    parseRetryAfter?: (err: any) => number | undefined;
    onFailover?: (info: ProviderKeyFailoverInfo) => void;
    now?: () => number;
  },
  runAttempt: (apiKey: string | undefined) => Promise<T>,
): Promise<T> {
  const tried = new Set<string>();
  const poolErrors: any[] = [];
  const nowFn = opts.now ?? Date.now;

  for (let attempt = 0; attempt < keys.length; attempt += 1) {
    const picked = selectProviderKey(opts.poolId, keys, { exclude: tried, now: nowFn() });
    if (!picked) break;
    tried.add(picked);
    try {
      const result = await runAttempt(picked);
      noteProviderKeySuccess(opts.poolId, picked, nowFn());
      return result;
    } catch (err: any) {
      const status = Number(err?.response?.status ?? 0);
      if (POOL_FAILOVER_STATUSES.has(status)) {
        poolErrors.push(err);
        const retryAfterMs = opts.parseRetryAfter
          ? opts.parseRetryAfter(err)
          : parseRetryAfterHeaderMs(err?.response?.headers?.['retry-after'], nowFn());
        noteProviderKeyFailure(opts.poolId, picked, status, retryAfterMs, nowFn());
        if (attempt + 1 < keys.length) {
          drainFailedResponseStream(err);
          opts.onFailover?.({
            fingerprint: providerKeyFingerprint(picked),
            status,
            attempt: attempt + 1,
            poolSize: keys.length,
          });
          continue;
        }
        throw selectBestPoolError(poolErrors);
      }
      throw err;
    }
  }
  throw selectBestPoolError(poolErrors);
}

/**
 * Execute an HTTP call with intra-turn multi-key rotation and failover on
 * HTTP 401 / 402 / 403 / 429. For single-key or keyless providers, returns
 * `runAttempt(keys[0])` directly without an extra async wrapper tick.
 */
export function executeWithProviderKeyPool<T>(
  opts: {
    poolId: string;
    rawKeys: string | readonly string[] | null | undefined;
    parseRetryAfter?: (err: any) => number | undefined;
    onFailover?: (info: ProviderKeyFailoverInfo) => void;
    now?: () => number;
  },
  runAttempt: (apiKey: string | undefined) => Promise<T>,
): Promise<T> {
  const keys = parseProviderKeyPool(opts.rawKeys);
  if (keys.length <= 1) {
    return runAttempt(keys[0]);
  }
  return executePooled(keys, opts, runAttempt);
}

/** Secret-safe health snapshot for diagnostics / admin status. */
export function providerKeyPoolSnapshot(
  poolId: string,
  rawKeys: string | readonly string[] | null | undefined,
  now: number = Date.now(),
): ProviderKeyHealthEntry[] {
  const keys = parseProviderKeyPool(rawKeys);
  return keys.map((key, index) => {
    const st = keyStates.get(stateKey(poolId, key));
    const cooled = !!st && st.cooldownUntil > now;
    return {
      index,
      fingerprint: providerKeyFingerprint(key),
      healthy: !cooled,
      cooldownUntil: cooled ? st!.cooldownUntil : null,
      strikes: st?.strikes ?? 0,
      lastStatus: st?.lastStatus ?? null,
    };
  });
}

/** Test-only reset hook. */
export function __resetProviderKeyPoolForTests(): void {
  keyStates.clear();
  roundRobinCursor.clear();
}

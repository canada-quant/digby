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
 *   - Automatic cooldown on HTTP 429 (rate limit, honoring `Retry-After`),
 *     HTTP 402 (quota/billing), and HTTP 401/403 (auth failure);
 *   - Immediate intra-turn failover to the next healthy key in the pool;
 *   - Secret-safe telemetry (`providerKeyFingerprint`: 8-char SHA-256 prefix —
 *     raw keys are never logged or serialized).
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

const MAX_KEYS_PER_POOL = 16;
const RATE_LIMIT_BASE_MS = 30_000;
const RATE_LIMIT_MAX_MS = 5 * 60_000;
const BILLING_COOLDOWN_MS = 30 * 60_000;
const AUTH_COOLDOWN_MS = 60 * 60_000;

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

/** Parse HTTP `Retry-After` (delta seconds or HTTP date) into bounded milliseconds. Pure. */
export function parseRetryAfterHeaderMs(raw: unknown, now: number = Date.now()): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  const s = String(raw).trim();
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

/** Record a rate-limit / billing / auth failure for one key in a pool. */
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
    // 429 or transient quota: respect Retry-After if supplied, else escalate 30s -> 60s -> 120s -> 240s (capped 5m)
    const backoff = Math.min(RATE_LIMIT_MAX_MS, RATE_LIMIT_BASE_MS * Math.pow(2, Math.min(strikes - 1, 4)));
    cooldownMs = retryAfterMs !== undefined ? Math.max(retryAfterMs, 1_000) : backoff;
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

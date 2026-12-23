/**
 * Stream & transport hardening primitives for model turns:
 *
 *   1. `RunawayStreamWatch` + `isRepetitionDominated` + `isRunawayRepetition`:
 *      Periodic-run anchor expansion + `DISTINCT_LINE_RATIO = 0.5` SQL/CSV/table
 *      false-positive guard for both visible content and reasoning channels.
 *   2. `sweepDeadPoolSockets(agent)` + `createLivenessHttpAgents()`:
 *      Pre-turn sweep of destroyed / `readableEnded` / half-closed `CLOSE-WAIT`
 *      idle sockets from Node `http.Agent` / `https.Agent` pools before reuse.
 *   3. `RejectedThinkingTracker` + `isAnthropicThinkingSignatureRejection`:
 *      SHA-256 fingerprinting of provider-rejected Anthropic `thinking` /
 *      `redacted_thinking` blocks per session and copy-on-write stripping on
 *      replay without mutating canonical transcript history.
 *   4. `EmptyResponseGuard` + `emptyRetryBudget`:
 *      2 consecutive proven 0-output+0-reasoning empties for `(model, endpoint, finishReason)`
 *      → fast-failover; cost-aware retry budget cuts retries 3 → 1 when input cost >= $0.25.
 */

import * as crypto from 'crypto';
import * as http from 'http';
import * as https from 'https';
import type * as net from 'net';

// ── 1. Dual-Channel RunawayStreamWatch with SQL/CSV/Table Guard ──────────────

export const MIN_FRAGMENT_LENGTH = 400;
export const REPEAT_WINDOW = 60;
export const MIN_REPEAT_COUNT = 5;
export const DOMINANCE_RATIO = 0.5;
export const DISTINCT_LINE_RATIO = 0.5;
export const STOP_PATH_MIN_CHARS = 16_000;
export const STREAM_TAIL_CHARS = 4 * STOP_PATH_MIN_CHARS;

const MAX_ANCHOR_SAMPLES = 32;
const MAX_ANCHOR_MATCHES = 8;

function lineRepetitionDominated(text: string, n: number): boolean {
  const counts = new Map<string, number>();
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const norm = lines[i].trim();
    if (!norm) continue;
    const c = (counts.get(norm) ?? 0) + 1;
    counts.set(norm, c);
    if (c >= MIN_REPEAT_COUNT && c * norm.length >= n * DOMINANCE_RATIO) {
      return true;
    }
  }
  return false;
}

function windowCountDominated(text: string, n: number): boolean {
  const needed = Math.max(MIN_REPEAT_COUNT, Math.ceil((n * DOMINANCE_RATIO) / REPEAT_WINDOW));
  const counts = new Map<string, number>();
  const limit = n - REPEAT_WINDOW;
  for (let i = 0; i <= limit; i++) {
    const key = text.slice(i, i + REPEAT_WINDOW);
    const c = (counts.get(key) ?? 0) + 1;
    if (c >= needed) return true;
    counts.set(key, c);
  }
  return false;
}

function expandPeriodicRun(
  text: string,
  n: number,
  start: number,
  period: number,
  matched: number,
): [number, number] {
  let left = start;
  while (left > 0 && text.charCodeAt(left - 1) === text.charCodeAt(left - 1 + period)) {
    left -= 1;
  }
  let right = start + matched;
  while (right + period < n && text.charCodeAt(right) === text.charCodeAt(right + period)) {
    right += 1;
  }
  return [left, right + period];
}

function periodicRunDominated(text: string, n: number): boolean {
  const maxStart = n - REPEAT_WINDOW;
  if (maxStart < 1) return false;

  const sampleStep = Math.max(1, Math.floor((maxStart + MAX_ANCHOR_SAMPLES - 2) / (MAX_ANCHOR_SAMPLES - 1)));
  const sampleStarts: number[] = [];
  for (let pos = 0; pos <= maxStart; pos += sampleStep) {
    sampleStarts.push(pos);
  }
  if (sampleStarts[sampleStarts.length - 1] !== maxStart) {
    sampleStarts.push(maxStart);
  }

  const rejected: Array<[number, number, number]> = [];
  for (const start of sampleStarts) {
    const anchor = text.slice(start, start + REPEAT_WINDOW);
    let searchFrom = start + 1;
    for (let attempt = 0; attempt < MAX_ANCHOR_MATCHES; attempt++) {
      const match = text.indexOf(anchor, searchFrom);
      if (match < 0) break;
      const period = match - start;
      searchFrom = match + 1;
      if (rejected.some(([lo, hi, p]) => lo <= start && start < hi && period % p === 0)) {
        continue;
      }
      const [left, right] = expandPeriodicRun(text, n, start, period, REPEAT_WINDOW);
      const span = right - left;
      if (span >= MIN_REPEAT_COUNT * period && span >= n * DOMINANCE_RATIO) {
        return true;
      }
      rejected.push([left, right, period]);
    }
  }
  return false;
}

/**
 * True when a contiguous run of at least 5 repetitions covers >= 50% of `text`.
 * Combines fast line-count scan, sliding 60-char window scan, and anchor-expanded
 * exact periodic run detection.
 */
export function isRepetitionDominated(text: string): boolean {
  if (typeof text !== 'string') return false;
  const n = text.length;
  if (n < MIN_FRAGMENT_LENGTH) return false;
  if (lineRepetitionDominated(text, n)) return true;
  return windowCountDominated(text, n) || periodicRunDominated(text, n);
}

/**
 * SQL / CSV / markdown-table false-positive guard: returns `true` when multi-line
 * text (>= 5 non-empty lines) has more than `DISTINCT_LINE_RATIO` (50%) unique lines.
 * Distinct batch rows (`INSERT INTO ...`, CSV records, table rows) share long prefixes
 * that trip substring window scans, but each row is distinct; a true degeneration loop
 * re-emits the same lines over and over.
 */
export function hasHighDistinctLineRatio(text: string, ratio = DISTINCT_LINE_RATIO): boolean {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < MIN_REPEAT_COUNT) return false;
  return new Set(lines).size > lines.length * ratio;
}

/**
 * Stricter runaway-repetition predicate: requires `isRepetitionDominated(text)` AND,
 * when the text has line structure (>= 5 non-empty lines), at most `DISTINCT_LINE_RATIO`
 * (50%) of its non-empty lines may be distinct.
 */
export function isRunawayRepetition(text: string): boolean {
  if (!isRepetitionDominated(text)) return false;
  return !hasHighDistinctLineRatio(text, DISTINCT_LINE_RATIO);
}

export interface RunawayStreamWatchOptions {
  /** Minimum accumulated chars before the first check runs (default 16,000). */
  minChars?: number;
  /** Tail window retained and inspected per check (default 64,000). */
  tailChars?: number;
}

/**
 * Streaming runaway detector for a single channel (visible content OR reasoning).
 * Checks start at `minChars` (default 16 KB) and double stride up to `tailChars`
 * (default 64 KB), trimming held text to `tailChars` so memory and total work remain O(N).
 */
export class RunawayStreamWatch {
  private parts: string[] = [];
  private chars = 0;
  private nextCheck: number;
  private hasTripped = false;
  private readonly minChars: number;
  private readonly tailChars: number;

  constructor(opts?: RunawayStreamWatchOptions) {
    this.minChars =
      typeof opts?.minChars === 'number' && Number.isFinite(opts.minChars) && opts.minChars >= MIN_FRAGMENT_LENGTH
        ? Math.floor(opts.minChars)
        : STOP_PATH_MIN_CHARS;
    this.tailChars =
      typeof opts?.tailChars === 'number' && Number.isFinite(opts.tailChars) && opts.tailChars >= this.minChars
        ? Math.floor(opts.tailChars)
        : Math.max(STREAM_TAIL_CHARS, this.minChars * 2);
    this.nextCheck = this.minChars;
  }

  get totalChars(): number {
    return this.chars;
  }

  get tripped(): boolean {
    return this.hasTripped;
  }

  feed(delta: string): boolean {
    if (!delta) return false;
    if (this.hasTripped) return true;
    this.parts.push(delta);
    this.chars += delta.length;
    if (this.chars < this.nextCheck) return false;

    this.nextCheck = this.chars + Math.min(this.chars, this.tailChars);
    const joined = this.parts.join('');
    const tail = joined.length > this.tailChars ? joined.slice(-this.tailChars) : joined;
    this.parts = [tail];
    if (isRunawayRepetition(tail)) {
      this.hasTripped = true;
      return true;
    }
    return false;
  }

  reset(): void {
    this.parts = [];
    this.chars = 0;
    this.nextCheck = this.minChars;
    this.hasTripped = false;
  }
}

// ── 2. Pre-Turn CLOSE-WAIT / Dead Pool Socket Sweep ──────────────────────────

export interface PoolSweepResult {
  swept: number;
  inspected: number;
}

type InspectableSocket = Partial<net.Socket> & {
  closed?: boolean;
  readyState?: string;
  destroy?: () => void;
};

function isSocketDeadOrHalfClosed(sock: InspectableSocket | null | undefined): boolean {
  if (!sock || typeof sock !== 'object') return true;
  if (sock.destroyed === true) return true;
  if (sock.closed === true) return true;
  // Remote peer sent FIN while socket sat idle in pool → TCP CLOSE-WAIT.
  if (sock.readableEnded === true) return true;
  if (sock.writableEnded === true) return true;
  if (sock.readyState === 'closed' || sock.readyState === 'writeOnly' || sock.readyState === 'readOnly') {
    return true;
  }
  return false;
}

/**
 * Inspect `agent.freeSockets` and destroy/evict any destroyed, `readableEnded`,
 * or half-closed (`CLOSE-WAIT`) idle sockets before reuse. Never throws.
 */
export function sweepDeadPoolSockets(agent: { freeSockets?: NodeJS.ReadOnlyDict<net.Socket[]> } | null | undefined): PoolSweepResult {
  let swept = 0;
  let inspected = 0;
  const freeSockets = agent?.freeSockets as Record<string, InspectableSocket[] | undefined> | undefined;
  if (!freeSockets || typeof freeSockets !== 'object') return { swept, inspected };

  for (const key of Object.keys(freeSockets)) {
    const bucket = freeSockets[key];
    if (!Array.isArray(bucket)) continue;
    const alive: InspectableSocket[] = [];
    for (const sock of bucket) {
      inspected += 1;
      if (isSocketDeadOrHalfClosed(sock)) {
        swept += 1;
        try { sock?.destroy?.(); } catch { /* socket already torn down */ }
      } else {
        alive.push(sock);
      }
    }
    if (alive.length === 0) {
      delete freeSockets[key];
    } else if (alive.length !== bucket.length) {
      freeSockets[key] = alive;
    }
  }

  return { swept, inspected };
}

export interface LivenessHttpAgents {
  httpAgent: http.Agent;
  httpsAgent: https.Agent;
  sweep(): PoolSweepResult;
  destroy(): void;
}

export interface LivenessHttpAgentsOptions {
  keepAliveMsecs?: number;
  maxSockets?: number;
  maxFreeSockets?: number;
}

/** Create keep-alive Node `http.Agent` + `https.Agent` pair with pre-turn dead-socket sweeping. */
export function createLivenessHttpAgents(opts?: LivenessHttpAgentsOptions): LivenessHttpAgents {
  const shared: http.AgentOptions = {
    keepAlive: true,
    keepAliveMsecs: opts?.keepAliveMsecs ?? 30_000,
    maxSockets: opts?.maxSockets ?? 128,
    maxFreeSockets: opts?.maxFreeSockets ?? 32,
  };
  const httpAgent = new http.Agent(shared);
  const httpsAgent = new https.Agent(shared);

  return {
    httpAgent,
    httpsAgent,
    sweep(): PoolSweepResult {
      const a = sweepDeadPoolSockets(httpAgent);
      const b = sweepDeadPoolSockets(httpsAgent);
      return { swept: a.swept + b.swept, inspected: a.inspected + b.inspected };
    },
    destroy(): void {
      try { httpAgent.destroy(); } catch { /* ignore */ }
      try { httpsAgent.destroy(); } catch { /* ignore */ }
    },
  };
}

let sharedCodingAgents: LivenessHttpAgents | null = null;

/** Lazy singleton HTTP/HTTPS agents used by `runModelTurn` so pre-turn sweeps run on the active pool. */
export function getCodingHttpAgents(): LivenessHttpAgents {
  if (!sharedCodingAgents) {
    sharedCodingAgents = createLivenessHttpAgents();
  }
  return sharedCodingAgents;
}

// ── 3. Anthropic Signed-Thinking Rejection Fingerprinting ────────────────────

const THINKING_BLOCK_TYPES = new Set(['thinking', 'redacted_thinking']);
const THINKING_CARRIER_KEYS = ['content', 'reasoning_details', 'anthropic_content_blocks', '_anthropic_content_blocks'] as const;

const ANTHROPIC_THINKING_SIGNATURE_REJECT_RE =
  /(?:(?:invalid|missing|corrupt(?:ed)?|mismatch(?:ed)?|modified|tampered|malformed|expired).{0,80}(?:thinking|redacted_thinking).{0,40}signature|signature.{0,60}(?:thinking|redacted_thinking)|(?:thinking|redacted_thinking)\s+blocks?.{0,60}(?:cannot\s+be\s+modified|must\s+not\s+be\s+modified|invalid\s+signature|signature\s+(?:is\s+)?invalid|signature\s+mismatch))/i;

/** Detect provider HTTP 400 errors rejecting replayed Anthropic `thinking` / `redacted_thinking` signatures. */
export function isAnthropicThinkingSignatureRejection(detail: string, rawBody?: string): boolean {
  const haystack = rawBody && rawBody.length > detail.length ? `${detail}\n${rawBody}` : detail;
  if (!haystack) return false;
  return ANTHROPIC_THINKING_SIGNATURE_REJECT_RE.test(haystack);
}

/** Deterministic SHA-256 fingerprint for a signed `thinking` or `redacted_thinking` block, or `null`. */
export function fingerprintThinkingBlock(block: unknown): string | null {
  if (!block || typeof block !== 'object') return null;
  const b = block as Record<string, unknown>;
  const kind = b.type;
  if (typeof kind !== 'string' || !THINKING_BLOCK_TYPES.has(kind)) return null;
  const opaque = kind === 'thinking' ? b.signature : b.data;
  if (opaque === undefined || opaque === null || opaque === '') return null;
  const payload = typeof opaque === 'string' ? opaque : JSON.stringify(opaque);
  return crypto.createHash('sha256').update(`${kind}\0${payload}`, 'utf8').digest('hex');
}

function collectReadableThinkingText(message: Record<string, unknown>): string | null {
  const texts: string[] = [];
  for (const key of THINKING_CARRIER_KEYS) {
    const carrier = message[key];
    if (!Array.isArray(carrier)) continue;
    for (const block of carrier) {
      if (block && typeof block === 'object' && (block as any).type === 'thinking' && typeof (block as any).thinking === 'string' && (block as any).thinking) {
        texts.push((block as any).thinking);
      }
    }
  }
  return texts.length > 0 ? texts.join('\n\n') : null;
}

const MAX_TRACKED_SESSIONS = 512;
const MAX_FINGERPRINTS_PER_SESSION = 1024;

/**
 * Per-session tracker of provider-rejected Anthropic `thinking` / `redacted_thinking`
 * block fingerprints. Strips rejected blocks copy-on-write on replay without ever
 * mutating the caller's canonical transcript messages or nested block arrays.
 */
export class RejectedThinkingTracker {
  private readonly bySession = new Map<string, Set<string>>();

  hasRejected(sessionKey: string): boolean {
    const set = this.bySession.get(sessionKey);
    return !!set && set.size > 0;
  }

  getFingerprints(sessionKey: string): ReadonlySet<string> {
    return this.bySession.get(sessionKey) ?? new Set<string>();
  }

  /** Fingerprint every signed thinking / redacted_thinking block in `messages` for `sessionKey`. */
  rememberRejected(sessionKey: string, messages: readonly unknown[]): number {
    if (!sessionKey || !Array.isArray(messages)) return 0;
    const found: string[] = [];
    for (const msg of messages) {
      if (!msg || typeof msg !== 'object') continue;
      const rec = msg as Record<string, unknown>;
      for (const key of THINKING_CARRIER_KEYS) {
        const carrier = rec[key];
        if (!Array.isArray(carrier)) continue;
        for (const block of carrier) {
          const fp = fingerprintThinkingBlock(block);
          if (fp) found.push(fp);
        }
      }
    }
    if (found.length === 0) return 0;

    let set = this.bySession.get(sessionKey);
    if (!set) {
      if (this.bySession.size >= MAX_TRACKED_SESSIONS) {
        const oldest = this.bySession.keys().next().value;
        if (oldest !== undefined) this.bySession.delete(oldest);
      }
      set = new Set<string>();
      this.bySession.set(sessionKey, set);
    }
    let added = 0;
    for (const fp of found) {
      if (set.size >= MAX_FINGERPRINTS_PER_SESSION) break;
      if (!set.has(fp)) {
        set.add(fp);
        added += 1;
      }
    }
    return added;
  }

  /**
   * Copy-on-write strip of rejected thinking blocks from `messages`.
   * Canonical input messages and arrays are NEVER mutated.
   * When `opts.stripAllIfEmpty` is true and no fingerprints are tracked for `sessionKey`,
   * strips all thinking/redacted_thinking blocks on this retry copy only without poisoning the session.
   */
  stripRejected<T = any>(
    sessionKey: string,
    messages: readonly T[],
    opts?: { stripAllIfEmpty?: boolean },
  ): { messages: T[]; removed: number } {
    if (!Array.isArray(messages)) return { messages: [], removed: 0 };
    const rejected = this.bySession.get(sessionKey);
    const stripAll = (!rejected || rejected.size === 0) && opts?.stripAllIfEmpty === true;
    if ((!rejected || rejected.size === 0) && !stripAll) {
      return { messages: messages.slice(), removed: 0 };
    }

    let totalRemoved = 0;
    const out: T[] = new Array(messages.length);

    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      if (!msg || typeof msg !== 'object') {
        out[i] = msg;
        continue;
      }
      const rec = msg as Record<string, unknown>;
      let msgRemoved = 0;
      let cloned: Record<string, unknown> | null = null;
      const mirror = rec.role === 'assistant' ? collectReadableThinkingText(rec) : null;

      for (const key of THINKING_CARRIER_KEYS) {
        const carrier = rec[key];
        if (!Array.isArray(carrier)) continue;

        let carrierChanged = false;
        const kept: unknown[] = [];
        for (const block of carrier) {
          const isThinking =
            !!block &&
            typeof block === 'object' &&
            typeof (block as any).type === 'string' &&
            THINKING_BLOCK_TYPES.has((block as any).type);
          const fp = isThinking ? fingerprintThinkingBlock(block) : null;
          const shouldDrop = isThinking && (stripAll || (fp !== null && rejected!.has(fp)));
          if (shouldDrop) {
            carrierChanged = true;
            msgRemoved += 1;
          } else {
            kept.push(block);
          }
        }

        if (carrierChanged) {
          if (!cloned) cloned = { ...rec };
          if (key === 'content') {
            cloned.content = kept;
          } else if (kept.length > 0) {
            cloned[key] = kept;
          } else {
            delete cloned[key];
          }
        }
      }

      // Drop unsigned readable mirror matching the stripped signed thinking block
      if (msgRemoved > 0 && cloned && mirror) {
        for (const mirrorKey of ['reasoning', 'reasoning_content'] as const) {
          if (cloned[mirrorKey] === mirror) {
            delete cloned[mirrorKey];
          }
        }
      }

      totalRemoved += msgRemoved;
      out[i] = (cloned ?? msg) as T;
    }

    return { messages: out, removed: totalRemoved };
  }

  clear(sessionKey?: string): void {
    if (sessionKey === undefined) this.bySession.clear();
    else this.bySession.delete(sessionKey);
  }
}

export const defaultRejectedThinkingTracker = new RejectedThinkingTracker();

// ── 4. Cost-Aware Empty-Response Guard ───────────────────────────────────────

export const DEFAULT_EMPTY_RETRY_BUDGET = 3;
export const REDUCED_EMPTY_RETRY_BUDGET = 1;
export const DEFAULT_EMPTY_COST_THRESHOLD_USD = 0.25;

/**
 * Cost-aware empty-response retry budget: drops from 3 → 1 when the estimated
 * input cost of a single empty attempt is >= `thresholdUsd` (default $0.25).
 * Fails open to 3 when cost is unknown, null, non-finite, or below threshold.
 */
export function emptyRetryBudget(
  estimatedInputCostUsd: number | null | undefined,
  thresholdUsd = DEFAULT_EMPTY_COST_THRESHOLD_USD,
): number {
  const safeThreshold =
    typeof thresholdUsd === 'number' && Number.isFinite(thresholdUsd) && thresholdUsd > 0
      ? thresholdUsd
      : DEFAULT_EMPTY_COST_THRESHOLD_USD;
  if (
    typeof estimatedInputCostUsd === 'number' &&
    Number.isFinite(estimatedInputCostUsd) &&
    estimatedInputCostUsd >= safeThreshold
  ) {
    return REDUCED_EMPTY_RETRY_BUDGET;
  }
  return DEFAULT_EMPTY_RETRY_BUDGET;
}

export interface EmptyAttemptRecord {
  model: string;
  endpoint: string;
  finishReason: string;
  usagePresent: boolean;
  promptTokens?: number;
  completionTokens?: number;
  reasoningTokens?: number;
  observedContent?: boolean;
  observedReasoning?: boolean;
  estimatedInputCostUsd?: number | null;
}

export interface EmptyGuardDecision {
  deterministicFailover: boolean;
  retryBudget: number;
  streakCount: number;
  streakCostUsd: number;
}

interface StoredEmptyAttempt {
  signature: string;
  usagePresent: boolean;
  zeroOutput: boolean;
  observedGeneration: boolean;
}

/**
 * Tracks consecutive empty responses within a single retry streak:
 *   - 2 consecutive proven 0-output + 0-reasoning empties for the same
 *     `(model, endpoint, finishReason)` → `deterministicFailover: true` (skip remaining retries).
 *   - Cost-aware budget reduces retries 3 → 1 when `estimatedInputCostUsd >= $0.25`.
 */
export class EmptyResponseGuard {
  private attempts: StoredEmptyAttempt[] = [];
  private accumulatedCostUsd = 0;
  private readonly costThresholdUsd: number;

  constructor(opts?: { costThresholdUsd?: number }) {
    this.costThresholdUsd =
      typeof opts?.costThresholdUsd === 'number' && Number.isFinite(opts.costThresholdUsd) && opts.costThresholdUsd > 0
        ? opts.costThresholdUsd
        : DEFAULT_EMPTY_COST_THRESHOLD_USD;
  }

  record(attempt: EmptyAttemptRecord): EmptyGuardDecision {
    const signature = `${attempt.model || ''}\0${attempt.endpoint || ''}\0${attempt.finishReason || ''}`;
    const promptTokens = typeof attempt.promptTokens === 'number' && Number.isFinite(attempt.promptTokens) ? attempt.promptTokens : 0;
    const completionTokens = typeof attempt.completionTokens === 'number' && Number.isFinite(attempt.completionTokens) ? attempt.completionTokens : 0;
    const reasoningTokens = typeof attempt.reasoningTokens === 'number' && Number.isFinite(attempt.reasoningTokens) ? attempt.reasoningTokens : 0;
    const observedGeneration = Boolean(attempt.observedContent || attempt.observedReasoning);

    // Usage is only authoritative when present AND promptTokens > 0 (some proxies return all-zero dummy usage).
    const validUsage = Boolean(attempt.usagePresent && promptTokens > 0);
    const zeroOutput = validUsage && (completionTokens + reasoningTokens) === 0 && !observedGeneration;

    this.attempts.push({
      signature,
      usagePresent: validUsage,
      zeroOutput,
      observedGeneration,
    });

    if (typeof attempt.estimatedInputCostUsd === 'number' && Number.isFinite(attempt.estimatedInputCostUsd) && attempt.estimatedInputCostUsd > 0) {
      this.accumulatedCostUsd += attempt.estimatedInputCostUsd;
    }

    return {
      deterministicFailover: this.isDeterministicEmpty(),
      retryBudget: emptyRetryBudget(attempt.estimatedInputCostUsd, this.costThresholdUsd),
      streakCount: this.attempts.length,
      streakCostUsd: this.accumulatedCostUsd,
    };
  }

  isDeterministicEmpty(): boolean {
    if (this.attempts.length < 2) return false;
    const sig = this.attempts[0].signature;
    if (!this.attempts.every((a) => a.signature === sig)) return false;
    const usageProvesEmpty = this.attempts.every((a) => a.usagePresent && a.zeroOutput);
    const noUsageProvesEmpty = this.attempts.every((a) => !a.usagePresent && !a.observedGeneration);
    return usageProvesEmpty || noUsageProvesEmpty;
  }

  get streakCount(): number {
    return this.attempts.length;
  }

  get streakCostUsd(): number {
    return this.accumulatedCostUsd;
  }

  reset(): void {
    this.attempts = [];
    this.accumulatedCostUsd = 0;
  }
}

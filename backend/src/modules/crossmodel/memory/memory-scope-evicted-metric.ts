/**
 * memory_scope_evicted row writer with OBS-1g PER-KEY COALESCING + VALUE
 * ACCUMULATION (goal bce3c529, todo a0923332, 2026-12-01).
 *
 * Measured 12-01 (baseline probe-bce3c529-baseline.js, box-A backend
 * container, receipt 718af6f4): 916 rows/24h, value-sum 21,680 rows deleted
 * (avg 23.6/emit) — one row per `enforceScopeCap` sweep with `deleted>0`, and
 * a capped SESSION scope sweeps TWICE per memStore (source_cap + hard_ceiling,
 * applyStoreCap), so a long-running capped session emits on every WRITE (chat
 * 359251eb: 22 rows/3h; top scopes 189/126/115 rows/24h). That is the churn.
 *
 * The recipe (docs/FRAMEWORK_BACKLOG.md §OBS-1g, mirroring the OBS-1
 * rag_embed_call / web_fetch_path / async_tool_calls_observe /
 * agent_events_retention seams):
 *   - 1-in-N per (scopeType:scopeId:source:reason) KEY — the first row per
 *     key always lands (a newly-capped scope is immediately visible), then
 *     every Nth. Keyed, not global, so heavy scopes do not starve quiet ones.
 *   - VALUE ACCUMULATION: readers of this kind SUM `value`
 *     (scripts/ec2-ops/playbook.sh :2691-2694, audit-live-state.js :783/:1145)
 *     — suppressed `deleted` counts roll into the NEXT emitted row's value
 *     instead of vanishing, so those sums stay exact. Bounded tail-loss: at
 *     most one window of suppressed counts if a scope goes silent mid-window
 *     (OTLP keeps the exact total — see the tap below).
 *   - Mass-eviction anomaly rows (deleted >= MEMORY_SCOPE_EVICTED_MASS_ROWS,
 *     ~4x the 23.6 steady average) AND archiveFailed sweeps (rows deleted but
 *     NOT archived — a data-loss class) land UNTOUCHED and UNSTAMPED —
 *     anomalies are never sampled, and an unstamped row stays flag-able by
 *     the OBS-2 aware detector.
 *   - Suppressed events tap OTLP EVENTS-ONLY (review M1: the accumulated
 *     value rides the NEXT emitted row's own recordLoopMetric tap — tapping
 *     the suppressed value here too would double-count
 *     digby.loop_metric.value) so the event counter stays exact while
 *     loop_metrics stops carrying the churn; emitted rows carry
 *     `meta.sampledEvery` so the OBS-2 runaway
 *     detector (fleet-evolution.service.ts, ANY of the newest 20 rows
 *     stamped >= 2) stops re-flagging the kind.
 *   - Kill switch: MEMORY_SCOPE_EVICTED_METRIC_SAMPLE_EVERY (default 10; set
 *     1 on the box env = byte-identical full fidelity, every row lands).
 */
import { recordLoopMetric, LOOP_METRIC_KINDS } from '../../digby/platform/loop-metrics.service';

export const MEMORY_SCOPE_EVICTED_SAMPLE_EVERY = 10;
/** >= this many rows deleted in ONE sweep = a mass eviction (scope surgery:
 *  a cap change, a tier flip) — lands immediately, unstamped. */
export const MEMORY_SCOPE_EVICTED_MASS_ROWS = 100;
/** Slots are keyed per (scopeType:scopeId:source:reason) — bounded by live
 *  scopes x sources; this is a hard stop against pathological growth. */
const MEMORY_SCOPE_EVICTED_MAX_KEYS = 10_000;

let memoryScopeEvictedSampleEvery = MEMORY_SCOPE_EVICTED_SAMPLE_EVERY;
const memoryScopeEvictedSlots = new Map<string, { seq: number; pending: number }>();

/** Test seam (the OBS-1g sampling pins assert full-fidelity row shapes):
 *  1 = every row lands exactly as before coalescing. */
export function __setMemoryScopeEvictedSampleEveryForTest(n: number): void {
  memoryScopeEvictedSampleEvery = Math.max(1, Math.floor(n) || 1);
  memoryScopeEvictedSlots.clear();
}

function resolvedSampleEvery(env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env): number {
  const raw = Number.parseInt(String(env?.MEMORY_SCOPE_EVICTED_METRIC_SAMPLE_EVERY ?? ''), 10);
  return Number.isFinite(raw) && raw >= 1 ? raw : memoryScopeEvictedSampleEvery;
}

export function recordMemoryScopeEvictedMetric(input: {
  sessionId: string | undefined;
  scopeType: string;
  scopeId: string;
  source?: string | undefined;
  reason: string;
  cap: number;
  /** Rows this sweep evicted (the DELETE / archive-move count). */
  deleted: number;
  /** Kind-dependent extra meta (minAgeHours / hitAware / tiered / archived /
   *  archiveFailed) — passed through verbatim on emitted rows. */
  extraMeta?: Record<string, unknown>;
}): void {
  const every = resolvedSampleEvery();
  const sampled = every > 1;
  const key = `${input.scopeType}:${input.scopeId}:${input.source ?? ''}:${input.reason}`;
  let slot = memoryScopeEvictedSlots.get(key);
  if (memoryScopeEvictedSlots.size >= MEMORY_SCOPE_EVICTED_MAX_KEYS) {
    // Review minor-1: bound the map WITHOUT silently dropping live state —
    // evict only SETTLED slots (pending === 0) first; a hard clear is the
    // pathological last resort (every slot carrying pending counts).
    for (const [k, v] of memoryScopeEvictedSlots) {
      if (k !== key && v.pending === 0) memoryScopeEvictedSlots.delete(k);
    }
    if (memoryScopeEvictedSlots.size >= MEMORY_SCOPE_EVICTED_MAX_KEYS) {
      memoryScopeEvictedSlots.clear();
      slot = undefined;
    }
  }
  if (!slot) {
    slot = { seq: 0, pending: 0 };
    memoryScopeEvictedSlots.set(key, slot);
  }
  const mass = input.deleted >= MEMORY_SCOPE_EVICTED_MASS_ROWS || input.extraMeta?.archiveFailed === true;
  slot.seq += 1;
  const emit = !sampled || mass || slot.seq % every === 1;
  if (!emit) {
    // Accumulate, do not drop: the next emitted row carries this count too,
    // so SUM(value) readers keep exact totals. OTLP sees the EVENT here —
    // value-less on purpose (review M1): the accumulated value rides the
    // next emitted row's own recordLoopMetric tap.
    slot.pending += input.deleted;
    void import('../../../utils/telemetry/telemetry')
      .then((t) => t.tapLoopMetric({ kind: LOOP_METRIC_KINDS.MEMORY_SCOPE_EVICTED }))
      .catch(() => { /* telemetry is best-effort by contract */ });
    return;
  }
  const value = input.deleted + slot.pending;
  slot.pending = 0;
  recordLoopMetric({
    kind: LOOP_METRIC_KINDS.MEMORY_SCOPE_EVICTED,
    sessionId: input.sessionId,
    value,
    unit: 'rows',
    // reason is ALWAYS stamped (operator iteration 14, 2026-09-25): an
    // eviction row without its reason tier is unreadable in audit.
    meta: {
      scopeType: input.scopeType,
      scopeId: input.scopeId,
      ...(input.source ? { source: input.source } : {}),
      cap: input.cap,
      reason: input.reason,
      ...(input.extraMeta ?? {}),
      // Stamped LAST (review minor-2): an extraMeta key can never clobber
      // the OBS-2 skip stamp.
      ...(sampled && !mass ? { sampledEvery: every } : {}),
    },
  });
}

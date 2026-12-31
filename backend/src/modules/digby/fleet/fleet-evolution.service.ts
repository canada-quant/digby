/**
 * Autonomous Fleet Evolution & Daily Meta-Synthesis Sweep.
 *
 * Bridges reactive single-ticket repairs and proactive continuous
 * self-improvement. Once every 24 hours (Redis NX lock, fail-safe on Redis
 * outage), synthesizes meta-signals across the framework:
 *   1. REPEAT DEFECT CLUSTERS (7d): >= 3 live tickets sharing a normalized
 *      family/title or open tickets stuck across >= 2 dispatches.
 *   2. RUNAWAY INTERNAL METRIC LOOPS (24h): unexpected internal metrics >= 200/day.
 *   3. SPARSE HARNESS TELEMETRY SPIKES (24h): plain_tool_failure,
 *      schedule_delivery_outcome, quick_lane_dead_end, chat_intent_miss.
 *   4. USER UX FRICTION & SUSTAINED NIGHTLY AUDIT STREAKS (72h / 7d).
 *   5. SUPERVISOR STATE PRESSURE: >= 42 OPEN directives out of the 50-row cap.
 *   6. SWITCH-REGISTRY EXPIRY CLIFF: >= 10 release switches expiring within 14d.
 *   7. ORPHAN BATCH TRAINS: any live `batch/*` branch unlanded for > 20 min.
 *
 * Gated by existing `ATTENTION_WATCHDOG_DISABLED=1` (zero new env switches).
 * Wakes the admin Fleet Supervisor with ONE compact `[FRAMEWORK EVOLUTION — DAILY SYNTHESIS]`
 * brief ONLY when at least one concrete candidate crosses threshold.
 */

import prisma from '../../../config/database';
import redisClient from '../../../config/redis';
import logger from '../../../utils/logger';
import { recordLoopMetric } from '../platform/loop-metrics.service';
import { SWITCHES, type SwitchSpec } from '../platform/switch-registry';
import { isProdInstance } from '../platform/instance-targets';
import { getFleetSupervisorEnabled, recordSupervisorSwitchSkip } from '../platform/supervisor-switch';
import { adminFleetSupervisors, deliver, DEPLOY_REPO } from './infra-watch.service';
import { getActiveBatchTrains, batchTrainGithubApi } from '../coding/batch-train.service';
import { isLiveTrain, type ActiveBatchTrain } from '../coding/batch-train';
import { scanUxFriction, uxFrictionToEvolutionFindings, type UxFrictionSummary } from './ux-friction-sensor';

const SOURCE = 'fleet-evolution';
const FLEET_EVOLUTION_METRIC_KIND = 'fleet_evolution';
export const FLEET_EVOLUTION_LOCK_KEY = 'fleet-evolution:daily-lock';
export const FLEET_EVOLUTION_LOCK_TTL_SEC = 24 * 3600;
export const EVOLUTION_ALERT_KEY = 'fleet-evolution:daily-brief';
export const EVOLUTION_ALERT_DEDUPE_SEC = 23 * 3600;

export const REPEAT_CLUSTER_MIN = 3;
export const RUNAWAY_INTERNAL_METRIC_MIN = 200;
export const DIRECTIVE_PRESSURE_MIN = 42;
export const SWITCH_CLIFF_DAYS = 14;
export const SWITCH_CLIFF_MIN = 10;
export const ORPHAN_TRAIN_MIN_AGE_MS = 20 * 60 * 1000;
export const UPSTREAM_OSS_REPO = 'canada-quant/digby';

const SECURITY_COMMIT_RE = /\b(security|tenancy|tenant|cve|ghsa|rce|ssrf|xss|idor|leak|authz|bypass|privilege|injection)\b/i;

/** Expected high-volume telemetry kinds excluded from runaway internal-churn detection. */
export const EXPECTED_HIGH_VOLUME_KINDS: ReadonlySet<string> = new Set([
  'run_spend', 'run_tokens_in', 'run_tokens_out', 'run_context_fill', 'ux_ttft', 'ux_beacon',
  'chat_platform_usage', 'box_health', 'context_budget', 'wake_delivered', 'wake_parked',
  'session_roster', 'chat_foreground_budget', 'supervisor_noop',
  'supervisor_action', 'supervisor_note', 'supervisor_report_up', 'chat_search_usage',
  'memory_search_timing', 'sse_viewer_drop', 'sse_reattach', 'run_queue_wait', 'call_in',
  'container_inventory_unavailable', 'rag_rerank_call', 'context_edit', 'run_tool_profile',
  'memory_extraction', 'reasoning_replay', 'finish_run', 'coding_retrieval_hits',
  'coding_retrieval_usage', 'finish_run_agreement', 'owner_directive_delivered',
  'delegation_task', 'credential_proxy', 'guard_miss', 'guard_strike',
  'compute_policy', 'serving_plan_leg_change', 'run_read_cache', 'tool_parallel_reads',
  'coding_memory_injected', 'owner_suggestion', 'edit_diagnostics', 'machine_run_duration',
  'firing_size_predicted', 'branch_janitor', 'memory_store_deduped', 'memory_same_run_raw_recall',
  'worktree_snapshot_trimmed', 'container_replaced', 'verify_slot_wait', 'ci_watch',
  'index_swept', 'supervisor_material_gate', 'supervisor_wake_ledger_diff', 'delegate_background',
  'tool_diet', 'lane_research', 'lane_depth', 'location_context', 'web_pipe_timing',
  'followup_backstop', 'async_tool_calls_deliver', 'worktree_snapshot_coalesced', 'tool_groups',
  'verify_unchanged_skip', 'self_audit_skip', 'await_condition', 'deliverable_handoff',
  'goal_continue', 'self_audit_run', 'seat_fallback', 'inline_spill_observe',
  'supervisor_harness_receipts', 'hook_source_policy_observe', 'worker_seat_route',
  'supervisor_intervention_outcome', 'supervisor_intervention', 'lane_idle_wake',
  'steer_framed', 'independent_review', 'self_audit_shadow', 'turn_continuation',
]);

export interface EvolutionFinding {
  priority: 1 | 2 | 3;
  category: 'security_parity' | 'orphan_train' | 'cron_health' | 'ux_friction' | 'repeat_cluster' | 'runaway_metric' | 'stuck_review' | 'directive_pressure' | 'switch_cliff';
  summary: string;
  action: string;
  shas?: string[];
}

export interface AutonomyScoreInput {
  stalledCrons: number;
  failingCrons: number;
  runawayMetrics: number;
  repeatClusters: number;
  stuckReviewRequired: number;
  directivePressure: number;
  switchCliff: number;
  orphanTrains: number;
  uxFriction?: number;
}

/** Deterministic 0–100 self-health autonomy scorecard. Pure. */
export function computeAutonomyScore(input: AutonomyScoreInput): { score: number; deductions: Record<string, number> } {
  const deductions: Record<string, number> = {};
  const deduct = (k: string, pts: number) => {
    if (pts > 0) deductions[k] = pts;
  };
  deduct('failing_crons', Math.min(30, input.failingCrons * 15));
  deduct('stalled_crons', Math.min(20, input.stalledCrons * 10));
  deduct('orphan_trains', Math.min(15, input.orphanTrains * 15));
  deduct('ux_friction', Math.min(15, (input.uxFriction ?? 0) * 5));
  deduct('runaway_metrics', Math.min(15, input.runawayMetrics * 5));
  deduct('repeat_clusters', Math.min(15, input.repeatClusters * 5));
  deduct('stuck_review_required', Math.min(10, input.stuckReviewRequired * 2));
  deduct('directive_pressure', Math.min(10, input.directivePressure * 5));
  deduct('switch_cliff', Math.min(10, input.switchCliff * 5));
  const totalDeducted = Object.values(deductions).reduce((a, b) => a + b, 0);
  return { score: Math.max(0, 100 - totalDeducted), deductions };
}

export const SUSTAINED_AUDIT_STREAK_MIN = 3;

export function detectSustainedAuditRegressions(
  auditRowsNewestFirst: ReadonlyArray<{ createdAt?: Date | string; meta?: any }>,
  liveTickets: ReadonlyArray<{ id: string; title: string; status: string; context?: any }>,
  minStreak: number = SUSTAINED_AUDIT_STREAK_MIN,
): EvolutionFinding[] {
  if (!auditRowsNewestFirst.length) return [];
  const recent = auditRowsNewestFirst.slice(0, 7);
  const openSignals = new Set<string>();
  const openTitles: string[] = [];
  for (const t of liveTickets) {
    if (isDispositionedTicketStatus(t.status)) continue;
    const sig = typeof t.context?.signal === 'string' ? t.context.signal : '';
    if (sig) openSignals.add(sig);
    openTitles.push(String(t.title ?? '').toLowerCase());
  }

  const perNight = recent.map((r) => {
    const regs = Array.isArray(r?.meta?.regressions) ? (r.meta.regressions as unknown[]).map(String) : [];
    return new Set(regs);
  });
  const candidateSignals = new Set<string>();
  for (const s of perNight[0] ?? []) candidateSignals.add(s);
  for (const s of perNight[1] ?? []) candidateSignals.add(s);

  const latestBriefing = typeof recent[0]?.meta?.briefing === 'string'
    ? String(recent[0].meta.briefing).slice(0, 180)
    : '';
  const out: EvolutionFinding[] = [];

  for (const signal of candidateSignals) {
    if (openSignals.has(signal)) continue;
    if (openTitles.some((title) => title.includes('[live-chat audit]') && title.includes(signal.replace(/_/g, ' ')))) {
      continue;
    }
    let consecutive = 0;
    for (const set of perNight) {
      if (set.has(signal)) consecutive += 1;
      else break;
    }
    const last5 = perNight.slice(0, 5);
    const hitsInLast5 = last5.filter((s) => s.has(signal)).length;
    if (consecutive < minStreak && hitsInLast5 < Math.max(4, minStreak)) continue;

    out.push({
      priority: 1,
      category: 'ux_friction',
      summary: `Sustained nightly live-chat audit regression "${signal}" (${consecutive} consecutive night(s), ${hitsInLast5}/${last5.length} recent) with no open ticket — silently absorbed by an older closed ticket${latestBriefing ? ` | latest: ${latestBriefing}` : ''}`,
      action: `Promote "${signal}" into a fresh systemic root-cause Framework Goal, inspect the latest failing chats via telemetry, and verify the nightly streak clears.`,
    });
  }
  return out;
}

export function detectUnhealthyCrons(summary: { stalled: Array<{ id: string; overdueMin: number }>; failing: Array<{ id: string; lastStatus: string | null }> }): EvolutionFinding[] {
  const out: EvolutionFinding[] = [];
  if (summary.failing.length > 0) {
    out.push({
      priority: 1,
      category: 'cron_health',
      summary: `${summary.failing.length} durable worker cron(s) failing: ${summary.failing.slice(0, 4).map((c) => `${c.id} (${c.lastStatus ?? 'error'})`).join('; ')}`,
      action: 'Repair failing cron handlers and verify cronHealth in view selfHealth.',
    });
  }
  if (summary.stalled.length > 0) {
    out.push({
      priority: 1,
      category: 'cron_health',
      summary: `${summary.stalled.length} durable worker cron(s) stalled: ${summary.stalled.slice(0, 4).map((c) => `${c.id} (overdue ${c.overdueMin}m)`).join('; ')}`,
      action: 'Inspect worker health and cron lease table via view selfHealth.',
    });
  }
  return out;
}

export function detectStuckReviewRequired(
  rows: Array<{ id: string; title: string; updatedAt: Date; context?: any }>,
  now: Date,
  minAgeMs: number = 48 * 3600 * 1000,
): EvolutionFinding[] {
  const stuck = rows.filter((r) => {
    const verdict = String((r?.context as any)?.verification?.lastVerdict ?? '');
    if (verdict !== 'review_required') return false;
    return now.getTime() - r.updatedAt.getTime() >= minAgeMs;
  });
  if (!stuck.length) return [];
  return [{
    priority: 2,
    category: 'stuck_review',
    summary: `${stuck.length} ticket(s) parked on awaiting_verification/review_required >48h: ${stuck.slice(0, 3).map((r) => `${String(r.id).slice(0, 8)} ("${String(r.title).slice(0, 45)}")`).join(', ')}`,
    action: 'Adjudicate or replace unsound acceptance metrics so the verifier queue drains.',
  }];
}

export function normalizeTicketClusterKey(title: string): string {
  return String(title || '')
    .toLowerCase()
    .replace(/[0-9a-f]{8,}/g, '')
    .replace(/\b\d+\b/g, '')
    .replace(/[^a-z\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .slice(0, 6)
    .join(' ');
}

export const DISPOSITIONED_TICKET_STATUSES: ReadonlySet<string> = new Set([
  'done', 'deployed_verified', 'dropped', 'dismissed', 'closed', 'resolved',
]);
export function isDispositionedTicketStatus(status: string): boolean {
  return DISPOSITIONED_TICKET_STATUSES.has(String(status ?? '').toLowerCase());
}

export function clusterRepeatTickets(
  tickets: Array<{ id: string; title: string; status: string; context?: any }>,
  minCluster: number = REPEAT_CLUSTER_MIN,
  includeDispositioned: boolean = false,
): EvolutionFinding[] {
  const byKey = new Map<string, { sampleTitle: string; ids: string[] }>();
  const stuckMultiDispatch: Array<{ id: string; title: string; dispatches: number }> = [];

  for (const t of tickets) {
    const key = normalizeTicketClusterKey(t.title);
    if (key.length >= 10 && (includeDispositioned || !isDispositionedTicketStatus(t.status))) {
      const acc = byKey.get(key) ?? { sampleTitle: t.title.slice(0, 80), ids: [] };
      acc.ids.push(String(t.id).slice(0, 8));
      byKey.set(key, acc);
    }
    const dispatches = Number(t.context?.dispatchCount ?? t.context?.dispatches ?? 0);
    if (dispatches >= 2 && !isDispositionedTicketStatus(t.status)) {
      stuckMultiDispatch.push({ id: String(t.id).slice(0, 8), title: t.title.slice(0, 70), dispatches });
    }
  }

  const out: EvolutionFinding[] = [];
  for (const [, v] of [...byKey.entries()].sort((a, b) => b[1].ids.length - a[1].ids.length).slice(0, 3)) {
    if (v.ids.length >= minCluster) {
      out.push({
        priority: 2,
        category: 'repeat_cluster',
        summary: `Repeat defect cluster (${v.ids.length} tickets in 7d): "${v.sampleTitle}" (${v.ids.slice(0, 4).join(', ')})`,
        action: 'Synthesize into ONE systemic root-cause goal/fix instead of patching symptoms one ticket at a time.',
      });
    }
  }
  if (stuckMultiDispatch.length > 0) {
    const top = stuckMultiDispatch.slice(0, 3).map((s) => `${s.id} (${s.dispatches}×: ${s.title})`).join('; ');
    out.push({
      priority: 2,
      category: 'repeat_cluster',
      summary: `${stuckMultiDispatch.length} ticket(s) unresolved after >=2 dispatches: ${top}`,
      action: 'Audit root cause — repeated single-lane dispatches are not converging.',
    });
  }
  return out;
}

export interface RunawayKindCount {
  kind: string;
  count: number;
  sampledEvery?: number;
}

export async function stampRunawayCandidates(kindCounts: RunawayKindCount[], since24h: Date): Promise<void> {
  const candidates = kindCounts.filter((k) => !EXPECTED_HIGH_VOLUME_KINDS.has(k.kind) && k.count >= RUNAWAY_INTERNAL_METRIC_MIN);
  if (!candidates.length) return;
  try {
    const kinds = candidates.map((c) => c.kind);
    const placeholders = kinds.map((_, i) => `$${i + 2}`).join(', ');
    const rows = await prisma.$queryRawUnsafe(
      `SELECT kind, MAX((meta->>'sampledEvery')::int) AS sample_every
       FROM loop_metrics
       WHERE kind IN (${placeholders}) AND "createdAt" >= $1 AND (meta->>'sampledEvery')::int >= 2
       GROUP BY kind`,
      since24h,
      ...kinds,
    );
    const stamped = new Map<string, number>();
    for (const r of rows as any[]) stamped.set(String(r.kind), Number(r.sample_every));
    for (const c of candidates) {
      const stamp = stamped.get(c.kind);
      if (stamp && stamp >= 2) c.sampledEvery = stamp;
    }
  } catch { /* fail-open */ }
}

/**
 * Pure (ticket 281b771c): `quick_lane_dead_end` rows whose `meta.escalated === true` are
 * escalation-RECOVERED turns — chat-agent's Quick→Lead mid-turn hand-off delivered the final
 * answer. Subtract them from the 24h kind counts so the sparse-harness spike bar (and the
 * runaway rule) counts only UNRESOLVED dead-ends. The caller's recovered query matches only
 * explicit `escalated: true` rows; missing/unknown `escalated` is never treated as recovered
 * (fail toward the signal), mirroring summarizeHarnessTelemetry in platform/live-chat-audit.ts.
 */
export function subtractRecoveredQuickLaneDeadEnds(
  kindCounts: readonly RunawayKindCount[],
  recoveredQuickRows: readonly any[],
): RunawayKindCount[] {
  let recovered = 0;
  for (const g of recoveredQuickRows ?? []) {
    if (String((g as any)?.kind ?? '') !== 'quick_lane_dead_end') continue;
    recovered += Number((g as any)?._count?._all ?? 0);
  }
  if (!(recovered > 0)) return [...kindCounts];
  return kindCounts.map((k) => (k.kind === 'quick_lane_dead_end' ? { ...k, count: Math.max(0, k.count - recovered) } : k));
}

/** Thresholds for 24h spikes in the 4 sparse harness telemetry kinds. */
export const SPARSE_HARNESS_TELEMETRY_THRESHOLDS: Readonly<Record<string, { min: number; priority: 1 | 2; label: string; action: string }>> = Object.freeze({
  plain_tool_failure: {
    min: 10,
    priority: 2,
    label: 'plain-chat tool failures',
    action: 'Inspect chat-agent/tool-telemetry.ts, coding/tool-error-detect.ts, and failing plain-chat tool adapters.',
  },
  schedule_delivery_outcome: {
    min: 3,
    priority: 1,
    label: 'scheduled run delivery failures',
    action: 'Inspect coding/run-executor.ts, coding/agent.ts delivery reserve, and coding/schedule-fire.ts for failed/un-delivered scheduled wakes.',
  },
  quick_lane_dead_end: {
    min: 5,
    priority: 2,
    label: 'Quick-lane tool/step dead-ends',
    action: 'Inspect Quick-lane routing, step caps, and escalation seams in chat-agent.service.ts.',
  },
  chat_intent_miss: {
    min: 10,
    priority: 2,
    label: 'chat intent / follow-up misses',
    action: 'Inspect follow-up context resolution and clarifying-Q&A handling.',
  },
});

export function detectSparseHarnessTelemetryRegressions(
  kindCounts: readonly RunawayKindCount[],
): EvolutionFinding[] {
  const out: EvolutionFinding[] = [];
  for (const k of kindCounts) {
    const spec = SPARSE_HARNESS_TELEMETRY_THRESHOLDS[k.kind];
    if (!spec || k.count < spec.min) continue;
    out.push({
      priority: spec.priority,
      category: 'ux_friction',
      summary: `Harness telemetry spike "${k.kind}" (${spec.label}): ${k.count} events in 24h (bar >=${spec.min})`,
      action: spec.action,
    });
  }
  return out.sort((a, b) => a.priority - b.priority);
}

export function detectRunawayMetrics(
  kindCounts: RunawayKindCount[],
  threshold: number = RUNAWAY_INTERNAL_METRIC_MIN,
): EvolutionFinding[] {
  return kindCounts
    .filter((k) => !EXPECTED_HIGH_VOLUME_KINDS.has(k.kind) && k.count >= threshold && !(k.sampledEvery && k.sampledEvery >= 2))
    .sort((a, b) => b.count - a.count)
    .slice(0, 3)
    .map((k) => ({
      priority: 2,
      category: 'runaway_metric' as const,
      summary: `Runaway internal metric "${k.kind}": ${k.count} rows in 24h`,
      action: `Read get_fleet_telemetry view 'metrics' kind '${k.kind}' and eliminate the churn loop.`,
    }));
}

export function openDirectiveCount(rows: unknown): number {
  if (!Array.isArray(rows)) return 0;
  let open = 0;
  for (const d of rows) {
    if (!d || typeof d !== 'object') continue;
    const s = (d as { status?: unknown }).status;
    if (s === 'done') continue;
    if (s === 'answered' && (d as { kind?: unknown }).kind === 'ask') continue;
    open += 1;
  }
  return open;
}

export function detectDirectivePressure(
  docs: Array<{ chatId: string; liveDirectives: number }>,
  threshold: number = DIRECTIVE_PRESSURE_MIN,
): EvolutionFinding[] {
  const crowded = docs.filter((d) => d.liveDirectives >= threshold);
  if (!crowded.length) return [];
  return [{
    priority: 3,
    category: 'directive_pressure',
    summary: `Supervisor directive cap pressure: ${crowded.map((d) => `${d.chatId.slice(0, 8)} (${d.liveDirectives} open/50)`).join(', ')}`,
    action: 'Archive completed/superseded non-standing directives to keep [SUPERVISOR STATE] lean.',
  }];
}

export function detectSwitchExpiryCliff(
  switches: readonly SwitchSpec[],
  now: Date,
  days: number = SWITCH_CLIFF_DAYS,
  minCount: number = SWITCH_CLIFF_MIN,
): EvolutionFinding[] {
  const cutoffMs = now.getTime() + days * 24 * 3600 * 1000;
  let expiring = 0;
  let earliest = '';
  for (const s of switches) {
    if (s.kind !== 'release' || !s.expires) continue;
    const ms = Date.parse(`${s.expires}T00:00:00Z`);
    if (Number.isFinite(ms) && ms <= cutoffMs) {
      expiring += 1;
      if (!earliest || s.expires < earliest) earliest = s.expires;
    }
  }
  if (expiring < minCount) return [];
  return [{
    priority: 2,
    category: 'switch_cliff',
    summary: `Switch-registry expiry cliff: ${expiring} release switch(es) expire on/before ${new Date(cutoffMs).toISOString().slice(0, 10)} (earliest ${earliest})`,
    action: 'Schedule or advance switch-retirement tranches before CI switches:check turns red.',
  }];
}

export function detectOrphanBatchTrains(
  trains: readonly ActiveBatchTrain[],
  now: Date,
  minAgeMs: number = ORPHAN_TRAIN_MIN_AGE_MS,
): EvolutionFinding[] {
  const live = trains.filter((t) => {
    if (!isLiveTrain(t)) return false;
    const ts = t.cutAt ? Date.parse(t.cutAt) : NaN;
    if (!Number.isFinite(ts)) return false;
    return now.getTime() - ts >= minAgeMs;
  });
  if (!live.length) return [];
  return [{
    priority: 1,
    category: 'orphan_train',
    summary: `${live.length} unlanded batch train(s) >20 min old: ${live.map((t) => `${t.branch} (${String(t.sha).slice(0, 8)})`).join(', ')}`,
    action: 'Verify batch CI and trigger the batch train conductor workflow or fast-forward main so PRs do not strand.',
  }];
}

export function detectUnportedSecurityCommits(
  upstreamCommits: Array<{ sha: string; message: string; date?: string }>,
  localCommits: Array<{ sha: string; message: string }>,
): EvolutionFinding[] {
  const localNorm = localCommits.map((c) => c.message.toLowerCase());
  const missing: Array<{ sha: string; subject: string }> = [];
  for (const c of upstreamCommits) {
    const subject = String(c.message || '').split('\n')[0].trim();
    if (!SECURITY_COMMIT_RE.test(subject)) continue;
    const shortSha = String(c.sha || '').slice(0, 7).toLowerCase();
    const keyWords = subject.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((w) => w.length >= 5).slice(0, 4);
    const alreadyPorted = localNorm.some(
      (lm) => (shortSha && lm.includes(shortSha)) || (keyWords.length >= 2 && keyWords.every((w) => lm.includes(w))),
    );
    if (!alreadyPorted) missing.push({ sha: shortSha, subject: subject.slice(0, 90) });
  }
  if (!missing.length) return [];
  return [{
    priority: 1,
    category: 'security_parity',
    summary: `Upstream security parity: ${missing.length} security/tenancy commit(s) on ${UPSTREAM_OSS_REPO} not seen in ${DEPLOY_REPO}: ${missing.slice(0, 3).map((m) => `${m.sha} "${m.subject}"`).join('; ')}`,
    action: 'Inspect immediately and port applicable security fixes as an urgent PR.',
    shas: missing.slice(0, 5).map((m) => m.sha),
  }];
}

const SECURITY_TICKET_KEY = (sha: string) => `fleet-evolution:sec-ticket:${sha}`;
const SECURITY_TICKET_TTL_SEC = 30 * 24 * 3600;

async function autoFileSecurityParityTickets(
  userId: string,
  findings: EvolutionFinding[],
  fileTicketFn?: (opts: { userId: string; title: string; description: string; priority: string }) => Promise<{ id?: string } | null>,
): Promise<void> {
  const secFindings = findings.filter((f) => f.category === 'security_parity' && Array.isArray(f.shas) && f.shas.length > 0);
  if (!secFindings.length) return;
  for (const f of secFindings) {
    const anchorSha = f.shas![0];
    const cacheKey = SECURITY_TICKET_KEY(anchorSha);
    try {
      const existing = await (redisClient as any).get(cacheKey).catch(() => null);
      if (existing) {
        f.action = `Tracked under ticket ${String(existing).slice(0, 8)} — ${f.action}`;
        continue;
      }
      const filer = fileTicketFn ?? (async (o) => {
        const fb: any = await import('../feedback/feedback.service');
        if (typeof fb.fileFeedbackTicket !== 'function') return null;
        return fb.fileFeedbackTicket({
          userId: o.userId,
          type: 'bug_report',
          title: o.title,
          description: o.description,
          priority: o.priority,
          source: 'agent',
          context: { sessionId: `fleet-evolution:sec:${anchorSha}`, upstreamRepo: UPSTREAM_OSS_REPO, upstreamShas: f.shas },
        });
      });
      const created = await filer({
        userId,
        title: `Security parity backport (${UPSTREAM_OSS_REPO} ${anchorSha}): unported security/tenancy commit`,
        description: `${f.summary}\n\nAction: ${f.action}`,
        priority: 'critical',
      }).catch(() => null);
      if (created?.id) {
        await (redisClient as any).set(cacheKey, String(created.id), { EX: SECURITY_TICKET_TTL_SEC }).catch(() => {});
        f.action = `Auto-filed critical ticket ${String(created.id).slice(0, 8)} — ${f.action}`;
      }
    } catch { /* fail-open */ }
  }
}

export function renderEvolutionBrief(findings: readonly EvolutionFinding[], now: Date): string {
  const sorted = [...findings].sort((a, b) => a.priority - b.priority).slice(0, 6);
  const lines = sorted.map((f, i) => `${i + 1}. [P${f.priority} · ${f.category}] ${f.summary}\n   → ${f.action}`);
  return (
    `[FRAMEWORK EVOLUTION — DAILY SYNTHESIS] (${now.toISOString().slice(0, 16)}Z) ` +
    `Autonomous meta-audit identified ${findings.length} systemic improvement candidate(s) across telemetry, tickets, switch-registry, batch trains, and parity:\n` +
    lines.join('\n') +
    `\nPlaybook: read get_fleet_telemetry views 'selfHealth', 'providers', and 'productHealth'; promote the top P1/P2 candidate into a time-boxed Framework Goal, dispatch an isolated lane, and verify post-deploy.`
  );
}

async function fetchRecentCommits(token: string, repo: string, sinceIso: string): Promise<Array<{ sha: string; message: string; date?: string }>> {
  try {
    const r = await fetch(`https://api.github.com/repos/${repo}/commits?sha=main&since=${encodeURIComponent(sinceIso)}&per_page=30`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
    });
    if (!r.ok) return [];
    const data: any = await r.json().catch(() => []);
    if (!Array.isArray(data)) return [];
    return data.map((c: any) => ({
      sha: String(c?.sha ?? ''),
      message: String(c?.commit?.message ?? ''),
      date: c?.commit?.committer?.date,
    }));
  } catch {
    return [];
  }
}

export interface FleetEvolutionDeps {
  now?: Date;
  switches?: readonly SwitchSpec[];
  enqueueDirectWake?: (opts: { targetChatId: string; prompt: string; meta?: Record<string, unknown> }) => Promise<unknown>;
  getGithubToken?: (userId: string) => Promise<string | null>;
  fetchCommits?: (token: string, repo: string, sinceIso: string) => Promise<Array<{ sha: string; message: string; date?: string }>>;
  fetchBatchTrains?: (token: string, now: Date) => Promise<ActiveBatchTrain[]>;
  fileSecurityTicket?: (opts: { userId: string; title: string; description: string; priority: string }) => Promise<{ id?: string } | null>;
  scanUxFriction?: (since: Date, now: Date) => Promise<UxFrictionSummary>;
  readCronHealthSummary?: (now: Date) => Promise<{ total: number; healthy: number; stalled: Array<{ id: string; overdueMin: number }>; failing: Array<{ id: string; lastStatus: string | null }> }>;
  bypassLock?: boolean;
}

export async function sweepFleetEvolution(deps: FleetEvolutionDeps = {}): Promise<{ findings: number; woke: number }> {
  const result = { findings: 0, woke: 0 };
  if (process.env.ATTENTION_WATCHDOG_DISABLED === '1') return result;
  const now = deps.now ?? new Date();

  if (!(await getFleetSupervisorEnabled().catch(() => true))) {
    recordSupervisorSwitchSkip({ target: 'fleet', source: SOURCE });
    return result;
  }

  if (!deps.bypassLock) {
    try {
      const claimed = await (redisClient as any).set(FLEET_EVOLUTION_LOCK_KEY, now.toISOString(), {
        NX: true,
        EX: FLEET_EVOLUTION_LOCK_TTL_SEC,
      });
      if (!claimed) return result;
    } catch {
      return result;
    }
  }

  try {
    const targets = await adminFleetSupervisors();
    if (!targets.length) return result;

    const since7d = new Date(now.getTime() - 7 * 24 * 3600 * 1000);
    const since72h = new Date(now.getTime() - 72 * 3600 * 1000);
    const since24h = new Date(now.getTime() - 24 * 3600 * 1000);

    const [tickets, metricGroups, recoveredQuickRows, supStates, awaitingRows, cronHealth, uxSummary, recentAuditRows] = await Promise.all([
      prisma.userFeatureRequest.findMany({
        where: { createdAt: { gte: since7d } },
        select: { id: true, title: true, status: true, context: true },
        take: 400,
      }).catch(() => []),
      prisma.loopMetric.groupBy({
        by: ['kind'],
        where: { createdAt: { gte: since24h } },
        _count: { _all: true },
      }).catch(() => []),
      // Ticket 281b771c: Quick-lane escalations that RECOVERED (meta.escalated === true — the Lead
      // hand-off delivered the final answer) are not dead-ends; exclude them from the 24h counts so
      // the sparse-harness spike bar sees only unresolved rows (rows missing `escalated` never match
      // this filter and still count — fail toward the signal).
      prisma.loopMetric.groupBy({
        by: ['kind'],
        where: { kind: 'quick_lane_dead_end', createdAt: { gte: since24h }, meta: { path: ['escalated'], equals: true } },
        _count: { _all: true },
      }).catch(() => []),
      prisma.supervisorState.findMany({
        select: { chatId: true, state: true },
        take: 100,
      }).catch(() => []),
      prisma.userFeatureRequest.findMany({
        where: { status: 'awaiting_verification' },
        select: { id: true, title: true, updatedAt: true, context: true },
        take: 150,
      }).catch(() => []),
      deps.readCronHealthSummary
        ? deps.readCronHealthSummary(now).catch(() => ({ total: 0, healthy: 0, stalled: [], failing: [] }))
        : Promise.resolve({ total: 0, healthy: 0, stalled: [] as Array<{ id: string; overdueMin: number }>, failing: [] as Array<{ id: string; lastStatus: string | null }> }),
      (deps.scanUxFriction
        ? deps.scanUxFriction(since72h, now)
        : scanUxFriction(since72h, now, undefined, { diagnoseWithLlm: true, maxLlmChats: 3 })
      ).catch(() => null),
      prisma.loopMetric.findMany({
        where: { kind: 'live_chat_audit', createdAt: { gte: since7d } },
        orderBy: { createdAt: 'desc' },
        take: 7,
        select: { createdAt: true, meta: true },
      }).catch(() => []),
    ]);

    const findings: EvolutionFinding[] = [];
    findings.push(...detectUnhealthyCrons(cronHealth));
    findings.push(...detectSustainedAuditRegressions(recentAuditRows as any[], tickets as any[]));
    if (uxSummary && uxSummary.findings.length > 0) {
      findings.push(...uxFrictionToEvolutionFindings(uxSummary));
    }
    findings.push(...clusterRepeatTickets(tickets as any[], REPEAT_CLUSTER_MIN, false));
    const kindCounts: RunawayKindCount[] = subtractRecoveredQuickLaneDeadEnds(
      (metricGroups as any[]).map((g) => ({ kind: String(g.kind), count: Number(g._count?._all ?? 0) })),
      recoveredQuickRows as any[],
    );
    await stampRunawayCandidates(kindCounts, since24h);
    findings.push(...detectRunawayMetrics(kindCounts));
    findings.push(...detectSparseHarnessTelemetryRegressions(kindCounts));
    findings.push(...detectStuckReviewRequired(awaitingRows as any[], now));
    findings.push(...detectDirectivePressure((supStates as any[]).map((s) => ({
      chatId: String(s.chatId),
      liveDirectives: openDirectiveCount((s.state as any)?.directives),
    }))));
    findings.push(...detectSwitchExpiryCliff(deps.switches ?? SWITCHES, now));

    const envToken = String(process.env.INFRA_WATCH_GITHUB_TOKEN ?? '').trim() || null;
    const token = envToken ?? (deps.getGithubToken
      ? await deps.getGithubToken(targets[0].userId).catch(() => null)
      : await (await import('../github/token-manager')).getValidToken(targets[0].userId).catch(() => null));

    if (token && DEPLOY_REPO && DEPLOY_REPO.includes('/')) {
      const [owner, repoName] = DEPLOY_REPO.split('/');
      const trains = deps.fetchBatchTrains
        ? await deps.fetchBatchTrains(token, now).catch(() => [])
        : (await getActiveBatchTrains(
          (await import('../coding/batch-train')).discoveryApiFromGithub(batchTrainGithubApi(token), owner, repoName),
          now,
        ).catch(() => ({ trains: [] as ActiveBatchTrain[] }))).trains;
      findings.push(...detectOrphanBatchTrains(trains, now));

      if (isProdInstance() && DEPLOY_REPO !== UPSTREAM_OSS_REPO) {
        const fetcher = deps.fetchCommits ?? fetchRecentCommits;
        const [upstream, local] = await Promise.all([
          fetcher(token, UPSTREAM_OSS_REPO, since7d.toISOString()),
          fetcher(token, DEPLOY_REPO, since7d.toISOString()),
        ]);
        findings.push(...detectUnportedSecurityCommits(upstream, local));
      }
    }

    await autoFileSecurityParityTickets(targets[0].userId, findings, deps.fileSecurityTicket);

    result.findings = findings.length;
    recordLoopMetric({
      kind: FLEET_EVOLUTION_METRIC_KIND,
      value: findings.length,
      meta: {
        categories: findings.map((f) => f.category),
        p1: findings.filter((f) => f.priority === 1).length,
      },
    });

    if (findings.length > 0) {
      const wake = deps.enqueueDirectWake ?? (async (o) => (await import('../platform/hooks.service')).enqueueDirectWake(o));
      result.woke = await deliver(
        targets,
        EVOLUTION_ALERT_KEY,
        EVOLUTION_ALERT_DEDUPE_SEC,
        renderEvolutionBrief(findings, now),
        { kind: 'fleet_evolution', count: findings.length, categories: findings.map((f) => f.category) },
        wake,
        FLEET_EVOLUTION_METRIC_KIND,
      );
    }
  } catch (err: any) {
    logger.warn(`${SOURCE}: sweep failed (non-fatal): ${err?.message ?? err}`, { source: SOURCE });
  }
  return result;
}

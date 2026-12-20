/**
 * Self-merge (owner directive 2026-09-09, follow-on to remediation P5 v1#27) —
 * machine runs merge pull requests THEMSELVES through a deterministic gate
 * engine instead of parking every CI-green PR on an owner card.
 *
 * The P5 audit intent is preserved structurally:
 *   - nothing unverified lands: every gate gathers FRESH GitHub API evidence
 *     (never model-claimed), and a merge is only reported after a follow-up
 *     GET shows merged:true — a fabricated "merged" claim is impossible
 *     through this tool;
 *   - gate FAILURES are work items, not owner asks: the tool returns a
 *     structured { gate, cause, evidence, suggestedFix } envelope, and a
 *     retry is only accepted when something actually changed (new head sha
 *     or changed evidence for the failing gate) — forced reflection, no
 *     blind spin. After SELF_MERGE_MAX_CYCLES evidence-distinct failures on
 *     the same gate, ONE owner card fires as a circuit breaker (a stuck loop
 *     is a bug being surfaced, not a human-in-the-loop step).
 *   - the framework learns from its failures: every gate failure emits
 *     loop_metrics kind merge_gate_failure AND appends a one-line learning
 *     to the project's self-merge learnings ring (readable by later runs).
 *
 * POLICY (owner 2026-09-09, sharpened by the 2026-09-11 gate flip — owner:
 * "full steam"): crossmodel itself is ALWAYS self-merge — the self-enhancement
 * loop closes with no human click. Every OTHER project is self-merge ON BY
 * DEFAULT too: an explicit HUMAN-set ProjectSettings.selfMerge='off' (owner
 * setting / answered card) is still honored, but nothing else can turn it
 * off. The old inference → ask-once-card resolver (utilityChat judgment over
 * memory facts / answered merge questions / sibling-project adoption) is
 * DEFAULT-OFF: the day it shipped it read the owner's coerced "Approved."
 * clicks as a click preference and PERSISTED off on three repos, refusing a
 * user-turn run under the directive "always merge to main no gates". The
 * only owner words on record are ON. The inference judge, the 'ask' policy
 * and the ask-once card were DELETED (2026-09-28 backlog audit CT-6): the
 * opt-in tail had zero production use since the flip and existed only to
 * type-check a dead tool branch.
 *
 * GATES: G1 pr_state, G2 ci, G2.5 red_window and G4 secret_scan are deterministic
 * artifact gates and still REFUSE. G2.5 red_window (ticket 2bccefe0, 2026-10-18)
 * re-derives main's deploy window state FRESH at merge time — the PR-head
 * guard check mints its verdict at PUSH time, so a merge could ride a green
 * minted before the window opened (PR #1754: merged 15:16:54Z on a guard
 * SUCCESS minted 15:07:18Z while main's deploy had concluded failure at
 * 15:16:04Z). Kill switch RED_WINDOW_MERGE_GATE_DISABLED=1. G3 verify_chain (session verify red / UNVERIFIED)
 * is OBSERVE-ONLY since 2026-09-11 — 4/4 of its production reds were
 * environmental (OOM 137) on CI-green heads, holding a wanted platform fix
 * 12.5h; it now records a note + guard_miss metric, opt-in
 * VERIFY_CHAIN_GATE_ENFORCE=1 re-arms it (code-red, same-head only). G5
 * containment (the ladder's cadence_halved / model_swap_proposed tiers) was
 * REMOVED with the ladder's action path — no env re-arms it.
 *
 * MERGE-INTENT-AWAIT (2026-10-20, merge-intent.ts): G1 no longer refuses a
 * mergeable PR that is merely BEHIND its base — it asks GitHub to update the
 * branch and answers a timing failure (transient ci_pending, branchUpdatedFrom)
 * that the tool queues as a MERGE INTENT the worker cron merges on the exact
 * head (SELF_MERGE_AUTO_UPDATE_BRANCH_DISABLED=1 restores the refusal).
 *
 * Kill-switches: SELF_MERGE_DISABLED=1 (tool refuses with the P5 owner-merge
 * wording); SELF_MERGE_MAX_CYCLES (default 5).
 */

import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import { recordLoopMetric, LOOP_METRIC_KINDS } from '../platform/loop-metrics.service';

// ── Config ───────────────────────────────────────────────────────────────────

export function selfMergeDisabled(): boolean {
  const v = String(process.env.SELF_MERGE_DISABLED ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'on';
}

export function selfMergeMaxCycles(): number {
  const n = Number(process.env.SELF_MERGE_MAX_CYCLES);
  return Number.isFinite(n) && n >= 1 ? Math.min(Math.round(n), 50) : 5;
}

// Instance isolation boundary (ticket c75b5f34): import-free leaf — see
// platform/instance-targets.ts. On a NON-PROD instance (DIGBY_INSTANCE != prod)
// the own-repo slug comes from SELF_REPO ONLY: unset ⇒ '' (no own repo — never
// matches, the loop runs against explicitly configured targets), configured to
// the production repo ⇒ IsolationBoundaryError (hard fail, never a prod read).
import { resolveInstanceOwnRepoSlug } from '../platform/instance-targets';
import { classifyRedWindow, DEPLOY_FIX_LABEL, DEPLOY_WORKFLOW_PATH, redWindowMergeGateDisabled } from './red-window-merge-gate';
import { selfMergeAutoUpdateBranchDisabled } from './merge-intent';
import { classifyHeadCi } from './head-ci-verdict';
import {
  attestationDigest,
  attestationSemanticDigest,
  buildAttestationPayload,
  describeGateNextStep,
  extractReasonsFromStatusDescription,
  isTransientGateReason,
  renderAttestationComment,
  validateAttestationArgs,
} from './maintainer-attestation';
export { describeGateNextStep, isTransientGateReason };

/** The deployment's own repo — ALWAYS self-merge (owner directive 2026-09-09). */
export function ownRepoSlug(): string {
  return resolveInstanceOwnRepoSlug('SELF_REPO');
}

/** Gate flip 2026-09-11 (owner: full steam): G3 verify_chain is observe-only
 *  unless VERIFY_CHAIN_GATE_ENFORCE=1 (and even then only a CODE-red on the
 *  PR's own head sha refuses — environmental reds and other-worktree reds
 *  never block). */
export function verifyChainGateEnforced(): boolean {
  return process.env.VERIFY_CHAIN_GATE_ENFORCE === '1';
}

// ── Per-project policy ───────────────────────────────────────────────────────

export type SelfMergePolicy =
  | { policy: 'on'; source: 'framework' | 'owner' | 'answered' | 'inferred'; why?: string }
  | { policy: 'off'; source: 'owner' | 'answered' | 'inferred'; why?: string };

interface SelfMergeSettings {
  selfMerge?: 'on' | 'off';
  selfMergeSource?: 'owner' | 'answered' | 'inferred';
  selfMergeWhy?: string;
}

/**
 * Resolve whether machine self-merge applies for this repo/project/user.
 * Order: own repo (hardwired on) → explicit/answered stored setting →
 * DEFAULT ON (gate flip 2026-09-11). There is no 'ask' outcome: the legacy
 * inference → ask-once tail was removed (2026-09-28) — a stored INFERRED off
 * from that era is still ignored below.
 */
export async function resolveSelfMergePolicy(opts: {
  repo: string;
  projectId?: string | null;
  userId: string;
}): Promise<SelfMergePolicy> {
  const repo = String(opts.repo || '').toLowerCase();
  if (repo === ownRepoSlug()) {
    return { policy: 'on', source: 'framework', why: 'crossmodel is always self-merging (owner directive 2026-09-09)' };
  }
  const projectId = opts.projectId ?? null;
  if (projectId) {
    try {
      const { getMergedProjectStoreState } = await import('../platform/folder-inheritance');
      const s = await getMergedProjectStoreState<SelfMergeSettings>(projectId, 'settings');
      // Inference asymmetry (2026-09-09 inversion incident): a stored OFF is
      // honored only when a HUMAN put it there (owner setting / answered
      // question). An inferred 'off' — including rows persisted before this
      // rule — is IGNORED: the judge once read the owner's coerced merge
      // clicks as a preference for clicking and silently locked three lanes
      // out of their own directive.
      if (s?.selfMerge === 'on') {
        return { policy: 'on', source: s.selfMergeSource ?? 'owner', why: s.selfMergeWhy };
      }
      if (s?.selfMerge === 'off' && s.selfMergeSource !== 'inferred') {
        return { policy: 'off', source: s.selfMergeSource ?? 'owner', why: s.selfMergeWhy };
      }
    } catch { /* unreadable settings → fall through to the default */ }
  }
  // Gate flip 2026-09-11 (owner: full steam): DEFAULT ON. No human OFF is
  // stored, so self-merge applies — the owner doctrine is "self merge
  // everywhere". (The inference judge + ask-once card that once followed here
  // persisted a wrong OFF on three repos the day they shipped, no owner ever
  // answered OFF, and they were deleted after zero use post-flip.)
  return {
    policy: 'on',
    source: 'framework',
    why: 'default-on (owner doctrine: self merge everywhere; an explicit human OFF is still honored)',
  };
}

// ── Gate engine ──────────────────────────────────────────────────────────────

/** Gate flip 2026-09-11 (owner: full steam): 'containment' (G5) removed with
 *  the ladder's action path; 'verify_chain' (G3) only appears as a failure
 *  under the VERIFY_CHAIN_GATE_ENFORCE=1 opt-in; 'results_log' (G6, tt-rd
 *  audit 2026-09-27) only under RESULTS_LOG_GUARD_ENFORCE=1.
 *  'batch_train' (T2c, todo 9c89ab21, 2026-10-17): while a batch train is
 *  BOARDING (an unmerged batch/<ts> branch — auto-discovered), a code PR may
 *  not merge into main; docs-only/state-only PRs still can (the carve-out). */
export type MergeGate = 'pr_state' | 'ci' | 'red_window' | 'verify_chain' | 'secret_scan' | 'batch_train' | 'results_log' | 'detector_recall';

export interface GateFailure {
  ok: false;
  gate: MergeGate;
  cause: string;
  evidence: string;
  suggestedFix: string;
  evidenceHash: string;
  /** agent-decisions prerequisite 4 (2026-09-27): the PR head the gates judged (absent only when the PR itself was unreadable) — stamped as meta.headSha on every merge_gate_failure row so red-on-head can be measured. */
  headSha?: string;
  /** The failure is a TIMING artifact the tool may wait out ONCE (self-merge WAIT-ONCE): CI still running on the head. */
  transient?: MergeWaitKind;
  /**
   * MERGE-INTENT-AWAIT (2026-10-20): G1 found the PR BEHIND its base and the
   * harness asked GitHub to update the branch — the head it was asked to
   * update (the next head is that merge commit; a merge intent adopts it).
   */
  branchUpdatedFrom?: string;
  /**
   * MERGE-INTENT-AWAIT review fix (2026-10-20): the G2 CI DISPATCH GAP — zero
   * check-runs on the head in a repo whose workflows run on PR heads. It stays
   * `transient` (the tool's WAIT-ONCE still waits it out once, as before), but
   * nothing the harness can wait on resolves it (the coverage watchdog
   * backfills MAIN heads only), so a merge intent never QUEUES it — the lane
   * gets the gate's fix (push a commit / dispatch CI) at once.
   */
  dispatchGap?: true;
}

// ── WAIT-ONCE (agent-decisions prerequisite 4, 2026-09-27) ───────────────────
// 259 merge bounces / 14 d: 131 were `ci` PENDING, 39 merge_api (11 "merge
// already in progress"), and 180/194 bounced PRs merged later, avg 7 min
// (design §2.5, verified). Each bounce cost a model retry turn. The tool now
// waits ONCE, harness-side, on a timing-class failure — CI pending on the
// head, the merge API answering 405 "in progress" / a 5xx — then re-runs the
// gates ONE time before it declares the failure to the model. The wait is
// deadline-shielded (ToolContext.onShieldedWait → agent.ts deadlineOffsetMs,
// the awaitApproval idiom) and bounded: min(2 × the repo's CI p50, 10 min),
// floor 30 s; the API classes wait a short fixed slice. At most
// MERGE_WAIT_MAX_CONCURRENT waits hold worker slots at once (a wait past the
// cap bounces as today). One wait per PR HEAD: the attempt record remembers
// `waitedHeadSha`, so a second call on the same head bounces immediately.
// Fail-open everywhere — any error inside the wait path falls through to
// today's bounce.

export type MergeWaitKind = 'ci_pending' | 'merge_in_progress' | 'server_5xx' | 'red_window_in_flight';

/** Upper bound of one wait (env SELF_MERGE_WAIT_ONCE_MAX_MS overrides; ≤ 10 min — the tool hard timeout is 15). */
export const SELF_MERGE_WAIT_ONCE_MAX_MS = 10 * 60_000;
/** Floor of a CI wait (a check rarely finishes faster). */
export const SELF_MERGE_WAIT_ONCE_MIN_MS = 30_000;
/** CI p50 assumed when the repo has no history yet (2× ⇒ a 6-min wait). */
export const SELF_MERGE_WAIT_ONCE_DEFAULT_CI_P50_MS = 3 * 60_000;
/** The fixed slice for the merge-API classes (405 in-progress / 5xx). */
export const SELF_MERGE_WAIT_ONCE_API_MS = 45_000;
/** Default cap on concurrent harness-side merge waits per process (env MERGE_WAIT_MAX_CONCURRENT). */
export const MERGE_WAIT_MAX_CONCURRENT_DEFAULT = 4;
/** History window for the repo CI p50 (loop_metrics merge_gate_failure(ci) → merge_success deltas). */
export const REPO_CI_P50_WINDOW_DAYS = 30;
export const REPO_CI_P50_MIN_SAMPLES = 3;

export function selfMergeWaitOnceMaxMs(): number {
  const n = Number(process.env.SELF_MERGE_WAIT_ONCE_MAX_MS);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.round(n), SELF_MERGE_WAIT_ONCE_MAX_MS) : SELF_MERGE_WAIT_ONCE_MAX_MS;
}

export function mergeWaitMaxConcurrent(): number {
  const n = Number(process.env.MERGE_WAIT_MAX_CONCURRENT);
  return Number.isFinite(n) && n >= 0 ? Math.min(Math.round(n), 32) : MERGE_WAIT_MAX_CONCURRENT_DEFAULT;
}

/**
 * Classify a merge failure as a timing artifact the tool may wait out once,
 * or null (a real work item: red CI on the head, dirty/conflicting, secret
 * scan, a closed PR …). Pure.
 */
export function classifyMergeWait(input: { failure?: Pick<GateFailure, 'transient'> | null; apiStatus?: number; apiMessage?: string }): MergeWaitKind | null {
  if (input.failure?.transient) return input.failure.transient;
  const status = Number(input.apiStatus);
  if (Number.isFinite(status) && status >= 500 && status <= 599) return 'server_5xx';
  if (status === 405 && /\bin progress\b|base branch was modified/i.test(String(input.apiMessage ?? ''))) return 'merge_in_progress';
  return null;
}

/** How long ONE wait of this kind lasts: ci_pending ⇒ clamp(2 × p50, floor, max); API classes ⇒ the fixed slice (≤ max). Pure. */
export function mergeWaitOnceMs(repoCiP50Ms: number | null | undefined, kind: MergeWaitKind, maxMs: number = selfMergeWaitOnceMaxMs()): number {
  const max = Math.max(1, maxMs);
  if (kind !== 'ci_pending') return Math.min(SELF_MERGE_WAIT_ONCE_API_MS, max);
  const p50 = typeof repoCiP50Ms === 'number' && Number.isFinite(repoCiP50Ms) && repoCiP50Ms > 0 ? repoCiP50Ms : SELF_MERGE_WAIT_ONCE_DEFAULT_CI_P50_MS;
  return Math.min(max, Math.max(Math.min(SELF_MERGE_WAIT_ONCE_MIN_MS, max), Math.round(2 * p50)));
}

/**
 * TICKET 9fd8e492 (2026-11-13) — is a single bounded wait WORTH taking?
 *
 * The WAIT-ONCE is bounded by the tool's own hard timeout
 * (SELF_MERGE_WAIT_ONCE_MAX_MS, 10 min). When the repo's CI typically takes
 * LONGER than that ceiling, the wait cannot reach a verdict: it sleeps the full
 * ceiling, re-reads the gates, and finds the same "still running" it started
 * with. Measured on this repo 2026-11-13: `waitedMs: 600000` against the repo's
 * own `ciP50Ms: 2379130` (~39.7 min) — four rows, ~40 min of lane wall-clock
 * burned for a verdict that was never reachable, on a repo whose CI never fits
 * in one wait.
 *
 * So the wait is sized from the OBSERVED p50 (already carried on the row) and
 * declared futile when the ceiling is short of a typical CI run. A futile wait
 * is NOT taken: the caller queues the merge intent instead, which re-arms on CI
 * completion (the worker cron re-reads the exact head every interval and merges
 * at green) rather than blocking a lane turn on a guess. Pure.
 */
export interface MergeWaitPlan {
  /** Snapshot of what sized the decision (stamped on merge_wait_once rows). */
  p50Ms: number;
  /** The single wait's duration — 0 when the plan says do not wait. */
  waitMs: number;
  /** False ⇒ do not sleep; hand the wait to the merge intent instead. */
  worthWaiting: boolean;
  why: string;
}

export function planMergeWait(
  repoCiP50Ms: number | null | undefined,
  kind: MergeWaitKind,
  maxMs: number = selfMergeWaitOnceMaxMs(),
): MergeWaitPlan {
  const max = Math.max(1, maxMs);
  if (kind !== 'ci_pending') {
    return { p50Ms: 0, waitMs: mergeWaitOnceMs(repoCiP50Ms, kind, max), worthWaiting: true, why: 'api class — the fixed slice' };
  }
  const p50 = typeof repoCiP50Ms === 'number' && Number.isFinite(repoCiP50Ms) && repoCiP50Ms > 0 ? repoCiP50Ms : SELF_MERGE_WAIT_ONCE_DEFAULT_CI_P50_MS;
  // A typical CI run does not fit inside the maximum single wait ⇒ that wait can
  // never see a verdict. (p50 ≤ max still leaves a useful partial wait: it covers
  // most of a run, and the re-gate after it is a real second look.)
  if (p50 > max) {
    return {
      p50Ms: p50, waitMs: 0, worthWaiting: false,
      why: `repo CI p50 ${Math.round(p50 / 60_000)} min exceeds the ${Math.round(max / 60_000)} min single-wait ceiling — one wait cannot reach a verdict, so the merge intent re-arms on CI completion instead`,
    };
  }
  return { p50Ms: p50, waitMs: mergeWaitOnceMs(p50, kind, max), worthWaiting: true, why: `repo CI p50 ${Math.round(p50 / 60_000)} min fits one wait` };
}

/** Pure: the median of the (first ci-gate failure → merge_success) delta per PR over rows of both kinds, or null under REPO_CI_P50_MIN_SAMPLES. */
export function repoCiP50FromRows(rows: ReadonlyArray<{ kind: string; createdAt: Date | string; meta: unknown }>, minSamples: number = REPO_CI_P50_MIN_SAMPLES): number | null {
  const firstCi = new Map<string, number>();
  const merged = new Map<string, number>();
  for (const r of rows) {
    const m = (r?.meta && typeof r.meta === 'object' ? r.meta : {}) as Record<string, unknown>;
    const pr = m.pullNumber ?? m.pr;
    if (pr === undefined || pr === null) continue;
    const key = String(pr);
    const t = r.createdAt instanceof Date ? r.createdAt.getTime() : Date.parse(String(r.createdAt));
    if (!Number.isFinite(t)) continue;
    if (r.kind === 'merge_gate_failure' && m.gate === 'ci') { if (!firstCi.has(key) || t < (firstCi.get(key) as number)) firstCi.set(key, t); }
    else if (r.kind === 'merge_success') { if (!merged.has(key) || t < (merged.get(key) as number)) merged.set(key, t); }
  }
  const deltas: number[] = [];
  for (const [key, t0] of firstCi) { const t1 = merged.get(key); if (typeof t1 === 'number' && t1 > t0) deltas.push(t1 - t0); }
  if (deltas.length < Math.max(1, minSamples)) return null;
  deltas.sort((a, b) => a - b);
  const mid = Math.floor(deltas.length / 2);
  return deltas.length % 2 ? deltas[mid] : Math.round((deltas[mid - 1] + deltas[mid]) / 2);
}

/** The repo's CI p50 from the last REPO_CI_P50_WINDOW_DAYS of loop_metrics (bounded read; null on any failure or too few samples). Never throws. */
export async function repoCiP50Ms(repo: string): Promise<number | null> {
  try {
    const since = new Date(Date.now() - REPO_CI_P50_WINDOW_DAYS * 86_400_000);
    const rows = await prisma.loopMetric.findMany({
      where: { kind: { in: [LOOP_METRIC_KINDS.MERGE_GATE_FAILURE, LOOP_METRIC_KINDS.MERGE_SUCCESS] }, createdAt: { gte: since }, meta: { path: ['repo'], equals: repo } },
      orderBy: { createdAt: 'asc' },
      take: 400,
      select: { kind: true, createdAt: true, meta: true },
    });
    return repoCiP50FromRows(rows as Array<{ kind: string; createdAt: Date; meta: unknown }>);
  } catch (err: any) {
    logger.debug(`self-merge: repo CI p50 lookup failed for ${repo} (default applies): ${err?.message ?? err}`);
    return null;
  }
}

let mergeWaitSlotsHeld = 0;
/** Claim one of the process's concurrent-wait slots; false when the cap is reached (the caller bounces as today). */
export function tryAcquireMergeWaitSlot(): boolean {
  if (mergeWaitSlotsHeld >= mergeWaitMaxConcurrent()) return false;
  mergeWaitSlotsHeld += 1;
  return true;
}
export function releaseMergeWaitSlot(): void { mergeWaitSlotsHeld = Math.max(0, mergeWaitSlotsHeld - 1); }
/** Test hook. */
export function mergeWaitSlotsInUse(): number { return mergeWaitSlotsHeld; }
/** The sleep the tool layer awaits (a module export so tests replace it). */
export const mergeWaitSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));

export interface GatePass {
  ok: true;
  headSha: string;
  evidenceNotes: string[]; // per-gate one-liners (incl. N/A reasons) for the receipt
  /** The PR was ALREADY merged (fresh GET) — report honestly, never re-merge. */
  alreadyMerged?: boolean;
}

export interface GithubApi {
  get(url: string, accept?: string): Promise<{ status: number; data: any }>;
  put(url: string, body: any): Promise<{ status: number; data: any }>;
  /** Optional — only the maintainer-attestation path uses it (posting the gate's
   *  marker comment, ticket a946e48f); a caller without it skips the attestation
   *  surface instead of failing. */
  post?(url: string, body: any): Promise<{ status: number; data: any }>;
  /** Optional — only the post-merge head-branch cleanup uses it (resolves on
   *  ANY status); a double without it simply keeps the head branch. */
  delete?(url: string): Promise<{ status: number; data: any }>;
}

export function defaultGithubApi(token: string): GithubApi {
  const headers = (accept?: string) => ({
    Authorization: `Bearer ${token}`,
    Accept: accept || 'application/vnd.github+json',
  });
  return {
    async get(url, accept) {
      const axios = (await import('axios')).default;
      const r = await axios.get(url, { headers: headers(accept), timeout: 20000, ...(accept === 'application/vnd.github.diff' ? { responseType: 'text' as const, transformResponse: [(d: any) => d], maxContentLength: 900_000 } : {}) });
      return { status: r.status, data: r.data };
    },
    async put(url, body) {
      const axios = (await import('axios')).default;
      const r = await axios.put(url, body, { headers: headers(), timeout: 25000, validateStatus: () => true });
      return { status: r.status, data: r.data };
    },
    async post(url, body) {
      const axios = (await import('axios')).default;
      const r = await axios.post(url, body, { headers: headers(), timeout: 25000, validateStatus: () => true });
      return { status: r.status, data: r.data };
    },
    async delete(url) {
      const axios = (await import('axios')).default;
      const r = await axios.delete(url, { headers: headers(), timeout: 20000, validateStatus: () => true });
      return { status: r.status, data: r.data };
    },
  };
}

// ── MAINTAINER ATTESTATION BINDING (ticket a946e48f, 2026-11-19) ─────────────
//
// The repo's maintainer gate (`.github/maintainer/gate.mjs`) refuses to merge a
// head without an attestation — a fenced JSON payload posted as a PR comment,
// bound to the EXACT head sha, recording a reviewer whose MODEL differs from the
// implementer's. Until now the only write path was a shell script
// (`scripts/maintainer/attest.mjs`) the lane had to discover and run by hand, so
// a code-green PR on a fresh head deadlocked at the merge gate with
// `attestation_missing_for_head` and a refusal that named no tool.
//
// THIS function is the tool-facing half: it validates the lane's attestation
// payload, builds the canonical payload the gate parses (digest included — the
// TS port is pinned byte-for-byte to the .mjs implementation by
// maintainer-attestation.test.ts), posts it as the gate's marker comment,
// and waits (bounded) for the gate to publish its verdict check run on the head.
// The GATE stays the only authority: it re-reads the comment and re-validates
// every field against the repo's own policy on the issue_comment re-trigger.

export interface AttestationPostResult {
  /** true when the marker comment was actually posted (or one already covered this head). */
  posted: boolean;
  /** true when an existing matching attestation comment on this head was reused instead of posting a duplicate. */
  reused?: boolean;
  /** Why nothing was posted or the gate did not go green — returned to the lane verbatim. */
  reason?: string;
  commentId?: number;
  headSha?: string;
  /** ms spent waiting for the gate to publish its verdict (0 when none was waited). */
  waitMs?: number;
  /** true when the gate's check run on the head concluded success after the post. */
  gateGreen?: boolean;
  /** The gate's own block reasons when it did not go green (from the check run's summary). */
  gateReasons?: string[];
}

/** Cap pagination when scanning PR comments for existing attestations (10 pages = 1,000 comments). */
const ATTESTATION_COMMENT_MAX_PAGES = 10;

/**
 * Fetch PR issue comments across pages (ascending order, 100/page) so busy PRs
 * with >100 comments still surface the newest attestation comment.
 */
async function fetchIssueCommentsPaginated(
  api: GithubApi,
  owner: string,
  repo: string,
  pullNumber: number,
): Promise<Array<any>> {
  const all: Array<any> = [];
  for (let page = 1; page <= ATTESTATION_COMMENT_MAX_PAGES; page += 1) {
    const resp = await api
      .get(`https://api.github.com/repos/${owner}/${repo}/issues/${pullNumber}/comments?per_page=100&page=${page}`)
      .catch(() => ({ status: 404, data: null as any }));
    if (resp.status !== 200 || !Array.isArray(resp.data)) break;
    all.push(...resp.data);
    if (resp.data.length < 100) break;
  }
  return all;
}

/**
 * Extract an already-posted attestation comment that is SAFE to reuse:
 *   1. Digest integrity holds (`parsed.digest === attestationDigest(parsed)`).
 *   2. Exact semantic equivalence via `attestationSemanticDigest` (covers head_sha,
 *      base_sha, pr, verdict, reviewer, author, checks_reviewed, order-normalized
 *      findings, tests, security_reviewed, security_paths_reviewed — so retrying
 *      with fixed tests/security coverage never reuses the old deficient comment).
 *   3. Commenter login is in `policy.attestation.allowed_attestation_authors`
 *      when that allowlist is configured (prevents adopting an untrusted comment
 *      the gate permanently ignores).
 *   4. Payload `generated_at` is within `policy.attestation.max_age_hours` (default
 *      72h) and not >15m in the future (prevents reusing an expired attestation).
 */
function findMatchingExistingAttestation(
  comments: Array<any>,
  marker: string,
  payload: Record<string, unknown>,
  policy: any,
  nowMs: number,
): { id: number; created_at?: string } | null {
  const begin = `<!-- ${marker}:begin -->`;
  const end = `<!-- ${marker}:end -->`;
  const wantSemantic = attestationSemanticDigest(payload);
  const allowedAuthors: string[] = Array.isArray(policy?.attestation?.allowed_attestation_authors)
    ? policy.attestation.allowed_attestation_authors.map((s: unknown) => String(s).toLowerCase()).filter(Boolean)
    : [];
  const maxAgeMs = (Number(policy?.attestation?.max_age_hours) || 72) * 3600 * 1000;

  for (let i = comments.length - 1; i >= 0; i -= 1) {
    const c = comments[i];
    if (typeof c?.id !== 'number') continue;
    if (allowedAuthors.length > 0) {
      const login = typeof c?.user?.login === 'string' ? c.user.login.toLowerCase() : '';
      if (!login || !allowedAuthors.includes(login)) continue;
    }
    const body = typeof c?.body === 'string' ? c.body : '';
    const startIdx = body.indexOf(begin);
    if (startIdx < 0) continue;
    const endIdx = body.indexOf(end, startIdx + begin.length);
    if (endIdx < 0) continue;
    const block = body.slice(startIdx + begin.length, endIdx);
    const fence = block.match(/```json\s*([\s\S]*?)\s*```/);
    if (!fence) continue;
    try {
      const parsed = JSON.parse(fence[1]);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      // Integrity check: never reuse a tampered or digest-less comment.
      if (typeof parsed.digest !== 'string' || parsed.digest !== attestationDigest(parsed)) continue;
      // Freshness check: never reuse an expired or future-dated attestation.
      const generatedMs = Date.parse(String(parsed.generated_at || c.created_at || ''));
      if (!Number.isFinite(generatedMs)) continue;
      if (nowMs - generatedMs > maxAgeMs) continue;
      if (generatedMs - nowMs > 15 * 60 * 1000) continue;
      // Full semantic equivalence (head_sha, verdict, reviewer, author, findings, tests, security_*).
      if (attestationSemanticDigest(parsed) === wantSemantic) {
        return { id: c.id, created_at: typeof c.created_at === 'string' ? c.created_at : undefined };
      }
    } catch { /* ignore unparseable comment blocks */ }
  }
  return null;
}

/**
 * Reasons that indicate the gate rejected the comment artifact itself (expiry,
 * digest corruption, unauthorized commenter, parse error, or stale timestamp) —
 * if a fresh gate failure already cited one of these after the candidate comment,
 * refuse to reuse that comment and post a fresh one instead.
 */
const REJECTED_COMMENT_ESCAPE_REASONS = new Set([
  'attestation_expired',
  'attestation_author_not_authorised',
  'attestation_unparseable',
  'digest_mismatch',
  'digest_missing',
  'generated_at_invalid',
  'generated_at_in_future',
]);

async function wasExistingAttestationRejectedByGate(
  api: GithubApi,
  owner: string,
  repo: string,
  headSha: string,
  checkName: string,
  reportCheckName: string,
  commentCreatedAtMs: number,
): Promise<boolean> {
  if (!commentCreatedAtMs) return false;
  const [statusResp, runsResp] = await Promise.all([
    api.get(`https://api.github.com/repos/${owner}/${repo}/commits/${headSha}/status`).catch(() => ({ status: 404, data: null as any })),
    api.get(`https://api.github.com/repos/${owner}/${repo}/commits/${headSha}/check-runs?per_page=100`).catch(() => ({ status: 404, data: null as any })),
  ]);
  const statuses: Array<any> = statusResp?.status === 200 && Array.isArray(statusResp?.data?.statuses)
    ? statusResp.data.statuses
    : [];
  const checkRuns: Array<any> = runsResp?.data?.check_runs || [];
  const freshFailStatus = statuses
    .filter((s) => s && s.context === checkName && (s.state === 'failure' || s.state === 'error'))
    .sort((a, b) => (Date.parse(b.updated_at || b.created_at || '') || 0) - (Date.parse(a.updated_at || a.created_at || '') || 0))
    .find((s) => (Date.parse(s.updated_at || s.created_at || '') || 0) > commentCreatedAtMs);
  if (freshFailStatus) {
    const freshReport = checkRuns
      .filter((c) => c && c.name === reportCheckName && c.head_sha === headSha)
      .sort((a, b) => (Date.parse(b.completed_at || b.started_at || '') || 0) - (Date.parse(a.completed_at || a.started_at || '') || 0))
      .find((c) => (Date.parse(c.completed_at || c.started_at || '') || 0) > commentCreatedAtMs);
    const reasons = freshReport
      ? parseGateReasons(freshReport)
      : extractReasonsFromStatusDescription(String(freshFailStatus.description || ''));
    if (reasons.some((r) => REJECTED_COMMENT_ESCAPE_REASONS.has(r))) return true;
  }
  const freshFailRun = checkRuns
    .filter((c) => c && c.name === checkName && c.head_sha === headSha && c.conclusion === 'failure')
    .sort((a, b) => (Date.parse(b.completed_at || b.started_at || '') || 0) - (Date.parse(a.completed_at || a.started_at || '') || 0))
    .find((c) => (Date.parse(c.completed_at || c.started_at || '') || 0) > commentCreatedAtMs);
  if (freshFailRun) {
    const reasons = parseGateReasons(freshFailRun);
    if (reasons.some((r) => REJECTED_COMMENT_ESCAPE_REASONS.has(r))) return true;
  }
  return false;
}

/** The gate's check run on the head is polled at this cadence (the workflow takes ~1 min to spin up). */
const ATTESTATION_WAIT_INTERVAL_MS = 15_000;
/** Upper bound on waiting for the gate to publish its verdict after the comment lands. */
const ATTESTATION_WAIT_MAX_MS = 6 * 60_000;

/** Terminal check-run conclusions (anything else — in_progress/queued/neutral — keeps the wait going). */
const TERMINAL_CHECK_CONCLUSIONS = new Set(['success', 'failure', 'cancelled', 'timed_out', 'skipped']);

export async function postMaintainerAttestation(
  api: GithubApi,
  owner: string,
  repo: string,
  pullNumber: number,
  args: unknown,
  opts: { onWaited?: (ms: number) => void } = {},
): Promise<AttestationPostResult> {
  const invalid = validateAttestationArgs(args as any);
  if (invalid) return { posted: false, reason: invalid };

  // The PR's CURRENT head — the attestation binds to it, and the gate ignores any
  // payload naming another sha (`attestation_not_bound_to_head`).
  let pr: { head?: { sha?: string }; base?: { sha?: string | null } | null };
  try {
    const r = await api.get(`https://api.github.com/repos/${owner}/${repo}/pulls/${pullNumber}`);
    if (r.status !== 200 || !r.data) return { posted: false, reason: `PR #${pullNumber} unreadable (HTTP ${r.status})` };
    pr = r.data;
  } catch (err: any) {
    return { posted: false, reason: `PR #${pullNumber} unreadable: ${String(err?.message ?? err).slice(0, 200)}` };
  }
  const headSha = String(pr?.head?.sha || '');
  if (!/^[0-9a-f]{7,40}$/.test(headSha)) return { posted: false, reason: 'PR head sha unreadable' };
  const claimedHead = String((args as any)?.headSha || '').toLowerCase();
  if (!claimedHead) {
    return {
      posted: false,
      reason: 'attestation.headSha is required (must name the exact commit sha reviewed)',
      headSha,
    };
  }
  // Prefix match allows abbreviated 7-40 hex shas from lanes/humans; the
  // built payload always carries the full 40-char `pr.head.sha` from GitHub,
  // and `.github/maintainer/gate.mjs` independently enforces exact equality.
  if (!headSha.toLowerCase().startsWith(claimedHead)) {
    return {
      posted: false,
      reason: `the PR head has moved since the review: the attestation names ${claimedHead.slice(0, 12)} but the head is now ${headSha.slice(0, 12)} — re-review the new head and pass its sha`,
      headSha,
    };
  }

  // The repo's OWN policy — schema_version, marker and required_checks come from
  // it, so the payload is built to what THIS repo's gate will accept. A repo
  // without the gate gets no attestation (and no wait): the normal gates decide.
  // Accept BOTH a raw JSON string and an already-parsed object: axios 1.x
  // JSON-parses valid JSON responses by default even with Accept: raw.
  const policyResp = await api
    .get(`https://api.github.com/repos/${owner}/${repo}/contents/.github/maintainer/policy.json?ref=${encodeURIComponent(headSha)}`, 'application/vnd.github.raw')
    .catch(() => ({ status: 404, data: null as any }));
  if (policyResp.status !== 200 || policyResp.data == null) {
    return { posted: false, reason: 'no .github/maintainer/policy.json on the head — the maintainer attestation gate is not enabled on this repo', headSha };
  }
  let policy: any;
  if (typeof policyResp.data === 'string') {
    try {
      policy = JSON.parse(policyResp.data);
    } catch (err: any) {
      return { posted: false, reason: `policy.json unparseable: ${String(err?.message ?? err).slice(0, 200)}`, headSha };
    }
  } else if (typeof policyResp.data === 'object' && !Array.isArray(policyResp.data)) {
    policy = policyResp.data;
  } else {
    return { posted: false, reason: 'no .github/maintainer/policy.json on the head — the maintainer attestation gate is not enabled on this repo', headSha };
  }
  if (!policy || typeof policy !== 'object' || (!policy.attestation && !policy.self_check_name)) {
    return { posted: false, reason: 'no .github/maintainer/policy.json on the head — the maintainer attestation gate is not enabled on this repo', headSha };
  }
  const marker = String(policy?.attestation?.marker || 'digby-maintainer-attestation');
  const checkName = String(policy?.self_check_name || '').trim();
  if (!checkName) {
    return { posted: false, reason: 'policy.json is missing self_check_name — cannot determine which gate check to wait for', headSha };
  }
  const reportCheckName = String(policy?.report_check_name || 'maintainer · verdict report');

  const nowMs = Date.now();
  const payload = buildAttestationPayload({ policy, pr: { number: pullNumber, head: { sha: headSha }, base: pr.base }, args: args as any, now: new Date(nowMs).toISOString() });

  // Idempotent retry: paginate all PR comments (up to 1,000) and reuse an
  // existing comment ONLY when digest integrity, semantic equivalence (including
  // tests & security fields), authorized commenter, and max_age_hours freshness
  // all hold AND the gate has not already rejected that comment artifact.
  let commentId: number;
  let postedAtMs: number;
  let reusedExisting = false;
  const existingComments = await fetchIssueCommentsPaginated(api, owner, repo, pullNumber);
  const candidateMatch = findMatchingExistingAttestation(existingComments, marker, payload, policy, nowMs);
  const candidateCreatedMs = candidateMatch ? (Date.parse(String(candidateMatch.created_at || '')) || 0) : 0;
  const existingMatch = candidateMatch && !(await wasExistingAttestationRejectedByGate(api, owner, repo, headSha, checkName, reportCheckName, candidateCreatedMs))
    ? candidateMatch
    : null;

  if (existingMatch) {
    commentId = existingMatch.id;
    postedAtMs = candidateCreatedMs;
    reusedExisting = true;
  } else {
    const comment = renderAttestationComment(payload, marker);
    if (!api.post) return { posted: false, reason: 'the GitHub client has no post capability — cannot post the attestation comment', headSha };
    const posted = await api.post(`https://api.github.com/repos/${owner}/${repo}/issues/${pullNumber}/comments`, { body: comment });
    if (posted.status !== 201 || !posted.data?.id) {
      return { posted: false, reason: `posting the attestation comment failed (HTTP ${posted.status}): ${String(posted.data?.message ?? '').slice(0, 200)}`, headSha };
    }
    commentId = posted.data.id;
    postedAtMs = Date.parse(String(posted.data?.created_at || '')) || Date.now();
  }

  // WAIT for the gate to publish its verdict on this head. The gate re-triggers on
  // the comment (issue_comment) and re-validates the payload against the repo's
  // policy; its check run is what the merge gate (G2) reads. Bounded: the workflow
  // takes ~1 min to spin up; past the ceiling the lane gets the gate's last known
  // reasons instead of an indefinite sleep.
  //
  // STALE vs FRESH (reviewer finding, ticket a946e48f): the head usually ALREADY
  // carries a terminal gate-failure run (the gate evaluated the push/synchronize
  // trigger and published `attestation_missing_for_head` before any attestation
  // existed). Breaking on the FIRST terminal run would read that stale failure as
  // this call's verdict and refuse — converging only on a retry. A terminal run
  // published BEFORE the comment was posted cannot be about this payload, so only
  // a run NEWER than the comment's own created_at (GitHub's clock — the same source
  // as the check run's timestamps, no skew) is treated as the verdict; older ones
  // keep the poll going. A genuinely-rejected payload still fails fast, EXCEPT
  // when every reason is transient (`check_not_green:*=in_progress|queued|pending`),
  // in which case we keep polling to the ceiling so the workflow_run re-evaluation
  // can pass in one call.
  const t0 = Date.now();
  let waitedMs = 0;
  let lastReasons: string[] = [];
  // A poll cap as well as a time ceiling: with a mocked/stalled clock the time
  // condition alone can spin forever (measured in the test suite — a mocked
  // mergeWaitSleep never advances Date.now), and a stuck clock must not hang the
  // tool call.
  const MAX_POLLS = 40;
  for (let poll = 0; poll < MAX_POLLS && Date.now() - t0 < ATTESTATION_WAIT_MAX_MS; poll += 1) {
    await mergeWaitSleep(ATTESTATION_WAIT_INTERVAL_MS);
    waitedMs = Date.now() - t0;
    try {
      // Upstream's hardened gate (PR #160) publishes the required verdict via
      // the Commit Status API (`context = policy.self_check_name`) and writes
      // full block reasons into the `policy.report_check_name` check run.
      // Older gates publish a check run named `policy.self_check_name` directly.
      // Poll both so either transport converges cleanly.
      const [statusResp, runsResp] = await Promise.all([
        api.get(`https://api.github.com/repos/${owner}/${repo}/commits/${headSha}/status`).catch(() => ({ status: 404, data: null as any })),
        api.get(`https://api.github.com/repos/${owner}/${repo}/commits/${headSha}/check-runs?per_page=100`).catch(() => ({ status: 404, data: null as any })),
      ]);
      const checkRuns: Array<any> = runsResp?.data?.check_runs || [];

      // 1. Primary: Commit Status API verdict (fresh = updated_at/created_at > postedAtMs).
      const statuses: Array<any> = statusResp?.status === 200 && Array.isArray(statusResp?.data?.statuses)
        ? statusResp.data.statuses
        : [];
      const freshStatus = statuses
        .filter((s) => s && s.context === checkName && (s.state === 'success' || s.state === 'failure' || s.state === 'error'))
        .sort((a, b) => (Date.parse(b.updated_at || b.created_at || '') || 0) - (Date.parse(a.updated_at || a.created_at || '') || 0))
        .find((s) => (Date.parse(s.updated_at || s.created_at || '') || 0) > postedAtMs);

      if (freshStatus) {
        if (freshStatus.state === 'success') {
          try { opts.onWaited?.(waitedMs); } catch { /* deadline shield is best-effort */ }
          return { posted: true, ...(reusedExisting ? { reused: true } : {}), commentId, headSha, waitMs: waitedMs, gateGreen: true };
        }
        // Pull full block reasons from the newest fresh verdict-report check run
        // (the commit status description is truncated to 140 chars by GitHub).
        const freshReport = checkRuns
          .filter((c) => c && c.name === reportCheckName && c.head_sha === headSha)
          .sort((a, b) => (Date.parse(b.completed_at || b.started_at || '') || 0) - (Date.parse(a.completed_at || a.started_at || '') || 0))
          .find((c) => (Date.parse(c.completed_at || c.started_at || '') || 0) > postedAtMs);
        const reportReasons = freshReport ? parseGateReasons(freshReport) : [];
        lastReasons = reportReasons.length
          ? reportReasons
          : (freshStatus.description ? extractReasonsFromStatusDescription(String(freshStatus.description)) : []);
        if (lastReasons.length > 0 && lastReasons.every(isTransientGateReason)) {
          continue;
        }
        break;
      }

      // 2. Fallback: Check-Runs API verdict (legacy gate transport).
      const gateRuns = checkRuns.filter((c) => c && c.name === checkName && c.head_sha === headSha);
      const terminal = gateRuns
        .filter((c) => TERMINAL_CHECK_CONCLUSIONS.has(String(c.conclusion || '')))
        .sort((a, b) => (Date.parse(b.completed_at || b.started_at || '') || 0) - (Date.parse(a.completed_at || a.started_at || '') || 0));
      const fresh = terminal.find((c) => (Date.parse(c.completed_at || c.started_at || '') || 0) > postedAtMs);
      if (fresh) {
        if (fresh.conclusion === 'success') {
          try { opts.onWaited?.(waitedMs); } catch { /* deadline shield is best-effort */ }
          return { posted: true, ...(reusedExisting ? { reused: true } : {}), commentId, headSha, waitMs: waitedMs, gateGreen: true };
        }
        lastReasons = parseGateReasons(fresh);
        if (lastReasons.length > 0 && lastReasons.every(isTransientGateReason)) {
          continue;
        }
        break;
      }
    } catch { /* a transient read error keeps polling */ }
  }
  try { opts.onWaited?.(waitedMs); } catch { /* deadline shield is best-effort */ }
  return {
    posted: true,
    ...(reusedExisting ? { reused: true } : {}),
    commentId,
    headSha,
    waitMs: waitedMs,
    gateGreen: false,
    reason: lastReasons.length
      ? `the maintainer gate did not go green on this head (${Math.round(waitedMs / 1000)}s waited) — its reasons: ${lastReasons.join('; ')}`
      : `the maintainer gate did not publish a verdict on this head within ${Math.round(ATTESTATION_WAIT_MAX_MS / 1000)}s — check the gate workflow run on the PR before retrying`,
    gateReasons: lastReasons.length ? lastReasons : undefined,
  };
}

/**
 * The gate's check run output carries its block reasons as `- \`reason\`` bullets
 * (see .github/maintainer/gate.mjs summarise). Pull them out so the lane sees the
 * REAL refusal instead of a bare attestation_missing_for_head.
 */
function parseGateReasons(run: { output?: { summary?: string } | null }): string[] {
  const summary = String(run?.output?.summary || '');
  const out: string[] = [];
  for (const line of summary.split('\n')) {
    const m = line.match(/^[-*]\s*`([^`]+)`\s*$/);
    if (m) out.push(m[1]);
  }
  return out;
}

// ── Post-merge head-branch cleanup (owner 2026-09-14) ────────────────────────

/** SELF_MERGE_KEEP_HEAD_BRANCH=1 keeps the merged PR's head branch (read per call). */
export function selfMergeKeepHeadBranch(): boolean {
  return process.env.SELF_MERGE_KEEP_HEAD_BRANCH === '1';
}

export type HeadBranchCleanupOutcome = 'deleted' | 'already_gone' | 'kept' | 'failed';

/**
 * Delete refs/heads/<head.ref> after a SUCCESSFUL merge (owner 2026-09-14:
 * "it seems the framework isnt automatically deleting branches after they
 * are merged" — GitHub's delete_branch_on_merge only fires for its own merge
 * API path and a lane can re-push after). Rules: the head must live in the
 * base repo (never a fork), and must not be the base branch or the repo's
 * default branch (unknown default ⇒ keep — conservative). Best-effort: never
 * throws; 404/422 = the repo already removed it (fine, no suffix); any other
 * failure gets ONE warn and the merge result stands.
 */
export async function deleteMergedHeadBranch(opts: {
  api: GithubApi;
  owner: string;
  repo: string;
  /** The PR as answered by the post-merge confirmation GET. */
  pr: any;
}): Promise<{ outcome: HeadBranchCleanupOutcome; branch: string | null; why?: string }> {
  const pr = opts.pr ?? {};
  const branch: string | null = typeof pr?.head?.ref === 'string' && pr.head.ref ? pr.head.ref : null;
  if (!branch) return { outcome: 'kept', branch: null, why: 'no head ref on the PR' };
  if (selfMergeKeepHeadBranch()) return { outcome: 'kept', branch, why: 'SELF_MERGE_KEEP_HEAD_BRANCH=1' };
  const baseRepo = String(pr?.base?.repo?.full_name ?? `${opts.owner}/${opts.repo}`).toLowerCase();
  const headRepo = String(pr?.head?.repo?.full_name ?? '').toLowerCase();
  if (!headRepo || headRepo !== baseRepo) return { outcome: 'kept', branch, why: 'head lives in a fork' };
  const defaultBranch = typeof pr?.base?.repo?.default_branch === 'string' ? pr.base.repo.default_branch : null;
  if (!defaultBranch) return { outcome: 'kept', branch, why: 'default branch unknown' };
  const baseRef = typeof pr?.base?.ref === 'string' ? pr.base.ref : null;
  if (branch === defaultBranch || branch === baseRef || branch === 'main' || branch === 'master') {
    return { outcome: 'kept', branch, why: 'head is the default/base branch' };
  }
  if (typeof opts.api.delete !== 'function') return { outcome: 'kept', branch, why: 'api has no delete' };
  const encoded = branch.split('/').map(encodeURIComponent).join('/');
  const slug = `${opts.owner}/${opts.repo}`;
  try {
    const r = await opts.api.delete(`https://api.github.com/repos/${opts.owner}/${opts.repo}/git/refs/heads/${encoded}`);
    if (r.status === 204) return { outcome: 'deleted', branch };
    if (r.status === 404 || r.status === 422) return { outcome: 'already_gone', branch };
    logger.warn(`self-merge: deleting merged head branch ${slug}:${branch} answered ${r.status}: ${String(r.data?.message ?? '').slice(0, 120)}`);
    return { outcome: 'failed', branch, why: `GitHub answered ${r.status}` };
  } catch (err: any) {
    logger.warn(`self-merge: deleting merged head branch ${slug}:${branch} failed: ${err?.message ?? err}`);
    return { outcome: 'failed', branch, why: String(err?.message ?? err).slice(0, 120) };
  }
}

function hashEvidence(s: string): string {
  // Tiny stable hash (djb2) — only used to answer "did the evidence change?".
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(16);
}

function fail(gate: MergeGate, cause: string, evidence: string, suggestedFix: string, extra: Pick<GateFailure, 'headSha' | 'transient' | 'branchUpdatedFrom' | 'dispatchGap'> = {}): GateFailure {
  return {
    ok: false, gate, cause, evidence: evidence.slice(0, 1200), suggestedFix, evidenceHash: hashEvidence(`${gate}|${cause}|${evidence}`),
    ...(extra.headSha ? { headSha: extra.headSha } : {}),
    ...(extra.transient ? { transient: extra.transient } : {}),
    ...(extra.branchUpdatedFrom ? { branchUpdatedFrom: extra.branchUpdatedFrom } : {}),
    ...(extra.dispatchGap ? { dispatchGap: true as const } : {}),
  };
}

/**
 * MERGE-INTENT-AWAIT (2026-10-20): ask GitHub to merge the base INTO a PR
 * branch that is BEHIND it (PUT …/pulls/<n>/update-branch, pinned to the head
 * the gates read via expected_head_sha — a head that moved meanwhile answers
 * 422 and nothing changes). 202 = accepted (the new merge commit lands
 * asynchronously and CI runs on it). Never throws.
 */
export async function requestBranchUpdate(api: GithubApi, owner: string, repo: string, pullNumber: number, expectedHeadSha: string): Promise<{ ok: boolean; status: number; message: string }> {
  try {
    const r = await api.put(`https://api.github.com/repos/${owner}/${repo}/pulls/${pullNumber}/update-branch`, { expected_head_sha: expectedHeadSha });
    return { ok: r.status === 202 || r.status === 200, status: r.status, message: String(r.data?.message ?? '').slice(0, 160) };
  } catch (err: any) {
    return { ok: false, status: 0, message: String(err?.message ?? err).slice(0, 160) };
  }
}

/**
 * Run the merge gates with FRESH API evidence. Order: cheap/deterministic
 * first. Returns the first failure (the work item) or a pass with the head
 * sha the merge must target.
 */
export async function evaluateMergeGates(opts: {
  api: GithubApi;
  owner: string;
  repo: string;
  pullNumber: number;
  sessionId: string;
  /**
   * r3 interactions fix (2026-10-20): false = a BEHIND PR is NOT updated —
   * G1 answers a TIMING failure instead (the merge-intents cron holds the
   * update-branch on a head it has not cleared: red CI, a lane with a run in
   * flight). Default true (the tool path, unchanged).
   */
  allowUpdateBranch?: boolean;
}): Promise<GateFailure | GatePass> {
  const { api, owner, repo, pullNumber, sessionId } = opts;
  const notes: string[] = [];

  // Gate flip 2026-09-11 (owner: full steam): G5 containment REMOVED. The
  // ladder's cadence_halved / model_swap_proposed tiers used to refuse here
  // before any GitHub call — 8 strikes on 3 PRs, ~10h of platform fixes held,
  // no refused PR ever found defective; G1-G4 verify the artifact itself. The
  // ladder is telemetry-only now and no env re-arms this gate.

  // G1 PR state.
  let pr: any;
  try {
    const r = await api.get(`https://api.github.com/repos/${owner}/${repo}/pulls/${pullNumber}`);
    pr = r.data;
  } catch (err: any) {
    return fail('pr_state', 'PR unreadable', String(err?.message ?? err).slice(0, 200),
      'check the repo slug, PR number, and that the connected GitHub account can read the repo');
  }
  if (pr.merged === true) {
    // Already merged is a SUCCESS shape, not a failure — signal via pass with
    // a note; the tool layer reports it honestly without re-merging.
    return { ok: true, alreadyMerged: true, headSha: String(pr.merge_commit_sha || pr.head?.sha || ''), evidenceNotes: [...notes, `pr_state: ALREADY merged (merge sha ${String(pr.merge_commit_sha).slice(0, 12)})`] };
  }
  const headShaSeen = typeof pr?.head?.sha === 'string' && pr.head.sha ? String(pr.head.sha) : undefined;
  if (pr.state !== 'open') {
    return fail('pr_state', `PR is ${pr.state}, not open`, `state=${pr.state}`, 'reopen the PR (or open a fresh one) before merging', { headSha: headShaSeen });
  }
  // MERGE-INTENT-AWAIT (2026-10-20): a PR that is mergeable but BEHIND its base
  // (branch protection requires an up-to-date branch) used to refuse here and
  // hand a manual rebase back to the lane — merge latency grew with fleet width
  // because every merge to main put every other open PR behind. Now the harness
  // asks GitHub to update the branch (a merge commit of the base into the head,
  // pinned to the head read above) and answers a TIMING failure: CI runs on the
  // updated head, which the tool's WAIT-ONCE / a merge intent waits out and
  // gates exactly. A refused update (conflict, head moved, no push access)
  // falls through to the refusal below with GitHub's answer in the evidence.
  // Kill switch SELF_MERGE_AUTO_UPDATE_BRANCH_DISABLED=1.
  let behindNote = '';
  if (String(pr.mergeable_state) === 'behind' && pr.mergeable !== false && headShaSeen) {
    if (!selfMergeAutoUpdateBranchDisabled()) {
      if (opts.allowUpdateBranch === false) {
        return fail('pr_state', 'PR branch is BEHIND its base — the update-branch is held until the head is cleared (CI not red, no lane run in flight)',
          `mergeable_state=behind update-branch=held head ${headShaSeen.slice(0, 12)}`,
          'wait — the harness merge intent updates the branch once the head is cleared',
          { headSha: headShaSeen, transient: 'ci_pending' });
      }
      const upd = await requestBranchUpdate(api, owner, repo, pullNumber, headShaSeen);
      if (upd.ok) {
        return fail('pr_state', 'PR branch was BEHIND its base — the harness asked GitHub to merge the base into it (update-branch); CI now runs on the updated head',
          `mergeable_state=behind update-branch=${upd.status} from head ${headShaSeen.slice(0, 12)}`,
          'wait for CI on the updated head (a merge intent does this for you) — pull the PR branch before pushing more to it',
          { headSha: headShaSeen, transient: 'ci_pending', branchUpdatedFrom: headShaSeen });
      }
      behindNote = ` — the harness's update-branch was refused (${upd.status || 'error'}: ${upd.message || 'no message'})`;
    }
  }
  if (pr.mergeable === false || (pr.mergeable_state && !['clean', 'unstable', 'has_hooks', 'unknown'].includes(String(pr.mergeable_state)))) {
    return fail('pr_state', `PR not mergeable (mergeable=${pr.mergeable}, state=${pr.mergeable_state})${behindNote}`,
      `mergeable=${pr.mergeable} mergeable_state=${pr.mergeable_state}${behindNote}`,
      'rebase/update the branch to resolve conflicts, push, and retry', { headSha: headShaSeen });
  }
  const headSha = String(pr.head?.sha ?? '');
  if (!headSha) return fail('pr_state', 'PR head sha missing from the API response', JSON.stringify(pr.head ?? {}).slice(0, 200), 'retry when the API answers with a head sha');
  notes.push(`pr_state: open, mergeable_state=${pr.mergeable_state}, head ${headSha.slice(0, 12)}`);

  // G2 CI — check-runs + legacy statuses on the head sha. Zero of both = no CI
  // configured (docs repos): N/A pass, recorded.
  try {
    const runs = await api.get(`https://api.github.com/repos/${owner}/${repo}/commits/${headSha}/check-runs?per_page=50`);
    const checkRuns: any[] = runs.data?.check_runs ?? [];
    const statusResp = await api.get(`https://api.github.com/repos/${owner}/${repo}/commits/${headSha}/status`);
    const statuses: any[] = statusResp.data?.statuses ?? [];
    if (checkRuns.length === 0 && statuses.length === 0) {
      // fb707538 (2026-10-06): zero check-runs used to pass unconditionally as
      // "no_ci (repo has no CI)" — a verdict written for docs repos. But
      // commits landed on main through the Contents/PR REST dispatch path
      // (single-parent squash "merge: K…" lands, direct base-branch PUTs)
      // create no refs/heads push event, so the `push: branches: [main]` CI
      // trigger never fires and those heads carry ZERO check-runs in a repo
      // that HAS CI workflows — this verdict let 13 of the 25 newest main
      // heads at diagnosis time merge with no CI at all, two of them red (the
      // DEPLOY was the first CI-equivalent run on that code). When the repo
      // has a workflow that runs on PR heads (adversarial-review N4
      // 2026-10-07: "any workflow file" conflates a scheduled-only repo with
      // a CI repo — a scheduled-only workflow never runs on a PR head, so
      // zero check-runs there is genuinely no-CI), zero check-runs is a
      // DISPATCH GAP, not "no CI": refuse as transient — the CI coverage
      // watchdog backfills uncovered main heads
      // (scripts/deploy/ci-coverage-watchdog.sh), and the retry then reads
      // the real verdict (green passes, red blocks).
      let prHeadWorkflows = false;
      try {
        const wf = await api.get(`https://api.github.com/repos/${owner}/${repo}/contents/.github/workflows?ref=${encodeURIComponent(headSha)}`);
        const files: Array<{ name?: string; path?: string; download_url?: string | null }> = Array.isArray(wf.data) ? wf.data : [];
        // Only a workflow that can run ON A PR HEAD makes zero check-runs a
        // dispatch gap. The listing gives names, not triggers — read each
        // file's raw content (it is a repo-relative text file; the accept
        // header bypasses the base64 JSON envelope) and look for the PR/push
        // triggers. Capped at 20 files (a repo with more workflows than that
        // has CI among the newest 20 alphabetically-named ones — and the cap
        // only bounds gate latency, never correctness: a miss just keeps the
        // docs-repo no_ci pass, the fail-open direction this probe already
        // had for unreadable dirs).
        for (const f of files.slice(0, 20)) {
          const p = f.path ?? f.name;
          if (!p || !/\.ya?ml$/.test(p)) continue;
          try {
            // Path segments are encoded but the / separators are literal —
            // `contents/.github/workflows/ci.yml`, not `…workflows%2Fci.yml`.
            const fileUrl = `https://api.github.com/repos/${owner}/${repo}/contents/${p.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(headSha)}`;
            const body = await api.get(fileUrl, 'application/vnd.github.raw');
            const text = typeof body.data === 'string' ? body.data : '';
            if (/(^|\s)(pull_request|push)\s*:/.test(text)) { prHeadWorkflows = true; break; }
          } catch { /* unreadable workflow file — skip it */ }
        }
      } catch {
        prHeadWorkflows = false; // an unreadable workflows dir keeps the docs-repo pass
      }
      if (prHeadWorkflows) {
        return fail('ci',
          'zero check-runs on the head sha in a repo WITH workflows that run on PR heads — a CI dispatch gap, not "no CI"',
          `check-runs=0 statuses=0 pr-head-workflows>0 (head ${headSha.slice(0, 12)})`,
          'get CI to run on the head sha, then retry this merge. The CI coverage watchdog backfills uncovered heads but its cadence is BEST-EFFORT (two 15-min cron grids, GitHub schedule drops happen — a ~3h silent gap was observed on the single-grid day); do not count on a 15-min rescue. Reliable options: push a commit to the PR branch (a push event always dispatches CI), or trigger the CI workflow on the head via workflow_dispatch / a re-run. A merge must never proceed on an unverified head in a repo that has CI',
          { headSha, transient: 'ci_pending' as const, dispatchGap: true });
      }
      notes.push('ci: no_ci (no check-runs or statuses on this ref — repo has no CI)');
    } else {
      // TICKET 9fd8e492 (2026-11-13): ONE pure classifier decides this verdict
      // (head-ci-verdict.ts), shared with the merge-intent cron. Two measured
      // defects came out of the old inline arithmetic:
      //   (a) `combined === 'pending'` was read as "CI still running" EVEN WITH
      //       ZERO legacy statuses. `/commits/<sha>/status` answers
      //       {state:'pending', statuses:[]} for every commit in this repo (none
      //       are written here), so EVERY head read as running: the tool burned
      //       its whole WAIT-ONCE budget (waitedMs 600000 vs the repo's own
      //       ciP50Ms 2379130) on heads where nothing had started.
      //   (b) the maintainer gate's OWN check runs (`maintainer · exact-head
      //       attestation`, the `gate` job) were counted as CI evidence, so a
      //       head whose four required checks were all green was reported as
      //       "CI is RED" — the gate's attestation/pending reason was laundered
      //       into a claim about the code.
      // The classifier can only move a verdict between waiting and a BLOCK;
      // merging still requires the whole gate engine to pass on the exact head.
      const ci = classifyHeadCi({
        checkRuns, statusCount: statuses.length, combinedStatus: String(statusResp.data?.state ?? ''),
      });
      if (ci.verdict !== 'green') {
        const detail = ci.detail.join('\n') || ci.cause;
        if (ci.verdict === 'waiting') {
          return fail('ci', ci.cause, detail, 'wait for the checks to finish, then retry',
            { headSha, transient: 'ci_pending' as const });
        }
        // A gate BLOCK is reported by its REAL reason, never as a CI failure: a
        // lane told "CI is RED, read the failing checks" on an unattested green
        // head goes hunting for a defect in code that was never broken.
        //
        // DELIBERATELY no `transient` (a gate block heals when the attestation or
        // the required check lands, but that is the gate's own budget, not a
        // WAIT-ONCE sleep) and no new flag: the CAUSE carries the distinction, and
        // the merge-intent cron already keys its red wake on the literal
        // 'CI is RED' prefix — so a gate block correctly does NOT book a red wake
        // (reviewer P4, 2026-11-13: an attestation block is not a red commit and
        // must not consume the lane's red-fix loop budget).
        return fail('ci', ci.cause, detail,
          ci.kind === 'gate'
            ? 'this is the maintainer gate\'s verdict, not a failing CI check — read the reasons (attestation / required checks), resolve them, and retry; do not go looking for a code defect'
            : 'read the failing checks, fix, push to the PR branch, and retry once CI is green',
          { headSha });
      }
      notes.push(`ci: green (${checkRuns.length} check-runs, ${statuses.length} statuses)`);
    }
  } catch (err: any) {
    return fail('ci', 'CI verdict unreadable', String(err?.message ?? err).slice(0, 200), 'retry when the Checks API answers; a merge must never proceed on an unknown CI verdict', { headSha });
  }

  // G2.5 red window (ticket 2bccefe0, 2026-10-18): the PR-head guard check
  // (red-window-guard.yml) mints its verdict at PUSH time and G2 above reads
  // only the check-run CONCLUSION — so a merge could land inside an open red
  // window riding a green minted before the window opened (PR #1754: merged
  // 15:16:54Z on a guard SUCCESS minted 15:07:18Z; main's deploy run
  // 39139333344 had concluded failure at 15:16:04Z, 50 s earlier). This gate
  // re-derives the window FRESH from the Actions snapshot at merge time —
  // the SAME single-source selection rule the guard script implements
  // (leaf: red-window-merge-gate.ts; parity pinned by
  // red-window-merge-gate.2bccefe0.test.ts). Scope: the instance's OWN repo
  // only (ownRepoSlug — prod: example-org/crossmodel; a self-hosted instance:
  // its SELF_REPO) and the repo's DEFAULT branch — the guard's own scope;
  // user-project repos keep their existing gates untouched. The deploy-fix
  // label is the SAME lawful override the check exposes (a deploy-repair PR
  // iterating toward green may merge while red — PR #1752). Fail-OPEN on
  // every error class (snapshot unreadable, base unresolvable) — a flaky
  // gate must never wedge the fleet's merges (the 2026-10-17 P0 class).
  try {
    if (redWindowMergeGateDisabled()) {
      notes.push('red_window: kill switch RED_WINDOW_MERGE_GATE_DISABLED=1 — mechanism off');
    } else {
      const slug = `${owner}/${repo}`.toLowerCase();
      const own = ownRepoSlug().toLowerCase();
      if (!own || slug !== own) {
        notes.push(`red_window: ${slug} is not this instance's own repo — no window to guard`);
      } else {
        const labels: string[] = Array.isArray(pr?.labels) ? pr.labels.map((l: any) => String(l?.name ?? '')) : [];
        if (labels.some((name) => name.includes(DEPLOY_FIX_LABEL))) {
          notes.push(`red_window: OVERRIDE label '${DEPLOY_FIX_LABEL}' present on PR #${pullNumber} — merge allowed (deploy-fix iteration), window not evaluated`);
        } else {
          const baseRef = String(pr?.base?.ref ?? '');
          const defaultBranch = String(pr?.base?.repo?.default_branch || 'main');
          const isDefaultBase = !baseRef || baseRef === defaultBranch;
          if (!isDefaultBase) {
            notes.push(`red_window: PR targets ${baseRef || defaultBranch} (not the default branch) — no window to guard`);
          } else {
            // ONE unfiltered snapshot (the script's single-source doctrine);
            // the path+branch filter is applied client-side by classifyRedWindow.
            const snap = await api.get(`https://api.github.com/repos/${owner}/${repo}/actions/runs?per_page=100`);
            const runs: any[] = Array.isArray(snap.data?.workflow_runs) ? snap.data.workflow_runs : [];
            const hasDeploy = runs.some((r) => String(r?.path ?? '') === DEPLOY_WORKFLOW_PATH);
            if (!hasDeploy) {
              notes.push('red_window: no deploy workflow on this repo — no window to guard');
            } else {
              // RWG-1 adversarial review F1 (2026-11-08): the deploy-PROOF head
              // leg must be the LIVE default-branch head — exactly what the
              // script reads via `branches/main`. `pr.base.sha` is NOT that: it
              // is the PR's BRANCH POINT, frozen at PR creation (measured live:
              // PR 2715 base 73e4bc4d vs main 9dcf17e8, 28 commits behind; PR
              // 1874 was 923 behind). Every stale base eventually carried a
              // green deploy of ITS OWN, so passing pr.base.sha let a
              // long-lived PR clear a GENUINE red window on main — a laxer
              // gate than the script's, violating this leaf's "may be
              // STRICTER … never laxer" contract and replaying the very
              // PR-#1754 shape the gate exists to hold. Resolve the live head
              // instead; if that GET fails, pass NO head (the same-sha leg
              // alone remains), which is strictly narrower than today's gate.
              let liveHead: string | undefined;
              try {
                const headResp = await api.get(`https://api.github.com/repos/${owner}/${repo}/branches/${encodeURIComponent(baseRef || defaultBranch)}`);
                const resolved = String(headResp?.data?.commit?.sha ?? '');
                if (resolved) liveHead = resolved;
              } catch {
                notes.push('red_window: could not resolve the live base head — deploy proof limited to the failing run\'s own sha');
              }
              const w = classifyRedWindow(runs, baseRef || defaultBranch, liveHead);
              if (w.state === 'red') {
                return fail('red_window',
                  `main's deploy is RED (run ${w.runId}, sha ${w.runSha}, concluded ${w.concludedAt}) — merging now stacks this PR's deploy onto a failed deploy run`,
                  `run=${w.runId} conclusion=${w.conclusion} sha=${w.runSha} concluded=${w.concludedAt} base=${baseRef || defaultBranch} (FRESH at merge time — the PR-head guard verdict can predate this window; PR #1754, ticket 2bccefe0)`,
                  `add the '${DEPLOY_FIX_LABEL}' label to this PR (the lawful deploy-repair override, the same one the guard check honors), or wait for main's deploy to go green and retry`,
                  { headSha });
              }
              if (w.state === 'unproven') {
                // Ticket 5e3453bb (2026-11-04) — an ACTIVE run never CLEARS a
                // window: only a completed run can. This branch used to discard
                // the newest confirmed verdict and hand back a bare 'unproven',
                // so the SAME repo state refused when nothing was running and
                // was admitted the moment a deploy became active — an in-flight
                // wave laundered a RED main window into an allow. The shadow is
                // now carried through: RED stays a REFUSAL (raised as a TIMING
                // class, so the merge intent re-runs the gates and lands this
                // merge the moment the wave concludes CLEAN — the ticket's
                // bounded hold, no lane churn); a CLEAN shadow is the ordinary
                // coalescing wave and stays admissible, because holding every
                // one of those would freeze the fleet (measured deploy-queue
                // occupancy 86.4% of 2026-11-02T22:56Z..2026-11-04T04:39Z, n=100
                // runs, median completed run 41.8 min — the 2026-10-17 P0 class).
                const shadow = `newest completed deploy on ${baseRef || defaultBranch}: ${w.conclusion ?? 'none'}${w.runId ? ` (run ${w.runId}, concluded ${w.concludedAt ?? 'unknown'})` : ' (none concluded yet)'}`;
                const active = `${w.activeRuns ?? 1} deploy run(s) in flight`;
                if (w.conclusion === 'failure') {
                  return fail('red_window',
                    `main's deploy window is RED behind an in-flight deploy wave — ${shadow}; ${active}. An active run does not clear a red window, so merging now stacks this PR's deploy onto a failed deploy run`,
                    `state=unproven shadow=red run=${w.runId} conclusion=${w.conclusion} sha=${w.runSha} concluded=${w.concludedAt} activeRuns=${w.activeRuns ?? 1} base=${baseRef || defaultBranch} (FRESH at merge time — ticket 5e3453bb: only a COMPLETED run clears a red window)`,
                    `the harness holds this merge and re-runs the gates: it lands as soon as the in-flight wave concludes CLEAN. To go now instead, add the '${DEPLOY_FIX_LABEL}' label to this PR (the lawful deploy-repair override)`,
                    { headSha, transient: 'red_window_in_flight' });
                }
                notes.push(`red_window: ${active}, so the window is UNPROVEN — but ${shadow}, and an active run never clears a completed verdict, so no red window is being laundered: merge allowed (ticket 5e3453bb)`);
              } else {
                notes.push(`red_window: no red window (last completed deploy on ${baseRef || defaultBranch}: ${w.conclusion}, run ${w.runId})`);
              }
            }
          }
        }
      }
    }
  } catch (err: any) {
    notes.push(`red_window: window unreadable (fail-open) — ${String(err?.message ?? err).slice(0, 120)}`);
  }

  // G3 verify chain — session-scoped verify state. Gate flip 2026-09-11
  // (owner: full steam): OBSERVE-ONLY. A red or UNVERIFIED chain is NOTED on
  // the receipt + recorded as a guard_miss metric (seam self_merge_verify_chain)
  // and the merge proceeds — G2 already verified the same head via CI, and
  // 4/4 production reds were environmental (OOM 137) from the lane's OTHER
  // worktree, holding a CI-green platform fix 12.5h. Opt-in
  // VERIFY_CHAIN_GATE_ENFORCE=1 restores a refusal, and only for a CODE-red
  // (not environmental) recorded on THIS PR's head sha (or with no sha at all);
  // UNVERIFIED never refuses — CI on the PR is the verification of record.
  try {
    const { getVerifyState } = await import('./verify-state');
    const vs = await getVerifyState(sessionId);
    if (vs) {
      const red = vs.passed === false;
      const redKind = red ? (vs.environmental ? 'environmental' : 'code') : null;
      const sameHead = !vs.sha || vs.sha === headSha;
      const observed = red || vs.unverified === true;
      if (observed) {
        recordLoopMetric({
          kind: LOOP_METRIC_KINDS.GUARD_MISS,
          sessionId,
          meta: {
            seam: 'self_merge_verify_chain',
            outcome: 'observed',
            passed: vs.passed,
            environmental: vs.environmental === true,
            unverified: vs.unverified === true,
            failedStage: vs.failedStage ?? null,
            sameHead,
            enforced: verifyChainGateEnforced(),
          },
        });
      }
      if (red && verifyChainGateEnforced() && redKind === 'code' && sameHead) {
        return fail('verify_chain', 'this session’s verify chain is red on this head', `failedStage=${vs.failedStage ?? 'unknown'} sha=${String(vs.sha ?? headSha).slice(0, 12)}`,
          'run verify, get the chain green, then retry the merge', { headSha });
      }
      const status = red
        ? `RED (${redKind} failedStage=${vs.failedStage ?? 'unknown'}${sameHead ? '' : ', recorded on a different head'})`
        : 'passed';
      const unverifiedNote = vs.unverified ? ' UNVERIFIED (stages skipped — tool not installed; CI on the PR is the verification of record)' : '';
      notes.push(`verify_chain: ${status}${unverifiedNote}${observed ? ' — noted, not blocking (VERIFY_CHAIN_GATE_ENFORCE=1 re-arms a same-head code-red refusal)' : ''}`);
    } else {
      notes.push('verify_chain: n/a (no verify state this session)');
    }
  } catch { notes.push('verify_chain: n/a (state unreadable)'); }

  // G4 secret scan over the PR diff's ADDED lines.
  let diffText: string | null = null;
  try {
    const diff = await api.get(`https://api.github.com/repos/${owner}/${repo}/pulls/${pullNumber}`, 'application/vnd.github.diff');
    diffText = String(diff.data ?? '');
    const added = diffText.split('\n').filter(l => l.startsWith('+') && !l.startsWith('+++')).join('\n').slice(0, 800_000);
    const { scanTextForSecrets } = await import('../platform/secret-scan');
    const hits = scanTextForSecrets(added);
    if (hits.length) {
      return fail('secret_scan', `the PR diff adds ${hits.length} credential-shaped line(s)`, hits.slice(0, 5).join('; ').slice(0, 400),
        'remove/rotate the credential(s), push the scrubbed branch, and retry — a secret can never be retried through', { headSha });
    }
    notes.push('secret_scan: clean');
  } catch { notes.push('secret_scan: diff unreadable (fail-open — G2/G1 already anchored the evidence)'); }

  // G4.5 batch train (T2c, todo 9c89ab21, 2026-10-17): while a batch train is
  // BOARDING (auto-discovered from an unmerged batch/<ts> branch — the branch
  // IS the state; docs/BATCH_TRAIN.md), a CODE PR may not merge into the
  // repo's DEFAULT branch; docs-only / state-only PRs (.md family, docs/**,
  // .digby/**) still can — the todo's carve-out, verbatim. The train's own
  // landing is a raw fast-forward push to main, never a PR merge, so it never
  // passes through here. Fail-OPEN on BOTH flaky dependencies — discovery
  // errors (a GitHub hiccup must not hold every merge in the fleet — the
  // 2026-10-17 did-it-work P0 lesson) AND an unreadable diff (the runbook
  // makes a slipped merge cheap to absorb: the train's --ff-only refuses, the
  // runner re-cuts and re-boards; a held fleet is strictly worse). The ONLY
  // refusal is the classified case: a live train + base=default + a diff that
  // provably contains non-docs files. Kill switch BATCH_TRAIN_GATE_DISABLED=1.
  try {
    const bt = await import('./batch-train.service');
    const { discoveryApiFromGithub, classifyTrainDocsOnly, filesFromUnifiedDiff, batchTrainGateDisabled } = await import('./batch-train');
    if (batchTrainGateDisabled()) {
      notes.push('batch_train: kill switch BATCH_TRAIN_GATE_DISABLED=1 — mechanism off');
    } else {
    const discoveryApi = discoveryApiFromGithub(api, owner, repo);
    const train = await bt.getLiveBatchTrain(discoveryApi);
    if (train) {
      const baseRef = String(pr?.base?.ref ?? '');
      const defaultBranch = String(pr?.base?.repo?.default_branch || 'main');
      const baseIsDefault = !baseRef || baseRef === defaultBranch;
      const docsOnly = diffText !== null ? classifyTrainDocsOnly(filesFromUnifiedDiff(diffText)).docsOnly : false;
      if (baseIsDefault && diffText !== null && !docsOnly) {
        return fail('batch_train',
          `a batch train is BOARDING (${train.branch}) — code PRs ride the train, they do not merge straight into ${defaultBranch}`,
          `train=${train.branch} sha=${String(train.sha).slice(0, 12)} activity=${train.activity} determinedBy=${train.determinedBy}; base=${baseRef || defaultBranch}; docsOnly=${docsOnly}`,
          `re-target the PR onto ${train.branch} (gh pr edit ${pullNumber} --base ${train.branch}) so the train-runner's merge carries it — docs-only PRs (.md, docs/**, .digby/**) may still merge straight to ${defaultBranch}; docs/BATCH_TRAIN.md is the runbook`,
          { headSha });
      }
      if (baseIsDefault && diffText === null) {
        notes.push(`batch_train: train ${train.branch} boarding but the PR diff is unreadable — fail-open (the runbook's re-board absorbs a slipped merge; a held fleet is the P0 class)`);
      } else {
        notes.push(`batch_train: train ${train.branch} boarding; this PR ${docsOnly ? 'is docs-only — carve-out applies' : `targets ${baseRef} (not the default branch)`}`);
      }
    } else {
      notes.push('batch_train: no live train (direct merges allowed)');
    }
    }
  } catch (err: any) {
    notes.push(`batch_train: discovery error (fail-open) — ${String(err?.message ?? err).slice(0, 120)}`);
  }

  // G6 results-log truncation (tt-rd audit 2026-09-27, finding docs-churn-log-2):
  // the SAME diff, read for DELETIONS this time. A results/tracker/log markdown
  // file losing ≥ RESULTS_LOG_MAX_DELETED_LINES lines AND ≥ 50 % of its pre-PR
  // bytes (one contents GET at the base sha; hunk-span fallback) with no
  // archive/ file added in the same diff is a truncation of an append-only
  // record — two such PRs (#601, #809 on canada-quant/tt-rd: −8,409 and −4,232
  // lines, 399 sections) passed G1–G4 because nothing read the '-' lines.
  // OBSERVE-ONLY by default (2026-09-11 gate flip): a note on the receipt +
  // guard_strike seam 'results_log_truncate' state 'observed'; the merge
  // proceeds. RESULTS_LOG_GUARD_ENFORCE=1 promotes it to a merge gate.
  // Fail-open on every error.
  if (diffText !== null) {
    try {
      const rl = await import('./results-log-guard');
      {
        const stats = rl.parseUnifiedDiff(diffText);
        const candidates = rl.resultsLogCandidates(stats);
        if (candidates.length) {
          const baseRef = String(pr?.base?.sha || pr?.base?.ref || '');
          const preBytes = new Map<string, number | null>();
          for (const c of candidates) {
            try {
              const r = await api.get(`https://api.github.com/repos/${owner}/${repo}/contents/${c.path.split('/').map(encodeURIComponent).join('/')}${baseRef ? `?ref=${encodeURIComponent(baseRef)}` : ''}`);
              const size = Number(r.data?.size);
              preBytes.set(c.path, Number.isFinite(size) && size > 0 ? size : null);
            } catch { preBytes.set(c.path, null); }
          }
          const truncations = rl.findResultsLogTruncations(candidates, (path) => preBytes.get(path) ?? null, stats);
          for (const t of truncations) {
            const enforced = rl.resultsLogGuardEnforced() && t.archiveMissing;
            recordLoopMetric({
              kind: LOOP_METRIC_KINDS.GUARD_STRIKE,
              sessionId,
              meta: { seam: 'results_log_truncate', state: enforced ? 'enforced' : 'observed', path: t.path, deleted: t.deleted, added: t.added, sections: t.sectionsDeleted, ratio: t.ratio, hunkEstimated: t.hunkEstimated, archiveMissing: t.archiveMissing, repo: `${owner}/${repo}`, pullNumber },
            });
            if (enforced) {
              return fail('results_log', `${t.path} loses ${t.deleted} lines (${t.sectionsDeleted} sections) with no archive file added — a results log is append-only on main`,
                rl.renderResultsLogNote(t), rl.RESULTS_LOG_SUGGESTED_FIX, { headSha });
            }
            notes.push(`${rl.renderResultsLogNote(t)} — noted, not blocking (RESULTS_LOG_GUARD_ENFORCE=1 re-arms a refusal)`);
          }
        }
      }
    } catch { /* observe-only — never fail a merge on the guard's own error */ }
  }

  // G7 detector change (audit 2026-10-08 W5-3, detector-change-guard.ts): a PR
  // that changes a framework detector's source (action-verifier, evidence
  // guard, hand-back detector, nightly suite) must ship a RECALL REPLAY test
  // (marker "DETECTOR-RECALL REPLAY") of the detector's prior true positives —
  // five detector RELAXATIONS merged in 44 h with no recall check. A TICKET
  // LANE is refused without one (it adds the replay, or stops at "needs owner
  // review"); every other session gets an observe-only note.
  // DETECTOR_CHANGE_GUARD_OBSERVE_ONLY=1 notes everywhere;
  // DETECTOR_CHANGE_GUARD_DISABLED=1 skips the check. Fail-open on any error.
  if (diffText !== null) {
    try {
      const dg = await import('./detector-change-guard');
      if (!dg.detectorChangeGuardDisabled()) {
        const v = dg.assessDetectorChange(diffText);
        if (v.detectors.length) {
          const ticketLane = v.missingReplay ? await isDispatchedTicketLane(sessionId) : false;
          const enforced = v.missingReplay && ticketLane && !dg.detectorChangeGuardObserveOnly();
          recordLoopMetric({
            kind: LOOP_METRIC_KINDS.GUARD_STRIKE,
            sessionId,
            meta: { seam: 'detector_change', state: enforced ? 'enforced' : 'observed', outcome: enforced ? 'refused' : 'observed', detectors: v.detectors, replayFiles: v.replayFiles.slice(0, 5), missingReplay: v.missingReplay, ticketLane, repo: `${owner}/${repo}`, pullNumber },
          });
          if (enforced) {
            return fail('detector_recall', `DETECTOR CHANGE (${v.detectors.join(', ')}) with no recall replay — a ticket lane may not merge a detector change that has not shown its prior true positives still fire`,
              dg.renderDetectorChangeNote(v, true), dg.DETECTOR_RECALL_SUGGESTED_FIX, { headSha });
          }
          notes.push(dg.renderDetectorChangeNote(v, false));
        }
      }
    } catch { /* never fail a merge on the guard's own error */ }
  }

  return { ok: true, headSha, evidenceNotes: notes };
}

/**
 * Is this session a DEDICATED ticket lane (the fresh-lane dispatcher's
 * context.dispatchMode 'ticket_lane' + dispatchedTo = this session)? Fail-open
 * to false (observe-only) on any read error. Exported for tests.
 */
export async function isDispatchedTicketLane(sessionId: string): Promise<boolean> {
  try {
    const row: any = await (prisma as any).userFeatureRequest?.findFirst?.({
      where: { context: { path: ['dispatchedTo'], equals: sessionId } },
      select: { context: true },
    });
    return !!row && (row.context as any)?.dispatchMode === 'ticket_lane';
  } catch {
    return false;
  }
}

// ── Attempt records (forced reflection) + learnings ring ─────────────────────

export interface AttemptRecord {
  lastHeadSha?: string;
  lastGate?: MergeGate;
  lastEvidenceHash?: string;
  cycles?: number;
  cardFiled?: boolean;
  /** WAIT-ONCE (2026-09-27): the PR head the tool already waited on once — a later call on the same head bounces at once. */
  waitedHeadSha?: string;
}

const attemptKey = (repo: string, pullNumber: number) => `pr:${repo.toLowerCase()}#${pullNumber}`;

export async function readAttempt(chatId: string, repo: string, pullNumber: number): Promise<AttemptRecord> {
  const { storeGet } = await import('../../crossmodel/memory/context-store');
  return (await storeGet<AttemptRecord>([chatId, 'selfmerge'], attemptKey(repo, pullNumber)).catch(() => null)) ?? {};
}

export async function writeAttempt(chatId: string, repo: string, pullNumber: number, rec: AttemptRecord): Promise<void> {
  const { storePut } = await import('../../crossmodel/memory/context-store');
  await storePut([chatId, 'selfmerge'], attemptKey(repo, pullNumber), { ...rec });
}

export async function clearAttempt(chatId: string, repo: string, pullNumber: number): Promise<void> {
  const { storePut } = await import('../../crossmodel/memory/context-store');
  await storePut([chatId, 'selfmerge'], attemptKey(repo, pullNumber), {});
}

/**
 * "Did anything change since the last failed attempt?" A retry with the same
 * head sha AND the same failing-gate evidence is refused — the model must fix
 * something (or the world must move) before the gates re-run.
 */
export function nothingChanged(prev: AttemptRecord, headShaNow: string | null, failure?: { gate: MergeGate; evidenceHash: string }): boolean {
  if (!prev.lastGate) return false;
  if (headShaNow && prev.lastHeadSha && headShaNow !== prev.lastHeadSha) return false;
  if (failure && (failure.gate !== prev.lastGate || failure.evidenceHash !== prev.lastEvidenceHash)) return false;
  return true;
}

/** Append-only per-project learnings ring (cap 40) — the "learn about itself" channel. */
export async function recordMergeLearning(projectId: string | null, line: string): Promise<void> {
  if (!projectId) return;
  try {
    const { storeGet, storePut } = await import('../../crossmodel/memory/context-store');
    const cur = (await storeGet<{ lines?: string[] }>([projectId, 'selfmerge'], 'learnings').catch(() => null)) ?? {};
    const lines = Array.isArray(cur.lines) ? cur.lines : [];
    const stamped = `${new Date().toISOString().slice(0, 16)}Z ${line}`.slice(0, 300);
    await storePut([projectId, 'selfmerge'], 'learnings', { lines: [...lines, stamped].slice(-40) });
  } catch { /* learnings are best-effort */ }
}

export async function readMergeLearnings(projectId: string | null): Promise<string[]> {
  if (!projectId) return [];
  try {
    const { storeGet } = await import('../../crossmodel/memory/context-store');
    const cur = await storeGet<{ lines?: string[] }>([projectId, 'selfmerge'], 'learnings');
    return Array.isArray(cur?.lines) ? cur!.lines! : [];
  } catch { return []; }
}

/**
 * Chat-agent turn helpers — split out of chat-agent.service.ts (SEC-10, 2026-11-20; a pure move).
 *
 * The module-level constants and small helpers runChatAgentTurn leans on: the built-in seat lineup and
 * seat vocabulary, the latency-budget constants, the platform-tool counters for the 'chat_platform_usage'
 * loop metric, the step-0 reconcile pass, the bench-account probe (its memo is module state and lives only
 * here), the human-visible message count and the 'complete' event's slim model cards.
 * chat-agent.service.ts re-exports the public ones; import from there.
 */

import prisma from '../../../config/database';
import { runChatWorker } from '../coding/agent';
// BRIEFING-UNVERIFIED-FILTER (supervisor SOTA round 3, 2026-10-20): the action-class footnote + owner-briefing
// filter for the claims the integrity check could not verify on a supervisor machine wake (pure leaf).
import { type ClaimIdRef } from '../platform/unverified-claims';
// Read receipts are observations, never evidence of an act (the footnote lane's act-evidence probe).
import { PLATFORM_OBSERVE_TOOLS } from '../coding/evidence-tools';
import { chatProfile, CROSS_CHECK_RECONCILE_MS } from '../coding/agent-profiles';
// Grounding telemetry (owner 2026-09-03 search-force removal): one fire-and-
// forget row per chat run so post-launch grounding rates are chartable.
import { recordLoopMetric, LOOP_METRIC_KINDS } from '../platform/loop-metrics.service';
import { MODEL_BENCH_ACCOUNT_EMAIL } from '../platform/model-bench-scorecard';
import type { UsageAccumulator } from '../coding/cost';
// Platform tool NAMES from the dependency-free leaf — NEVER platform-tools.ts
// (its static graph reaches config/env and would kill the jest worker of every
// suite that imports this service): the set 'chat_platform_usage' counts against.
import { PLATFORM_TOOL_NAMES } from '../platform/platform-tool-names';
// WI-C (2026-09-25): type-only — the outcome label itself is a dynamic import at finalize.
import { type DecisionPurpose } from '../platform/decision-gate';
// Compute policy (2026-09-26, docs/DEPTH_UX_SOTA_2026-09-26.md §4/§5 — branch
// cp/harness): the per-turn DepthPlan (preset / gate / escalation), the
// answer-first injector rule, drafts_agree + revision_material at the reconcile,
// the check_state pill events, the Dig-deeper chip and the DepthBudget hook.
// The gate module (platform/compute-policy-gate) is Module A's; every call here
// fails open to the preset plan.
import { DRAFTS_AGREE_DEFAULT_THRESHOLD, type RevisionMaterialVerdict } from '../platform/compute-policy-gate';
import { compactDecisionStash } from './compute-policy-wiring';

// Session titles (2026-09-27): a human-pinned title is never repaired — the
// where-clause of both CAS title writes carries titlePinned:false.
export const titlePinGuard = (): { titlePinned?: false } => ({ titlePinned: false });

// P1.1 (owner handoff 2026-10-05): memoized bench-account probe for synthetic ux_ttft stamping.
// The model-bench pipeline drives chat runs as MODEL_BENCH_ACCOUNT_EMAIL; those rows are
// synthetic evidence, never prod latency (platform/model-evidence.ts loadFresh excludes them).
// Fail-open to not-synthetic: a lookup failure must never corrupt the stamp, only leave a
// row unflagged (the reader's by-account SQL arm still catches pre-flag rows). try/catch,
// not a chained .catch — a missing/partial prisma client (test mocks with no `user` model)
// throws SYNCHRONOUSLY on the property access, before a chained .catch can attach.
let benchAccountUserIdMemo: string | null | undefined;
export const isBenchAccountUser = async (userId: string | null | undefined): Promise<boolean> => {
  if (!userId) return false;
  if (benchAccountUserIdMemo === undefined) {
    try {
      const benchUser = await prisma.user.findUnique({
        where: { email: MODEL_BENCH_ACCOUNT_EMAIL },
        select: { id: true },
      });
      benchAccountUserIdMemo = benchUser?.id ?? null;
    } catch {
      benchAccountUserIdMemo = null;
    }
  }
  return benchAccountUserIdMemo === userId;
};

/**
 * cp/labels (2026-09-26): the INLINE reconcile's revision_material verdict as
 * persisted on metadata.check.verdict — the same shape late-crosscheck's
 * revisionVerdictMeta writes (material / source / decisionId + the gate's
 * compact stash), so a later thumbs / Dig-deeper tap can label the decision
 * from the row alone. Pure; {} when no inline verdict was taken.
 */
export function inlineVerdictMeta(v: RevisionMaterialVerdict | null): { verdict?: Record<string, unknown> } {
  if (!v) return {};
  const decision = v.stash ? compactDecisionStash(v.stash) : null;
  return { verdict: { material: v.material, source: v.source, ...(typeof v.contradicts === 'boolean' ? { contradicts: v.contradicts } : {}), ...(v.decisionId ? { decisionId: v.decisionId } : {}), ...(decision ? { decision } : {}) } };
}
// The compute_policy decision purpose: Module A (branch cp/gate) registers
// 'compute_policy' in the DecisionPurpose union + the modes registry; until that
// merge the cast is the seam — decisionMode() resolves any purpose name through
// store → env (DECISION_GATE_MODE_COMPUTE_POLICY) → the default ('shadow';
// 'off' under NODE_ENV=test), so the harness never awaits a non-act ask.
export const COMPUTE_POLICY_PURPOSE = 'compute_policy' as DecisionPurpose;

/**
 * Rollout watch 2026-09-14: a machine wake whose model turn came back empty
 * (reasoning-only / provider empty completion — the sanitizer's "[no content]"
 * placeholder) used to persist as a literal "[no content]" bubble. It now
 * closes with the doctrine's no-op marker so the noop classifier counts it,
 * the action verifier sees no claims, and the owner reads a sentence.
 */
export const MACHINE_WAKE_EMPTY_NOTE =
  'WAKE: no-op — the model returned no text on this wake (empty completion); nothing was changed.';
/** Tools whose receipts are reads, never actions — the empty-wake note may claim "nothing changed" only when every ok receipt is one of these. */
// Ticket 66007a6e: web_pipe|youtube_pipe joined the alternation because the
// web-probe receipt class now mints (collector-only) ok receipts for web
// tools — without this rider a web_pipe ok receipt would flip the machine-wake
// "acted" count below and mislabel a probe-only wake as an action wake.
// scrape_/search_engine already matched; youtube_pipe is reachable on chat
// surfaces too (agent.ts CHAT_ORCH_TOOLS includes it) and rides along for
// consistency.
export const READ_ONLY_TOOL_RE = /^(get_|list_|search_|read_|describe_|fetch_|check_|view_|goal_get|todo_list|memory_|web_search|search_engine|scrape_|web_pipe|youtube_pipe)/i;

// 2026-08-01 lineup (owner directive): Kimi K3 orchestrates EVERY level —
// L1 Quick, L2 main+synthesis, L3 council lead.
// These constants are the BUILT-IN DEFAULTS of the named seats — each run
// resolves its actual lineup through the instance's model-roles config
// (model-roles.service via resolveRoleModelForRun; fail-open to these), so a
// Digby Edge admin can point every seat at a custom '<label>:<modelId>'
// endpoint (built-in seats 401 on Edge where the cloud provider keys are absent).
// L1 Quick runs the SAME orchestrator seat (owner, 2026-08-01: glm-5.2 → kimi-k3).
export const ORCHESTRATOR_MODEL = 'kimi-k3';             // every level: L1 direct, L2 main+synthesis, L3 council lead
// Image attachments: when the picked orchestrator can't see images, the run
// upgrades to a vision-capable model (kimi-k3 — verified 2026-07, PR #65).
export const VISION_ORCHESTRATOR_MODEL = 'kimi-k3';
// L2's ONE independent cross-checker. Owner 2026-09-03 full-peer redesign:
// DeepSeek V4 Pro (the alias serves the 0813 GA snapshot) runs a genuine
// autonomous tool loop — full maxSteps, its own web + retrieval tools,
// reasoning_effort 'max' + thinking enabled — instead of the one-shot
// SERP-grounded drafter. Was GLM-5.2 one-shot (owner 2026-08-01).
// 2026-09-10: DeepSeek V4.1 Flash (`deepseek-flash`) — the vendor retired V4 Pro
// (routed to V4.1 Flash from 2026-09-14); owner asked for the checker on the
// newest DeepSeek. The admin `double_checker` seat (instance-wide; owner rename
// 2026-09-15 — ONE secondary model for Level 2 AND the Level 3 council) overrides.
export const CROSS_CHECKERS = ['deepseek-flash'];
// Platform-usage telemetry (2026-09-08 agentic expansion): which of a run's
// tool calls were PLATFORM tools (account / fleet / organizational — the set the
// capability playbook teaches), for the 'chat_platform_usage' loop metric.
// Reads the leaf's live list, so tools registered later are counted for free.
const PLATFORM_TOOL_NAME_SET = new Set<string>(PLATFORM_TOOL_NAMES);
/** Count of platform-tool calls in a run's parts (pure; bad input → 0). */
export function countPlatformToolCalls(parts: unknown): number {
  return Array.isArray(parts)
    ? parts.filter((p: any) => p?.type === 'tool_call' && PLATFORM_TOOL_NAME_SET.has(String(p?.name))).length
    : 0;
}
/** Distinct platform tool names called in a run's parts — first-seen order, capped (default 12; pure). */
export function platformToolNamesCalled(parts: unknown, max = 12): string[] {
  if (!Array.isArray(parts)) return [];
  const out: string[] = [];
  for (const p of parts as any[]) {
    const name = p?.type === 'tool_call' ? String(p?.name) : '';
    if (name && PLATFORM_TOOL_NAME_SET.has(name) && !out.includes(name)) {
      out.push(name);
      if (out.length >= max) break;
    }
  }
  return out;
}

// ── Latency budget constants (ticket 62761c89, 2026-08-25) ─────────────────
// Router-classified SIMPLE questions (the auto router would send them to L1):
// the orchestrator stops waiting on the cross-checker draft after this and
// answers without it (deep/council questions keep the CROSS_CHECK_* caps).
// 75s ≈ one thinking one-shot's realistic envelope for a simple lookup.
export const CROSS_CHECK_SIMPLE_WAIT_MS = 75_000;
// …and on the step-0 fast path a simple question skips the 60s late-wait +
// reconcile entirely, keeping only this short grace so a fast checker's
// More-info card still fills.
export const CROSS_CHECK_SIMPLE_CARD_GRACE_MS = 2_000;
// Compute policy (2026-09-26, design §4 D1): a drafts_agree answer at or above
// the purpose's acting bar, in ACT, skips the reconcile pass ("Checked ✓").
// The bar is draftsAgreeThreshold() at the call site (DECISION_GATE_THRESHOLD_
// DRAFTS_AGREE, default this constant) — the SAME value decideDraftsAgree's
// `agree` and decision-gate inActBand use, so the acted set and the E12 act
// band stay identical (drafts_agree label semantics, 2026-09-26).
export const DRAFTS_AGREE_ACT_P = DRAFTS_AGREE_DEFAULT_THRESHOLD;
/** Guest title (2026-09-26): how long 'complete' waits for a still-running
 *  up-front title chain on a guest's FIRST turn — the echo on 'complete' is the
 *  guest client's only second chance (no title endpoint for sessions). */
export const GUEST_TITLE_COMPLETE_WAIT_MS = 4_000;

/**
 * L2 step-0 reconcile pass (2026-08-18, ticket 9e6950d1): when the orchestrator
 * answers with NO tool round, injectSystem (which only delivers from step ≥ 1 —
 * the deliberate research-overlap window) never hands it the cross-check drafts,
 * and the answer would ship UNRECONCILED (~10/day in prod). One bounded one-shot
 * pass with the SAME orchestrator model — question + its draft + the checker
 * block → the final reconciled answer. Returns '' on any failure so the caller
 * falls back to the original draft.
 */
export async function reconcileWithCrossCheck(opts: {
  model: string; question: string; draft: string; block: string;
  sessionId: string; projectId: string; userId: string; userTurnAt: Date | undefined;
  /** A plain user-space chat (userSpaceChatIsolated) — rides into the worker so a tool round it is granted (leaked-tool-call
   *  retry) cannot read the space's project memory through search_memory. */
  projectMemoryIsolated?: boolean;
  isCancelled?: () => boolean;
  /** Bound for the one-shot pass (default CROSS_CHECK_RECONCILE_MS — the inline, user-waiting case; the late path passes CROSS_CHECK_LATE_RECONCILE_MS). */
  timeoutMs?: number;
  /** Telemetry label — where the pass runs. */
  path?: 'inline' | 'late';
  /** WI-D: the turn's shared spend ledger — the reconcile pass's tokens land on the turn's run_spend row. */
  usage?: UsageAccumulator;
}): Promise<string> {
  const reconcileBoundMs = opts.timeoutMs ?? CROSS_CHECK_RECONCILE_MS;
  const reconcileT0 = Date.now();
  // One crosscheck_reconcile row per pass (autonomy loop #4): 11 "reconcile
  // pass returned empty" lines in 4 h had no timing and no cause — timeout
  // vs a genuinely empty completion is what decides the fix.
  const recordReconcile = (outcome: 'ok' | 'empty' | 'timeout' | 'error') => {
    try {
      recordLoopMetric({
        kind: LOOP_METRIC_KINDS.CROSSCHECK_RECONCILE, sessionId: opts.sessionId,
        value: Date.now() - reconcileT0,
        meta: { path: opts.path ?? 'inline', outcome, boundMs: reconcileBoundMs, draftChars: opts.draft.length, blockChars: opts.block.length },
      });
    } catch { /* telemetry never breaks the pass */ }
  };
  const reconcileDoctrine = 'You are finalizing an answer. Below are the user\'s QUESTION, your earlier DRAFT ANSWER, and an independent model\'s CROSS-CHECK DRAFT answering the same question. Reconcile them into the FINAL answer: adopt what the cross-check got right, correct what it got wrong, and where they genuinely disagree go with the stronger evidence and note the disagreement honestly. Preserve your draft\'s structure, format, and depth unless the cross-check materially changes it. Output ONLY the final answer to the question — no meta-commentary about the reconciliation process. ' +
    // Owner 2026-09-18 ("what happened to the follow-ups?"): the reconciled
    // text IS the user's final message, so it must carry the same end-of-answer
    // chrome the draft did — this doctrine never asked for it, so a step-0 L2
    // answer shipped its offer SENTENCE but no chips (and could drop a canvas).
    'Your DRAFT may end with a [FOLLOWUPS]…[/FOLLOWUPS] block and may contain [CANVAS …]…[/CANVAS] blocks: KEEP them in the final answer — the [FOLLOWUPS] block stays the very last thing, verbatim unless the reconciliation changed the answer (then update the chips to fit), and every [CANVAS] block stays intact. Never drop or paraphrase these blocks.';
  const result = await Promise.race([
    runChatWorker({
      worktree: '', sessionId: opts.sessionId, projectId: opts.projectId, userId: opts.userId,
      ...(opts.projectMemoryIsolated ? { projectMemoryIsolated: true } : {}),
      permissionMode: 'auto', model: opts.model, projectName: 'chat', branch: 'chat',
      userTurnAt: opts.userTurnAt,
      history: [],
      userMessage: `QUESTION:\n${opts.question}\n\nYOUR DRAFT ANSWER:\n${opts.draft}\n\n${opts.block}\n\nWrite the final reconciled answer now.`,
      // One-shot reconciler (maxSteps 1 → the loop omits tools on the last
      // step): same proven shape as the one-shot checker drafters above.
      profile: { ...chatProfile('thinking', false), maxSteps: 1, runDeadlineMs: reconcileBoundMs },
      doctrineOverride: reconcileDoctrine,
      noWebTools: true,
      emit: () => {},
      isCancelled: opts.isCancelled,
      usage: opts.usage,
      // Seat honesty (prod 2026-09-25, run rmuhe55kkcd97v7): this is the LEAD
      // model borrowing the cross_checker worker shape for one step — meter it
      // under its own seat 'reconcile', not as the Double Checker (run_spend
      // meta.seats read glm-5.3:[lead,cross_checker]). The worker ROLE below is
      // unchanged: its prompt/toolset are what the one-shot needs.
      usageRole: 'reconcile',
    }, 'cross_checker'),
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error('cross-check reconcile deadline')), reconcileBoundMs + 15_000).unref()),
  ]).catch((err: any) => {
    recordReconcile(/reconcile deadline/.test(String(err?.message ?? '')) ? 'timeout' : 'error');
    throw err;
  });
  const text = (result.finalText || '').trim();
  recordReconcile(text ? 'ok' : 'empty');
  return text;
}
/**
 * Seat vocabulary (owner 2026-09-15): status lines, model cards and the admin
 * Model-roles page share ONE set of names — "Digby" (lead), "Double Checker"
 * (the one secondary model: Level 2 parallel answer + Level 3 council) and
 * "Triple Checker" (Level 3 council). Labels follow the SEAT, never the vendor
 * — any model can occupy any seat. Cards are keyed by seat too, so two seats
 * on the same vendor never collide. Mirrors frontend model-display SEAT_LABELS.
 */
export const SEAT_LABELS = { lead: 'Digby', double: 'Double Checker', triple: 'Triple Checker' } as const;
export const SEAT_CARD_KEYS = { lead: 'digby', double: 'double_checker', triple: 'triple_checker' } as const;
/** modelLabels payload (card key → seat label) for the complete event / persisted metadata. */
export const SEAT_MODEL_LABELS: Record<string, string> = {
  [SEAT_CARD_KEYS.lead]: SEAT_LABELS.lead,
  [SEAT_CARD_KEYS.double]: SEAT_LABELS.double,
  [SEAT_CARD_KEYS.triple]: SEAT_LABELS.triple,
};
export type CouncilSeat = 'double_checker' | 'triple_checker';
/** Human status phrase for a sub-agent's tool RESULT (owner 2026-09-15: the
 *  line used to read "is analyzing the search engine result (8070 B)…" — a
 *  raw tool id plus developer telemetry). */
export function toolResultPhrase(toolName: string): string {
  const n = String(toolName || '');
  if (n === 'search_engine' || n === 'web_pipe') return 'is reading the search results';
  if (n === 'search_memory') return 'is checking what it already knows';
  if (n.startsWith('scrape') || n === 'browser_task') return 'is reading the page';
  if (/search/i.test(n)) return 'is reading what it found';
  return 'is reviewing what came back';
}
const COUNCIL_SEAT_LABEL: Record<CouncilSeat, string> = { double_checker: SEAT_LABELS.double, triple_checker: SEAT_LABELS.triple };

/**
 * Compact digest of a run's tool work for the seat-fallback harness notice
 * (2026-09-11): CALL/RESULT lines with names and truncated args/results, so the
 * model finishing the turn treats them as evidence already gathered and does
 * not redo side effects. Bounded; pure; exported for tests.
 */
export function summarizeToolEvidence(parts: any[] | undefined, opts?: { maxLines?: number; maxChars?: number }): string {
  const maxLines = opts?.maxLines ?? 24;
  const maxChars = opts?.maxChars ?? 300;
  const out: string[] = [];
  for (const p of parts ?? []) {
    if (!p || (p.type !== 'tool_call' && p.type !== 'tool_result')) continue;
    const body = p.type === 'tool_call' ? JSON.stringify(p.args ?? {}) : String(p.result ?? '');
    out.push(`- ${p.type === 'tool_call' ? 'CALL' : 'RESULT'} ${p.name ?? '?'}: ${body.replace(/\s+/g, ' ').slice(0, maxChars)}`);
    if (out.length >= maxLines) { out.push('- … (more tool work omitted)'); break; }
  }
  return out.join('\n');
}

/**
 * Harness-authored guard chrome (the action-guard notice unshifted into parts,
 * or an evidence-guard wrapper): persists byte-identical — guard-chrome-redact
 * detects these by banner prefix and its contract says storage never drifts.
 * Prefix literals mirror guard-chrome-redact.ts (not exported there; this file
 * may not widen that module's surface).
 */
export const isGuardChromeText = (t: string): boolean => {
  const lead = t.trimStart();
  return lead.startsWith('[ACTION VERIFIER —') || lead.startsWith('[HARNESS EVIDENCE GUARD —');
};

/** metadata.origin values that mark MACHINE traffic (wakes + agent sends) —
 *  mirrors fleet.service's MACHINE_ORIGINS ('machine' is a legacy stamp). */
const MACHINE_ROW_ORIGINS = ['schedule', 'hook', 'agent', 'machine', 'webhook'];

/**
 * How many of a chat's persisted messages are HUMAN-VISIBLE conversation
 * (machine-origin rows excluded). Powers the titling windows (audit p10): raw
 * history length overstates human turns once machine wakes have run, closing
 * both title windows before the human's first real message.
 */
export async function countHumanVisibleMessages(chatId: string, excludeMessageId?: string): Promise<number> {
  // Orphan-recovery re-fire (ticket 68bc5aec): excludeMessageId drops the
  // recovered turn's own (already-persisted) user row from BOTH counts so the
  // titling windows see exactly the prior-turn count the original send saw.
  const exclude = excludeMessageId ? { id: { not: excludeMessageId } } : {};
  const [total, machine] = await Promise.all([
    prisma.crossModelMessage.count({ where: { chatId, ...exclude } }),
    prisma.crossModelMessage.count({
      where: { chatId, ...exclude, OR: MACHINE_ROW_ORIGINS.map(origin => ({ metadata: { path: ['origin'], equals: origin } })) },
    }),
  ]);
  return Math.max(0, total - machine);
}

/**
 * Wire shape for the 'complete' event's model cards (legacy slimModels parity,
 * adversarial review H3 2026-07-23): every card's response is truncated to 200
 * chars so a deep-research complete event stays small enough for Cloudflare
 * Tunnel/proxies (oversized SSE events were silently dropped — the "messages
 * don't show unless you switch conversations" bug). The client builds the
 * assistant message from accumulated 'chunk' text and full 'model-response'
 * events; the FULL models map still persists in the assistant row's metadata
 * (More-info panel after reload). All other card metadata
 * (model/modelUsed/time/error/webSearchUsed) is kept intact.
 */
export function slimChatModelCards(models: Record<string, any>): Record<string, any> {
  const slim: Record<string, any> = {};
  for (const [key, val] of Object.entries(models)) {
    const { response, ...meta } = val as any;
    slim[key] = { ...meta, response: (response || '').substring(0, 200) };
  }
  return slim;
}

/**
 * BRIEFING-UNVERIFIED-FILTER review fix (2026-10-20): the ACT-EVIDENCE probe the finalize footnote lane
 * hands collectUnverifiedClaims. An id in an unverified action claim's sentence exonerates the claim only
 * when it proves the act HAPPENED: an executed (ok) ACTION receipt of THIS chat — read receipts
 * (PLATFORM_OBSERVE_TOOLS) are observations, never acts — or, for a FULL uuid, a message THIS chat sent
 * (metadata.sourceChatId / originSourceChatId, same owner). The first cut asked "does the id exist
 * anywhere" (citedIdExistsAnywhere + any user's receipt by 8-char prefix), so the lane / goal / todo a
 * phantom dispatch TARGETS — which always exists — exonerated it ("I messaged lane 7fbd168c to rerun the
 * eval" on a zero-tool wake reached the owner briefing as fact). Receipt lookups ride the (chatId,
 * createdAt) index; a message is looked up only by its exact PK (an 8-hex prefix LIKE on
 * crossmodel_messages has no usable index). Owner-scoped by construction (this chat's rows). A throw is
 * caught by the caller, which counts the id as evidence (fail toward NOT annotating).
 */
export function unverifiedActEvidenceProbe(chatId: string, userId: string): (ref: ClaimIdRef) => Promise<boolean> {
  return async (ref: ClaimIdRef): Promise<boolean> => {
    const receipt = await prisma.runToolReceipt.findFirst({
      where: { chatId, ok: true, tool: { notIn: [...PLATFORM_OBSERVE_TOOLS] }, id: ref.exact ? ref.id : { startsWith: ref.id } },
      select: { id: true },
    });
    if (receipt) return true;
    if (!ref.exact) return false;
    const msg = await prisma.crossModelMessage.findUnique({ where: { id: ref.id }, select: { metadata: true, chat: { select: { userId: true } } } });
    const meta = (msg?.metadata ?? null) as Record<string, unknown> | null;
    const sender = meta ? (meta.sourceChatId ?? meta.originSourceChatId) : undefined;
    return !!msg && msg.chat?.userId === userId && sender === chatId;
  };
}

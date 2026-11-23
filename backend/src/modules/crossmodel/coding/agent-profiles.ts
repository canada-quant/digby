/**
 * Agent profiles (One-Digby Phase 2, step 1).
 *
 * A profile parameterizes the SHARED agentLoop so the coding orchestrator and
 * the (upcoming) chat engine run on one engine with different doctrine, tool
 * policy, and budgets. CODING_PROFILE is EXACTLY today's coding behavior — this
 * file changes nothing until a non-default profile is passed.
 */

import { PLATFORM_TOOL_NAMES } from '../platform/platform-tool-names'; // leaf — NOT platform-tools.ts (drags in platform.service's chain)

export interface AgentProfile {
  kind: 'coding' | 'chat' | 'chat_research';
  /** Top-level orchestrator tool rounds. */
  maxSteps: number;
  /** Per-run cap on total worker delegations. */
  maxDelegations: number;
  /** Running-transcript compaction budget (chars). */
  contextCharBudget: number;
  /**
   * Wall-clock deadline: past it the loop forces the NEXT step to be the last
   * (tools omitted → the model must answer). undefined = no deadline (coding).
   */
  runDeadlineMs?: number;
  /**
   * Token-idle stall bound for every model turn (coding-model.ts runModelTurn `stallMs`): a stream that delivers no
   * token for this long is cut (ESTALL → the transient retry lane). Set by the deep-research council profiles,
   * which carry no wall clock (2026-10-20, chat-agent/council-dispatch.ts researchNoWallClock). undefined = no watchdog.
   */
  streamStallMs?: number;
  /**
   * Workspace features: repo context + agent guide + file/git/process/verify
   * tools + session container. false = pure conversational agent (Phase 2 chat).
   */
  workspaceTools: boolean;
  /** Re-inject <plan> reminders each turn (coding). */
  planReminders: boolean;
  /** Which memory tiers feed the system prompt. */
  memorySource: 'coding' | 'chat';
  /**
   * Supervisor chats only (fleet + project supervisors): keeps the
   * supervisor-state / infra-blocker tools in the offered schema. Every other
   * profile drops them — their executors refuse outside a supervisor chat, so
   * offering them elsewhere only gives a decoder a wrong target
   * (coding/tool-scope.ts, owner 2026-09-22).
   */
  supervisorTools?: boolean;
}

/**
 * Platform tools ("Digby can use Digby", P1) that the CHAT profile's orchestrator
 * opts into — chat-pipeline agents can manage chats/projects/schedules as the
 * user, exactly like the coding orchestrator. The schemas + dispatch live in
 * platform/platform-tools.ts (registered for coding runs via coding/tools.ts);
 * agent.ts's CHAT_ORCH_TOOLS filter unions this list so chat runs advertise them.
 *
 * Three-tier gating (chat runs hardcode permissionMode 'auto', so tier 3 is
 * the real guard there):
 *   1. READ tools (list_chats / get_chat_status / list_schedules): ungated.
 *   2. ORGANIZATIONAL mutations (create/move/rename/archive chats + folders):
 *      gated by checkPermission — auto-allowed in 'auto' runs (reversible, low
 *      blast radius).
 *   3. CONSEQUENTIAL tools (schedule_message / cancel_schedule /
 *      send_chat_message / start_coding_session): USER-TURN-ANCHORED
 *      confirmation enforced inside executePlatformTool regardless of
 *      permissionMode (platform/pending-confirmations.ts) — the first call
 *      registers a pending confirmation; only a re-call from a NEW real user
 *      turn (pending.createdAt < ctx.userTurnAt, args unchanged) executes.
 *      Prompt injection can register a pending but can never confirm one.
 * delete_chat/delete_project stay ask-only regardless of mode (in a chat run
 * the approval prompt auto-denies on timeout — destructive ops simply can't
 * proceed unattended).
 */
export const CHAT_PROFILE_PLATFORM_TOOLS: string[] = [...PLATFORM_TOOL_NAMES];

/** Digby Code orchestrator budgets. Raised to the practical ceiling (owner
 *  directive 2026-07-22: "make all turns and iterations and timeouts as maxed
 *  as possible") — coding runs are unattended long-haul work with no latency
 *  contract; compaction + the plan-drift nudges + the degeneration guard keep
 *  a long run healthy, and Stop/steer keep the user in control. Chat profiles
 *  below keep their tight interactive budgets. */
export const CODING_PROFILE: AgentProfile = {
  kind: 'coding',
  maxSteps: 200,
  maxDelegations: 100,
  contextCharBudget: 90_000, // only when the seat carries no budget — a resolvable seat sizes the run (codingContextCharBudget)
  workspaceTools: true,
  planReminders: true,
  memorySource: 'coding',
};

/**
 * Chat profiles by patience mode (One-Digby Phase 2, step 5+ uses these).
 * Budgets per the locked plan table — with amendment C2 applied: cross-checker
 * deadlines start at today's PROVEN draft numbers (soft ~180s / hard 240s),
 * tightened later from metrics, not hope.
 */
export function chatProfile(mode: 'single_thinking' | 'thinking', hasWorkspace: boolean): AgentProfile {
  void hasWorkspace; // read-only workspace tools are appended by the runner
  if (mode === 'thinking') {
    return {
      kind: 'chat',
      maxSteps: 8,            // research rounds + post-drafts synthesis (raised 2026-07-16: owner's exampleorg run was cut mid-deliverable at 4/240s)
      maxDelegations: 2,
      contextCharBudget: 100_000, // heavy research runs (SERP + drafts + web_pipe digests) compacted too eagerly at 60k
      runDeadlineMs: 480_000, // only binds when genuinely still working — normal L2 finishes far earlier
      workspaceTools: false,
      planReminders: false,
      memorySource: 'chat',
    };
  }
  return {
    kind: 'chat',
    maxSteps: 6,
    maxDelegations: 2,      // research helpers (web_researcher / cross_checker)
    contextCharBudget: 80_000, // web_pipe digests add up on deep questions
    // 2026-07-16: deep questions on L1 (Qwen + 2x web_pipe) were budget-cut at
    // 180s mid-research; the deadline only binds when genuinely still working,
    // so simple L1 questions stay just as fast.
    runDeadlineMs: 240_000,
    workspaceTools: false,
    planReminders: false,
    memorySource: 'chat',
  };
}

/**
 * Chat compaction budget vs the seat's REAL window (audit 2026-11-10, Phase 3).
 *
 * The chat profiles' constants above were sized when a chat seat was a ~128k
 * model: 80k / 100k chars (~20-25k tokens) of transcript. On a 1M-token Kimi
 * K3 or GLM-5.3 seat that is ~2.5% of the window — the loop compacted a
 * transcript that had barely started. A chat run now sizes to the model, at
 * half the seat's char budget (the other half is headroom for the next turn's
 * tool results + the summary itself), capped at 1M chars (~250k tokens) so a
 * 4M-char seat does not hold a quarter-million-token transcript on the
 * interactive path.
 *
 * A small-window seat keeps today's behaviour: when the profile budget already
 * fits (Qwen's 120k chars vs the 80k/100k chat constants) the profile binds,
 * and a profile LARGER than the seat (the supervisor's 1M on a 160k gateway
 * seat) keeps today's min() cap so the transcript can never exceed the window.
 */
export const CHAT_CONTEXT_WINDOW_FRACTION = 0.5;
export const CHAT_CONTEXT_CHAR_CEILING = 1_000_000;

/**
 * Kill switch: CHAT_CONTEXT_MODEL_SIZED_DISABLED=1 restores the pre-2026-11-10
 * chat budget exactly — min(profile, seat) — without a deploy.
 */
export function chatContextModelSizedDisabled(): boolean {
  const v = String(process.env.CHAT_CONTEXT_MODEL_SIZED_DISABLED ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'on';
}

/**
 * Pure: the starting compaction budget for a CHAT run on a seat whose real
 * window is `seatContextChars` (agent.ts's provider.contextChars).
 *   - unknown window (null / undefined / <= 0) → the profile budget, unchanged.
 *   - a seat NARROWER than the profile budget → the seat (today's min(): never
 *     ask for more transcript than the window holds, e.g. a supervisor's 1M on
 *     a 160k gateway seat).
 *   - otherwise max(profile, min(half the window, 1M chars)) — the raise.
 */
export function chatContextCharBudget(profileBudget: number, seatContextChars: number | null | undefined): number {
  if (seatContextChars === null || seatContextChars === undefined || !(seatContextChars > 0)) return profileBudget;
  if (profileBudget >= seatContextChars) return seatContextChars;
  return Math.max(profileBudget, Math.min(seatContextChars * CHAT_CONTEXT_WINDOW_FRACTION, CHAT_CONTEXT_CHAR_CEILING));
}

/**
 * CODING compaction budget vs the seat's REAL window (ENG-4, 2026-11-19) — the
 * coding twin of chatContextCharBudget above (PR #17).
 *
 * What was already true: a coding run on a resolvable seat never compacted at
 * the 90k CODING_PROFILE constant (~22k tokens). agent.ts took the seat's own
 * char budget (provider.contextChars): the built-in table's live-verified
 * per-model budgets, or, on a custom endpoint, registryContextChars(window) =
 * clamp(2 × window, 160k, 4M) — "~50% of the window at 4 chars/token" — or a
 * family / gateway-family / 160k-default guess when no window is published.
 *
 * What was wrong: that registry sizing floors at 160k chars (~40k tokens) EVEN
 * WHEN the endpoint publishes a smaller window, and nothing left room for the
 * output the seat asks for (max_tokens — 131,072 on a custom endpoint by
 * default) or for the coding lane's own tool schema (the orchestrator offers
 * ~230k chars of it on every call, measured 2026-11-19). On a 32k-token
 * self-hosted model the coding budget was 160k chars — several times the
 * window — so compaction could not fire before the server rejected the
 * request; every step past the window paid a 400 and the provider
 * size-recovery lane. On a 128k window the orchestrator's 262k-char budget
 * compacted at ~46k tokens of transcript, which with the ~58k-token schema
 * left almost nothing of the window for the output.
 *
 * Now, when the seat's window is KNOWN in tokens — a registry window probed by
 * Detect capabilities or declared by the admin, or the gateway's own LiteLLM
 * /model/info window (ProviderConfig.contextWindowTokens):
 *   share  = window × 4 chars/token × 0.5 — the SAME half-the-window fraction
 *            PR #17 gives a chat run (CHAT_CONTEXT_WINDOW_FRACTION) and the
 *            registry sizing already used, so a large window is unchanged;
 *   fit    = (window − output reserve − tool-schema reserve) × 4 chars/token,
 *            output reserve = min(the seat's own output cap, window / 4) — the
 *            per-turn learned-window clamp (coding-model outputBudgetFixForRejection)
 *            shrinks max_tokens to what is left, so the reserve is the room the
 *            model is guaranteed to keep for reasoning + answer; tool reserve =
 *            the run's offered schema at the same 4 chars/token (tool-diet.ts
 *            measured the chat roster at 208 tools ≈ 49k o200k tokens, ~4.6
 *            chars/token, so 4 errs on the side of reserving more);
 *   budget = clamp(min(share, fit), CODING_CONTEXT_CHAR_FLOOR, CODING_CONTEXT_CHAR_CEILING).
 * The 70% compaction trigger (compaction.ts COMPACTION_TRIGGER_RATIO) is the
 * slack on top of the fit: even at a denser 3 chars/token the trigger-level
 * transcript is ~93% of what the fit leaves.
 *
 * Unknown window → exactly today: the seat's own char budget (built-ins, whose
 * per-model budgets are hand-verified fits — see the kimi-k3 output-cap note in
 * coding-model.ts — and the inferred family / gateway-family / default sizings,
 * which keep agent.ts's size-rejection self-correction), or the profile's 90k
 * when the seat carries none.
 *
 * FLOOR 32k chars (~8k tokens, trigger ~22k): a window so small that the tool
 * schema + output reserve already exhaust it cannot be rescued by compaction
 * (the convergence guard in compaction.ts stops a cut that cannot get under the
 * trigger after one try, and the provider size-recovery lane is the only net).
 * The floor only stops the budget collapsing to zero / negative there, which
 * would trigger a pointless summariser call on the very first step.
 *
 * CEILING 4M chars (~1M tokens) — the existing fleet cap (coding-model.ts
 * REGISTRY_CONTEXT_CHARS_MAX), deliberately NOT chat's 1M: chat's cap guards
 * the interactive path, while a coding run is unattended long-haul work with no
 * latency contract (CODING_PROFILE above). The largest seats (glm-5.3,
 * deepseek-flash) were live-verified at ~1M tokens, and the lanes that run near
 * it earn ~97% prompt-cache hits (context-gauge.ts) — every compaction is a
 * prefix edit that throws that cache away and pays a summariser, so a lower cap
 * would trade cheap cached refills for cache breaks (and re-open the 2026-10-06
 * T1-1 compaction storm the family sizing fixed). The ceiling bounds any FUTURE
 * multi-million-token window at the size Digby has measured; no seat exceeds it
 * today. CODING_CONTEXT_MODEL_SIZED_DISABLED=1 restores the pre-ENG-4 budget
 * (`seat ?? profile`) exactly.
 */
export const CODING_CONTEXT_WINDOW_FRACTION = CHAT_CONTEXT_WINDOW_FRACTION;
/** The transcript chars-per-token convention every budget in coding/ uses (registryContextChars, the built-in table). */
export const CODING_CONTEXT_CHARS_PER_TOKEN = 4;
/** Tool-schema chars per token for the reserve — the transcript convention; slightly conservative vs the ~4.6 tool-diet.ts measured. */
export const CODING_SCHEMA_CHARS_PER_TOKEN = 4;
/** The output reserve never takes more than this share of the window. */
export const CODING_OUTPUT_RESERVE_WINDOW_FRACTION = 0.25;
/** Output reserve for a seat that names no output cap — coding-model DEFAULT_TURN_MAX_TOKENS (runModelTurn's default). */
export const CODING_DEFAULT_OUTPUT_RESERVE_TOKENS = 16_384;
export const CODING_CONTEXT_CHAR_FLOOR = 32_000;
export const CODING_CONTEXT_CHAR_CEILING = 4_000_000;

/**
 * Kill switch: CODING_CONTEXT_MODEL_SIZED_DISABLED=1 restores the pre-ENG-4
 * coding budget exactly — the seat's char budget, else the profile's — without
 * a deploy.
 */
export function codingContextModelSizedDisabled(): boolean {
  const v = String(process.env.CODING_CONTEXT_MODEL_SIZED_DISABLED ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'on';
}

/** Where a coding run's budget came from (the log line + the context_budget row name it). */
export type CodingContextBudgetSource =
  | 'probed_window'   // a registry window Detect capabilities measured
  | 'declared_window' // a registry window the admin typed / imported
  | 'gateway_window'  // the endpoint's own /model/info or GET /models window, read at run time
  | 'vendor_window'   // the vendor's documented window for this model on this host
  | 'seat'            // no window in tokens: the seat's own char budget (built-in table / family / default guess)
  | 'profile';        // the seat carries no budget at all: the profile constant (90k)

export interface CodingSeatContext {
  /** The seat's own transcript budget in chars (ProviderConfig.contextChars). */
  contextChars?: number | null;
  /** The seat's REAL window in tokens, when one is measured / declared (ProviderConfig.contextWindowTokens). */
  windowTokens?: number | null;
  /** How that window is known (ProviderConfig.contextWindowSource). */
  windowSource?: 'probed' | 'declared' | 'gateway' | 'vendor' | null;
  /** The output cap the seat sends (max_tokens / max_completion_tokens), when it names one. */
  outputTokens?: number | null;
  /** JSON chars of the tool schema the run offers the model (tool-diet schemaChars). */
  toolSchemaChars?: number | null;
}

export interface CodingContextBudget {
  chars: number;
  source: CodingContextBudgetSource;
  /** Present when the window is known: the inputs the budget was derived from. */
  windowTokens?: number;
  outputReserveTokens?: number;
  toolReserveTokens?: number;
  /** min(share, fit) before the floor / ceiling, and which term bound it. */
  derivedChars?: number;
  bound?: 'share' | 'fit' | 'floor' | 'ceiling';
}

const positive = (n: number | null | undefined): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;

/**
 * Pure: the compaction budget for a CODING run (orchestrator or worker — each
 * passes its OWN seat: a worker on a different seat sizes to that seat's
 * window). See the block comment above for the formula and the constants.
 */
export function codingContextCharBudget(profileBudget: number, seat: CodingSeatContext | null | undefined): CodingContextBudget {
  const w = positive(seat?.windowTokens) ? Math.floor(seat!.windowTokens!) : undefined;
  if (w === undefined) {
    if (positive(seat?.contextChars)) return { chars: Math.min(seat!.contextChars!, CODING_CONTEXT_CHAR_CEILING), source: 'seat' };
    return { chars: profileBudget, source: 'profile' };
  }
  const outputCap = positive(seat?.outputTokens) ? Math.floor(seat!.outputTokens!) : CODING_DEFAULT_OUTPUT_RESERVE_TOKENS;
  const outputReserveTokens = Math.min(outputCap, Math.floor(w * CODING_OUTPUT_RESERVE_WINDOW_FRACTION));
  const toolReserveTokens = positive(seat?.toolSchemaChars) ? Math.ceil(seat!.toolSchemaChars! / CODING_SCHEMA_CHARS_PER_TOKEN) : 0;
  const share = Math.floor(w * CODING_CONTEXT_CHARS_PER_TOKEN * CODING_CONTEXT_WINDOW_FRACTION);
  const fit = (w - outputReserveTokens - toolReserveTokens) * CODING_CONTEXT_CHARS_PER_TOKEN;
  const derivedChars = Math.min(share, fit);
  const chars = Math.min(CODING_CONTEXT_CHAR_CEILING, Math.max(CODING_CONTEXT_CHAR_FLOOR, derivedChars));
  const bound = chars === CODING_CONTEXT_CHAR_CEILING && derivedChars > CODING_CONTEXT_CHAR_CEILING ? 'ceiling'
    : chars === CODING_CONTEXT_CHAR_FLOOR && derivedChars < CODING_CONTEXT_CHAR_FLOOR ? 'floor'
      : fit < share ? 'fit' : 'share';
  const source: CodingContextBudgetSource = seat?.windowSource === 'probed' ? 'probed_window'
    : seat?.windowSource === 'gateway' ? 'gateway_window'
      : seat?.windowSource === 'vendor' ? 'vendor_window'
        : 'declared_window';
  return { chars, source, windowTokens: w, outputReserveTokens, toolReserveTokens, derivedChars, bound };
}

/**
 * The Auto QUICK lane (dynamic roster phase 2, 2026-10-03; owner chose option
 * B — docs/DYNAMIC_ROSTER_PLAN_2026-10-03.md): a lookup / live fact answered by
 * the Quick answers seat with web tools, thinking off and no checker. Four
 * rounds cover search → read → answer with one retry; the deadline only binds
 * a turn that is genuinely still working (BrightData SERPs run 3–20 s each).
 */
export function quickChatProfile(): AgentProfile {
  return {
    kind: 'chat',
    maxSteps: 4,
    maxDelegations: 0,
    contextCharBudget: 60_000,
    runDeadlineMs: 120_000,
    workspaceTools: false,
    planReminders: false,
    memorySource: 'chat',
  };
}

/**
 * Fleet Supervisor profile (2026-08-22 rebuild, Phase 0). The supervisor is a
 * plain chat (isSupervisor=true) whose machine wakes must survey the fleet →
 * act → verify in ONE run. The stock 'thinking' budget (8 steps / 480s) was
 * the direct cause of the phantom-dispatch incident: tools are omitted on the
 * loop's last step (agent.ts), so a wake that burned its 8 rounds surveying
 * hit the forced answer step and NARRATED dispatches it never executed
 * (fabricated session UUIDs, prod 2026-08-21). Raised to survey→act→verify
 * headroom; still chat-tier (no workspace) — the boundary is runtime, not
 * rules. Selected in chat-agent.service for isSupervisor chats only.
 */
export function supervisorProfile(): AgentProfile {
  return {
    kind: 'chat',
    maxSteps: 24,           // survey (list_chats/status/goals) → act (dispatch/nudge) → verify + state update
    maxDelegations: 2,      // research helpers (web_researcher / cross_checker), same as chat
    // Owner 2026-09-11: the supervisor runs on a 1M-token seat (glm-5.3 max
    // thinking / kimi-k3) and must hold the whole fleet picture — 1M chars
    // (~250k tokens) of transcript before compaction, not the 100k chat
    // default. Chat runs now size to the seat's real window too
    // (chatContextCharBudget); 1M is the ceiling, so this profile is unchanged.
    contextCharBudget: 1_000_000,
    // 45 min (was 15). Measured 2026-09-11 on our ZAI key: a supervisor-shaped
    // glm-5.3 turn at reasoning_effort 'max' streams ~12 min of thinking before
    // its first content token (717 s; 'high' = 135 s). At 15 min the deadline
    // forced the tools-off final after ONE tool round — survey→act→verify never
    // fit. Binds only when genuinely still working; kimi-k3 wakes rarely reach it.
    runDeadlineMs: 2_700_000,
    workspaceTools: false,
    planReminders: false,
    memorySource: 'chat',
    supervisorTools: true,
  };
}

/**
 * Project Supervisor profile (per-project supervisor lanes, 2026-09-13). A
 * project supervisor is a plain chat (isProjectSupervisor=true) inside ONE
 * project — same machine-wake survey→act→verify shape as the Fleet
 * Supervisor, so it mirrors that budget (generous steps + deadline, chat-tier:
 * no workspace). Selected in chat-agent.service for isProjectSupervisor chats.
 * maxDelegations is raised past the fleet's 2: the lane's whole job is
 * FAN-OUT (delegate/start_coding_session parallel workers for independent
 * work — owner directive "generous caps"); start_coding_session spawns are
 * separately bounded by the spawn guard, so the delegation cap is not the
 * safety control here.
 */
export function projectSupervisorProfile(): AgentProfile {
  return {
    kind: 'chat',
    maxSteps: 24,           // survey the project → act (dispatch/steer) → verify + state update
    maxDelegations: 8,      // parallel worker fan-out for independent work
    contextCharBudget: 1_000_000, // same 1M-token seats as the fleet supervisor
    runDeadlineMs: 2_700_000,     // 45 min — see supervisorProfile for the measurement
    workspaceTools: false,
    planReminders: false,
    memorySource: 'chat',
    supervisorTools: true,
  };
}

/**
 * Cross-checker worker deadlines. Raised 2026-07-16 (owner's exampleorg research run:
 * BOTH checkers died at exactly 240.0s — the deadline was the failure, same
 * signature as the 2026-06-27 draft-phase raise). Soft = the worker's own
 * runDeadlineMs (model is told to wrap up); hard = harness kill. Checkers now
 * run IN PARALLEL with the orchestrator, so a bigger ceiling costs no extra
 * wall-clock unless the orchestrator is also still researching.
 */
export const CROSS_CHECK_SOFT_MS = 300_000; // worker self-wrap: forces its LAST turn here (240s → 300s owner 2026-09-03: the L2 checker is now a FULL 8-step agentic peer — an autonomous research run needs room the one-shot drafter never did; the L2 primary deadline is 480s, so drafts still land in time)
// Owner 2026-09-18 ("users get the first available answer") — 48 h of prod
// (273 Level 2 turns with a checker card): 55 checkers (20%) were KILLED at the
// old 420 s hard cap with no draft while the lead's tool loop had BLOCKED on
// them (the injector awaited the checker promise from its 2nd step) — the user
// got a 7–12 min single-model answer AND the checker's research was thrown
// away. Now the LEAD waits at most CROSS_CHECK_GATE_MS for the draft (measured
// from the run start), then answers from its own research; the checker keeps
// running to the wider HARD cap and chat-agent/late-crosscheck.ts reconciles
// its draft INTO the delivered message when it lands. 65 of the 273 finished in
// the 360–420 s bucket — the cap sat right on the checker's finishing curve.
export const CROSS_CHECK_GATE_MS = 300_000; // longest the lead's tool loop blocks for the draft; past it the answer ships and the draft reconciles late
export const CROSS_CHECK_HARD_MS = 900_000; // harness kill — bounds the background checker only (the lead no longer waits on it past the gate); was 420 s
// Step-0 fast answers (orchestrator finishes with no tool round, so the
// step≥1 injector never delivers the checker drafts — ~10/day in prod,
// 2026-08-18): how long finalize waits for a late draft before giving up on
// reconciling, and the one-shot reconcile pass's bound. NOTE: at maxSteps 1
// the profile runDeadlineMs never fires inside the loop (agent.ts only
// enforces it on mid-run steps) — the reconcile's real hard bound is the
// outer Promise.race (RECONCILE + 15s); the profile field only nudges the
// worker's own wrap-up if the loop internals ever grow steps.
// Owner 2026-09-18 ("users get the first available answer"): the late-wait
// used to be 60 s and the draft was DISCARDED when it missed — the Double
// Checker's full research (300 s soft cap since 2026-09-03) rarely made a
// 60 s window after a context-only lead answer (11 of 51 supervisor L2 turns
// in 48 h shipped single-model). Now: a short grace to catch a draft that is
// about to land, then the lead answer ships and chat-agent/late-crosscheck.ts
// reconciles the draft INTO the persisted message when it arrives ("Updated
// after the Double Checker finished").
export const CROSS_CHECK_LATE_WAIT_MS = 10_000;
export const CROSS_CHECK_RECONCILE_MS = 150_000;
// Late reconcile (chat-agent/late-crosscheck.ts) runs OFF the request path —
// the answer already shipped, so its bound is about cost, not latency. First
// four live late reconciles (2026-09-19 00:54–01:50Z): the one-shot pass took
// 150 s, 79 s, 165 s (killed at the cap → reconcile_failed, the checker's
// 502 s draft discarded) and 159 s. A kimi-k3 reconcile of two long drafts
// sits right at the inline cap, so the late path gets twice the room.
export const CROSS_CHECK_LATE_RECONCILE_MS = 300_000;
/** Machine wakes (supervisor hook/schedule turns — nobody is waiting on the
 *  stream): the late reconcile gets a wider bound. Autonomy loop #7: both
 *  reconcile_failed rows on 2026-09-19 were supervisor wakes whose pass hit the
 *  300 s bound at 315 s on ordinary 2–3k-char drafts / 6–7k-char checker blocks —
 *  the tail of Kimi's reasoning latency, not oversized input (ok passes ran
 *  93–299 s). 540 s keeps the revision inside the 900 s retiring drain. */
export const CROSS_CHECK_LATE_RECONCILE_MACHINE_MS = 540_000;

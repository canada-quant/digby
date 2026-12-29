/**
 * Preemptible Post-Turn Background Review Service.
 *
 * Schedules bounded, abort-preemptible (`AbortController`) post-turn reflection
 * reviews that inspect a finished conversation turn and route durable lessons
 * with strict **single-home routing**:
 *   - Workflows, multi-step procedures, format/style/approach corrections, and
 *     pitfalls → `skill_patch` / `procedural_learning` (never duplicated to memory)
 *   - Standing cross-task facts about the user or environment → `memory` (never
 *     duplicated to skills)
 *
 * Foreground-priority invariants:
 *   - `cancelForLiveTurn(chatId)` immediately aborts any in-flight review for
 *     `chatId` and awaits acknowledgement under a strict bounded timeout so a
 *     background review can NEVER stall a live user turn.
 *   - ABA-safe run registration: a cancelled review finishing late never clears
 *     a newer successor run registered for the same `chatId`.
 *   - Strict iteration, input-token, and output-token caps; fail-open on errors.
 */

import crypto from 'crypto';
import logger from '../../../utils/logger';
import { utilityChat } from '../../../utils/utility-llm';
import { redactInboundSecrets } from '../platform/secret-scan';

export const BACKGROUND_REVIEW_DEFAULTS = Object.freeze({
  /** Run periodic review every N turns. */
  turnInterval: 5,
  /** Trigger immediately after a turn with >= N work tool calls. */
  minToolCallsForImmediateReview: 4,
  /** Strict cap on review iterations per post-turn run. */
  maxIterations: 4,
  /** Hard ceiling on configurable iterations. */
  hardMaxIterations: 16,
  /** Aggregate input-token cap per background review run. */
  maxInputTokens: 60_000,
  /** Aggregate output-token cap per background review run. */
  maxOutputTokens: 1_200,
  /** Max time `cancelForLiveTurn` waits for abort acknowledgement before returning. */
  cancelAckTimeoutMs: 1_500,
  /** Max characters of transcript digest embedded into the review prompt. */
  maxDigestChars: 12_000,
});

export type BackgroundReviewTriggerReason =
  | 'disabled'
  | 'ghost_chat'
  | 'child_account'
  | 'unattended'
  | 'too_early'
  | 'turn_interval'
  | 'multi_step_tool_loop'
  | 'user_correction';

export interface BackgroundReviewTriggerInput {
  enabled?: boolean;
  ghostMode?: boolean;
  isChild?: boolean;
  /** True for cron, schedule, hook, or machine-triggered runs (never auto-reviewed unless ownerWatchTurn is true). */
  unattended?: boolean;
  /**
   * True ONLY for the owner's own scheduled/recurring watch run (never noisy
   * supervisor sweeps or untrusted external webhooks). Allows review when
   * `unattended: true` and `toolCallsInTurn >= 2`.
   */
  ownerWatchTurn?: boolean;
  /** 1-based human turn count in this chat. */
  turnCount: number;
  /** Turn number of the previous completed review (default 0). */
  lastReviewedTurn?: number;
  /** Number of real work tool calls executed in the completed turn. */
  toolCallsInTurn?: number;
  /** True when the user explicitly corrected style, tone, format, or workflow. */
  userCorrectionDetected?: boolean;
  /** Override periodic interval (default 5 turns). */
  turnInterval?: number;
  /** Override tool-call threshold for immediate review (default 4). */
  minToolCalls?: number;
}

export interface BackgroundReviewTriggerDecision {
  trigger: boolean;
  reason: BackgroundReviewTriggerReason;
}

/**
 * Decide whether a completed turn should schedule a background review.
 * Fires on multi-step tool loops, explicit user corrections, or every N turns
 * on attended adult non-ghost chats. Pure.
 */
export function shouldTriggerBackgroundReview(
  opts: BackgroundReviewTriggerInput,
): BackgroundReviewTriggerDecision {
  if (opts.enabled === false) return { trigger: false, reason: 'disabled' };
  if (opts.ghostMode === true) return { trigger: false, reason: 'ghost_chat' };
  if (opts.isChild === true) return { trigger: false, reason: 'child_account' };

  const turnCount = Math.max(0, Math.floor(Number(opts.turnCount) || 0));
  const lastReviewed = Math.max(0, Math.floor(Number(opts.lastReviewedTurn) || 0));
  const toolCalls = Math.max(0, Math.floor(Number(opts.toolCallsInTurn) || 0));

  if (opts.unattended === true) {
    if (opts.ownerWatchTurn !== true) {
      return { trigger: false, reason: 'unattended' };
    }
    if (turnCount <= lastReviewed && turnCount > 0) {
      return { trigger: false, reason: 'too_early' };
    }
    if (toolCalls >= 2) {
      return { trigger: true, reason: 'multi_step_tool_loop' };
    }
    return { trigger: false, reason: 'too_early' };
  }

  const minTools = Math.max(
    1,
    Math.floor(opts.minToolCalls ?? BACKGROUND_REVIEW_DEFAULTS.minToolCallsForImmediateReview),
  );
  const interval = Math.max(
    1,
    Math.floor(opts.turnInterval ?? BACKGROUND_REVIEW_DEFAULTS.turnInterval),
  );

  if (turnCount <= lastReviewed && turnCount > 0) {
    return { trigger: false, reason: 'too_early' };
  }
  if (opts.userCorrectionDetected === true) {
    return { trigger: true, reason: 'user_correction' };
  }
  if (toolCalls >= minTools) {
    return { trigger: true, reason: 'multi_step_tool_loop' };
  }
  if (turnCount > 0 && turnCount % interval === 0) {
    return { trigger: true, reason: 'turn_interval' };
  }
  return { trigger: false, reason: 'too_early' };
}

export interface ReviewTurnSummary {
  role: 'user' | 'assistant' | 'tool';
  content: string;
  toolNames?: string[];
}

export interface CombinedReviewPromptInput {
  turns: ReadonlyArray<ReviewTurnSummary>;
  loadedSkills?: ReadonlyArray<string>;
  availableSkills?: ReadonlyArray<string>;
  maxDigestChars?: number;
}

/**
 * Build the combined post-turn review prompt enforcing strict **single-home
 * routing**:
 *   - Workflows, task steps, style/format corrections, pitfalls → `skill_patch`
 *     or `procedural_learning` (with mandatory `load_skill` before patching)
 *   - Standing cross-task user/environment facts → `memory`
 *   - NEVER duplicate the same lesson into both stores.
 * Redacts secrets from the transcript digest before embedding. Pure.
 */
export function buildCombinedReviewPrompt(opts: CombinedReviewPromptInput): string {
  const maxDigest = Math.max(500, Math.floor(opts.maxDigestChars ?? BACKGROUND_REVIEW_DEFAULTS.maxDigestChars));
  const lines: string[] = [];
  let chars = 0;

  // Keep newest turns when bounded by maxDigest.
  const turns = opts.turns ?? [];
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i];
    let text = String(t.content ?? '').replace(/\s+/g, ' ').trim();
    try {
      text = redactInboundSecrets(text);
    } catch {
      // fail-open
    }
    const tools = t.toolNames?.length ? ` [tools: ${t.toolNames.join(', ')}]` : '';
    const line = `${t.role.toUpperCase()}${tools}: ${text.slice(0, 600)}`;
    if (chars + line.length + 1 > maxDigest && lines.length > 0) break;
    lines.push(line);
    chars += line.length + 1;
  }
  lines.reverse();

  const loadedList = (opts.loadedSkills ?? []).filter(Boolean);
  const availableList = (opts.availableSkills ?? []).filter(Boolean);

  return [
    'Review the completed conversation turn below and decide whether any durable learning should be proposed.',
    '',
    '## Single-Home Routing (STRICT — never duplicate into both stores)',
    '- **Workflows, task procedures, pitfalls, and user style/format/approach corrections** → route ONLY to `skill_patch` (if a loaded or existing skill governs this task class) or `procedural_learning` (otherwise). Never copy workflow rules into `memory`.',
    '- **Standing cross-task facts** (user persona/preferences not owned by a skill, durable environment paths, endpoints, conventions) → route ONLY to `memory`. Never copy standing facts into skills.',
    '- **One lesson = ONE home.** Duplicating a lesson into both `skill_patch`/`procedural_learning` and `memory` bloats both stores and creates conflicting sources of truth.',
    '',
    '## Skill Patching & Read-Before-Patch Rules',
    '- Prefer patching an already-loaded skill (`propose_skill` with `mode="patch"`) over creating a narrow one-off skill.',
    '- Read-before-patch is enforced: always call `load_skill` for an existing skill in the active run before proposing a patch to it.',
    '- Fix misleading instructions in place rather than appending "UPDATE:" footnotes.',
    '',
    '## Do Not Capture',
    '- Transient environment/setup failures, missing credentials, one-off task narratives, or unresolved dead ends.',
    '- Never include secrets, tokens, passwords, or private credentials.',
    '- If nothing durable emerged, reply with `{"actions":[]}` and stop.',
    '',
    ...(loadedList.length ? [`Loaded skills in this turn: ${loadedList.join(', ')}`] : []),
    ...(availableList.length ? [`Available skills: ${availableList.slice(0, 30).join(', ')}`] : []),
    '',
    '<turn_digest>',
    lines.join('\n') || '(empty turn)',
    '</turn_digest>',
  ].join('\n');
}

export type ReviewActionKind = 'skill_patch' | 'procedural_learning' | 'memory';

export interface BackgroundReviewAction {
  kind: ReviewActionKind;
  target: string;
  summary: string;
}

export interface BackgroundReviewStepContext {
  prompt: string;
  iteration: number;
  signal: AbortSignal;
  remainingInputTokens: number;
  remainingOutputTokens: number;
}

export interface BackgroundReviewStepResult {
  done: boolean;
  inputTokens?: number;
  outputTokens?: number;
  actions?: BackgroundReviewAction[];
  nextPrompt?: string;
}

export interface RunPreemptibleBackgroundReviewOptions {
  chatId: string;
  prompt: string;
  maxIterations?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  /** If true, aborts any existing active review on `chatId` before starting. */
  supersedeExisting?: boolean;
  /** Optional custom step executor (defaults to one bounded `utilityChat` pass). */
  executeStep?: (ctx: BackgroundReviewStepContext) => Promise<BackgroundReviewStepResult>;
}

export type BackgroundReviewStatus =
  | 'completed'
  | 'aborted'
  | 'budget_exhausted'
  | 'skipped'
  | 'error';

export interface BackgroundReviewRunResult {
  status: BackgroundReviewStatus;
  chatId: string;
  iterations: number;
  inputTokens: number;
  outputTokens: number;
  actions: BackgroundReviewAction[];
  deduplicatedActions: number;
  reason?: string;
  error?: string;
}

interface ActiveReviewEntry {
  runId: string;
  controller: AbortController;
  done: Promise<void>;
  resolveDone: () => void;
  startedAt: number;
}

function normalizeActionFingerprint(summary: string): string {
  return String(summary ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .slice(0, 140);
}

/**
 * Enforce single-home deduplication across emitted actions: if the same lesson
 * appears under both a procedural home (`skill_patch`/`procedural_learning`)
 * and `memory`, keep the procedural home and drop the duplicate `memory` entry.
 * Pure.
 */
export function enforceSingleHomeActions(
  actions: ReadonlyArray<BackgroundReviewAction>,
): { actions: BackgroundReviewAction[]; deduplicated: number } {
  const priority: Record<ReviewActionKind, number> = {
    skill_patch: 3,
    procedural_learning: 2,
    memory: 1,
  };
  const byFp = new Map<string, BackgroundReviewAction>();
  let deduplicated = 0;

  for (const act of actions) {
    if (!act || !act.kind || !act.summary) continue;
    const fp = normalizeActionFingerprint(act.summary);
    if (!fp) continue;
    const existing = byFp.get(fp);
    if (!existing) {
      byFp.set(fp, act);
      continue;
    }
    deduplicated += 1;
    if (priority[act.kind] > priority[existing.kind]) {
      byFp.set(fp, act);
    }
  }

  return { actions: [...byFp.values()], deduplicated };
}

function parseActionsFromUtilityText(raw: string): BackgroundReviewAction[] {
  const text = String(raw ?? '').trim();
  if (!text || /^nothing to save\.?$/i.test(text)) return [];
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return [];
  try {
    const parsed = JSON.parse(text.slice(start, end + 1));
    const list = Array.isArray(parsed?.actions) ? parsed.actions : [];
    const validKinds = new Set<ReviewActionKind>(['skill_patch', 'procedural_learning', 'memory']);
    return list
      .filter(
        (item: any) =>
          item &&
          typeof item === 'object' &&
          validKinds.has(item.kind) &&
          typeof item.target === 'string' &&
          typeof item.summary === 'string' &&
          item.summary.trim().length > 0,
      )
      .map((item: any) => ({
        kind: item.kind as ReviewActionKind,
        target: String(item.target).trim().slice(0, 80),
        summary: String(item.summary).trim().slice(0, 360),
      }));
  } catch {
    return [];
  }
}

async function defaultExecuteStep(ctx: BackgroundReviewStepContext): Promise<BackgroundReviewStepResult> {
  if (ctx.signal.aborted) {
    return { done: true, inputTokens: 0, outputTokens: 0, actions: [] };
  }
  const approxInputTokens = Math.ceil(ctx.prompt.length / 4);
  if (approxInputTokens > ctx.remainingInputTokens) {
    return { done: true, inputTokens: 0, outputTokens: 0, actions: [] };
  }
  const maxTokens = Math.max(64, Math.min(800, ctx.remainingOutputTokens));
  let onAbort: (() => void) | undefined;
  const work = utilityChat([{ role: 'user', content: ctx.prompt }], {
    maxTokens,
    temperature: 0.2,
    timeout: 20_000,
  });
  const abortPromise = new Promise<{ aborted: true }>((resolve) => {
    onAbort = () => resolve({ aborted: true });
    ctx.signal.addEventListener('abort', onAbort, { once: true });
  });
  let raced: { aborted: true } | { aborted: false; value: string };
  try {
    raced = await Promise.race([
      work.then((value) => ({ aborted: false as const, value })),
      abortPromise,
    ]);
  } finally {
    if (onAbort) ctx.signal.removeEventListener('abort', onAbort);
  }
  if (raced.aborted || ctx.signal.aborted) {
    work.catch(() => {});
    return { done: true, inputTokens: approxInputTokens, outputTokens: 0, actions: [] };
  }
  const reply = raced.value;
  const approxOutputTokens = Math.ceil(reply.length / 4);
  return {
    done: true,
    inputTokens: approxInputTokens,
    outputTokens: approxOutputTokens,
    actions: parseActionsFromUtilityText(reply),
  };
}

/**
 * Per-chat abort-preemptible background review coordinator.
 */
export class BackgroundReviewScheduler {
  private readonly active = new Map<string, ActiveReviewEntry>();

  hasActive(chatId: string): boolean {
    return this.active.has(chatId);
  }

  /**
   * Preempt any in-flight background review for `chatId` when a new live user
   * turn arrives (or when the chat is torn down). Awaits cancellation
   * acknowledgement up to `timeoutMs` (default 1.5s) and returns immediately
   * afterward so live foreground turns are never stalled.
   */
  async cancelForLiveTurn(
    chatId: string,
    opts: { reason?: string; timeoutMs?: number } = {},
  ): Promise<{ cancelled: boolean; acknowledged: boolean }> {
    const entry = this.active.get(chatId);
    if (!entry) {
      return { cancelled: false, acknowledged: true };
    }
    const reason = opts.reason ?? 'superseded by a new live turn';
    if (!entry.controller.signal.aborted) {
      entry.controller.abort(new Error(reason));
    }

    const timeoutMs = Math.max(0, Math.floor(opts.timeoutMs ?? BACKGROUND_REVIEW_DEFAULTS.cancelAckTimeoutMs));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const acknowledged = await Promise.race([
        entry.done.then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), timeoutMs);
        }),
      ]);
      if (!acknowledged) {
        logger.warn(`background-review: review for chat ${chatId} did not acknowledge cancel within ${timeoutMs}ms; proceeding with live turn`);
      }
      return { cancelled: true, acknowledged };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Execute a bounded, abort-preemptible post-turn background review.
   * Strictly enforces iteration, input-token, and output-token ceilings and
   * fails open (never throws).
   */
  async run(opts: RunPreemptibleBackgroundReviewOptions): Promise<BackgroundReviewRunResult> {
    const chatId = String(opts.chatId || '').trim();
    if (!chatId) {
      return {
        status: 'skipped',
        chatId: '',
        iterations: 0,
        inputTokens: 0,
        outputTokens: 0,
        actions: [],
        deduplicatedActions: 0,
        reason: 'missing_chat_id',
      };
    }

    if (this.active.has(chatId)) {
      if (opts.supersedeExisting) {
        await this.cancelForLiveTurn(chatId, { reason: 'superseded by newer background review' });
      } else {
        return {
          status: 'skipped',
          chatId,
          iterations: 0,
          inputTokens: 0,
          outputTokens: 0,
          actions: [],
          deduplicatedActions: 0,
          reason: 'already_running',
        };
      }
    }

    const maxIterations = Math.max(
      1,
      Math.min(
        BACKGROUND_REVIEW_DEFAULTS.hardMaxIterations,
        Math.floor(opts.maxIterations ?? BACKGROUND_REVIEW_DEFAULTS.maxIterations),
      ),
    );
    const maxInputTokens = Math.max(
      1,
      Math.floor(opts.maxInputTokens ?? BACKGROUND_REVIEW_DEFAULTS.maxInputTokens),
    );
    const maxOutputTokens = Math.max(
      1,
      Math.floor(opts.maxOutputTokens ?? BACKGROUND_REVIEW_DEFAULTS.maxOutputTokens),
    );

    const runId = crypto.randomBytes(6).toString('hex');
    const controller = new AbortController();
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const entry: ActiveReviewEntry = {
      runId,
      controller,
      done,
      resolveDone,
      startedAt: Date.now(),
    };
    this.active.set(chatId, entry);

    const executeStep = opts.executeStep ?? defaultExecuteStep;
    let iterations = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    const rawActions: BackgroundReviewAction[] = [];
    let currentPrompt = String(opts.prompt ?? '');
    let status: BackgroundReviewStatus = 'completed';
    let reason: string | undefined;
    let errorText: string | undefined;

    try {
      while (iterations < maxIterations) {
        if (controller.signal.aborted) {
          status = 'aborted';
          reason = String((controller.signal.reason as any)?.message ?? controller.signal.reason ?? 'aborted');
          break;
        }
        const remainingInputTokens = maxInputTokens - inputTokens;
        const remainingOutputTokens = maxOutputTokens - outputTokens;
        if (remainingInputTokens <= 0 || remainingOutputTokens <= 0) {
          status = 'budget_exhausted';
          reason = remainingInputTokens <= 0 ? 'max_input_tokens' : 'max_output_tokens';
          break;
        }

        iterations += 1;
        const step = await executeStep({
          prompt: currentPrompt,
          iteration: iterations,
          signal: controller.signal,
          remainingInputTokens,
          remainingOutputTokens,
        });

        inputTokens += Math.max(0, Math.floor(Number(step?.inputTokens) || 0));
        outputTokens += Math.max(0, Math.floor(Number(step?.outputTokens) || 0));
        if (Array.isArray(step?.actions) && step.actions.length > 0) {
          rawActions.push(...step.actions);
        }

        if (controller.signal.aborted) {
          status = 'aborted';
          reason = String((controller.signal.reason as any)?.message ?? controller.signal.reason ?? 'aborted');
          break;
        }

        if (step?.done) {
          status = 'completed';
          break;
        }

        if (inputTokens >= maxInputTokens || outputTokens >= maxOutputTokens) {
          status = 'budget_exhausted';
          reason = inputTokens >= maxInputTokens ? 'max_input_tokens' : 'max_output_tokens';
          break;
        }

        if (iterations >= maxIterations) {
          status = 'budget_exhausted';
          reason = 'max_iterations';
          break;
        }

        if (typeof step?.nextPrompt === 'string' && step.nextPrompt.trim()) {
          currentPrompt = step.nextPrompt;
        }
      }
    } catch (err: any) {
      if (controller.signal.aborted || err?.name === 'AbortError') {
        status = 'aborted';
        reason = String((controller.signal.reason as any)?.message ?? err?.message ?? 'aborted');
      } else {
        status = 'error';
        errorText = String(err?.message ?? err).slice(0, 200);
        logger.warn(`background-review: failed for chat ${chatId} (fail-open): ${errorText}`);
      }
    } finally {
      // ABA-safe cleanup: never clear a successor review registered for this chat.
      if (this.active.get(chatId)?.runId === runId) {
        this.active.delete(chatId);
      }
      entry.resolveDone();
    }

    const { actions, deduplicated } = enforceSingleHomeActions(rawActions);
    return {
      status,
      chatId,
      iterations,
      inputTokens,
      outputTokens,
      actions,
      deduplicatedActions: deduplicated,
      ...(reason ? { reason } : {}),
      ...(errorText ? { error: errorText } : {}),
    };
  }

  resetForTests(): void {
    for (const entry of this.active.values()) {
      if (!entry.controller.signal.aborted) {
        entry.controller.abort(new Error('test reset'));
      }
      entry.resolveDone();
    }
    this.active.clear();
  }
}

const defaultScheduler = new BackgroundReviewScheduler();

export function cancelForLiveTurn(
  chatId: string,
  opts?: { reason?: string; timeoutMs?: number },
): Promise<{ cancelled: boolean; acknowledged: boolean }> {
  return defaultScheduler.cancelForLiveTurn(chatId, opts);
}

export function runPreemptibleBackgroundReview(
  opts: RunPreemptibleBackgroundReviewOptions,
): Promise<BackgroundReviewRunResult> {
  return defaultScheduler.run(opts);
}

export function hasActiveBackgroundReview(chatId: string): boolean {
  return defaultScheduler.hasActive(chatId);
}

export function resetBackgroundReviewStateForTests(): void {
  defaultScheduler.resetForTests();
}

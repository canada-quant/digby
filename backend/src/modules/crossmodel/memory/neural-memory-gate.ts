/**
 * Neural Memory & Turn-Context Gate (2026 Regex-Free Architecture).
 *
 * Replaces brittle English keyword/regex heuristics (`detectTopicShift`,
 * `hasLocalIntent`, `isMemoryRecallQuery`, `referencesPastConversation`,
 * `isTextRelevantToMessage`, `filterPreferenceClausesByRelevance`) on live
 * turns with:
 *   1. ONE single-prefill calibrated Decision Gate call (~60–150 ms, zero
 *      output tokens, 100% multilingual via TypeSafe Jev → DeepSeek logprob
 *      readout → self-hosted decision model) answering all turn-level memory
 *      routing questions at once:
 *        - `needs_user_location`
 *        - `recall_user_profile`
 *        - `references_past_chat`
 *        - `unrelated_new_topic` (when prior conversation history exists)
 *   2. Cross-encoder fallback (`qwen3-rerank`) for topic-shift detection if the
 *      decision gate is unavailable.
 *   3. Pure structural preference-clause splitting so `contextState` items
 *      (summary, preference clauses, currentFocus, recentTopics) ride the SAME
 *      single batched `rerankTexts` call as Stage-1 semantic `[User Facts]` —
 *      zero extra HTTP round-trips, zero stem bugs ("home" ≠ "homeschooling"),
 *      zero English wordlists.
 *
 * Strict fail-open & test-hermeticity:
 *   - Never throws, never blocks a turn.
 *   - Under `NODE_ENV === 'test'`, skips live network calls unless test deps
 *     are explicitly injected — keeping existing unit suites hermetic.
 *   - When both neural legs are unavailable (keyless/offline), returns `null`
 *     so callers cleanly degrade to their deterministic fallback.
 */

import logger from '../../../utils/logger';
import { rerankTexts } from '../rag.service';
import { stripPgUnsafe } from './text-utils';

function toFiniteNumber(raw: unknown): number | undefined {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : undefined;
  if (typeof raw === 'string' && raw.trim() !== '') {
    const n = Number(raw);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

export interface TurnMemorySignals {
  /** True when the turn cleanly switches away from the prior conversation topic. */
  topicShifted?: boolean;
  /** True when answering depends on the user's city/region/physical location. */
  needsLocation?: boolean;
  /** True when the user explicitly asks about their stored memory/profile or asks to personalize. */
  recallProfile?: boolean;
  /** True when the user explicitly refers back to a separate/earlier conversation. */
  referencesPastChat?: boolean;
  /** Which neural leg produced these signals. */
  source: 'decision_gate' | 'rerank';
  /** Calibrated probabilities / scores (useful for diagnostics & tests). */
  scores?: {
    unrelatedNewTopic?: number;
    needsLocation?: number;
    recallProfile?: number;
    referencesPastChat?: number;
    rerankTopicContinuity?: number;
  };
}

export interface NeuralContextGateCandidate {
  id: string;
  text: string;
}

// Live production calibration (2026-12-03, TypeSafe Jev / systemone):
//   - Topic shifts ("best things to buy at ikea", "how do I boil an egg", French IKEA): 0.96–0.97
//   - Anaphoric follow-ups ("draft an email to them", "second option", French "raccourcir"): 0.01–0.04
//   - Location needed ("is there a skechers in mayfair mall?"): 0.92 vs non-local ("espresso machines"): 0.10
export const NEURAL_TOPIC_SHIFT_THRESHOLD = 0.78;
export const NEURAL_NEEDS_LOCATION_THRESHOLD = 0.72;
export const NEURAL_RECALL_PROFILE_THRESHOLD = 0.75;
export const NEURAL_PAST_CHAT_THRESHOLD = 0.75;

// Live production calibration (DashScope qwen3-rerank fallback when decision gate unavailable):
//   - Topic shifts: 0.134–0.212
//   - Anaphoric pronoun follow-ups: 0.370–0.448; same-topic: 0.585
export const RERANK_TOPIC_SHIFT_FALLBACK_MAX = 0.28;

const DEFAULT_CLASSIFY_TIMEOUT_MS = 1200;

type MinimalDecisionAnswer = { type: 'noul'; noul: number } | { type: string; [k: string]: unknown };
type MinimalDecideResult = { answers?: Record<string, MinimalDecisionAnswer> } | null;

export interface NeuralMemoryGateDeps {
  decide?: (
    state: unknown,
    questions: Record<string, { type: 'noul'; instructions: string }>,
    opts: { purpose: 'probe'; timeoutMs: number; challengers: false },
  ) => Promise<MinimalDecideResult>;
  rerank?: (
    query: string,
    documents: string[],
    topN: number,
    opts?: { timeoutMs?: number },
  ) => Promise<Array<{ index: number; score: number }>>;
}

/**
 * Extract a compact snippet of the immediately preceding exchange (up to the
 * last 2 user turns + head of last assistant message) for neural topic-shift
 * judgment so earlier user-stated constraints stay visible. Pure, zero wordlists.
 */
export function buildPriorExchangeSnippet(
  history: ReadonlyArray<{ role: 'user' | 'assistant'; content: string }> | null | undefined,
): string {
  if (!Array.isArray(history) || history.length === 0) return '';
  const recentUsers: string[] = [];
  let lastAssistant = '';
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (!m || typeof m.content !== 'string') continue;
    const trimmed = m.content.trim();
    if (!trimmed) continue;
    if (!lastAssistant && m.role === 'assistant') {
      lastAssistant = stripPgUnsafe(trimmed.slice(0, 500));
    } else if (m.role === 'user' && recentUsers.length < 2) {
      recentUsers.unshift(stripPgUnsafe(trimmed.slice(0, 350)));
    }
    if (recentUsers.length >= 2 && lastAssistant) break;
  }
  const parts: string[] = recentUsers.map((u) => `User: ${u}`);
  if (lastAssistant) parts.push(`Assistant: ${lastAssistant}`);
  return parts.join('\n');
}

/**
 * Split a free-text `contextState.preferences` string into discrete clauses
 * purely on structural punctuation (semicolons, newlines, sentence breaks, or
 * long comma-packed lists). Zero keyword lists.
 */
export function splitPreferenceClauses(preferences: string | null | undefined): string[] {
  const raw = String(preferences ?? '').trim();
  if (!raw) return [];
  const rawClauses = raw
    .split(/[;\n]+|(?<=[.!?])\s+/)
    .map((s) => s.trim().replace(/^[-•*]\s*/, ''))
    .filter(Boolean);

  const clauses: string[] = [];
  for (const c of rawClauses) {
    if (c.length > 140 && !/[()]/.test(c)) {
      const sub = c.split(/,\s+/).map((s) => s.trim()).filter(Boolean);
      if (sub.length >= 3) {
        clauses.push(...sub);
        continue;
      }
    }
    clauses.push(c);
  }
  return clauses;
}

function readNoul(ans: MinimalDecisionAnswer | undefined): number | undefined {
  if (!ans || ans.type !== 'noul') return undefined;
  const v = toFiniteNumber((ans as { noul?: unknown }).noul);
  return v !== undefined && v >= 0 && v <= 1 ? v : undefined;
}

/**
 * Classify turn-level memory routing signals in ONE single-prefill neural
 * decision-model call (~60–150 ms, zero output tokens, multilingual), with
 * cross-encoder fallback for topic-shift detection.
 *
 * Returns `null` when neural classifiers are unavailable (or in keyless unit
 * tests without injected deps), allowing callers to fail open gracefully.
 */
export async function classifyTurnMemorySignals(
  input: {
    currentMessage: string;
    priorExchange?: string;
    timeoutMs?: number;
  },
  deps?: NeuralMemoryGateDeps,
): Promise<TurnMemorySignals | null> {
  const cur = String(input.currentMessage ?? '').trim();
  if (cur.length < 2) return null;

  // Test hermeticity: never hit live decision-gate/rerank servers from unit
  // tests that didn't inject mocks (prevents real network I/O in coding
  // containers that carry provider keys in env).
  if (process.env.NODE_ENV === 'test' && !deps?.decide && !deps?.rerank) {
    return null;
  }

  const prior = String(input.priorExchange ?? '').trim();
  const rawTimeout = toFiniteNumber(input.timeoutMs);
  const timeoutMs = rawTimeout !== undefined && rawTimeout > 0
    ? Math.min(10_000, Math.floor(rawTimeout))
    : DEFAULT_CLASSIFY_TIMEOUT_MS;

  const safeCur = stripPgUnsafe(cur.slice(0, 900));
  const safePrior = stripPgUnsafe(prior.slice(0, 900));
  const state = safePrior
    ? `Previous conversation exchange:\n${safePrior}\n\nNew user message:\n${safeCur}`
    : `User message:\n${safeCur}`;

  const questions: Record<string, { type: 'noul'; instructions: string }> = {
    needs_user_location: {
      type: 'noul',
      instructions:
        "Answering the user message accurately depends on knowing the user's city, region, or physical location (e.g., a local store, mall, restaurant, venue, weather, directions, local event, or local service).",
    },
    recall_user_profile: {
      type: 'noul',
      instructions:
        'The user is explicitly asking what you know or remember about them, inspecting their stored memory/profile/preferences, or explicitly asking you to personalize or tailor recommendations to their personal profile.',
    },
    references_past_chat: {
      type: 'noul',
      instructions:
        'The user is explicitly referring back to a separate or earlier conversation/session (e.g., asking what was discussed last week, in another chat, or previously decided) rather than asking a fresh standalone question.',
    },
  };

  if (prior) {
    questions.unrelated_new_topic = {
      type: 'noul',
      instructions:
        'The new user message starts a completely unrelated standalone topic, does NOT refer back to, refine, ask about, or continue the previous conversation exchange, AND the previous exchange does NOT contain personal safety-critical or standing constraints from the user (such as medications, medical conditions, allergies, dietary restrictions, explicit send/approval rules, or budget/schedule boundaries) that could still affect answering the new message safely.',
    };
  }

  // 1. Primary neural path: single-prefill Decision Gate (TypeSafe Jev → DeepSeek logprob readout → self-hosted).
  try {
    const decideFn = deps?.decide
      ?? (await import('../../digby/platform/decision-gate').then((m) => m.decide).catch(() => null));
    if (typeof decideFn === 'function') {
      const res = await decideFn(state, questions, {
        purpose: 'probe',
        timeoutMs,
        challengers: false,
      });
      if (res && res.answers && typeof res.answers === 'object') {
        const pLoc = readNoul(res.answers.needs_user_location);
        const pRec = readNoul(res.answers.recall_user_profile);
        const pPast = readNoul(res.answers.references_past_chat);
        const pShift = prior ? readNoul(res.answers.unrelated_new_topic) : undefined;
        if (
          pLoc !== undefined ||
          pRec !== undefined ||
          pPast !== undefined ||
          pShift !== undefined
        ) {
          return {
            ...(pShift !== undefined ? { topicShifted: pShift >= NEURAL_TOPIC_SHIFT_THRESHOLD } : {}),
            ...(pLoc !== undefined ? { needsLocation: pLoc >= NEURAL_NEEDS_LOCATION_THRESHOLD } : {}),
            ...(pRec !== undefined ? { recallProfile: pRec >= NEURAL_RECALL_PROFILE_THRESHOLD } : {}),
            ...(pPast !== undefined ? { referencesPastChat: pPast >= NEURAL_PAST_CHAT_THRESHOLD } : {}),
            source: 'decision_gate',
            scores: {
              ...(pShift !== undefined ? { unrelatedNewTopic: pShift } : {}),
              ...(pLoc !== undefined ? { needsLocation: pLoc } : {}),
              ...(pRec !== undefined ? { recallProfile: pRec } : {}),
              ...(pPast !== undefined ? { referencesPastChat: pPast } : {}),
            },
          };
        }
      }
    }
  } catch (err: any) {
    logger.debug(`neural-memory-gate: decision gate unavailable (non-fatal): ${err?.message || err}`);
  }

  // 2. Secondary neural fallback: cross-encoder reranker for topic-shift detection when prior history exists.
  if (prior) {
    try {
      const rerankFn = deps?.rerank ?? (typeof rerankTexts === 'function' ? rerankTexts : null);
      if (typeof rerankFn === 'function') {
        const ranked = await rerankFn(safeCur, [safePrior], 1, {
          timeoutMs: Math.min(1500, timeoutMs),
        });
        const top = Array.isArray(ranked) && ranked.length > 0 ? ranked[0] : undefined;
        const score = top && (top.index === 0 || top.index === undefined) ? toFiniteNumber(top.score) : undefined;
        if (score !== undefined) {
          return {
            topicShifted: score < RERANK_TOPIC_SHIFT_FALLBACK_MAX,
            source: 'rerank',
            scores: { rerankTopicContinuity: score },
          };
        }
      }
    } catch (err: any) {
      logger.debug(`neural-memory-gate: rerank topic fallback failed (non-fatal): ${err?.message || err}`);
    }
  }

  return null;
}

export interface MemoryWriteSignals {
  /** True when the user explicitly rejects, corrects, or asks to forget a stored personal fact/assumption (any language). */
  explicitRejection?: boolean;
  /** True when the user states a standing reusable workflow/formatting preference for future turns (any language). */
  standingWorkflowRule?: boolean;
  source: 'decision_gate';
  scores?: {
    explicitRejection?: number;
    standingWorkflowRule?: number;
  };
}

export const NEURAL_WRITE_REJECTION_THRESHOLD = 0.78;
export const NEURAL_WRITE_WORKFLOW_RULE_THRESHOLD = 0.80;

/**
 * Multilingual background write-path classifier (replaces English-only
 * rejection and procedural-correction regex walls). Runs one single-prefill
 * `purpose: 'probe'` Decision Gate call on the non-blocking post-turn
 * extraction path.
 *
 * Strictly fail-open and hermetically skipped under `NODE_ENV === 'test'` unless
 * `deps.decide` is explicitly injected.
 */
export async function classifyMemoryWriteSignals(
  input: {
    userMessage: string;
    assistantReply?: string;
    timeoutMs?: number;
  },
  deps?: Pick<NeuralMemoryGateDeps, 'decide'>,
): Promise<MemoryWriteSignals | null> {
  const cur = String(input.userMessage ?? '').trim();
  if (cur.length < 4) return null;

  if (process.env.NODE_ENV === 'test' && !deps?.decide) {
    return null;
  }

  const rawTimeout = toFiniteNumber(input.timeoutMs);
  const timeoutMs = rawTimeout !== undefined && rawTimeout > 0
    ? Math.min(10_000, Math.floor(rawTimeout))
    : DEFAULT_CLASSIFY_TIMEOUT_MS;

  const safeCur = stripPgUnsafe(cur.slice(0, 900));
  const safeReply = input.assistantReply ? stripPgUnsafe(String(input.assistantReply).trim().slice(0, 400)) : '';
  const state = safeReply
    ? `User message:\n${safeCur}\n\nAssistant reply:\n${safeReply}`
    : `User message:\n${safeCur}`;

  const questions: Record<string, { type: 'noul'; instructions: string }> = {
    explicit_memory_rejection: {
      type: 'noul',
      instructions:
        'In any language, the user is explicitly correcting, retracting, denying, or asking the assistant to forget or stop mentioning a stored personal fact, profile assumption, preference, or past topic about themselves (e.g., "I am no longer vegan", "Je ne travaille plus là", "もうその話題はやめて", "Ya no vivo allí", "stop bringing up my knee").',
    },
    standing_workflow_rule: {
      type: 'noul',
      instructions:
        'In any language, the user is giving a standing, reusable workflow preference, formatting rule, currency/unit default, or behavioral directive meant to apply across future interactions (e.g., "from now on always use CAD", "à partir de maintenant réponds en français concis", "今後は必ず箇条書きで答えて"), rather than a one-off question or single-turn task.',
    },
  };

  try {
    const decideFn = deps?.decide
      ?? (await import('../../digby/platform/decision-gate').then((m) => m.decide).catch(() => null));
    if (typeof decideFn !== 'function') return null;
    const res = await decideFn(state, questions, {
      purpose: 'probe',
      timeoutMs,
      challengers: false,
    });
    if (!res || !res.answers || typeof res.answers !== 'object') return null;
    const pRej = readNoul(res.answers.explicit_memory_rejection);
    const pRule = readNoul(res.answers.standing_workflow_rule);
    if (pRej === undefined && pRule === undefined) return null;
    return {
      ...(pRej !== undefined ? { explicitRejection: pRej >= NEURAL_WRITE_REJECTION_THRESHOLD } : {}),
      ...(pRule !== undefined ? { standingWorkflowRule: pRule >= NEURAL_WRITE_WORKFLOW_RULE_THRESHOLD } : {}),
      source: 'decision_gate',
      scores: {
        ...(pRej !== undefined ? { explicitRejection: pRej } : {}),
        ...(pRule !== undefined ? { standingWorkflowRule: pRule } : {}),
      },
    };
  } catch (err: any) {
    logger.debug(`neural-memory-gate: write-signal classification unavailable (non-fatal): ${err?.message || err}`);
    return null;
  }
}

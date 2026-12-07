/**
 * Adaptive Context & KV-Cache Tiering (Memory/Context Upgrade — Phase 1).
 *
 * Pure leaf (zero DB/Redis/env imports) so it is trivially unit-testable and
 * safe to call on every chat turn without import-chain hazards.
 *
 * Three focused responsibilities:
 *   1. Model-Window-Adaptive History Sizing:
 *      Legacy chat history was clamped to 8–10 messages and 2,400 / 3,500 chars
 *      per assistant turn (sized for 2025/early-2026 small windows). On 256k–1M
 *      token seats (GLM-5.3, DeepSeek V4.1 Flash, Kimi K3, 1M custom seats),
 *      adapt the verbatim history window and per-assistant char cap to the active
 *      model's real context window — keeping recent deep-research syntheses,
 *      tables, and numbers intact across turns, while emitting a crisp pull-back
 *      pointer (`get_chat_messages`) whenever older messages fall outside the window.
 *   2. Trivial Ack / Confirmation Fast-Path:
 *      Detect short pure acknowledgements / confirmations ("yes", "go ahead",
 *      "looks good", "ok", "proceed", "thanks", "ship it") so `chat-context.ts`
 *      skips expensive DashScope embed + rerank pre-turn legs (saving 2–5s of
 *      turn latency and DashScope quota) while keeping full history, folder
 *      instructions, and pinned user facts intact.
 *   3. KV-Cache-Stable Context Split:
 *      Separate static/session-stable prompt blocks (shared rules, model window,
 *      platform identity, folder instructions, integration status, fleet notice,
 *      uploads, attached notes) from per-turn volatile blocks (live clock,
 *      query-specific RAG chunks, semantic user memory hits, episodic recall,
 *      supervisor journal/state recall, follow-up reference) so the system prompt
 *      prefix stays byte-identical across turns (maximizing provider KV-cache hits)
 *      while volatile turn context rides right beside the live user ask.
 */

export interface SimpleConversationMessage {
  role: 'user' | 'assistant';
  content: string;
  createdAt?: string | Date | number;
}

export type HistoryBudgetTier = '1m' | '256k' | 'standard';

export interface AdaptiveHistoryBudget {
  tier: HistoryBudgetTier;
  /** Max messages kept for interactive turns (machine wakes keep at least 24). */
  maxMessages: number;
  /** Max message pairs before smart-trim kicks in. */
  maxPairs: number;
  /** Char threshold before switching to summary+tail. */
  smartTrimCharThreshold: number;
  /** Cap for non-last assistant messages in history. */
  maxAssistantChars: number;
  /** Cap for the most recent assistant message in history. */
  maxLastAssistantChars: number;
  /** Total char ceiling across the selected history window (keeps >=4 newest). */
  totalHistoryCharBudget: number;
}

/**
 * Compute history window budgets scaled to the active model's real context
 * window (`contextChars`, ~4 chars/token).
 *
 *   - >= 2,000,000 chars (~500k–1M tokens: GLM-5.3, DeepSeek V4.1 Flash, 1M custom)
 *   - >=   600,000 chars (~150k–256k+ tokens: Kimi K3 800k, Qwen4-Max, 256k custom)
 *   - <    600,000 chars or unknown (128k helper/small seats → conservative defaults)
 */
export function computeAdaptiveHistoryBudget(
  modelContextChars?: number | null,
  opts: { machineWake?: boolean } = {},
): AdaptiveHistoryBudget {
  const chars = typeof modelContextChars === 'number' && Number.isFinite(modelContextChars) ? modelContextChars : 0;
  const machine = opts.machineWake === true;

  if (chars >= 2_000_000) {
    return {
      tier: '1m',
      maxMessages: machine ? 32 : 24,
      maxPairs: 20,
      smartTrimCharThreshold: 96_000,
      maxAssistantChars: 8_000,
      maxLastAssistantChars: 16_000,
      totalHistoryCharBudget: 140_000,
    };
  }
  if (chars >= 600_000) {
    return {
      tier: '256k',
      maxMessages: machine ? 24 : 16,
      maxPairs: 16,
      smartTrimCharThreshold: 64_000,
      maxAssistantChars: 5_500,
      maxLastAssistantChars: 11_000,
      totalHistoryCharBudget: 96_000,
    };
  }
  return {
    tier: 'standard',
    maxMessages: machine ? 24 : 8,
    maxPairs: 10,
    smartTrimCharThreshold: 16_000,
    maxAssistantChars: 2_400,
    maxLastAssistantChars: 3_500,
    totalHistoryCharBudget: 48_000,
  };
}

/** UTF-16 surrogate-pair-safe prefix slice (never leaves a trailing lone high surrogate). */
function safeHeadSlice(s: string, len: number): string {
  if (len <= 0) return '';
  if (len >= s.length) return s;
  let end = len;
  const last = s.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return s.slice(0, end);
}

/**
 * Truncate assistant messages in a conversation history using explicit caps.
 * User messages are never truncated. Pure.
 */
export function truncateAssistantHistoryWithCaps(
  history: ReadonlyArray<SimpleConversationMessage>,
  maxAssistantChars: number,
  maxLastAssistantChars: number,
): SimpleConversationMessage[] {
  if (history.length === 0) return [];
  let lastAssistantIdx = -1;
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].role === 'assistant') {
      lastAssistantIdx = i;
      break;
    }
  }
  return history.map((msg, idx) => {
    if (msg.role !== 'assistant') return { role: msg.role, content: msg.content };
    const limit = idx === lastAssistantIdx ? maxLastAssistantChars : maxAssistantChars;
    if (msg.content.length <= limit) return { role: msg.role, content: msg.content };
    const truncated = safeHeadSlice(msg.content, limit).trimEnd();
    return {
      role: msg.role,
      content: `${truncated}\n\n[… previous response truncated for brevity — ${msg.content.length} chars total]`,
    };
  });
}

export interface AdaptiveHistoryWindowResult {
  history: SimpleConversationMessage[];
  budget: AdaptiveHistoryBudget;
  omittedCount: number;
  /** Compact pull-back note when earlier messages fell outside the active window. */
  omittedNotice: string;
  /** True when zero-latency topic-shift boundary isolation pruned prior-topic turns. */
  topicShifted?: boolean;
}

// ── Conversational Topic-Shift Boundary Detection (Phase 4 SOTA) ──────────────

const SHIFT_STOPWORDS = new Set([
  'the', 'and', 'for', 'are', 'but', 'not', 'you', 'your', 'yours', 'all', 'any',
  'can', 'could', 'would', 'should', 'may', 'might', 'shall', 'will', 'must',
  'has', 'have', 'had', 'was', 'were', 'been', 'being', 'this', 'that', 'these',
  'those', 'with', 'without', 'from', 'into', 'onto', 'about', 'above', 'below',
  'over', 'under', 'again', 'then', 'than', 'when', 'where', 'while', 'which',
  'who', 'whom', 'whose', 'what', 'why', 'how', 'here', 'there', 'their',
  'them', 'they', 'she', 'her', 'him', 'his', 'its', 'our', 'ours', 'out',
  'off', 'per', 'via', 'get', 'gets', 'got', 'let', 'lets', 'like', 'just',
  'also', 'very', 'much', 'more', 'most', 'some', 'such', 'only', 'other',
  'own', 'same', 'too', 'does', 'did', 'doing', 'don', 'dont', 'doesnt',
  'please', 'thanks', 'thank', 'hello', 'okay', 'yes', 'yeah', 'nope',
  'want', 'wants', 'need', 'needs', 'make', 'makes', 'give', 'gives',
  'tell', 'show', 'know', 'think', 'user', 'users', 'thing', 'things',
  'something', 'anything', 'everything', 'nothing', 'someone', 'anyone',
  'one', 'two', 'new', 'now', 'today', 'currently', 'current', 'really',
  'good', 'best', 'better', 'great', 'nice', 'help', 'use', 'uses', 'using',
  'way', 'ways', 'lot', 'bit', 'etc', 'because', 'since', 'before', 'after',
  'between', 'each', 'few', 'many', 'both', 'either', 'neither', 'whats',
  'whos', 'hows', 'thats', 'heres', 'theres', 'right',
]);

/** Anaphoric / continuation cues that tie a turn to the immediately preceding exchange. */
const CONTINUATION_ANAPHORA_RE = /\b(that|this|those|these|it|its|they|them|their|above|previous|earlier|before|last|continue|continuing|keep going|more|else|instead|actually|wait|also|what about|how about|and what|follow[\s-]?up|following up|same|still|again|elaborate|expand|explain that|summarize|compare|option|first|second|third|another one|the other)\b/i;

/** Explicit opening words that strongly signal a follow-up to the prior turn. */
const CONTINUATION_LEAD_RE = /^(?:and|but|so|or|also|what about|how about|wait|actually|instead|yes|no|yeah|ok|okay|hmm|hm|why|now|then|next|plus|great|cool|awesome|nice|thanks|thank you)\b/i;

/** Past-chat / memory-inspection cues where prior history must NEVER be pruned. */
const PAST_CHAT_REF_RE = /\b(earlier|previous|before|above|last (?:time|week|month|message|turn)|yesterday|we (?:discussed|talked|chatted|covered)|what did (?:we|i|you)|remember|my memory|about me|you (?:said|mentioned|wrote|suggested|gave))\b/i;

function shiftTopicalTokens(text: string): string[] {
  if (!text) return [];
  return text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[‘’‚‛]/g, "'")
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3 && !SHIFT_STOPWORDS.has(t) && !/^\d+$/.test(t));
}

function shiftTokensMatch(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.min(a.length, b.length) < 4) return false;
  return a.startsWith(b) || b.startsWith(a);
}

function hasShiftOverlap(a: string[], b: string[]): boolean {
  if (!a.length || !b.length) return false;
  for (const x of a) {
    for (const y of b) {
      if (shiftTokensMatch(x, y)) return true;
    }
  }
  return false;
}

function toTimestampMs(v: string | Date | number | undefined): number | null {
  if (v === undefined || v === null) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const ms = v instanceof Date ? v.getTime() : Date.parse(String(v));
  return Number.isFinite(ms) ? ms : null;
}

export interface TopicShiftResult {
  shifted: boolean;
  reason: 'no_history' | 'trivial_ack' | 'past_reference' | 'anaphoric_followup' | 'too_short' | 'topical_overlap' | 'time_gap_zero_overlap' | 'clean_topic_switch';
  gapMs: number | null;
}

const ONE_HOUR_MS = 60 * 60 * 1000;
const FOUR_HOURS_MS = 4 * ONE_HOUR_MS;
/**
 * Active-conversation grace window: turns within the same live session (< 30 min
 * since the previous message) are NEVER wiped by Topic-Shift Isolation so personal
 * constraints or standing instructions stated in earlier turns remain visible even
 * when the surface topic changes (e.g. medical context → travel guidance).
 */
export const ACTIVE_SESSION_PRESERVE_MS = 30 * 60 * 1000;

/** Milliseconds elapsed since the newest timestamped message in history, or null if absent. */
export function lastHistoryGapMs(
  history: ReadonlyArray<SimpleConversationMessage>,
  nowMs: number = Date.now(),
): number | null {
  for (let i = history.length - 1; i >= 0; i--) {
    const ts = toTimestampMs(history[i].createdAt);
    if (ts !== null) return Math.max(0, nowMs - ts);
  }
  return null;
}

/** True when the thread has a recent timestamped message within the active live-session window. */
export function isActiveSessionHistory(
  history: ReadonlyArray<SimpleConversationMessage>,
  nowMs: number = Date.now(),
): boolean {
  const gapMs = lastHistoryGapMs(history, nowMs);
  return gapMs !== null && gapMs < ACTIVE_SESSION_PRESERVE_MS;
}

/**
 * Pure, zero-latency Conversational Topic-Shift Boundary Detector.
 *
 * Detects when a user reuses an older chat thread to ask a brand-new,
 * standalone question (e.g. asking about IKEA furniture days after asking
 * about a non-profit organization in the same thread). Conservative by design:
 * never fires on acknowledgements, follow-up pronouns ("it", "that", "they"),
 * continuation leads ("and what about..."), or past-chat references.
 */
export function detectTopicShift(
  currentMessage: string | null | undefined,
  history: ReadonlyArray<SimpleConversationMessage>,
  nowMs: number = Date.now(),
): TopicShiftResult {
  const msg = String(currentMessage ?? '').trim();
  if (!msg || !history.length) return { shifted: false, reason: 'no_history', gapMs: null };
  if (isTrivialAckMessage(msg)) return { shifted: false, reason: 'trivial_ack', gapMs: null };
  if (PAST_CHAT_REF_RE.test(msg)) return { shifted: false, reason: 'past_reference', gapMs: null };

  // Compute time elapsed since the last message in history (when timestamps exist).
  let gapMs: number | null = null;
  for (let i = history.length - 1; i >= 0; i--) {
    const ts = toTimestampMs(history[i].createdAt);
    if (ts !== null) {
      gapMs = Math.max(0, nowMs - ts);
      break;
    }
  }

  const currentTokens = Array.from(new Set(shiftTopicalTokens(msg)));
  const isLongGap = gapMs !== null && gapMs >= ONE_HOUR_MS;
  const isVeryLongGap = gapMs !== null && gapMs >= FOUR_HOURS_MS;

  // Anaphoric / continuation guards: never break a genuine follow-up.
  const hasAnaphora = CONTINUATION_ANAPHORA_RE.test(msg);
  const hasLead = CONTINUATION_LEAD_RE.test(msg);
  if (hasLead && (msg.length < 90 || currentTokens.length < 4)) {
    return { shifted: false, reason: 'anaphoric_followup', gapMs };
  }
  if (hasAnaphora && (msg.length < 110 || !isLongGap)) {
    return { shifted: false, reason: 'anaphoric_followup', gapMs };
  }

  // Minimum distinctive topical tokens scales cleanly with elapsed silence:
  // - >= 4h silence: even 1 strong topical noun (>=4 chars, e.g. "Fugglers?") is a new session
  // - >= 1h silence: >= 2 topical tokens (e.g. "buy ikea", "caviar brand")
  // - active session (< 1h or no timestamp): >= 3 distinctive topical tokens
  const minTokens = isVeryLongGap
    ? (currentTokens.some((t) => t.length >= 4) ? 1 : 2)
    : isLongGap
      ? 2
      : 3;
  if (currentTokens.length < minTokens) {
    return { shifted: false, reason: 'too_short', gapMs };
  }

  // Compare against the last 2 user turns + head of the last assistant turn
  // (head-capped to avoid giant research essays causing accidental word hits).
  const recentUsers = history.filter((m) => m.role === 'user').slice(-2).map((m) => m.content);
  let lastAssistant = '';
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].role === 'assistant') {
      lastAssistant = history[i].content.slice(0, 1200);
      break;
    }
  }
  const priorTokens = shiftTopicalTokens([...recentUsers, lastAssistant].join(' '));
  if (hasShiftOverlap(currentTokens, priorTokens)) {
    return { shifted: false, reason: 'topical_overlap', gapMs };
  }

  return {
    shifted: true,
    reason: isLongGap ? 'time_gap_zero_overlap' : 'clean_topic_switch',
    gapMs,
  };
}

/**
 * Slice and adaptively cap a chat's loaded history window to the active model's
 * real context capacity. Always retains at least 4 newest messages (when present)
 * and emits a concise pull-back pointer (`get_chat_messages`) if earlier turns
 * were omitted so the model never guesses about earlier conversation details.
 *
 * When `opts.currentMessage` is supplied on an interactive turn (`!machineWake`),
 * runs zero-latency topic-shift boundary isolation so reusing an older thread for
 * an unrelated question never drags stale prior-topic turns into the active prompt.
 */
export function applyAdaptiveHistoryWindow(
  fullHistory: ReadonlyArray<SimpleConversationMessage>,
  opts: {
    modelContextChars?: number | null;
    machineWake?: boolean;
    chatId?: string | null;
    currentMessage?: string | null;
    nowMs?: number;
    /** Precomputed neural topic-shift verdict from `classifyTurnMemorySignals` (skips regex fallback). */
    precomputedTopicShifted?: boolean;
  } = {},
): AdaptiveHistoryWindowResult {
  const budget = computeAdaptiveHistoryBudget(opts.modelContextChars, { machineWake: opts.machineWake });
  if (!fullHistory.length) {
    return { history: [], budget, omittedCount: 0, omittedNotice: '', topicShifted: false };
  }

  if (!opts.machineWake && (typeof opts.precomputedTopicShifted === 'boolean' || opts.currentMessage)) {
    // Active live-session turns (< 30 min since the prior message) stay intact even
    // across a surface topic change so user-stated constraints from earlier turns
    // are never wiped mid-conversation.
    const activeSession = isActiveSessionHistory(fullHistory, opts.nowMs);
    const shifted = activeSession
      ? false
      : typeof opts.precomputedTopicShifted === 'boolean'
        ? opts.precomputedTopicShifted
        : detectTopicShift(opts.currentMessage, fullHistory, opts.nowMs).shifted;
    if (shifted) {
      const omittedCount = fullHistory.length;
      const omittedNotice = opts.chatId
        ? `[TOPIC SHIFT ISOLATION — ${omittedCount} earlier message(s) in this chat were about an unrelated earlier topic and were omitted to keep this turn focused. Answer ONLY the current message without assuming or referencing earlier topics. If the user asks about earlier messages, call get_chat_messages({ chatId: "${opts.chatId}", limit: 40 }).]`
        : '';
      return { history: [], budget, omittedCount, omittedNotice, topicShifted: true };
    }
  }

  let sliced = fullHistory.length > budget.maxMessages
    ? fullHistory.slice(-budget.maxMessages)
    : fullHistory.slice();

  sliced = truncateAssistantHistoryWithCaps(sliced, budget.maxAssistantChars, budget.maxLastAssistantChars);

  // Enforce total char budget from oldest, always keeping at least the newest 4 messages.
  const minKeep = Math.min(4, sliced.length);
  let totalChars = sliced.reduce((acc, m) => acc + m.content.length, 0);
  let dropFront = 0;
  while (totalChars > budget.totalHistoryCharBudget && sliced.length - dropFront > minKeep) {
    totalChars -= sliced[dropFront].content.length;
    dropFront++;
  }
  const finalHistory = dropFront > 0 ? sliced.slice(dropFront) : sliced;
  const omittedCount = Math.max(0, fullHistory.length - finalHistory.length);
  const omittedNotice = omittedCount > 0 && opts.chatId
    ? `[EARLIER HISTORY POINTER — ${omittedCount} earlier message(s) in this chat sit outside the active ${finalHistory.length}-message window (${budget.tier} model budget). If you need exact earlier numbers, quotes, or decisions, call get_chat_messages({ chatId: "${opts.chatId}", limit: 40 }) rather than guessing.]`
    : '';

  return { history: finalHistory, budget, omittedCount, omittedNotice, topicShifted: false };
}

// ── Trivial Acknowledgement / Confirmation Fast-Path ──────────────────────────

const TRIVIAL_ACK_MAX_CHARS = 48;
const TRIVIAL_ACK_PHRASES = new Set([
  'y', 'yes', 'yep', 'yeah', 'yup', 'ya', 'aye',
  'ok', 'okay', 'k', 'kk', 'okey', 'okey dokey',
  'sure', 'sure thing', 'of course', 'definitely', 'absolutely',
  'sounds good', 'looks good', 'looks great', 'lgtm', 'all good',
  'go ahead', 'go for it', 'please do', 'do it', 'yes please', 'yes do it',
  'yes go ahead', 'ok go ahead', 'okay go ahead', 'sure go ahead',
  'ok proceed', 'okay proceed', 'yes proceed', 'sure proceed',
  'proceed', 'continue', 'keep going', 'carry on', 'go on',
  'confirm', 'confirmed', 'approve', 'approved', 'yes confirmed', 'yes confirm',
  'thanks', 'thank you', 'thx', 'ty', 'tysm', 'appreciate it',
  'got it', 'understood', 'makes sense', 'perfect', 'great', 'awesome', 'nice', 'cool',
  'ship it', 'merge it', 'send it', 'run it', 'start it', 'build it', 'fix it',
  'no', 'nope', 'nah', 'cancel', 'never mind', 'nevermind', 'stop', 'skip', 'pass',
]);

/**
 * True when a user message is a short, pure acknowledgement / confirmation /
 * continuation phrase that carries zero topical search terms (e.g. "yes",
 * "go ahead", "looks good", "confirmed", "thanks").
 *
 * Conservative: rejects anything with a question mark, URL, UUID/hex id,
 * slash command, code backtick, or > 48 chars so real asks NEVER skip retrieval.
 */
export function isTrivialAckMessage(message: string | null | undefined): boolean {
  const raw = String(message ?? '').trim();
  if (!raw || raw.length > TRIVIAL_ACK_MAX_CHARS) return false;
  if (/[?`:/\\@#[\]{}()<>\n]/.test(raw)) return false;
  if (/\b[0-9a-f]{7,}\b/i.test(raw)) return false;
  // Normalize trailing punctuation (!, ., ,) and collapse whitespace
  const norm = raw
    .toLowerCase()
    .replace(/[!.,;]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!norm) return false;
  return TRIVIAL_ACK_PHRASES.has(norm);
}

// ── KV-Cache-Stable Context Split ─────────────────────────────────────────────

export interface CacheTieredContextBlocks {
  /** Static / session-stable blocks (same across turns in the same chat/folder). */
  staticBlocks: Array<string | null | undefined>;
  /** Per-turn volatile blocks (live clock, query-dependent RAG/memory/episodic/journal). */
  volatileBlocks: Array<string | null | undefined>;
}

export interface SplitContextResult {
  cacheStableContext: string;
  turnVolatileContext: string;
}

/**
 * Assemble cleanly separated cache-stable (system prefix) and turn-volatile
 * (trailing turn context) blocks so provider KV-caches stay hot across turns.
 */
export function buildCacheTieredContext(blocks: CacheTieredContextBlocks): SplitContextResult {
  const clean = (arr: Array<string | null | undefined>) =>
    arr.map((s) => (typeof s === 'string' ? s.trim() : '')).filter(Boolean).join('\n\n');
  return {
    cacheStableContext: clean(blocks.staticBlocks),
    turnVolatileContext: clean(blocks.volatileBlocks),
  };
}

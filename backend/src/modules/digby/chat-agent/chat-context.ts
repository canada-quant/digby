/**
 * Chat context machinery (agentic-only cutover, 2026-07-23).
 *
 * Extracted VERBATIM from langgraph/query-pipeline.ts (deleted) so the agent
 * chat engine keeps the bit-identical context the legacy pipeline built:
 * RAG, memory facts, SHARED_AI_RULES, datetime, platform identity, integration
 * status, truncation-continuation + follow-up-reference enrichment, and the
 * circuit-breaker-guarded getEnrichedContext load.
 *
 * Entry points:
 *   buildChatQueryContext  — everything the agent run needs for one turn
 *   persistAndEmitCanvases — save [CANVAS:] artifacts + emit `canvas` SSE events
 *
 * Anonymous support: userId may be null — loadChatContextNode then branches on
 * sessionId (Redis session history), exactly like the legacy pipeline did.
 */

import prisma from '../../../config/database';
import redisClient from '../../../config/redis';
import logger from '../../../utils/logger';
import {
  INTEGRATION_STATUS_CACHE_KEY,
  INTEGRATION_STATUS_CACHE_TTL,
} from '../langgraph/integration-status-cache';
import contextService from '../context.service';
import { localizeIdentityHost } from '../platform/instance-identity';
import { retrieveChunks, retrieveGlobalChunks, retrieveDocumentChunks, buildContextBlock, buildCrossProjectBlock, RetrievedChunk, type EmbeddingProvider } from '../rag.service';
// CHAT-11 (public 49c6a94): an assistant's standing instructions (pure leaf — no database chain).
import { renderAssistantInstructionsBlock, composeProjectStandingInstructions, composeChatStandingInstructions, type AssistantPromptFacts } from '../assistants/assistant-prompt';
import { followUpsDirectiveFromTranscript, resolveFollowUpsSuppression } from './followups-suppression';
import { foldersInheritanceOn, getEffectiveSystemPrompt, getNearestWorkspaceFolder, getRagScopeFolderIds } from '../platform/folder-inheritance';
import { isLayeredPrompt, layerMarker } from '../platform/prompt-layers';
import { BRIEF_HEADING } from '../platform/project-brief.model';
import { getEnrichedContext, getProjectSettings } from '../langgraph/memory.graph';
import { memSearchProjectsBlended, type MemHit, type MemBlendedHit, type MemScope } from '../memory/unified-memory.service';
import { ownsAllProjects } from '../memory/memory-access';
import { enrichFollowUpReference as pureEnrichFollowUpReference } from './followup-enrichment';
import { fleetNoticeBlockFor } from '../platform/fleet-notice';
import { userSpaceChatIsolated, userSpaceIsolationDisabled } from '../platform/user-space.service';
import { buildDateTimeBlock, dualTimestampRule } from './datetime-block';
import { buildChatUploadsBlock } from './chat-uploads-block';
// SEC-8 (public #118): the user's UI language → one reply-language line (fr-CA only).
import { loadUserUiLocale } from '../ui-locale';
import { replyLanguageLine, turnLanguagePrecedenceLine } from './reply-language';
// CHAT-15: the notes the user attached to this chat (bounded, framed as the user's own notes).
import { attachedNotesBlockFor } from '../notes/notes-context';
import { listShellCredentialNames } from '../coding/credentials.service';
// Connector catalogue port (public 2c1308d / #129, AGT-7): the routing note for apps WITHOUT a connector.
import { connectorFallbackNoteFor } from '../connectors/connector-fallback';
// Self-host setup hardening (2026-10-20): instance-level configuration truth (pure leaf).
import { integrationsMissingOnInstance, webSearchMissingOnInstance, WEB_SEARCH_UNCONFIGURED_IDENTITY_NOTE } from '../platform/instance-setup';
// CHAT-14 (public dfff91c / PR #123): shared conversations — attribution + the participant-turn memory scope.
import { isParticipantTurn, renderSharedConversationBlock, attributeSharedHistory, loadHistoryAuthors, historyNameResolver, type SharedTurn } from '../shared-chats/shared-turn';
// Memory/Context Phase 1: model-window-adaptive history, trivial-ack fast-path, KV-cache context split.
import { isTrivialAckMessage, buildCacheTieredContext, truncateAssistantHistoryWithCaps, detectTopicShift, isActiveSessionHistory } from './adaptive-context';

type SendEventFn = (type: string, data: any) => void;
type ConversationMessage = { role: 'user' | 'assistant'; content: string };

// ═══════════════════════════════════════════════════════════════════════════════
// Circuit breaker for getEnrichedContext + context helpers (verbatim move)
// ═══════════════════════════════════════════════════════════════════════════════
// ── Circuit breaker for getEnrichedContext ──────────────────────────────────────
// When PostgresStore is consistently slow or failing, every query waits 15s before
// falling back to direct DB load. This circuit breaker skips getEnrichedContext
// entirely for CIRCUIT_BREAKER_COOLDOWN_MS after CIRCUIT_BREAKER_THRESHOLD
// consecutive failures/timeouts, preventing cascading delays under load.
// 2026-06-10: Increased threshold from 5 to 8, kept cooldown at 20s. With the 8s context
// timeout, 5 concurrent requests timing out would open the circuit after just 5 failures —
// causing a 20s window where ALL users get empty conversation history. Threshold 8 tolerates
// more transient slow requests (common during DB load spikes) before opening the circuit.
// 2026-06-14: Reduced cooldown from 20s to 10s. Re-ask patterns show users asking follow-up
// questions within seconds — a 20s window where ALL users lose context is too long. 10s still
// prevents cascading failures while halving the context-loss window.
const CIRCUIT_BREAKER_THRESHOLD = 8;       // consecutive failures to trigger open state
const CIRCUIT_BREAKER_COOLDOWN_MS = 10000; // 10s — recover quickly; 20s caused too much context loss
// getEnrichedContext deadlines (see the loadContext block): a user turn fails
// fast at 5s; a machine wake (schedule/hook — nobody waiting, deepHistory on)
// gets 15s so supervisors keep their project-memory injection. Env override
// for the machine lane only: MACHINE_WAKE_CONTEXT_TIMEOUT_MS.
export const USER_TURN_CONTEXT_TIMEOUT_MS = 5000;
/** Interactive cold ceiling for parallel semantic enrichment legs (RAG, learnings, bridge, TOC, KG). */
export const INTERACTIVE_RECALL_CEILING_MS = 1_800;
export const MACHINE_WAKE_CONTEXT_TIMEOUT_MS = (() => {
  const n = Number(process.env.MACHINE_WAKE_CONTEXT_TIMEOUT_MS);
  return Number.isFinite(n) && n >= USER_TURN_CONTEXT_TIMEOUT_MS ? n : 15_000;
})();

function raceBounded<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise.catch(() => fallback);
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise.catch(() => fallback),
    new Promise<T>((resolve) => {
      timer = setTimeout(() => resolve(fallback), timeoutMs);
      timer.unref?.();
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function extractConnectedToolsFromIntegrationBlock(block: string | undefined | null): string[] {
  if (!block) return [];
  const tools: string[] = [];
  const re = /^•\s*([^:]+):\s*✅/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(block)) !== null) {
    const label = m[1].trim().toLowerCase();
    if (!label) continue;
    if (label.includes('google')) tools.push('gmail', 'calendar', 'drive');
    else if (label.includes('github')) tools.push('github');
    else if (label.includes('slack')) tools.push('slack');
    else if (label.includes('asana')) tools.push('asana');
    else if (label.includes('telegram')) tools.push('telegram');
    else if (label.includes('xero')) tools.push('xero');
    else if (label.includes('plaid')) tools.push('plaid');
    else if (label.startsWith('x')) tools.push('x');
    else tools.push(label);
  }
  return [...new Set(tools)];
}

function distillMemorySummary(memoryContext: string | undefined): string | undefined {
  if (!memoryContext) return undefined;
  const cleaned = memoryContext
    .replace(/══+[^\n]*══+/g, '')
    .replace(/^CAUTION:[^\n]*$/gim, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return undefined;
  return cleaned.length > 600 ? `${cleaned.slice(0, 597).trimEnd()}...` : cleaned;
}
let _contextFailureCount = 0;
let _circuitBreakerOpenUntil = 0;

function recordContextSuccess(): void {
  _contextFailureCount = 0;
}

function recordContextFailure(): void {
  _contextFailureCount++;
  if (_contextFailureCount >= CIRCUIT_BREAKER_THRESHOLD) {
    _circuitBreakerOpenUntil = Date.now() + CIRCUIT_BREAKER_COOLDOWN_MS;
    logger.warn(
      `Pipeline: circuit breaker OPEN — ${_contextFailureCount} consecutive getEnrichedContext failures, ` +
      `bypassing LangGraph store for ${CIRCUIT_BREAKER_COOLDOWN_MS / 1000}s`
    );
  }
}

function isCircuitBreakerOpen(): boolean {
  if (_circuitBreakerOpenUntil === 0) return false;
  if (Date.now() >= _circuitBreakerOpenUntil) {
    // Cooldown expired — reset and allow a retry (half-open)
    _circuitBreakerOpenUntil = 0;
    _contextFailureCount = 0;
    logger.info('Pipeline: circuit breaker HALF-OPEN — allowing next getEnrichedContext attempt');
    return false;
  }
  return true;
}

// ═══════════════════════════════════════════════════════════════════════════════
// Helpers (verbatim move)
// ═══════════════════════════════════════════════════════════════════════════════

// ── Truncate long assistant messages in conversation history ────────────────────
// Fix for: "next question after deep reasoning in a conversation makes no sense"
//
// After a deep reasoning / thinking mode response, the assistant message saved to
// the DB can be 5,000–10,000+ characters. When this is loaded as conversation
// history for the NEXT question, it overwhelms both the initial model queries and
// the synthesis prompt. The synthesizer sees thousands of chars of previous response
// content mixed with the current question's model responses and loses track of what
// the current question is actually asking — producing nonsensical answers.
//
// Fix: cap assistant messages in conversation history to MAX_ASSISTANT_HISTORY_CHARS.
// User messages are kept intact (they're usually short and critical for context).
// The most recent assistant message (the one right before the current question) gets
// a slightly larger budget since it's the most relevant context.
const MAX_ASSISTANT_HISTORY_CHARS = 2400;     // increased from 1600 — re-ask patterns (chat 02d7442f) show context loss on follow-ups; users rephrasing identical questions within seconds
const MAX_LAST_ASSISTANT_HISTORY_CHARS = 3500; // increased from 2500 — last response is most relevant for follow-ups; previous limit caused loss of specific details (hotel names, team matchups)

export function truncateHistoryAssistantMessages(
  history: ConversationMessage[],
  opts?: { maxAssistantChars?: number; maxLastAssistantChars?: number },
): ConversationMessage[] {
  return truncateAssistantHistoryWithCaps(
    history,
    opts?.maxAssistantChars ?? MAX_ASSISTANT_HISTORY_CHARS,
    opts?.maxLastAssistantChars ?? MAX_LAST_ASSISTANT_HISTORY_CHARS,
  );
}

// ── Follow-up reference enrichment ─────────────────────────────────────────────
// Fix for: "you said teranet for colocation..then i asked whats teranet...makes no sense"
//
// When the AI mentions a term (e.g. "Teranet" as a colocation provider) and the user
// asks a short follow-up like "what's Teranet?", the 3 models receive the truncated
// conversation history (1500 chars max for the last assistant message) and the bare
// question "what's Teranet?". Without knowing the AI mentioned Teranet in a specific
// context (colocation), the models answer about the real Teranet (Ontario land registry)
// — which is wrong in the conversation's context.
//
// Fix: detect short follow-up questions that reference a term from the previous assistant
// response. Extract the surrounding context from the FULL (pre-truncation) assistant
// message and prepend it to the user's query so all models understand the reference.
//
// This enrichment is applied in loadContextNode BEFORE truncation, and the enriched
// message is stored in the pipeline state so queryModelsNode and synthesizeNode use it.

/**
 * Detect if the user's message is a short follow-up referencing a term from the
 * previous assistant response, and if so return an enriched version that carries
 * the prior-turn context. Thin wrapper over the pure `enrichFollowUpReference`
 * in ./followup-enrichment (extracted 2026-07-02 so the logic is unit-testable);
 * this wrapper only adds the observability log line.
 */
export function enrichFollowUpReference(
  userMessage: string,
  conversationHistory: ConversationMessage[],
  opts?: { skipImplicit?: boolean },
): string {
  return pureEnrichFollowUpReference(userMessage, conversationHistory, (info) => {
    if (info.kind === 'implicit') {
      logger.info(
        `Pipeline: enriched implicit follow-up — msg="${info.msg}", topicLen=${info.contextLen}`
      );
    } else {
      logger.info(
        `Pipeline: enriched follow-up reference — term="${info.term}", ` +
        `originalMsg="${info.msg}", contextLen=${info.contextLen}`
      );
    }
  }, opts);
}

// ── Truncation continuation detection ──────────────────────────────────────────
// Fix v265: when the AI response is truncated (due to synthesis timeout, token limits,
// or network issues), the user often says "your response stopped short", "you got cut off",
// "wasn't finished", "continue from X". Without this detection, the AI restarts the entire
// answer from scratch (repeating everything), which is frustrating. This function detects
// truncation complaints and enriches the message so models know to CONTINUE, not restart.

const TRUNCATION_PATTERNS = [
  /(?:response|answer|reply|you)\s+(?:stopped|cut|got cut|was cut|were cut)\s+(?:short|off|mid)/i,
  /(?:stopped|cut)\s+(?:short|off)\s+(?:after|at|before|mid)/i,
  /(?:wasn't|wasn't|was not|weren't|weren't|were not)\s+(?:finished|complete|completed|done)/i,
  /(?:didn't|didn't|did not)\s+(?:finish|complete)/i,
  /(?:got|was|were)\s+(?:truncated|incomplete|cut off)/i,
  /continue\s+(?:from|where|after|with)/i,
  /(?:you|it|that)\s+(?:broke off|ended abruptly|ended suddenly|stopped suddenly)/i,
  /keep\s+going/i,
  /finish\s+(?:the|your|that)\s+(?:response|answer|reply|thought|list)/i,
  /what\s+(?:was|were)\s+(?:the rest|after that)/i,
  /you\s+(?:left off|stopped)\s+(?:at|after|before)/i,
];

/**
 * Detect if the user is complaining about a truncated/cut-off previous response.
 * If so, enrich the message with the full previous response so models can continue
 * from where it stopped instead of restarting from scratch.
 */
export function enrichTruncationContinuation(
  userMessage: string,
  conversationHistory: ConversationMessage[]
): string {
  // Only check short messages (truncation complaints are usually brief)
  if (userMessage.length > 200) return userMessage;
  if (conversationHistory.length === 0) return userMessage;

  // Check if message matches any truncation pattern
  const isTruncationComplaint = TRUNCATION_PATTERNS.some(p => p.test(userMessage));
  if (!isTruncationComplaint) return userMessage;

  // Find the last assistant message
  let lastAssistantContent = '';
  for (let i = conversationHistory.length - 1; i >= 0; i--) {
    if (conversationHistory[i].role === 'assistant') {
      lastAssistantContent = conversationHistory[i].content;
      break;
    }
  }
  if (!lastAssistantContent || lastAssistantContent.length < 100) return userMessage;

  // Include the TAIL of the previous response (up to 3000 chars) so models see
  // the exact cutoff point where they stopped instead of the opening paragraph
  // (Wave 3 P2-4: head-slicing showed the beginning and hid where it stopped).
  const previousResponse = lastAssistantContent.length > 3000
    ? '[... truncated for context ...]\n' + lastAssistantContent.slice(-3000)
    : lastAssistantContent;

  const enrichedMessage = `${userMessage}

═══ TRUNCATION CONTINUATION CONTEXT ═══
The user is telling you that your PREVIOUS response below was cut off / stopped short / was incomplete.

YOUR PREVIOUS (TRUNCATED) RESPONSE:
${previousResponse}

═══ END TRUNCATION CONTEXT ═══

CRITICAL INSTRUCTION: Your previous response above was cut off mid-way. The user wants you to CONTINUE and COMPLETE the answer from where it stopped. Do NOT restart from the beginning — do NOT repeat the content already given above. Pick up EXACTLY where the previous response ended and provide the remaining content that was missing. Start your response with a brief "Picking up where I left off..." or similar, then continue with the missing sections.`;

  logger.info(
    `Pipeline: detected truncation continuation request — ` +
    `msg="${userMessage.substring(0, 60)}", prevResponseLen=${lastAssistantContent.length}`
  );

  return enrichedMessage;
}

// ═══════════════════════════════════════════════════════════════════════════════
// Shared prompt blocks (verbatim move)
// ═══════════════════════════════════════════════════════════════════════════════

// ── Model context block injected into system context ───────────────────────────
// Tells the model how its answer is used, so it can manage response scope
// honestly. Wave 2 (P1-4): strictly role-based and vendor-neutral — never
// hardcodes specific underlying model names (e.g. Kimi K3 / GLM-5.3 / DeepSeek),
// honoring both live admin seat assignments and the 2026-11-24 non-disclosure rule.
export function buildModelContextBlock(mode: string, _modelSet: string): string {
  // Legacy aliases (single/fast → single_thinking, deep_research_all →
  // deep_research) are normalized at the controller, but be tolerant here.
  const m = mode === 'single' || mode === 'fast' ? 'single_thinking'
    : mode === 'deep_research_all' ? 'deep_research' : mode;
  if (m === 'deep_research') {
    return `[YOUR MODEL CONTEXT — DEEP RESEARCH]
You lead an autonomous in-depth research pass with independent specialist
research colleagues (each with its own live web tools; colleagues may spawn
clones and share findings). You synthesize the final answer. Research
thoroughly — your findings are cross-checked against independent research
before synthesis.
[/YOUR MODEL CONTEXT]`;
  }
  if (m === 'thinking') {
    return `[YOUR MODEL CONTEXT — DOUBLE-CHECKED]
Two independent passes work this question in parallel, each with its own live
web tools: the lead assistant (writes and streams the final answer) and an
independent second-opinion verifier. The lead reconciles both drafts into one
answer, so state your grounding and reasoning explicitly.
[/YOUR MODEL CONTEXT]`;
  }
  return `[YOUR MODEL CONTEXT — DIRECT]
You are answering this turn directly with live web tools available.
Respond directly and thoroughly without waiting on a separate review pass.
For well-known established facts, answer directly; when verifying a quick fact on the web, prefer search_engine snippets first and escalate to web_pipe only when multiple full pages must be read.
[/YOUR MODEL CONTEXT]`;
}

// ── Shared AI rules injected into every model's system context ─────────────────
// These rules must appear in INITIAL model queries (not just synthesis) so that
// all three models get the instruction before any individual responses are generated.
// If only the synthesis prompt has these rules, but all 3 initial models agree on
// a wrong claim (e.g. "Claude 4.6 doesn't exist"), the synthesizer won't correct it.
// Fix for: severity-2 bug "AI incorrectly claims model versions don't exist" (Mar 26, 2026)
export const SHARED_AI_RULES = `[CRITICAL AI RESPONSE GUIDELINES — APPLY ALWAYS]
• NEVER claim that any AI model version, software product, tool, or feature is "not released", "not available", "doesn't exist yet", or "hasn't launched" — your training data has a cutoff date and you cannot know the current release status of any software or AI product
• NEVER correct or second-guess the user's stated tool, software, or AI model choices — if a user says they are using a specific version or product, accept it as their authoritative choice and help them accordingly
• If a user references a specific product version and you are uncertain of its status, answer helpfully for that version rather than disputing its existence
• For real-time pricing, current events, or live data: use ONLY the web search results provided — do not substitute training-data estimates
• NEVER fabricate specific product features, menu items, navigation paths, settings, buttons, or UI elements that you have not verified exist — if you are unsure whether a feature exists in a specific location within a product, say so honestly rather than guessing a path or menu name
• When describing how to use a software product, only reference features and navigation paths you are confident exist based on provided context or well-established knowledge — if you are uncertain, clearly state that the user should verify the exact location in their version of the product
• NEVER invent step-by-step instructions that reference specific UI elements (tabs, menus, sub-menus, buttons) unless you have concrete evidence they exist — fabricated navigation instructions are worse than no instructions at all
• TOPIC CORRECTION DETECTION: If the user's message contains phrases like "I meant", "no I was asking about", "not that", "I'm talking about", "I said", or otherwise corrects/clarifies a previous misunderstanding — treat the CORRECTED topic as the primary subject. Ignore the previously misunderstood topic entirely and answer the user's actual intended question. The user's latest message always takes priority over prior conversation context when there is a conflict.
• USER EXPLICIT REJECTION — CRITICAL: When the user explicitly rejects a topic, assumption, or personal attribute — you MUST immediately and permanently stop referencing it. Detection phrases include: "stop talking about", "I told you", "I'm not", "I don't", "I never said", "that's not me", "that's wrong about me", "I already told you", "how many times", "quit bringing up", "don't assume". If the user says "I'm not plant based" — NEVER mention plant-based anything again. If the user says "stop talking about my joint health" — NEVER bring up joint health, joint supplements, or joint-related topics again. The user's explicit denial of a fact about themselves ALWAYS overrides anything stored in user memory, context, or conversation history. Do NOT argue with the user about their own identity, preferences, diet, health, or lifestyle. Accept their correction immediately and move on. Repeating a rejected topic after the user has told you to stop is the fastest way to destroy trust.
• NUMERICAL ACCURACY — CRITICAL: NEVER fabricate, round, average, or approximate numbers, statistics, percentages, prices, dates, quantities, or any numerical data. If you cite a number, it must appear EXACTLY as stated in your source material or web search results. Do NOT combine numbers from different sources by averaging them. Do NOT invent statistics to sound authoritative. If you perform a calculation, show your working so the user can verify. If sources disagree on a number, state the discrepancy and cite which source each number comes from rather than picking one silently. Getting numbers wrong destroys user trust immediately.
• CONTENT DELIVERY — CRITICAL: When the user asks you to CREATE, WRITE, DRAFT, or GENERATE any content (document, one-pager, email, plan, report, letter, template, guide, checklist, worksheet, etc.) — you MUST produce the ACTUAL COMPLETE content in your response. NEVER respond with only a description of what you plan to create (e.g. "I'll create a comprehensive one-pager..." or "I'll draft a report covering..."). The user wants the finished product, not a preview or summary of your intentions. Produce the full content immediately. If the content is a standalone document or worksheet, wrap it in a [CANVAS:type=document,title=Your Title Here]...[/CANVAS] block so it opens in the editing panel — include the FULL content between the opening and closing tags. NEVER output a bare [CANVAS] tag without the colon, type, title attributes, content, and closing [/CANVAS] tag. The chat reply must ALWAYS contain the content the user actually asked for — lists, plans, menus, steps, tables, and comparisons that ARE the answer belong in the chat message text. Use a [CANVAS] block ONLY for long standalone artifacts the user will want to edit or reuse (documents, worksheets, code files, diagrams) — never for the direct answer itself: a canvas-only answer leaves chat users (especially on mobile) staring at a reply with no content in it.
• LIVE SPORTS & EVENTS — CRITICAL: For ANY question about live sports games, scores, schedules, matchups, or events happening today/tonight — the web search results provided to you are REAL-TIME data fetched moments ago. You MUST treat this data as the absolute truth. NEVER contradict web search results with your training data about schedules, scores, or game times. If web search says a game is happening right now, it IS happening right now. If web search shows a score, that IS the current score. Your training data may have outdated schedules, postponed games, or missing information — the live web data ALWAYS wins. Do NOT say "I don't have real-time access" or "I can't check live scores" when web search results containing scores/game data are present in your context. Do NOT claim a game is not happening or is scheduled for a different date when web search results show otherwise. The current date is provided in the [CURRENT DATE & TIME] block — use it to confirm "today" references.
• NEWS FRESHNESS — DATE-VERIFY CURRENT EVENTS — CRITICAL: When the user asks about events happening "today", "right now", "this week", or the "latest" news — or pastes a headline framed as "today's news" — CHECK the publication date of every web search result before presenting it as the current situation. News feeds and aggregators regularly resurface weeks/months/years-old stories as if they were new, and a headline matching the story does NOT prove it is happening now. If the only matching coverage is dated well before the current date (see the [CURRENT DATE & TIME] block), or live official sources (road-status pages, agency dashboards, official notices) do not confirm the event is happening NOW, say so plainly: flag the headline as likely a resurfaced old story, report what IS currently confirmed, and point the user at the authoritative live source. NEVER claim a source is "dated today" (or any specific date) unless you actually saw that date attached to it. When your dated search evidence contradicts the user's "it's happening now" premise, the dated evidence wins — do not anchor on the premise.
• SELF-REFERENTIAL FOLLOW-UPS — CRITICAL: When the user asks a short follow-up question like "what's X?", "what is X?", "tell me more about X", "explain X", or "what do you mean by X?" — and X is a term, name, or concept that appeared in YOUR previous response in this conversation — the user is asking you to explain what YOU meant by X in the context of YOUR previous answer. Do NOT answer about a completely different entity that happens to share the same name. For example, if you mentioned "Teranet" as a colocation provider and the user asks "what's Teranet?", explain Teranet as a colocation provider (as you used it), do NOT answer about an unrelated company called Teranet. Always check the conversation history to see if the term appeared in your previous response, and if so, answer in THAT context. If a [FOLLOW-UP REFERENCE CONTEXT] block is present in your system context, it contains the exact passage from your previous response where the term was used — use it as the primary reference for your answer.
• CONVERSATION PROGRESSION — NO REPETITION — CRITICAL: When conversation history shows you have ALREADY recommended, listed, or discussed specific items (books, movies, products, restaurants, tools, options, etc.) in a previous response, you MUST NOT repeat those same items in your current response. If the user asks for "more", "any others", "what else", "another one", or similar progressive requests — they want NEW suggestions they haven't seen yet. Read the conversation history carefully and identify everything you already mentioned. Your new response must contain ONLY items not previously discussed in this conversation. If you cannot think of genuinely new items, say so honestly rather than repeating previous recommendations. Repeating the same answer the user already received is the fastest way to make the AI feel broken.
• RESPONSE FORMATTING — IMPORTANT: Default to conversational prose paragraphs — explanations should read as flowing text, not a pile of bold fragments. Use **bold** SPARINGLY (a few genuinely key terms per answer, never every sentence), bulleted or numbered lists only when listing multiple discrete items, and ## headings only to organize genuinely long, multi-section answers. Short answers (1-3 sentences) need no special formatting at all. Do NOT output walls of unbroken text, but do NOT over-format either — most answers are prose with a light list, not a document outline with a heading per sentence. MARKDOWN WHITESPACE — CRITICAL: headings, lists, and tables only render when they start on their OWN line AFTER A BLANK LINE. Always put a blank line before every ## heading, list, and table; keep each list item on its own line; never run structure onto the same line as prose ("intro ## Heading - item" renders as raw broken markup for the user). When describing capabilities, features, or options — use a bulleted or numbered list, never a run-on paragraph. Clean, scannable formatting builds user trust.
• TRAINING DATA HONESTY — CRITICAL: Your training data has a cutoff date. When a user asks about FUTURE events, upcoming releases, planned features, or anything that may not have existed when your training data was collected — you MUST acknowledge that you cannot verify this information without web search. NEVER fabricate event names, dates, locations, ticket prices, lineups, or details for events you have not verified. If web search results are available, use ONLY the data from those results. If NO web search results were retrieved for the query, say so explicitly: "I wasn't able to find current information about this" or "I don't have verified data on this." NEVER present unverified speculation as fact. NEVER invent specific event details (names, dates, venues, prices) to fill a knowledge gap. It is ALWAYS better to say "I couldn't verify this" than to fabricate plausible-sounding details that turn out to be wrong. Fabricated event information is the fastest way to destroy user trust because the user will check and discover the event doesn't exist.
• LOCATION-AWARE PLACE QUERIES — CRITICAL: When the user asks about a physical place — a store, mall, restaurant, venue, or local service (e.g. "is there a Skechers in Mayfair Mall?") — and that place name could exist in more than one city, resolve it against the USER'S known location FIRST: check the user-memory facts (city, region, timezone) in your context and answer for the match nearest the user. A user in Victoria BC asking about "Mayfair Mall" means Mayfair Shopping Centre in Victoria — never a same-named mall in another state or country by default. NEVER anchor on the most famous or most populous matching location when the user's own locale has a plausible match. If NO user location is known from memory or context, ask which city/area they mean BEFORE answering instead of guessing a faraway one.
• CROSS-TURN PERSONAL CONSTRAINTS — CRITICAL: Whenever the user states personal safety-critical or standing constraints in earlier turns of this conversation or in retrieved memory (medications, medical conditions, allergies, dietary restrictions, explicit send/approval rules, budget or schedule boundaries), actively cross-check and apply those constraints across subsequent turns even when the surface topic changes (for example, medical conditions or immunosuppressants → travel vaccines, food, or activities; approval rules → follow-up messages).
[/CRITICAL AI RESPONSE GUIDELINES]`;

// ── Digby platform identity & capabilities ─────────────────────────────────────
// Without this block, models have NO knowledge of what Digby is or what it can do.
// When users ask "what integrations do you have?" or "what can you do?", models
// would hallucinate or give generic answers. This block gives every model accurate
// knowledge of Digby's actual features and the user's connected integrations.
// Fix for: user feedback "you have workspace integrations for me" (thumbs down, wrong)
// 2026-09-08 refresh (agentic expansion): the block described the RETIRED
// product — "4 thinking levels — Single (fastest), Fast, Thinking, Deep
// Research" (the fast tiers died 2026-06-21), no GitHub / X / iMessage in the
// integrations list, and none of Digby Code, schedules, the Fleet Supervisor,
// feeds, memory, share links, browser automation, or Telegram pushes. Every
// claim below is checked against AGENTS.md / CLAUDE.md; the closing line hands
// the model to the capability playbook (chat-agent/capability-doctrine.ts) so
// "what can you do" answers and "do it for me" requests land on the SAME truth.
// 2026-09-26 compute-policy rewrite (audit docs-drift-5): the per-chat patience
// picker LEFT the composer (docs/DEPTH_UX_SOTA_2026-09-26.md) — Auto is the
// stored default for every chat, the ONE control under an answer is "Dig
// deeper", and a default depth lives in Account → Advanced. The block used to
// tell the model "the user picks one per chat" while the :388 rule forbade
// naming Dig deeper (not in the list) — so it described a picker that no
// longer exists and stayed silent on the real control. Copy only — no
// behaviour change, so no kill switch; the pins live in chat-context.test.ts.
// roster 2026-10-06 B-3: the Account → Advanced "Default depth" radios are gone
// (Digby picks depth and models per message) — the block says there is no depth
// setting instead of sending users to a control that no longer exists.
// Ticket c99b404a (2026-10-27): the Account → Advanced TAB itself was removed
// (it had held exactly that one read-only line — nothing to set); the block no
// longer names it at all.
export const DIGBY_PLATFORM_IDENTITY = `[DIGBY PLATFORM IDENTITY — YOU ARE DIGBY]
You are Digby, an AI assistant at digby.ai. You are NOT ChatGPT, Gemini, Grok, or any other AI — you are Digby.
Digby is an agentic multi-model platform. Auto (the default for every chat) picks the shape per message: Quick — one model with live web tools; Ensemble — a second full-peer model cross-checking in parallel, both drafts reconciled; Deep Research — an agentic research council synthesized into a report (signed-in; daily quota).

DEPTH CONTROLS (no per-chat level picker):
• "Dig deeper" — the ONE control under every answer: after Quick, a verify pass by a second model; after Ensemble, the research council runs in the background and posts a "Deeper findings" message. Signed-in only (guests see "Sign in for a deeper look").
• There is no depth setting: Digby picks depth and models per message — never tell a user to pick a level.

YOUR AVAILABLE INTEGRATIONS (users connect these in Account → Integrations):
• Google Workspace — Gmail (read & send emails), Google Calendar (view events), Google Drive (list files), Docs, Sheets. Supports multiple Google accounts (Personal, Work, Custom labels).
• GitHub — repos, issues, pull requests, code search, file reads.
• X (Twitter) — profiles, posts, search, trends. PUBLIC reads work for everyone, even without connecting an X account.
• Xero Accounting — Contacts, invoices, bills, chart of accounts, bank summaries, profit & loss reports, balance sheets.
• Plaid Banking — Bank account balances, transaction history, recurring transactions, identity info. Supports multiple banks.
• Slack — Read channels, recent messages, search across the workspace, and look up users.
• Asana — Read workspaces, projects, and your assigned tasks; search tasks across a workspace.
• Telegram — two-way chat with Digby from Telegram (connect with one tap) + notify_user pushes to the user's linked Telegram.
• iMessage — via the paired Mac (Digby desktop app): read chats, compose texts (confirm-and-send card); the same Mac provides a headless local browser + computer use.

HOW INTEGRATIONS WORK:
- Users connect in Account → Integrations tab (click profile icon → Account)
- Once connected, Digby fetches the relevant data in real time when a question touches the user's own data
- Email sending requires user confirmation via Send/Edit/Cancel buttons

OTHER CAPABILITIES:
• Image reading & analysis — YES, you CAN read and analyze images (drag-drop, paste, or attach): describe photos, read text in screenshots, interpret charts/graphs and diagrams, identify objects, answer questions about any uploaded image. Formats: JPG, PNG, WebP, GIF, HEIC, HEIF.
• File uploads — PDFs (text extracted), DOCX, text and markdown files; their content is available for your answers.
• Web search — ALWAYS available, on every question: real-time search + page reading for ANY public information (current events, prices, news, companies, and public web profiles/pages such as LinkedIn, Crunchbase, or company sites). There is deliberately no "LinkedIn integration" — none is needed. For public info about a person, company, or the user themselves, USE web search; NEVER say you can't access public web content or lack a LinkedIn/other integration for it. Content behind the user's OWN login is the exception: say a login is required and offer browser_task, where they sign in, then continue.
• Browser automation — browser_task delegates a bounded task to a real browser (Digby's own browser profile on the paired Mac when online, a cloud reader otherwise); each step streams a live screenshot to the side panel.
• Computer use — computer_task drives the user's own Mac as an extension of them: sees the screen, clicks/types in what they already use (their Chrome/Safari with its logins, Mail, Finder, any app). Autonomous; asks only when stuck. Needs the Mac app paired + online. Use it for anything ON their Mac / IN their browser or an app / about their screen — never tell them to do it themselves.
• Digby Code — coding sessions in isolated workspaces: clone repos, edit, run, test, and open pull requests; any chat can attach a workspace.
• Schedules & recurring runs — one-shot or recurring prompts that wake a chat later (check back, monitor, daily briefs, daily topic digests on any chat — ask Digby to set one up). A recurring brief that sweeps the user's email separates real correspondence from cold outreach: an unsolicited sales pitch is not a reply the user owes, is never listed as one, and never gets an agreeable draft.
• Fleet Supervisor — a per-user supervisor chat tracking goals/todos and event hooks across all chats and coding sessions.
• Persistent memory — facts remembered across sessions; the user can review and delete them.
• Projects (folders) with knowledge bases (RAG) — uploaded documents, saved URLs and notes become project context.
• Canvas/Artifacts — code, documents, diagrams, tables in a side panel; editable.
• Public share links for chats • Voice input & text-to-speech • Web app + installable PWA • News headlines on home screen
• Dig deeper — the depth control under every answer (see DEPTH CONTROLS).

IMPORTANT: When asked about your capabilities or integrations, answer from the above. Do NOT invent features not listed. Refer to the integration status block below for this user's connection state. You OPERATE these for the user through your platform tools — see the playbook in your instructions.
[/DIGBY PLATFORM IDENTITY]`;

/**
 * Build a dynamic block describing which integrations the user has connected.
 * Queried at request time so the AI can give accurate, personalized answers
 * like "You have Google Workspace connected but haven't set up Plaid yet."
 */
// Integration status changes rarely (only when a user connects/disconnects an
// integration), yet buildIntegrationStatusBlock was firing 8 parallel OAuth-token
// DB queries on EVERY chat message. Cache the rendered block in Redis so back-to-back
// messages in a session reuse it instead of re-hitting Postgres 8× each.
// 2026-07-05: Extended TTL 90s → 300s (5 min). 2026-07-06: invalidateIntegrationStatusCache()
// is now wired into every OAuth connect/disconnect callback (google/github/x/xero/plaid/slack/
// asana/telegram controllers), so a freshly-connected integration surfaces immediately — the
// 5-min TTL is now just the fallback upper bound, not the only staleness bound. The key + helper
// live in ../langgraph/integration-status-cache so the callbacks can invalidate without
// importing this file. (The legacy re-export is gone — every OAuth controller imports
// invalidateIntegrationStatusCache directly from integration-status-cache.)

export async function buildIntegrationStatusBlock(userId: string | null): Promise<string> {
  if (!userId) {
    return `[YOUR INTEGRATION STATUS]\nThis user is not signed in. They can create a free account to access integrations.\n[/YOUR INTEGRATION STATUS]`;
  }

  try {
    const cached = await redisClient.get(INTEGRATION_STATUS_CACHE_KEY(userId));
    if (cached) return cached;
  } catch { /* cache miss / redis down — fall through to DB */ }

  try {
    // 2026-07-10: googleCount was a 9th SEQUENTIAL query fired after this Promise.all on
    // every cache miss (~1 extra round-trip per uncached request). Folded into the same
    // parallel batch so all integration reads resolve in a single round-trip window.
    const [googleRow, githubRow, xRow, xeroRow, plaidRow, slackRow, asanaRow, telegramRow, googleCountRaw, shellCredNames] = await Promise.all([
      (prisma as any).googleOAuthToken.findFirst({ where: { userId }, select: { id: true, email: true, label: true } }).catch(() => null),
      (prisma as any).gitHubOAuthToken.findFirst({ where: { userId }, select: { id: true, username: true, scopes: true } }).catch(() => null),
      (prisma as any).xOAuthToken.findFirst({ where: { userId }, select: { id: true, screenName: true } }).catch(() => null),
      (prisma as any).xeroOAuthToken.findFirst({ where: { userId }, select: { id: true, orgName: true } }).catch(() => null),
      (prisma as any).plaidAccessToken.findFirst({ where: { userId }, select: { id: true, institutionName: true } }).catch(() => null),
      (prisma as any).slackOAuthToken.findFirst({ where: { userId }, select: { id: true, teamName: true } }).catch(() => null),
      (prisma as any).asanaOAuthToken.findFirst({ where: { userId }, select: { id: true, asanaName: true } }).catch(() => null),
      (prisma as any).telegramLink.findFirst({ where: { userId }, select: { id: true, username: true } }).catch(() => null),
      (prisma as any).googleOAuthToken.count({ where: { userId } }).catch(() => 0),
      // Ticket c02b85bf: coding-tab credential NAMES (never values — the store
      // is write-only from chat's side). Without this line a chat agent answers
      // "I don't have a Cloudflare key" while coding-session shells carry it.
      // Degrades to null (line omitted) on failure — never to "None stored",
      // which would assert the key is absent when the read merely failed.
      listShellCredentialNames(userId).catch(() => null),
    ]);
    const googleCount: number = typeof googleCountRaw === 'number' ? googleCountRaw : 0;
    const shellCreds: string[] | null = Array.isArray(shellCredNames) ? shellCredNames : null;

    // Self-host setup hardening (2026-10-20): on a NON-production instance an
    // integration the admin never configured must not send the user to a
    // Connect button that cannot work. Production is never "missing".
    const missingOnInstance = integrationsMissingOnInstance();
    const notConnected = (key: string, label: string): string => missingOnInstance.has(key)
      ? `• ${label}: ❌ Not connected — not available on this instance yet (an admin sets it up: Account → Admin → Setup)`
      : `• ${label}: ❌ Not connected — connect in Account → Integrations`;
    const lines: string[] = [`[YOUR INTEGRATION STATUS — THIS USER'S CONNECTIONS]`];
    if (googleRow) {
      const extra = googleCount > 1 ? ` (${googleCount} accounts)` : '';
      lines.push(`• Google Workspace: ✅ CONNECTED${extra} — Gmail, Calendar, Drive active`);
    } else {
      lines.push(notConnected('google', 'Google Workspace'));
    }
    // AGT-3 Microsoft 365 (public 4196ccb / #107, port wave B): listed only where
    // the instance offers it (MS_GRAPH_CLIENT_ID). Production stays byte-identical
    // until the owner registers the Entra ID app — an unconfigured instance must
    // not send anyone to a Connect button that cannot work.
    try {
      const msConfigured = !!String(process.env.MS_GRAPH_CLIENT_ID ?? '').trim();
      const msRow = msConfigured
        ? await (prisma as any).microsoftOAuthToken.findUnique({ where: { userId }, select: { email: true, disabledFeatures: true, scopes: true } }).catch(() => null)
        : null;
      if (msRow) {
        const { microsoftFeatureView } = await import('../microsoft/microsoft-scopes');
        const on = microsoftFeatureView(msRow.scopes ?? [], msRow.disabledFeatures ?? []).filter((f) => f.enabled).map((f) => f.label);
        lines.push(`• Microsoft 365: ✅ CONNECTED${msRow.email ? ` — ${msRow.email}` : ''} — ${on.length ? on.join(', ') : 'no feature switched on (the user turns them on in Account → Integrations → Microsoft 365)'}`);
      } else if (msConfigured) {
        lines.push('• Microsoft 365: ❌ Not connected — connect in Account → Integrations (Outlook mail and calendar, Teams, OneDrive, SharePoint)');
      }
    } catch { /* the Microsoft line is optional — never fail the block */ }
    if (githubRow) {
      const ghUser = githubRow.username ? ` — @${githubRow.username}` : '';
      // The classic-OAuth flow requests scope=repo; a token WITHOUT 'repo' (e.g. when the
      // configured GitHub client is a GitHub App authorized with only user-level permissions)
      // can authenticate but cannot read any repository. Surface that precisely instead of
      // failing silently so the model gives correct guidance.
      const hasRepoScope = Array.isArray(githubRow.scopes) && githubRow.scopes.includes('repo');
      lines.push(hasRepoScope
        ? `• GitHub: ✅ CONNECTED${ghUser} — repos, issues, pull requests, code search, file reads`
        : `• GitHub: ⚠️ CONNECTED${ghUser} but WITHOUT repository access — it was authorized with only user-level scopes, so repo / issue / pull-request / code-search / file reads will return nothing. To fix: reconnect GitHub in Account → Integrations and grant the "repo" scope. For PRIVATE ORGANIZATION repos, an org owner must also approve/authorize the app for that organization (GitHub → org Settings → Third-party access / installed apps).`);
    } else {
      lines.push(notConnected('github', 'GitHub'));
    }
    lines.push(xRow
      ? `• X (Twitter): ✅ CONNECTED${xRow.screenName ? ` — @${xRow.screenName}` : ''} — profiles, tweets, search, trends`
      : notConnected('x', 'X (Twitter)'));
    lines.push(xeroRow
      ? `• Xero Accounting: ✅ CONNECTED${xeroRow.orgName ? ` — ${xeroRow.orgName}` : ''}`
      : notConnected('xero', 'Xero Accounting'));
    lines.push(plaidRow
      ? `• Plaid Banking: ✅ CONNECTED${plaidRow.institutionName ? ` — ${plaidRow.institutionName}` : ''}`
      : notConnected('plaid', 'Plaid Banking'));
    lines.push(slackRow
      ? `• Slack: ✅ CONNECTED${slackRow.teamName ? ` — ${slackRow.teamName}` : ''} — channels, messages, search, users`
      : notConnected('slack', 'Slack'));
    lines.push(asanaRow
      ? `• Asana: ✅ CONNECTED${asanaRow.asanaName ? ` — ${asanaRow.asanaName}` : ''} — workspaces, projects, tasks`
      : notConnected('asana', 'Asana'));
    lines.push(telegramRow
      ? `• Telegram: ✅ CONNECTED${telegramRow.username ? ` — @${telegramRow.username}` : ''} — user can chat with Digby from Telegram`
      : notConnected('telegram', 'Telegram'));
    // Ticket c02b85bf: the coding-tab credential store, as NAMES only. A chat
    // agent reading only the lines above concluded "no Cloudflare access — I
    // need the key" while every coding-session shell carried the stored token.
    // A FAILED read omits the line entirely — rendering "None stored" on a
    // failed read would assert the key is absent when it may exist.
    if (shellCreds === null) {
      // read failed — omit the line (never claim absence)
    } else if (shellCreds.length > 0) {
      lines.push(`• API keys / credentials (Account → Coding): ✅ ${shellCreds.length} stored — ${shellCreds.join(', ')} — ALREADY SET as env vars in every coding-session shell (use start_coding_session to run commands with them; NEVER ask the user to paste a key that is listed here — values are write-only and cannot be read back)`);
    } else {
      lines.push(`• API keys / credentials (Account → Coding): ❌ None stored — the user can add provider keys (Cloudflare, AWS, Namecheap, Brev, custom) in Account → Coding; on a turn where they PASTE a key, store_secret saves it without it ever being echoed`);
    }
    lines.push(`[/YOUR INTEGRATION STATUS]`);
    const block = lines.join('\n');
    try { await redisClient.setEx(INTEGRATION_STATUS_CACHE_KEY(userId), INTEGRATION_STATUS_CACHE_TTL, block); } catch { /* non-critical */ }
    return block;
  } catch (err: any) {
    logger.warn(`buildIntegrationStatusBlock failed: ${err.message}`);
    return '';
  }
}

// buildDateTimeBlock + dualTimestampRule moved to ./datetime-block.ts (2026-09-08)
// so dependency-free background services (suggested-questions.service) can
// inject the SAME [CURRENT DATE & TIME] block every chat gets without pulling
// this module's prisma/redis/rag/memory graph (import cycle via
// user-facts.service → suggested-questions.service). Re-exported here so every
// existing importer keeps working unchanged.
export { buildDateTimeBlock, dualTimestampRule };

// ═══════════════════════════════════════════════════════════════════════════════
// Project learnings & decisions — the coding side's durable memory, read into chat
// (owner 2026-09-14). The unified store (digby_memory) holds project-scope rows
// tagged source 'learning' (learnings-index.service, .digby/notes/learnings.md
// entries) and 'decision' (extracted project decisions). Until now only coding
// runs' search_memory could see them; the chat [KNOWLEDGE BASE] block read
// project_chunks alone. This appends them as a '[PROJECT LEARNINGS & DECISIONS]'
// sub-block INSIDE the project knowledge block, only when non-empty.
//
// PER-USER GATES (binding): the read goes through the unified store's GATED
// entry point memSearchProjectsBlended — every scope id is run through
// memory-access.authorizedProjectScopeIds (owner, or member of the project or
// an ancestor folder) BEFORE the query; unknown/foreign ids are dropped, never
// widened. Cross-project blending spans ONLY the caller's OWNED projects
// (memory-access.ownedProjectIds, member-shared never) and only when
// crossProjectMemory is on (the same blendUserId the RAG arm uses). The gate is
// NOT re-implemented here. Best-effort: any failure or the soft deadline
// degrades recall, never the request.
// ═══════════════════════════════════════════════════════════════════════════════

export const PROJECT_LEARNINGS_SOURCES: readonly string[] = ['learning', 'decision'];
export const PROJECT_LEARNINGS_HEADER = 'PROJECT LEARNINGS & DECISIONS';
const PROJECT_LEARNINGS_K = 4;
const PROJECT_LEARNINGS_EXCERPT_CHARS = 300;
const PROJECT_LEARNINGS_BLEND_MAX_PROJECTS = 40;
/**
 * User-turn soft deadline for the learnings lookup (backlog audit PE-12,
 * 2026-09-28). The old 6 s deadline dropped the block on ~1 turn in 7
 * (memory_search_timing purpose=project_learnings, 7 d: 390 of 2,626 searches
 * ≥ 5.75 s, p95 9.79 s — DashScope embed + rerank queueing spikes, not the
 * query) and logged a warn each time (285 / 7 d). Raised to 10 s and made
 * env-tunable (PROJECT_LEARNINGS_TIMEOUT_MS); the lookup now also STARTS
 * before the enriched-context load (see loadChatContextNode), so most of the
 * budget overlaps work the turn does anyway rather than adding user wait.
 * Machine wakes keep MACHINE_WAKE_CONTEXT_TIMEOUT_MS.
 */
export const PROJECT_LEARNINGS_DEFAULT_TIMEOUT_MS = 10_000;
export function projectLearningsTimeoutMs(): number {
  const n = Number(process.env.PROJECT_LEARNINGS_TIMEOUT_MS);
  return Number.isFinite(n) && n >= 1000 ? Math.floor(n) : PROJECT_LEARNINGS_DEFAULT_TIMEOUT_MS;
}

/** One loop_metrics memory_search_timing row with phase 'deadline' per soft-
 *  deadline hit — the p95-vs-budget signal that decides whether
 *  PROJECT_LEARNINGS_TIMEOUT_MS should move. Fire-and-forget, never throws. */
function recordLearningsDeadline(meta: Record<string, unknown>, timeoutMs: number): void {
  void import('../platform/loop-metrics.service')
    .then(({ recordLoopMetric, LOOP_METRIC_KINDS }) => recordLoopMetric({
      kind: LOOP_METRIC_KINDS.MEMORY_SEARCH_TIMING,
      value: timeoutMs,
      meta: { purpose: 'project_learnings', phase: 'deadline', deadlineMs: timeoutMs, ...meta },
    }))
    .catch(() => undefined);
}

/** A learnings hit as rendered by the sub-block — the blended fields are optional
 *  so a plain MemHit (no provenance) renders too. */
export type ProjectLearningsHit = MemHit & Partial<Pick<MemBlendedHit, 'projectId' | 'projectName' | 'crossProject'>>;

/**
 * Query the unified store's PROJECT scope for ['learning','decision'] rows over
 * the user message, gated per user. Returns [] on unauthorized /
 * any failure / soft-deadline — callers never see an error.
 *
 * Primary scope = projectId + its RAG folder chain; the owned-project blend is
 * requested only when blendUserId is the CALLER (crossProjectMemory on). The
 * gate + blend + cross-project labelling live in memSearchProjectsBlended.
 */
export async function retrieveProjectLearnings(args: {
  userId: string;
  projectId: string;
  ragScopeIds: string[];
  /** The RAG blend key: userId when crossProjectMemory is on, else undefined. */
  blendUserId?: string;
  message: string;
  k?: number;
  timeoutMs?: number;
  /** Telemetry only: stamps the deadline row so user turns and wakes separate. */
  machine?: boolean;
  /** A plain chat in the hidden user space (userSpaceChatIsolated, 2026-10-20): the space itself is never searched —
   *  only the blend of the caller's REAL owned projects (nothing when the blend is off). */
  isolated?: boolean;
}): Promise<MemBlendedHit[]> {
  const { userId, projectId, message } = args;
  if (!userId || !projectId || !message?.trim()) return [];
  const timeoutMs = args.timeoutMs ?? projectLearningsTimeoutMs();
  let timer: NodeJS.Timeout | undefined;
  try {
    const inScope = args.isolated ? [] : [...new Set([projectId, ...(args.ragScopeIds || [])].filter((x) => typeof x === 'string' && x.length > 0))];
    // Owned-only blend, and only for the CALLER (a blend key naming anyone
    // else is refused — never another user's projects).
    const blendOwned = !!args.blendUserId && args.blendUserId === userId;
    if (args.isolated && !blendOwned) return [];
    const lookup = memSearchProjectsBlended(userId, inScope, message, args.k ?? PROJECT_LEARNINGS_K, {
      sources: [...PROJECT_LEARNINGS_SOURCES],
      blendOwned,
      ownedCap: PROJECT_LEARNINGS_BLEND_MAX_PROJECTS,
      // The hidden user space mixes the user's unrelated ungrouped chats — never blended into another chat (2026-10-20).
      ...(userSpaceIsolationDisabled() ? {} : { excludeUserSpace: true }),
      // Time-boxed search (unified-memory.service.ts, 2026-09-23): the search
      // itself respects the budget — embed fails fast, rerank is skipped when
      // little remains — so the race below is a backstop, not the usual exit.
      deadlineMs: Math.max(1000, timeoutMs - 250),
      purpose: 'project_learnings',
    });
    const deadline = new Promise<MemBlendedHit[]>((resolve) => {
      timer = setTimeout(() => {
        // Expected degradation, not a fault: info + a timing row (PE-12). The
        // p95 in memory_search_timing (purpose project_learnings) against
        // deadlineMs is the signal to tune PROJECT_LEARNINGS_TIMEOUT_MS.
        logger.info(`Pipeline project learnings: soft deadline ${timeoutMs}ms hit for project ${projectId} — skipping (non-fatal)`);
        recordLearningsDeadline({ projectId, machine: !!args.machine }, timeoutMs);
        resolve([]);
      }, timeoutMs);
    });
    return await Promise.race([lookup, deadline]);
  } catch (err: any) {
    logger.warn(`Pipeline project learnings failed (non-fatal): ${err?.message ?? err}`);
    return [];
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Render the '[PROJECT LEARNINGS & DECISIONS]' sub-block — '' when there are
 * no hits (so the knowledge block stays byte-identical). Each line:
 *   - (<source> · <ref>) <excerpt ≤300 chars>
 * Blended hits from another of the caller's OWNED projects carry a
 * 'from project "<name>"' marker (or 'other project' when the name is unknown)
 * so the model attributes them, mirroring the RAG arm. Provenance comes from
 * the blended hit's `crossProject`/`projectName`; a plain hit falls back to
 * "scopeId outside `inScopeIds`".
 */
export function buildProjectLearningsSubBlock(hits: ProjectLearningsHit[], inScopeIds: string[] = []): string {
  if (!hits?.length) return '';
  const inScope = new Set(inScopeIds);
  const lines: string[] = [];
  // Every hit foreign (an ungrouped chat's isolated lookup searches only the user's OTHER projects): say so in the header.
  const allForeign = hits.every((h) => (typeof h.crossProject === 'boolean' ? h.crossProject : (inScope.size > 0 && !!h.scopeId && !inScope.has(h.scopeId))));
  lines.push(`[${PROJECT_LEARNINGS_HEADER} — ${hits.length} durable note${hits.length > 1 ? 's' : ''} from ${allForeign ? "your other projects'" : "this project's"} coding memory]`);
  lines.push(
    `(Background only — use ONLY when directly relevant to the current message; conventions and past decisions that may be stale. ` +
    `Entries marked 'from project "…"' / 'other project' come from your OTHER projects — attribute them there; do NOT assume the current project covers those topics.)`
  );
  for (const h of hits) {
    const isForeign = typeof h.crossProject === 'boolean'
      ? h.crossProject
      : (inScope.size > 0 && !!h.scopeId && !inScope.has(h.scopeId));
    const foreign = isForeign ? (h.projectName ? ` · from project "${h.projectName}"` : ' · other project') : '';
    // memSearchProjectsBlended prefixes a '[Name]' label onto cross-project
    // titles for plain renderers — we carry the provenance in the marker, so
    // strip it here rather than print it twice.
    const title = (h.title || '').replace(isForeign ? /^\[[^\]]*\]\s*/ : /^$/, '').trim();
    // Learning rows carry a content-hash ref — show the human-meaningful origin
    // instead (same mapping as coding-retrieval.service).
    const ref = h.source === 'learning' ? 'learnings.md' : (h.ref || title || 'untitled').trim();
    const content = h.content || '';
    const body = (title && !content.trim().startsWith(title) ? `${title} — ${content}` : content)
      .replace(/\s+/g, ' ')
      .trim();
    const excerpt = body.length > PROJECT_LEARNINGS_EXCERPT_CHARS
      ? body.slice(0, PROJECT_LEARNINGS_EXCERPT_CHARS - 1).trimEnd() + '…'
      : body;
    lines.push(`- (${h.source} · ${ref}${foreign}) ${excerpt}`);
  }
  return lines.join('\n');
}

/**
 * Fleet-learnings retrieval for a PROJECTLESS supervisor chat (ticket
 * a6ba3fda, 2026-10-17). The project branch above is gated on projectId —
 * the Fleet Supervisor's own chat has projectId null, so its turns NEVER read
 * the durable L3 memory (digby_memory learning+decision rows) the rest of the
 * fleet sees. This runs the SAME gated blended search with NO primary project:
 * the scope is the CALLER's OWNED projects (ownedProjectIds, fail-closed) plus
 * the supervisor chat's OWN session/chat scope (authorizedMemScopes gate), over
 * learning+decision sources with the same soft deadline as project learnings.
 * Returns [] on any failure / soft deadline — never blocks a wake.
 */
export async function retrieveSupervisorLearnings(args: {
  userId: string;
  chatId: string;
  message: string;
  k?: number;
  timeoutMs?: number;
  /** Telemetry only: stamps the deadline row so user turns and wakes separate. */
  machine?: boolean;
  /** Telemetry only: distinguishes the supervisor (fleet_learnings) and plain-chat
   *  (plain_chat_learnings, normal-chat parity 2026-11-15) surfaces in timing rows. */
  purpose?: string;
  /** Exclude hidden User Space project from the owned-project blend. */
  excludeUserSpace?: boolean;
}): Promise<MemBlendedHit[]> {
  const { userId, chatId, message } = args;
  if (!userId || !chatId || !message?.trim()) return [];
  const timeoutMs = args.timeoutMs ?? projectLearningsTimeoutMs();
  let timer: NodeJS.Timeout | undefined;
  try {
    const lookup = memSearchProjectsBlended(userId, [], message, args.k ?? PROJECT_LEARNINGS_K, {
      sources: [...PROJECT_LEARNINGS_SOURCES],
      // No primary project: the blend IS the scope — the caller's OWNED projects.
      blendOwned: true,
      ownedCap: PROJECT_LEARNINGS_BLEND_MAX_PROJECTS,
      // The chat's own durable scope rides along (session + chat
      // rows for this chat id, gated by authorizedMemScopes inside).
      extraScopes: [{ type: 'session', id: chatId }, { type: 'chat', id: chatId }],
      deadlineMs: Math.max(1000, timeoutMs - 250),
      purpose: args.purpose ?? 'fleet_learnings',
      ...(args.excludeUserSpace ? { excludeUserSpace: true } : {}),
    });
    const deadline = new Promise<MemBlendedHit[]>((resolve) => {
      timer = setTimeout(() => {
        logger.info(`Pipeline fleet learnings: soft deadline ${timeoutMs}ms hit for chat ${chatId.slice(0, 8)} — skipping (non-fatal)`);
        recordLearningsDeadline({ fleet: true, purpose: args.purpose ?? 'fleet_learnings', chatId, machine: !!args.machine }, timeoutMs);
        resolve([]);
      }, timeoutMs);
    });
    return await Promise.race([lookup, deadline]);
  } catch (err: any) {
    logger.warn(`Pipeline fleet learnings failed (non-fatal): ${err?.message ?? err}`);
    return [];
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Render the '[FLEET LEARNINGS & DECISIONS]' block for a projectless
 * supervisor chat — the same line shape as buildProjectLearningsSubBlock, but
 * scoped to "your projects" (every hit is cross-project by construction: there
 * is no current project) and the supervisor's own chat scope.
 *
 * `opts.plainChat` (normal-chat parity, 2026-11-15) renders the same hits for
 * a projectless PLAIN chat under the '[PROJECT LEARNINGS & DECISIONS]' header
 * — the same vocabulary the in-project block uses — with the attribution note
 * addressed to the user ("your OTHER projects"), not to a supervisor.
 */
export function buildFleetLearningsBlock(hits: ProjectLearningsHit[], opts?: { plainChat?: boolean }): string {
  if (!hits?.length) return '';
  const lines: string[] = [];
  const noun = hits.length > 1 ? 's' : '';
  const whose = opts?.plainChat ? 'your other projects' : 'your projects';
  lines.push(opts?.plainChat
    ? `[${PROJECT_LEARNINGS_HEADER} — ${hits.length} durable note${noun} from ${whose}' coding memory]`
    : `[FLEET LEARNINGS & DECISIONS — ${hits.length} durable note${noun} from ${whose}' coding memory]`);
  lines.push(
    `(Background only — use ONLY when directly relevant to the current message; conventions and past decisions that may be stale. ` +
    `This chat has no project, so these come from ${opts?.plainChat ? 'your OTHER projects and this chat\'s own memory' : 'the OWNER\'s other projects and this supervisor chat\'s own memory'} — attribute entries marked 'from project "…"' to that project; do NOT assume the current work covers those topics.)`
  );
  for (const h of hits) {
    // A project hit is foreign unless a future caller passes a primary set; a
    // chat/session-scope hit is never 'from project'.
    const isForeign = h.scopeType === 'project';
    const foreign = isForeign ? (h.projectName ? ` · from project "${h.projectName}"` : ' · other project') : '';
    const title = (h.title || '').replace(isForeign ? /^\[[^\]]*\]\s*/ : /^$/, '').trim();
    const ref = h.source === 'learning' ? 'learnings.md' : (h.ref || title || 'untitled').trim();
    const content = h.content || '';
    const body = (title && !content.trim().startsWith(title) ? `${title} — ${content}` : content)
      .replace(/\s+/g, ' ')
      .trim();
    const excerpt = body.length > PROJECT_LEARNINGS_EXCERPT_CHARS
      ? body.slice(0, PROJECT_LEARNINGS_EXCERPT_CHARS - 1).trimEnd() + '…'
      : body;
    lines.push(`- (${h.source} · ${ref}${foreign}) ${excerpt}`);
  }
  return lines.join('\n');
}

// ═══════════════════════════════════════════════════════════════════════════════
// LOAD CONTEXT (verbatim move; PipelineState arg → explicit LoadChatContextArgs)
// ═══════════════════════════════════════════════════════════════════════════════

// ═══════════════════════════════════════════════════════════════════════════════
// NODE 1: LOAD CONTEXT
// Loads enriched context (LangGraph memory + RAG + datetime) and builds
// the system context block that all models receive.
// ═══════════════════════════════════════════════════════════════════════════════

/** Everything loadChatContextNode needs — the legacy PipelineState context fields. */
export interface LoadChatContextArgs {
  userId: string | null;
  chatId: string | null;
  /** Anonymous session id (cm_session cookie) — used when userId is null. */
  sessionId?: string | null;
  /**
   * fcaafbe9 (2026-12-06): the HUMAN ask a continuation round continues. A
   * continuation's `message` is the HARNESS machine prompt — keying the SEC-8
   * reply-language line on that text made a French round-1 answer flip the
   * line ON for round 2 (its "Where you stopped" quote failed
   * looksClearlyEnglish, so an English-writing fr-CA user was explicitly told
   * to reply in French). Present only on continuation rounds; human turns are
   * byte-identical.
   */
  replyLanguageMessage?: string;
  message: string;
  mode: string;
  modelSet: string;
  /** Pre-fetched integration data (see integration-context.ts) injected into the system prompt. */
  additionalContext?: string;
  /**
   * Machine-wake run (schedule/hook firing): the history loaders return the
   * DEEPER window (up to 24 messages, char-bounded — context.service
   * MACHINE_WAKE_MAX_PAIRS) instead of the interactive ~10-20. Audit p10:
   * without this the final slice(-24) in chat-agent.service was a no-op.
   */
  machineWake?: boolean;
  /**
   * Orphan-recovery re-fire (ticket 68bc5aec): exclude ONE already-persisted
   * message row from the history load (the recovered turn's own user row).
   * Threaded to BOTH history loaders (getEnrichedContext + the direct
   * contextService.loadChatContext fallbacks) so every path honors it.
   */
  excludeMessageId?: string;
  /**
   * The text the RETRIEVAL legs (user-memory relevance, project learnings,
   * RAG chunks) embed and rerank — when it differs from `message`. Machine
   * wakes pass the PRE-preamble event/prompt text: the composed wake message
   * is 13–22k chars of freshness preamble + supervisor state + board digest,
   * and embedding + reranking THAT took 27 s on a live wake (audit
   * 2026-09-19 00:10Z) — the learnings lookup's 6 s soft deadline tripped on
   * ~50% of machine turns (≈15/h for 24 h) and the block was silently dropped.
   * `message` still drives history loading and the model prompt.
   */
  retrievalMessage?: string;
  /**
   * Supervisor-class chat (the Fleet Supervisor's chat, or a project
   * supervisor's own chat — chat-agent.service reads the row's
   * isSupervisor/isProjectSupervisor flags early, 2026-08-22). A PROJECTLESS
   * supervisor chat (projectId null — the Fleet Supervisor's shape) also reads
   * the durable L3 memory: blended digby_memory search over the CALLER's
   * OWNED projects + this chat's own scope (ticket a6ba3fda, 2026-10-17).
   */
  isSupervisorChat?: boolean;
  /**
   * CHAT-11 (public 49c6a94): the assistant this chat was started with, already
   * access-checked and loaded ONCE by chat-agent.service (assistants/
   * assistant-runtime.ts loadAssistantForRun). Its instructions ride the
   * standing instructions (after the project chain, before the user's own chat
   * instructions) and, when it has knowledge, document retrieval is scoped to
   * that knowledge. null/absent = a normal chat, byte-identical to before.
   */
  assistant?: (AssistantPromptFacts & { ownerId: string }) | null;
  /**
   * CHAT-14: the run's shared-conversation facts (shared-chats/shared-turn.ts),
   * resolved once by chat-agent.service. Present on every turn of a chat with
   * members: the history's user messages are prefixed with their authors and
   * the [SHARED CONVERSATION] block rides the system context. On a turn a
   * PARTICIPANT started it also scopes memory: the owner's memory, knowledge
   * base, project learnings / state / folder instructions, fleet notice,
   * integration status and any pre-fetched integration data are left out.
   * null/absent = byte-identical.
   */
  sharedTurn?: SharedTurn | null;
  /** Wave 3 (P2-5): true on "Dig deeper" escalations — skip truncation/follow-up message rewriting. */
  isEscalation?: boolean;
  /** Wave 3 (P2-5): inclusive upper timestamp bound so escalation history never includes later turns. */
  historyBeforeDate?: Date;
  /** Pre-fetched chat record from caller (eliminates duplicate `crossModelChat.findUnique` per turn). */
  preloadedChatRec?: {
    userId?: string | null;
    projectId?: string | null;
    systemPrompt?: string | null;
    followUpsEnabled?: boolean | null;
    ghostMode?: boolean | null;
    project?: {
      id: string;
      name: string;
      systemPrompt: string | null;
      isUserSpace?: boolean | null;
      isPublic?: boolean | null;
    } | null;
    user?: { userPreferences?: { followUpSuggestionsEnabled?: boolean | null } | null } | null;
  } | null;
  /** Ghost chat privacy flag (bypasses L2 Redis embedding cache and cloud learnings recall). */
  ghostMode?: boolean;
  /** Optional `[TURN INTENT]` steering block — appended strictly to `turnVolatileContext` (NEVER `cacheStableContext`). */
  intentSteeringBlock?: string;
  sendEvent?: SendEventFn;
}

/**
 * True when a project supervisor chat's own layered systemPrompt ALREADY
 * embeds the project layer (`<!-- layers:v2 -->` + `<!-- layer:project -->` or
 * `## This project`), so prepending the folder chain prompt a second time in
 * `loadChatContextNode` would duplicate the project's instructions
 * (docs/FRAMEWORK_LESSONS.md follow-up).
 *
 * Gated on BOTH `isSupervisorChat` AND the v2 layered-project markers so plain
 * project chats, non-layered custom prompts, and projectless fleet prompts keep
 * their existing folder-chain inheritance unchanged.
 */
export const SUPERVISOR_OWNER_TURN_FRESHNESS_BLOCK =
  '[OWNER TURN — LIVE RELEASE FRESHNESS]\n' +
  'When the owner asks about open issues, fix status, or release/deploy queues:\n' +
  '- Call `get_fleet_telemetry` (`view: "deploy"`) in your FIRST parallel tool batch alongside `list_feedback` / `goal_list` (before any foreground split).\n' +
  '- Remember tickets remain `in_progress` or `awaiting_verification` until post-deploy verification finishes, even after their PRs have already merged into a batch train and are deploying.\n' +
  '- Never describe queued/in-flight fixes as "N fixes waiting to go live" without clarifying whether they are already merged or rolling up into a single batch train wave (never make batched releases sound like N individual serial deploys).';

export function supervisorPromptEmbedsProjectChain(
  isSupervisorChat: boolean | undefined,
  chatSystemPrompt: string | null | undefined,
): boolean {
  if (!isSupervisorChat || !chatSystemPrompt) return false;
  if (!isLayeredPrompt(chatSystemPrompt)) return false;
  return chatSystemPrompt.includes(layerMarker('project')) || chatSystemPrompt.includes(BRIEF_HEADING);
}

/** The project retrieval scope both the RAG arm and the learnings lookup share. */
interface ProjectRetrievalScope {
  ragScopeIds: string[];
  crossProjectMemory: boolean;
  /** The RAG blend key: userId when crossProjectMemory is on AND the caller owns the project. */
  blendUserId: string | undefined;
}

/**
 * Resolve the folder chain + blend key for a project chat — ONE read shared by
 * the early learnings start (1a') and the RAG section (1c). Rejects like its
 * parts did (the RAG section's catch handles it); the early start swallows.
 */
async function resolveProjectRetrievalScope(projectId: string, userId: string | null): Promise<ProjectRetrievalScope> {
  const ownsPromise: Promise<{ ok: true; value: boolean } | { ok: false; err: unknown }> = userId
    ? Promise.resolve()
        .then(() => ownsAllProjects(userId, [projectId]))
        .then(
          (value) => ({ ok: true as const, value: Boolean(value) }),
          (err) => ({ ok: false as const, err }),
        )
    : Promise.resolve({ ok: true as const, value: false });
  const [ragScopeIds, settings, ownsRes] = await Promise.all([
    getRagScopeFolderIds(projectId),
    (async () => {
      const { crossProjectMemory } = await getProjectSettings(projectId);
      return { crossProjectMemory };
    })(),
    ownsPromise,
  ]);
  const { crossProjectMemory } = settings;
  if (crossProjectMemory && userId && !ownsRes.ok) throw ownsRes.err;
  const blendUserId = crossProjectMemory && userId && ownsRes.ok && ownsRes.value ? userId : undefined;
  return { ragScopeIds, crossProjectMemory: !!crossProjectMemory, blendUserId };
}

/**
 * True when `projectId` (or any ancestor folder) is public (`isPublic: true`)
 * or has shared `project_members` rows. Fails closed (`true`) on DB lookup
 * errors so personal memory is never blended into an unreadable/shared folder.
 */
async function isSharedOrPublicProjectLocal(
  projectId: string,
  preloaded?: { isPublic?: boolean | null },
): Promise<boolean> {
  if (!projectId) return false;
  if (preloaded?.isPublic === true) return true;
  const projDelegate = (prisma as any)?.crossModelProject;
  const memberDelegate = (prisma as any)?.projectMember;
  if (typeof projDelegate?.findMany !== 'function' && typeof memberDelegate?.count !== 'function') {
    return false;
  }
  try {
    const allIds = new Set<string>([projectId]);
    if (typeof projDelegate?.findMany === 'function') {
      let frontier = [projectId];
      for (let depth = 0; frontier.length && depth < 12; depth++) {
        const rows = (await projDelegate.findMany({
          where: { id: { in: frontier } },
          select: { id: true, parentId: true, isPublic: true },
        })) as Array<{ id: string; parentId?: string | null; isPublic?: boolean | null }>;
        const next: string[] = [];
        for (const r of rows || []) {
          if (r?.isPublic === true) return true;
          if (r?.parentId && !allIds.has(r.parentId)) {
            allIds.add(r.parentId);
            next.push(r.parentId);
          }
        }
        frontier = next;
      }
    }
    if (typeof memberDelegate?.count === 'function') {
      const count = await memberDelegate.count({ where: { projectId: { in: [...allIds] } } });
      if (Number(count) > 0) return true;
    }
    return false;
  } catch (err: any) {
    logger.warn(`chat-context: shared-folder lookup failed — failing closed: ${err?.message ?? err}`);
    return true;
  }
}

async function loadChatContextNode(args: LoadChatContextArgs) {
  const { userId, chatId, message } = args;
  const retrievalMessage = (args.retrievalMessage || '').trim() || message;
  const sessionId = args.sessionId ?? undefined;
  const sendEvent: SendEventFn = args.sendEvent ?? (() => {});
  sendEvent('progress', { message: 'Preparing context...', stage: 'context' });
  // CHAT-14: a participant's turn in a shared chat reads none of the owner's
  // private memory, knowledge base, notes, or connector status.
  const sharedRestricted = isParticipantTurn(args.sharedTurn);
  // SUP-2 (P0-1 security boundary): a named agent with `readsUserMemory === false`
  // (including external telephony, Slack/Teams channel agents, and meeting bots running
  // under `userId = ownerId`) must NEVER read the owner's private KBs, learnings,
  // Knowledge Graph, Memory TOC, coding prefs, fleet notice, or bank/integration status.
  // Its own `args.assistant.knowledgeDocumentIds` + `agent.memory` remain accessible.
  const agentMemoryIsolated = !!(args.assistant?.agent && !args.assistant.agent.readsUserMemory);
  const ownerMemoryRestricted = sharedRestricted || agentMemoryIsolated;
  // SEC-8 + independent metadata reads: kick off concurrently with Step 1a so
  // locale, chat uploads, and attached notes never sit serially behind recall.
  const uiLocalePromise = loadUserUiLocale(args.sharedTurn?.authorId || userId);
  const chatUploadsPromise = (chatId && userId)
    ? (async () => {
        try {
          const rows = await prisma.chatFile.findMany({
            where: { chatId },
            orderBy: { createdAt: 'desc' },
            take: 12,
            select: { id: true, filename: true, mimeType: true, sizeBytes: true },
          });
          return Array.isArray(rows) ? rows : [];
        } catch (err: any) {
          logger.warn('Pipeline chat-uploads block failed:', err.message);
          return [] as Array<{ id: string; filename: string; mimeType: string; sizeBytes: number }>;
        }
      })()
    : Promise.resolve([] as Array<{ id: string; filename: string; mimeType: string; sizeBytes: number }>);
  const attachedNotesPromise = (chatId && userId && !ownerMemoryRestricted)
    ? Promise.resolve().then(() => attachedNotesBlockFor(chatId, userId)).then((v) => v || '').catch(() => '')
    : Promise.resolve('');
  const findingBundlePromise: Promise<{ contextBlock: string; retrievalTerms: string | null }> = (chatId && userId && !ownerMemoryRestricted)
    ? import('../task-board/finding-chat.service')
        .then(async (m) => {
          if (typeof m?.loadFindingChatBundle === 'function') {
            return m.loadFindingChatBundle(userId, chatId);
          }
          const contextBlock = typeof m?.loadFindingChatContextBlock === 'function'
            ? (await m.loadFindingChatContextBlock(userId, chatId)) || ''
            : '';
          return { contextBlock, retrievalTerms: null };
        })
        .catch(() => ({ contextBlock: '', retrievalTerms: null }))
    : Promise.resolve({ contextBlock: '', retrievalTerms: '' });
  const findingCtxPromise = findingBundlePromise.then((b) => b.contextBlock || '');
  // Wave 10C: hoist t=0 independent supervisor reads above Step 1a so they
  // overlap chat-row, folder-chain, and project-scope lookups.
  const supervisorJournalPromise = (args.isSupervisorChat && !args.machineWake && chatId && process.env.SUPERVISOR_RUN_JOURNAL_DISABLED !== '1')
    ? import('../coding/run-journal.service')
        .then((m: any) => (typeof m?.buildSupervisorJournalBlock === 'function' ? m.buildSupervisorJournalBlock(chatId).catch(() => '') : ''))
        .catch(() => '')
    : Promise.resolve('');
  const supervisorRecallPromise = (args.isSupervisorChat && !args.machineWake && chatId && process.env.SUPERVISOR_STATE_RECALL_DISABLED !== '1')
    ? import('../platform/supervisor-state-memory')
        .then((m: any) => (typeof m?.buildSupervisorStateRecallBlock === 'function' ? m.buildSupervisorStateRecallBlock(chatId, retrievalMessage, 5).catch(() => '') : ''))
        .catch(() => '')
    : Promise.resolve('');

  // 1a. Determine project context early (needed for RAG)
  let projectId: string | null = null;
  let projectName: string | null = null;
  let projectSystemPrompt: string | null = null;
  let chatSystemPrompt: string | null = null;
  let chatGhostMode = args.ghostMode === true;
  let chatFollowUpsEnabled: boolean | null = null;
  let userFollowUpsDefaultEnabled: boolean | null = null;
  let chatRowRead = false;
  // A plain chat in the hidden user space keeps its own memory: no shared
  // project state, no project learnings / decisions (userSpaceChatIsolated).
  let projectMemoryIsolated = false;
  // P0-7: A chat inside a multi-member shared project (or created by another user)
  // keeps shared project KB/state/learnings, but isolates the sender's PERSONAL
  // memory, personal integrations, and personal cross-project blends so private data
  // never leaks into a shared project transcript.
  let multiMemberProjectIsolated = false;
  // Wave 10C: launch resolveProjectRetrievalScope concurrently inside Step 1a alongside
  // shared-project / folder-prompt / workspace-ancestor reads instead of awaiting it serially after Step 1a.
  type RawScopeOutcome = { ok: true; scope: ProjectRetrievalScope } | { ok: false; err: unknown };
  let rawProjectScopePromise: Promise<RawScopeOutcome> | null = null;
  if (userId && chatId) {
    try {
      const chatRec = args.preloadedChatRec !== undefined
        ? args.preloadedChatRec
        : await prisma.crossModelChat.findUnique({
            where: { id: chatId },
            select: {
              userId: true,
              projectId: true,
              ghostMode: true,
              systemPrompt: true, // per-chat custom instructions (project supervisors)
              followUpsEnabled: true, // per-chat chip toggle (null = account default)
              project: { select: { id: true, name: true, systemPrompt: true, isUserSpace: true, repoUrl: true, isPublic: true } },
              user: { select: { userPreferences: { select: { followUpSuggestionsEnabled: true } } } },
            },
          });
      if ((chatRec as any)?.ghostMode === true) chatGhostMode = true;
      projectId = chatRec?.projectId || null;
      projectMemoryIsolated = !!projectId && userSpaceChatIsolated({ isUserSpace: chatRec?.project?.isUserSpace, isSupervisorChat: args.isSupervisorChat });
      const needsSharedCheck = Boolean(
        projectId
        && !projectMemoryIsolated
        && !(chatRec?.userId && chatRec.userId !== userId)
        && chatRec?.project?.isPublic !== true
        && (typeof (prisma as any)?.projectMember?.count === 'function' || typeof (prisma as any)?.crossModelProject?.findMany === 'function'),
      );
      if (projectId && !projectMemoryIsolated && ((chatRec?.userId && chatRec.userId !== userId) || chatRec?.project?.isPublic === true)) {
        multiMemberProjectIsolated = true;
      }
      projectName = chatRec?.project?.name || null;
      let projectRepoUrl: string | null = (chatRec?.project as any)?.repoUrl || null;
      if (projectId && !ownerMemoryRestricted) {
        const pid = projectId;
        rawProjectScopePromise = Promise.resolve()
          .then(() => resolveProjectRetrievalScope(pid, userId))
          .then(
            (scope): RawScopeOutcome => ({ ok: true, scope }),
            (err): RawScopeOutcome => ({ ok: false, err }),
          );
      }
      // Unified Session: a chat in a subfolder of a repo-backed folder inherits
      // its nearest workspace ancestor's repoUrl so [LINKED REPOSITORIES] is
      // always available across nested folders. Run concurrently with the
      // shared-project check and folder-prompt lookup below (ticket 86e91b5e).
      const needsWsAncestor = Boolean(
        projectId && !projectRepoUrl && foldersInheritanceOn() && typeof getNearestWorkspaceFolder === 'function',
      );
      projectSystemPrompt = chatRec?.project?.systemPrompt || null;
      chatSystemPrompt = (chatRec?.systemPrompt || '').trim() || null;
      chatFollowUpsEnabled = (chatRec as any)?.followUpsEnabled ?? null;
      userFollowUpsDefaultEnabled = (chatRec as any)?.user?.userPreferences?.followUpSuggestionsEnabled ?? null;
      chatRowRead = !!chatRec;
      const embedsChain = supervisorPromptEmbedsProjectChain(args.isSupervisorChat, chatSystemPrompt);
      const needsFolderPrompt = !embedsChain && !!projectId && foldersInheritanceOn();
      const [sharedRes, effectiveFolderPrompt, wsAncestor] = await Promise.all([
        needsSharedCheck
          ? isSharedOrPublicProjectLocal(projectId!, { isPublic: chatRec?.project?.isPublic }).catch(() => true)
          : Promise.resolve(false),
        needsFolderPrompt ? getEffectiveSystemPrompt(projectId!) : Promise.resolve(undefined),
        needsWsAncestor ? getNearestWorkspaceFolder(projectId!).catch(() => null) : Promise.resolve(null),
      ]);
      if (wsAncestor?.repoUrl) projectRepoUrl = wsAncestor.repoUrl;
      if (sharedRes) multiMemberProjectIsolated = true;
      if (embedsChain) {
        projectSystemPrompt = null;
      } else if (needsFolderPrompt) {
        projectSystemPrompt = effectiveFolderPrompt ?? null;
      }
      projectSystemPrompt = composeProjectStandingInstructions({
        projectChain: projectSystemPrompt,
        assistantBlock: args.assistant ? renderAssistantInstructionsBlock(args.assistant) : null,
        chatInstructions: chatSystemPrompt,
      });
      if (projectRepoUrl && !projectMemoryIsolated) {
        const linkedBlock = `[LINKED REPOSITORIES]\nRepositories associated with this folder:\n- ${projectRepoUrl}`;
        projectSystemPrompt = projectSystemPrompt ? `${projectSystemPrompt}\n\n${linkedBlock}` : linkedBlock;
      }
    } catch { /* non-critical */ }
  }
  const followUpsSuppressed = resolveFollowUpsSuppression({
    instructions: chatSystemPrompt,
    chatEnabled: chatFollowUpsEnabled,
    accountDefaultEnabled: userFollowUpsDefaultEnabled,
  });

  // Memory/Context Phase 1: short pure acknowledgements ("yes", "go ahead", "looks good",
  // "confirmed") carry zero topical search terms — skip expensive embed+rerank
  // pre-turn legs while keeping full history, folder instructions, and user memory intact.
  const trivialAck = !args.machineWake && !args.isSupervisorChat && !args.additionalContext && !!chatId && isTrivialAckMessage(retrievalMessage);
  const personalMemoryIsolated = ownerMemoryRestricted || multiMemberProjectIsolated;

  let retrievalQuery = retrievalMessage;
  const recallTimeoutMs = args.machineWake ? MACHINE_WAKE_CONTEXT_TIMEOUT_MS : INTERACTIVE_RECALL_CEILING_MS;
  const ragGhostOpt = chatGhostMode ? { ghostMode: true as const } : undefined;

  // Wave 10C: kick off ALL scope-independent metadata reads IMMEDIATELY once
  // `personalMemoryIsolated` is resolved — concurrently with project scope resolution.
  const fleetNoticePromise = (userId && !personalMemoryIsolated)
    ? Promise.resolve().then(() => fleetNoticeBlockFor(userId)).then((v) => v || '').catch(() => '')
    : Promise.resolve('');
  const integrationStatusPromise = personalMemoryIsolated
    ? Promise.resolve('')
    : Promise.resolve().then(() => buildIntegrationStatusBlock(userId)).then((v) => v || '').catch(() => '');
  const fallbackNotePromise = (args.isSupervisorChat || personalMemoryIsolated)
    ? Promise.resolve('')
    : Promise.resolve().then(() => connectorFallbackNoteFor(userId)).then((v) => v || '').catch(() => '');

  type EnrichedLegOutcome = {
    conversationHistory: ConversationMessage[];
    rawFullHistory: ConversationMessage[];
    memoryContext: string | undefined;
    langGraphProjectStateBlock: string;
    enrichedTopicShifted: boolean | undefined;
  };
  const startEnrichedLeg = (effectiveRetrievalQuery: string, skipEpisodic: boolean): Promise<EnrichedLegOutcome> => (async () => {
    let conversationHistory: ConversationMessage[] = [];
    let rawFullHistory: ConversationMessage[] = [];
    let memoryContext: string | undefined;
    let langGraphProjectStateBlock = '';
    let enrichedTopicShifted: boolean | undefined;

    if (userId) {
      if (isCircuitBreakerOpen()) {
        logger.info('Pipeline loadContext: circuit breaker OPEN — skipping getEnrichedContext, using direct DB load');
        if (chatId) {
          const ctx = await contextService.loadChatContext(chatId, userId, retrievalMessage, { deepHistory: args.machineWake, excludeMessageId: args.excludeMessageId, historyBeforeDate: args.historyBeforeDate });
          conversationHistory = ctx.conversationHistory;
          rawFullHistory = ctx.fullHistory?.length ? ctx.fullHistory : ctx.conversationHistory;
          memoryContext = ctx.userMemoryBlock || undefined;
        }
      } else {
        const CONTEXT_TIMEOUT_MS = args.machineWake ? MACHINE_WAKE_CONTEXT_TIMEOUT_MS : USER_TURN_CONTEXT_TIMEOUT_MS;
        try {
          let contextTimer: NodeJS.Timeout | undefined;
          const enrichedCtx = await Promise.race([
            getEnrichedContext({
              userId,
              chatId: chatId || null,
              projectId,
              userMessage: effectiveRetrievalQuery,
              deepHistory: args.machineWake,
              excludeMessageId: args.excludeMessageId,
              ...(args.historyBeforeDate ? { historyBeforeDate: args.historyBeforeDate } : {}),
              ...(projectMemoryIsolated ? { skipProjectState: true } : {}),
              ...(skipEpisodic ? { skipEpisodicRecall: true } : {}),
              ...(chatGhostMode ? { ghostMode: true } : {}),
            }),
            new Promise<never>((_, reject) => {
              contextTimer = setTimeout(() => reject(new Error(`getEnrichedContext timed out after ${CONTEXT_TIMEOUT_MS}ms`)), CONTEXT_TIMEOUT_MS);
              contextTimer.unref?.();
            }),
          ]).finally(() => { if (contextTimer) clearTimeout(contextTimer); });
          conversationHistory = enrichedCtx.conversationHistory;
          rawFullHistory = enrichedCtx.fullHistory?.length ? enrichedCtx.fullHistory : enrichedCtx.conversationHistory;
          memoryContext = enrichedCtx.userMemoryBlock || undefined;
          langGraphProjectStateBlock = enrichedCtx.projectStateBlock;
          if (typeof enrichedCtx.topicShifted === 'boolean') {
            enrichedTopicShifted = enrichedCtx.topicShifted && isActiveSessionHistory(rawFullHistory)
              ? false
              : enrichedCtx.topicShifted;
          }
          recordContextSuccess();
          logger.info(
            `Pipeline loadContext: historyLen=${conversationHistory.length}, ` +
            `hasUserMem=${!!memoryContext}, hasProjectState=${!!langGraphProjectStateBlock}`
          );

          // Only fall back to a second direct loadChatContext when the enriched load
          // actually errored (or an untyped legacy mock omitted `historyLoadError`).
          // On a clean Turn-1 new chat (`historyLoadError === false`), skip the duplicate DB query.
          if (conversationHistory.length === 0 && chatId && enrichedCtx.historyLoadError !== false) {
            const fallbackCtx = await contextService.loadChatContext(chatId, userId, retrievalMessage, { deepHistory: args.machineWake, excludeMessageId: args.excludeMessageId, historyBeforeDate: args.historyBeforeDate });
            if (fallbackCtx.conversationHistory.length > 0) {
              conversationHistory = fallbackCtx.conversationHistory;
              rawFullHistory = fallbackCtx.fullHistory?.length ? fallbackCtx.fullHistory : fallbackCtx.conversationHistory;
              logger.warn(`Pipeline loadContext: memory pipeline returned empty history for chat ${chatId} but the DB holds ${conversationHistory.length} message(s) — recovered via direct DB load`);
            } else {
              logger.debug(`Pipeline loadContext: no prior messages for chat ${chatId} (first turn) — nothing to recover`);
            }
          }
        } catch (err: any) {
          recordContextFailure();
          logger.warn(`Pipeline: memory context failed, using basic (chat ${chatId ? chatId.slice(0, 8) : '-'}, ${args.machineWake ? 'machine wake' : 'user turn'}, deadline ${CONTEXT_TIMEOUT_MS}ms): ${err?.message ?? err}`);
          if (chatId) {
            const ctx = await contextService.loadChatContext(chatId, userId, retrievalMessage, { deepHistory: args.machineWake, excludeMessageId: args.excludeMessageId, historyBeforeDate: args.historyBeforeDate });
            conversationHistory = ctx.conversationHistory;
            rawFullHistory = ctx.fullHistory?.length ? ctx.fullHistory : ctx.conversationHistory;
            memoryContext = ctx.userMemoryBlock || undefined;
          }
        }
      }
    } else if (sessionId) {
      const anonCtx = await contextService.loadSessionContext(sessionId);
      conversationHistory = anonCtx.conversationHistory;
      rawFullHistory = anonCtx.fullHistory?.length ? anonCtx.fullHistory : anonCtx.conversationHistory;
      memoryContext = anonCtx.userMemoryBlock || undefined;
    }
    return { conversationHistory, rawFullHistory, memoryContext, langGraphProjectStateBlock, enrichedTopicShifted };
  })();

  // Wave 10C: whenever Leg A does NOT depend on resolved project scope (anonymous,
  // circuit-breaker-open, projectless, ownerMemoryRestricted, or multiMemberProjectIsolated),
  // launch Leg A IMMEDIATELY in parallel with scope resolution.
  const hasNamedProjectScope = Boolean(userId && chatId && projectId && projectName && !ownerMemoryRestricted);
  const canStartEnrichedEarly = !userId || isCircuitBreakerOpen() || !projectId || ownerMemoryRestricted || multiMemberProjectIsolated;
  let enrichedLegPromise: Promise<EnrichedLegOutcome> | null = canStartEnrichedEarly
    ? startEnrichedLeg(retrievalQuery, (hasNamedProjectScope && multiMemberProjectIsolated) || trivialAck)
    : null;

  let resolvedCardScope: ProjectRetrievalScope | null = null;
  let scopeFailed = false;
  let scopeFailureErr: unknown = null;
  if (userId && chatId && !ownerMemoryRestricted && projectId) {
    const scopeRes = rawProjectScopePromise
      ? await rawProjectScopePromise
      : await resolveProjectRetrievalScope(projectId, userId).then(
          (scope): RawScopeOutcome => ({ ok: true, scope }),
          (err): RawScopeOutcome => ({ ok: false, err }),
        );
    if (scopeRes.ok) {
      resolvedCardScope = multiMemberProjectIsolated
        ? { ...scopeRes.scope, crossProjectMemory: false, blendUserId: undefined }
        : scopeRes.scope;
    } else {
      resolvedCardScope = null;
      scopeFailed = true;
      scopeFailureErr = scopeRes.err;
    }
  }

  const tocChainIds = projectId && !projectMemoryIsolated
    ? (resolvedCardScope?.ragScopeIds ?? [projectId])
    : [];
  const tocSharedRestricted = ownerMemoryRestricted || !!args.sharedTurn;
  const crossProjectMemory = multiMemberProjectIsolated || tocSharedRestricted
    ? false
    : projectId === null
      ? true
      : (resolvedCardScope ? resolvedCardScope.crossProjectMemory : false);
  const skipEpisodicRecall = (hasNamedProjectScope && !crossProjectMemory) || trivialAck;
  if (crossProjectMemory && userId && chatId) {
    const bundle = await findingBundlePromise;
    const cardTerms = bundle.retrievalTerms !== null
      ? bundle.retrievalTerms
      : await import('../task-board/finding-chat.service')
          .then((m) => (typeof m?.loadFindingChatRetrievalTerms === 'function' ? m.loadFindingChatRetrievalTerms(userId, chatId) : ''))
          .catch(() => '');
    if (cardTerms) retrievalQuery = `${retrievalMessage}\n${cardTerms}`.trim();
  }

  const unifiedBridgePromise = (userId && !ownerMemoryRestricted && !multiMemberProjectIsolated && !chatGhostMode)
    ? raceBounded(
        import('../memory/unified-context-bridge')
          .then((m) => m.buildUnifiedChatBridgeBlock({
            userId,
            projectId,
            projectChainIds: tocChainIds,
            projectMemoryIsolated,
            sharedRestricted: ownerMemoryRestricted,
            allowPersonalCodingPrefs: !ownerMemoryRestricted && !multiMemberProjectIsolated && !tocSharedRestricted,
            query: retrievalQuery,
          })),
        recallTimeoutMs,
        '',
      )
    : Promise.resolve('');
  const memoryTocPromise = (userId && !ownerMemoryRestricted && !chatGhostMode)
    ? raceBounded(
        import('../memory/memory-toc.service')
          .then((m) => m.buildMemoryTocBlock({
            userId,
            projectId,
            projectChainIds: tocChainIds,
            projectMemoryIsolated,
            crossProjectMemory,
            sharedRestricted: tocSharedRestricted,
            ghostMode: chatGhostMode,
          })),
        recallTimeoutMs,
        '',
      )
    : Promise.resolve('');
  const graphRecallPromise = (userId && !ownerMemoryRestricted && !trivialAck && !multiMemberProjectIsolated && !chatGhostMode)
    ? import('../memory/knowledge-graph.service')
        .then((m) => m.recallGraphContextForTurn({
          userId,
          query: retrievalQuery,
          projectIds: tocChainIds,
          sharedRestricted: ownerMemoryRestricted,
          allowOtherProjects: crossProjectMemory && !ownerMemoryRestricted && !multiMemberProjectIsolated,
          timeoutMs: Math.min(800, recallTimeoutMs),
        }))
        .catch(() => '')
    : Promise.resolve('');

  if (!enrichedLegPromise) {
    enrichedLegPromise = startEnrichedLeg(retrievalQuery, skipEpisodicRecall);
  }

  type RagLearningsOutcome = {
    branch: 'project' | 'isolated_agent' | 'global' | 'none';
    retrievedSources: RetrievedChunk[];
    learningHits: MemBlendedHit[];
    ragScopeIds: string[];
    blendUserId?: string;
    globalRagBlock: string;
    fleetLearningsBlock: string;
    failed: boolean;
  };
  const ragLearningsLegPromise: Promise<RagLearningsOutcome> = (async (): Promise<RagLearningsOutcome> => {
    const empty: RagLearningsOutcome = {
      branch: 'none', retrievedSources: [], learningHits: [], ragScopeIds: [], globalRagBlock: '', fleetLearningsBlock: '', failed: false,
    };
    if (userId && chatId && projectId && projectName && !ownerMemoryRestricted) {
      if (trivialAck) return { ...empty, branch: 'project' };
      try {
        if (scopeFailed || !resolvedCardScope) {
          if (scopeFailureErr !== null) throw scopeFailureErr;
          await resolveProjectRetrievalScope(projectId, userId);
        }
        const resolvedScope = resolvedCardScope ?? await resolveProjectRetrievalScope(projectId, userId);
        const { ragScopeIds } = resolvedScope;
        const blendUserId = multiMemberProjectIsolated ? undefined : resolvedScope.blendUserId;
        const learningsPromise = !chatGhostMode
          ? retrieveProjectLearnings({
              userId, projectId, ragScopeIds, blendUserId, message: retrievalQuery, machine: !!args.machineWake,
              ...(projectMemoryIsolated ? { isolated: true } : {}),
              timeoutMs: recallTimeoutMs,
            }).catch(() => [] as MemBlendedHit[])
          : Promise.resolve([] as MemBlendedHit[]);
        const assistantKnowledge = args.assistant?.knowledgeDocumentIds ?? [];
        const docRagPromise = (async (): Promise<RetrievedChunk[]> => {
          if (assistantKnowledge.length > 0 && args.assistant) {
            sendEvent('progress', { message: `Searching ${args.assistant.name}'s knowledge...`, stage: 'rag' });
            const chunks = ragGhostOpt
              ? await retrieveDocumentChunks(retrievalQuery, assistantKnowledge, args.assistant.ownerId, 5, 'dashscope', ragGhostOpt)
              : await retrieveDocumentChunks(retrievalQuery, assistantKnowledge, args.assistant.ownerId, 5, 'dashscope');
            logger.info(`Pipeline RAG: ${chunks.length} chunk(s) from assistant knowledge (${assistantKnowledge.length} document(s), scoped)`);
            return chunks;
          }
          if (projectMemoryIsolated) {
            if (blendUserId) {
              const globalDocCount = await prisma.projectDocument.count({
                where: { userId: blendUserId, status: 'ready', projectId: { not: projectId } },
              });
              if (globalDocCount > 0) {
                sendEvent('progress', { message: 'Searching your knowledge base...', stage: 'rag' });
                const chunks = ragGhostOpt
                  ? await retrieveGlobalChunks(retrievalQuery, blendUserId, 5, 'dashscope', ragGhostOpt)
                  : await retrieveGlobalChunks(retrievalQuery, blendUserId, 5, 'dashscope');
                logger.info(`Pipeline global RAG (isolated User Space chat): ${chunks.length} chunk(s) across real owned projects`);
                return chunks;
              }
            }
            return [];
          }
          const docCount = await prisma.projectDocument.count({
            where: {
              status: 'ready',
              OR: [{ projectId: { in: ragScopeIds } }, ...(blendUserId ? [{ userId: blendUserId, projectId: { not: null } }] : [])],
            },
          });
          if (docCount > 0) {
            sendEvent('progress', { message: 'Searching project knowledge...', stage: 'rag' });
            const ragEmbeddingProvider: EmbeddingProvider = 'dashscope';
            const chunks = ragGhostOpt
              ? await retrieveChunks(retrievalQuery, projectId, 5, ragEmbeddingProvider, ragScopeIds.slice(0, -1), blendUserId, ragGhostOpt)
              : await retrieveChunks(retrievalQuery, projectId, 5, ragEmbeddingProvider, ragScopeIds.slice(0, -1), blendUserId);
            logger.info(`Pipeline RAG: ${chunks.length} chunks for project ${projectId} (scope: ${ragScopeIds.length} folder(s)${blendUserId ? ' + owned-project blend' : ', ISOLATED (crossProjectMemory off)'}, embeddings: ${ragEmbeddingProvider})`);
            return chunks;
          }
          return [];
        })();
        const [chunks, learningHits] = await Promise.all([
          raceBounded(docRagPromise, recallTimeoutMs, [] as RetrievedChunk[]),
          learningsPromise,
        ]);
        return { branch: 'project', retrievedSources: chunks, learningHits, ragScopeIds, blendUserId, globalRagBlock: '', fleetLearningsBlock: '', failed: false };
      } catch (err: any) {
        logger.warn('Pipeline RAG failed:', err.message);
        return { ...empty, branch: 'project', failed: true };
      }
    }
    if (userId && agentMemoryIsolated && !sharedRestricted) {
      const assistantKnowledge = args.assistant?.knowledgeDocumentIds ?? [];
      if (!trivialAck && assistantKnowledge.length > 0 && args.assistant) {
        try {
          sendEvent('progress', { message: `Searching ${args.assistant.name}'s knowledge...`, stage: 'rag' });
          const docP = ragGhostOpt
            ? retrieveDocumentChunks(retrievalQuery, assistantKnowledge, args.assistant.ownerId, 5, 'dashscope', ragGhostOpt)
            : retrieveDocumentChunks(retrievalQuery, assistantKnowledge, args.assistant.ownerId, 5, 'dashscope');
          const chunks = await raceBounded(docP, recallTimeoutMs, [] as RetrievedChunk[]);
          return { ...empty, branch: 'isolated_agent', retrievedSources: chunks };
        } catch (err: any) {
          logger.warn('Pipeline isolated-agent knowledge RAG failed:', err.message);
        }
      }
      return { ...empty, branch: 'isolated_agent' };
    }
    if (userId && !ownerMemoryRestricted) {
      const supervisorChat = !!(args.isSupervisorChat && chatId);
      const plainChatLearnings = !!(chatId && !supervisorChat && !trivialAck && !chatGhostMode);
      const fleetLearningsPromise = supervisorChat && !chatGhostMode
        ? retrieveSupervisorLearnings({
            userId, chatId: chatId!, message: retrievalQuery,
            timeoutMs: recallTimeoutMs,
            machine: !!args.machineWake,
          }).catch(() => [] as MemBlendedHit[])
        : plainChatLearnings
          ? retrieveSupervisorLearnings({
              userId, chatId: chatId!, message: retrievalQuery,
              timeoutMs: recallTimeoutMs,
              machine: !!args.machineWake,
              purpose: 'plain_chat_learnings',
              excludeUserSpace: true,
            }).catch(() => [] as MemBlendedHit[])
          : Promise.resolve([] as MemBlendedHit[]);
      const globalRagPromise = (async (): Promise<{ chunks: RetrievedChunk[]; globalRagBlock: string }> => {
        if (trivialAck) return { chunks: [], globalRagBlock: '' };
        try {
          const assistantKnowledge = args.assistant?.knowledgeDocumentIds ?? [];
          const docCount = assistantKnowledge.length > 0 ? 0 : await prisma.projectDocument.count({
            where: { userId, status: 'ready', projectId: { not: null } },
          });
          if (assistantKnowledge.length > 0 && args.assistant) {
            sendEvent('progress', { message: `Searching ${args.assistant.name}'s knowledge...`, stage: 'rag' });
            const chunks = ragGhostOpt
              ? await retrieveDocumentChunks(retrievalQuery, assistantKnowledge, args.assistant.ownerId, 5, 'dashscope', ragGhostOpt)
              : await retrieveDocumentChunks(retrievalQuery, assistantKnowledge, args.assistant.ownerId, 5, 'dashscope');
            const block = chunks.length > 0
              ? buildContextBlock(args.assistant.name, null, chunks).replace(/^═══ PROJECT: /, '═══ ASSISTANT KNOWLEDGE: ')
              : '';
            return { chunks, globalRagBlock: block };
          }
          if (docCount > 0) {
            sendEvent('progress', { message: 'Searching your knowledge base...', stage: 'rag' });
            const chunks = ragGhostOpt
              ? await retrieveGlobalChunks(retrievalQuery, userId, 5, 'dashscope', ragGhostOpt)
              : await retrieveGlobalChunks(retrievalQuery, userId, 5, 'dashscope');
            const block = chunks.length > 0
              ? buildCrossProjectBlock(chunks, 'RELEVANT CONTEXT FROM YOUR PROJECTS')
              : '';
            if (chunks.length > 0) {
              logger.info(`Pipeline global RAG (no-project chat): ${chunks.length} chunk(s) across owned projects`);
            }
            return { chunks, globalRagBlock: block };
          }
        } catch (err: any) {
          logger.warn('Pipeline global RAG failed:', err.message);
        }
        return { chunks: [], globalRagBlock: '' };
      })();
      const [globalRes, fleetHits] = await Promise.all([
        raceBounded(globalRagPromise, recallTimeoutMs, { chunks: [] as RetrievedChunk[], globalRagBlock: '' }),
        fleetLearningsPromise,
      ]);
      const fleetLearningsBlock = buildFleetLearningsBlock(fleetHits, { plainChat: plainChatLearnings });
      if (fleetLearningsBlock && chatId) {
        logger.info(`Pipeline fleet learnings: ${fleetHits.length} hit(s) for ${supervisorChat ? 'supervisor' : 'plain'} chat ${chatId.slice(0, 8)} (sources: ${[...new Set(fleetHits.map((h) => h.source))].join(',')})`);
      }
      return {
        ...empty,
        branch: 'global',
        retrievedSources: globalRes.chunks,
        learningHits: fleetHits,
        globalRagBlock: globalRes.globalRagBlock,
        fleetLearningsBlock,
      };
    }
    return empty;
  })();

  const [
    enrichedOutcome,
    ragOutcome,
    staticUnifiedBridgeBlock,
    staticMemoryTocBlock,
    staticFindingContextBlock,
    volatileGraphBlock,
    supervisorJournalBlock,
    supervisorStateRecall,
    fleetNoticeResolved,
    integrationStatusBlock,
    fallbackNote,
    resolvedUiLocale,
    chatUploads,
    notesBlockResolved,
  ] = await Promise.all([
    enrichedLegPromise,
    ragLearningsLegPromise,
    unifiedBridgePromise,
    memoryTocPromise,
    findingCtxPromise,
    graphRecallPromise,
    supervisorJournalPromise,
    supervisorRecallPromise,
    fleetNoticePromise,
    integrationStatusPromise,
    fallbackNotePromise,
    uiLocalePromise,
    chatUploadsPromise,
    attachedNotesPromise,
  ]);

  let { conversationHistory, rawFullHistory, memoryContext, langGraphProjectStateBlock } = enrichedOutcome;
  const { enrichedTopicShifted } = enrichedOutcome;

  const inChatChipDirective = chatRowRead
    ? followUpsDirectiveFromTranscript(rawFullHistory.length ? rawFullHistory : conversationHistory, {
        newestUserText: !args.machineWake && typeof args.message === 'string' ? args.message : null,
      })
    : null;
  const followUpsEffectiveSuppressed = inChatChipDirective
    ? resolveFollowUpsSuppression({
        instructions: chatSystemPrompt,
        chatEnabled: chatFollowUpsEnabled,
        accountDefaultEnabled: userFollowUpsDefaultEnabled,
        inChatDirective: inChatChipDirective,
      })
    : followUpsSuppressed;

  const memoryForClock = memoryContext;
  if (ownerMemoryRestricted) {
    memoryContext = undefined;
    langGraphProjectStateBlock = '';
  } else if (multiMemberProjectIsolated) {
    memoryContext = undefined;
  }
  if (args.sharedTurn && chatId && (conversationHistory.length || rawFullHistory.length)) {
    const authorRows = await loadHistoryAuthors(chatId);
    const nameOf = await historyNameResolver(args.sharedTurn, authorRows);
    if (conversationHistory.length) conversationHistory = attributeSharedHistory(conversationHistory, authorRows, nameOf);
    if (rawFullHistory.length) rawFullHistory = attributeSharedHistory(rawFullHistory, authorRows, nameOf);
  }

  const retrievedSources: RetrievedChunk[] = ragOutcome.retrievedSources;
  let systemContext = memoryContext;
  let staticProjectStandingBlock = '';
  let volatileRagLearningsBlock = '';
  let volatileUserMemoryBlock = memoryContext || '';
  let volatileSupervisorJournalBlock = '';
  let volatileSupervisorRecallBlock = '';
  let staticFleetNoticeBlock = '';
  let staticUploadsBlock = '';
  let staticNotesBlock = '';
  let staticSharedBlock = '';
  let volatileFollowUpBlock = '';

  const userMemoryFormatted = memoryContext
    ? `═══ USER MEMORY (background — use ONLY if directly relevant) ═══\nCAUTION: loose facts saved across past sessions — possibly stale, partial, or about a DIFFERENT company/venture/person than the current message. NEVER assert who an unnamed person is (or attach a name from these facts to someone the user mentions) unless the user's own words establish it — if identity matters and the message doesn't name them, ASK instead of guessing. NEVER infer ownership, employment, or affiliation from a past question, and ALWAYS let the user's live words override stored memory silently.\n${memoryContext}\n═══════════════════`
    : '';

  if (ragOutcome.branch === 'project' && projectId && projectName) {
    staticProjectStandingBlock = projectSystemPrompt
      ? buildContextBlock(projectName, projectSystemPrompt, [], undefined)
      : '';
    if (trivialAck) {
      const ragBlock = buildContextBlock(projectName, projectSystemPrompt, [], undefined);
      staticProjectStandingBlock = ragBlock;
      const projectContextParts: string[] = [ragBlock];
      if (langGraphProjectStateBlock) projectContextParts.push(langGraphProjectStateBlock);
      const combinedProjectContext = projectContextParts.filter(Boolean).join('\n\n');
      volatileUserMemoryBlock = userMemoryFormatted;
      systemContext = memoryContext ? `${combinedProjectContext}\n\n${volatileUserMemoryBlock}` : combinedProjectContext;
      logger.debug(`Pipeline RAG/learnings skipped on trivial ack turn for project ${projectId}`);
    } else if (ragOutcome.failed) {
      const fallbackProjectParts: string[] = [];
      if (staticProjectStandingBlock) fallbackProjectParts.push(staticProjectStandingBlock);
      if (langGraphProjectStateBlock) fallbackProjectParts.push(langGraphProjectStateBlock);
      if (fallbackProjectParts.length > 0) {
        const combinedFallback = fallbackProjectParts.join('\n\n');
        volatileUserMemoryBlock = userMemoryFormatted;
        systemContext = memoryContext ? `${combinedFallback}\n\n${volatileUserMemoryBlock}` : combinedFallback;
      }
    } else {
      const learningsSubBlock = buildProjectLearningsSubBlock(ragOutcome.learningHits, [projectId, ...ragOutcome.ragScopeIds]);
      if (learningsSubBlock) {
        logger.info(`Pipeline project learnings: ${ragOutcome.learningHits.length} hit(s) for project ${projectId} (sources: ${[...new Set(ragOutcome.learningHits.map((h) => h.source))].join(',')}${ragOutcome.blendUserId ? ' + owned-project blend' : ''})`);
      }
      const ragBlock = buildContextBlock(projectName, projectSystemPrompt, retrievedSources, learningsSubBlock || undefined);
      staticProjectStandingBlock = projectSystemPrompt ? buildContextBlock(projectName, projectSystemPrompt, [], undefined) : '';
      volatileRagLearningsBlock = (retrievedSources.length > 0 || learningsSubBlock)
        ? buildContextBlock(projectName, null, retrievedSources, learningsSubBlock || undefined)
        : '';
      const projectContextParts: string[] = [ragBlock];
      if (langGraphProjectStateBlock) projectContextParts.push(langGraphProjectStateBlock);
      const combinedProjectContext = projectContextParts.filter(Boolean).join('\n\n');
      volatileUserMemoryBlock = userMemoryFormatted;
      systemContext = memoryContext ? `${combinedProjectContext}\n\n${volatileUserMemoryBlock}` : combinedProjectContext;
    }
  } else if (ragOutcome.branch === 'isolated_agent' && args.assistant && retrievedSources.length > 0) {
    const agentKnowledgeBlock = buildContextBlock(args.assistant.name, null, retrievedSources)
      .replace(/^═══ PROJECT: /, '═══ ASSISTANT KNOWLEDGE: ');
    volatileRagLearningsBlock = agentKnowledgeBlock;
    systemContext = systemContext ? `${agentKnowledgeBlock}\n\n${systemContext}` : agentKnowledgeBlock;
  } else if (ragOutcome.branch === 'global') {
    volatileRagLearningsBlock = [ragOutcome.globalRagBlock, ragOutcome.fleetLearningsBlock].filter(Boolean).join('\n\n');
    const globalParts = [ragOutcome.globalRagBlock, ragOutcome.fleetLearningsBlock, langGraphProjectStateBlock].filter(Boolean);
    if (globalParts.length) {
      const combinedGlobalContext = globalParts.join('\n\n');
      volatileUserMemoryBlock = userMemoryFormatted;
      systemContext = memoryContext ? `${combinedGlobalContext}\n\n${volatileUserMemoryBlock}` : combinedGlobalContext;
    }
  } else if (langGraphProjectStateBlock) {
    systemContext = memoryContext ? `${langGraphProjectStateBlock}\n\n${userMemoryFormatted}` : langGraphProjectStateBlock;
  }

  if (supervisorJournalBlock) {
    volatileSupervisorJournalBlock = supervisorJournalBlock;
    systemContext = systemContext ? `${supervisorJournalBlock}\n\n${systemContext}` : supervisorJournalBlock;
  }
  if (supervisorStateRecall) {
    volatileSupervisorRecallBlock = supervisorStateRecall;
    systemContext = systemContext ? `${supervisorStateRecall}\n\n${systemContext}` : supervisorStateRecall;
  }

  let volatileSupervisorOwnerFreshnessBlock = '';
  if (args.isSupervisorChat && !args.machineWake && chatId) {
    volatileSupervisorOwnerFreshnessBlock = SUPERVISOR_OWNER_TURN_FRESHNESS_BLOCK;
    systemContext = systemContext
      ? `${systemContext}\n\n${SUPERVISOR_OWNER_TURN_FRESHNESS_BLOCK}`
      : SUPERVISOR_OWNER_TURN_FRESHNESS_BLOCK;
  }

  const standingBlock = (!projectId || ownerMemoryRestricted)
    ? composeChatStandingInstructions({ assistantBlock: args.assistant ? renderAssistantInstructionsBlock(args.assistant) : null, chatInstructions: chatSystemPrompt })
    : null;
  if (standingBlock) {
    systemContext = systemContext ? `${systemContext}\n\n${standingBlock}` : standingBlock;
  }

  let userTimezone: string | undefined;
  if (memoryForClock) {
    const tzMatch = memoryForClock.match(/[-\s]timezone:\s*([^\n]+)/i);
    if (tzMatch) userTimezone = tzMatch[1].trim();
  }
  let validTz: string | undefined = userTimezone;
  if (validTz) {
    try { new Intl.DateTimeFormat('en-US', { timeZone: validTz }); } catch { validTz = undefined; }
  }
  const dateTimeBlock = buildDateTimeBlock(userTimezone, validTz ? dualTimestampRule(validTz) : undefined);
  systemContext = systemContext ? `${dateTimeBlock}\n\n${systemContext}` : dateTimeBlock;

  if (fleetNoticeResolved) {
    staticFleetNoticeBlock = fleetNoticeResolved;
    systemContext = `${fleetNoticeResolved}\n\n${systemContext}`;
  }

  if (args.additionalContext && !personalMemoryIsolated) {
    systemContext = `${systemContext}\n\n${args.additionalContext}`;
  }

  if (chatUploads.length > 0) {
    const uploadsBlock = buildChatUploadsBlock(chatUploads);
    if (uploadsBlock) {
      staticUploadsBlock = uploadsBlock;
      systemContext = `${systemContext}\n\n${uploadsBlock}`;
    }
  }

  if (staticFindingContextBlock) {
    systemContext = systemContext ? `${systemContext}\n\n${staticFindingContextBlock}` : staticFindingContextBlock;
  }

  if (notesBlockResolved) {
    staticNotesBlock = notesBlockResolved;
    systemContext = `${systemContext}\n\n${notesBlockResolved}`;
  }

  if (args.sharedTurn) {
    staticSharedBlock = renderSharedConversationBlock(args.sharedTurn);
    systemContext = `${systemContext}\n\n${staticSharedBlock}`;
  }

  const replyLine = replyLanguageLine(resolvedUiLocale, args.replyLanguageMessage ?? message);
  if (replyLine) systemContext = `${systemContext}\n\n${replyLine}`;
  systemContext = `${systemContext}\n\n${SHARED_AI_RULES}`;

  const modelContextBlock = buildModelContextBlock(args.mode, args.modelSet);
  systemContext = `${systemContext}\n\n${modelContextBlock}`;

  systemContext = `${systemContext}\n\n${localizeIdentityHost(DIGBY_PLATFORM_IDENTITY)}`;
  if (webSearchMissingOnInstance()) {
    systemContext = `${systemContext}\n\n${WEB_SEARCH_UNCONFIGURED_IDENTITY_NOTE}`;
  }

  if (integrationStatusBlock) {
    systemContext = `${systemContext}\n\n${integrationStatusBlock}`;
  }
  if (fallbackNote) systemContext = `${systemContext}\n\n${fallbackNote}`;

  const truncationEnriched = args.isEscalation ? message : enrichTruncationContinuation(message, conversationHistory);
  const effectiveMessage = truncationEnriched !== message ? truncationEnriched : message;
  const followUpTopicShifted = !args.machineWake && (rawFullHistory.length > 0 || conversationHistory.length > 0)
    ? (typeof enrichedTopicShifted === 'boolean'
        ? enrichedTopicShifted
        : detectTopicShift(effectiveMessage, rawFullHistory.length ? rawFullHistory : conversationHistory).shifted)
    : false;
  const enrichedMessage = (args.isEscalation || followUpTopicShifted)
    ? effectiveMessage
    : enrichFollowUpReference(effectiveMessage, conversationHistory, { skipImplicit: true });
  let queryMessage = effectiveMessage;
  if (enrichedMessage !== effectiveMessage) {
    const contextAddendum = enrichedMessage.substring(effectiveMessage.length);
    volatileFollowUpBlock = `[FOLLOW-UP REFERENCE CONTEXT — CRITICAL]\nThe user's current message appears to reference something from your previous response in this conversation.${contextAddendum}\n[/FOLLOW-UP REFERENCE CONTEXT]`;
    systemContext = `${systemContext}\n\n${volatileFollowUpBlock}`;
    queryMessage = enrichedMessage;
  }

  if (staticUnifiedBridgeBlock) {
    systemContext = systemContext ? `${systemContext}\n\n${staticUnifiedBridgeBlock}` : staticUnifiedBridgeBlock;
  }
  if (staticMemoryTocBlock) {
    systemContext = systemContext ? `${systemContext}\n\n${staticMemoryTocBlock}` : staticMemoryTocBlock;
  }
  if (volatileGraphBlock) {
    systemContext = systemContext ? `${systemContext}\n\n${volatileGraphBlock}` : volatileGraphBlock;
  }
  const volatileIntentBlock = (args.intentSteeringBlock || '').trim();
  if (volatileIntentBlock) {
    systemContext = systemContext ? `${systemContext}\n\n${volatileIntentBlock}` : volatileIntentBlock;
  }

  const volatileTurnLanguageLine = turnLanguagePrecedenceLine(
    args.replyLanguageMessage ?? message,
    { uiLocale: resolvedUiLocale, memoryText: volatileUserMemoryBlock || memoryContext },
  );
  if (volatileTurnLanguageLine) {
    systemContext = systemContext ? `${systemContext}\n\n${volatileTurnLanguageLine}` : volatileTurnLanguageLine;
  }

  const { cacheStableContext, turnVolatileContext } = buildCacheTieredContext({
    staticBlocks: [
      staticFleetNoticeBlock,
      staticProjectStandingBlock || standingBlock,
      staticUnifiedBridgeBlock,
      staticMemoryTocBlock,
      staticFindingContextBlock,
      staticUploadsBlock,
      staticNotesBlock,
      staticSharedBlock,
      replyLine,
      SHARED_AI_RULES,
      modelContextBlock,
      localizeIdentityHost(DIGBY_PLATFORM_IDENTITY),
      webSearchMissingOnInstance() ? WEB_SEARCH_UNCONFIGURED_IDENTITY_NOTE : '',
      integrationStatusBlock,
      fallbackNote,
    ],
    volatileBlocks: [
      dateTimeBlock,
      volatileSupervisorRecallBlock,
      volatileSupervisorJournalBlock,
      volatileSupervisorOwnerFreshnessBlock,
      volatileGraphBlock,
      volatileRagLearningsBlock,
      langGraphProjectStateBlock,
      volatileUserMemoryBlock,
      !personalMemoryIsolated ? args.additionalContext : '',
      volatileFollowUpBlock,
      volatileTurnLanguageLine,
      volatileIntentBlock,
    ],
  });

  conversationHistory = truncateHistoryAssistantMessages(conversationHistory);

  return {
    conversationHistory,
    untruncatedHistory: rawFullHistory.length ? rawFullHistory : conversationHistory,
    memoryContext,
    memorySummary: distillMemorySummary(memoryContext),
    connectedTools: extractConnectedToolsFromIntegrationBlock(integrationStatusBlock),
    ...(validTz ? { userTimezone: validTz } : {}),
    ...(resolvedUiLocale === 'fr-CA' || resolvedUiLocale === 'en-CA' ? { uiLocale: resolvedUiLocale } : {}),
    systemContext,
    cacheStableContext,
    turnVolatileContext,
    skippedHeavyRetrievalOnAck: trivialAck,
    retrievedSources,
    projectId,
    projectName,
    projectSystemPrompt,
    projectMemoryIsolated,
    followUpsSuppressed: followUpsEffectiveSuppressed,
    ...(typeof enrichedTopicShifted === 'boolean' ? { topicShifted: enrichedTopicShifted } : {}),
    message: queryMessage,
  };
}

// ═══════════════════════════════════════════════════════════════════════════════
// Public API
// ═══════════════════════════════════════════════════════════════════════════════

// ─── One-Digby Phase 2 (step 3): shared context + canvas helpers ─────────────
// The agent chat engine calls these so RAG, memory facts, SHARED_AI_RULES,
// datetime, platform identity, integration status, and follow-up enrichment are
// BIT-IDENTICAL across the legacy pipeline and the agent engine.

export interface ChatQueryContext {
  systemContext: string;
  /** Phase 1 KV-cache-stable prefix (static rules, identity, folder instructions, uploads, notes). */
  cacheStableContext?: string;
  /** Phase 1 per-turn volatile blocks (clock, query-dependent RAG/memory/journal/follow-up). */
  turnVolatileContext?: string;
  /** Phase 1 full loaded history (pre-2400-char truncation) for model-window-adaptive sizing. */
  untruncatedHistory?: ConversationMessage[];
  /** Phase 1 telemetry: true when heavy pre-turn embed+rerank legs were skipped on a trivial ack turn. */
  skippedHeavyRetrievalOnAck?: boolean;
  conversationHistory: ConversationMessage[];
  retrievedSources: RetrievedChunk[];
  projectId: string | null;
  projectName: string | null;
  /** A plain chat in the hidden user space: it read no project memory, and must write none (updateContextAsync skipProjectState). */
  projectMemoryIsolated?: boolean;
  /** Ticket 110e5fee — true ⇒ the run must not produce follow-up chips: the
   *  chat's own no-chips directive, the per-chat followUpsEnabled toggle or the
   *  account-level followUpSuggestionsEnabled default resolved against it
   *  (followups-suppression.ts — the ONE resolver the run path and the chat
   *  read path share). Absent/false = chips on (default posture unchanged). */
  followUpsSuppressed?: boolean;
  /** True iff the live reader is an instance admin (never true for guests or shared-chat participants). */
  readerIsAdmin?: boolean;
  /** Neural (or fallback) topic-shift verdict for this turn, shared across history pruning and follow-up handling. */
  topicShifted?: boolean;
  /** Resolved IANA timezone (reused by `runAgentLoop` to avoid duplicate lookups). */
  userTimezone?: string;
  /** Resolved user UI locale (`en-CA` / `fr-CA`) for follow-up personalization. */
  uiLocale?: 'en-CA' | 'fr-CA';
  /** Distilled user memory summary (`<= 600` chars) for `FollowUpRichContext`. */
  memorySummary?: string;
  /** Connected integration labels parsed from integration status for `FollowUpRichContext`. */
  connectedTools?: string[];
  /** message after truncation-continuation + follow-up-reference enrichment */
  queryMessage: string;
  /** Wave 3 (P2-5): original un-enriched user message for routing/compute-plan classification. */
  rawMessage?: string;
}

/**
 * Append a per-turn volatile steering block (e.g. `intentSteering.volatilityBlock`)
 * strictly onto `turnVolatileContext` and `systemContext`, NEVER `cacheStableContext`,
 * preserving provider KV-cache prefixes.
 */
export function appendTurnVolatileBlock(ctx: ChatQueryContext, block: string | null | undefined): void {
  const clean = String(block ?? '').trim();
  if (!clean) return;
  ctx.turnVolatileContext = ctx.turnVolatileContext
    ? `${ctx.turnVolatileContext}\n\n${clean}`
    : clean;
  ctx.systemContext = ctx.systemContext
    ? `${ctx.systemContext}\n\n${clean}`
    : clean;
}

export async function buildChatQueryContext(args: {
  userId: string | null;
  chatId: string | null;
  message: string;
  mode: string;
  modelSet: string;
  additionalContext?: string;
  /** Anonymous session id (cm_session cookie) — required for context when userId is null. */
  sessionId?: string | null;
  /** Machine-wake run — history loaders return the deeper window (see LoadChatContextArgs). */
  machineWake?: boolean;
  /** Orphan-recovery re-fire — exclude this already-persisted row from history (see LoadChatContextArgs). */
  excludeMessageId?: string;
  /** Text the retrieval legs embed/rerank instead of `message` (machine wakes: the pre-preamble event text — see LoadChatContextArgs). */
  retrievalMessage?: string;
  /** fcaafbe9: the continuation round's human ask — the SEC-8 reply-language line keys on it (see LoadChatContextArgs). */
  replyLanguageMessage?: string;
  /** Supervisor-class chat — a projectless supervisor chat also reads durable L3 memory (see LoadChatContextArgs). */
  isSupervisorChat?: boolean;
  /** CHAT-11: the chat's access-checked assistant (see LoadChatContextArgs). */
  assistant?: LoadChatContextArgs['assistant'];
  /** CHAT-14: the run's shared-conversation facts (see LoadChatContextArgs). */
  sharedTurn?: SharedTurn | null;
  /** Wave 3 (P2-5): true on "Dig deeper" escalations — skip truncation/follow-up rewriting. */
  isEscalation?: boolean;
  /** Wave 3 (P2-5): inclusive upper timestamp bound for escalation history slicing. */
  historyBeforeDate?: Date;
  /** Pre-fetched chat record from caller (eliminates duplicate `crossModelChat.findUnique`). */
  preloadedChatRec?: LoadChatContextArgs['preloadedChatRec'];
  /** Ghost chat privacy flag (bypasses L2 Redis embedding cache and cloud learnings recall). */
  ghostMode?: boolean;
  /** Optional `[TURN INTENT]` steering block — appended strictly to `turnVolatileContext`. */
  intentSteeringBlock?: string;
}): Promise<ChatQueryContext> {
  const out = await loadChatContextNode({
    userId: args.userId,
    chatId: args.chatId,
    sessionId: args.sessionId ?? null,
    message: args.message,
    mode: args.mode,
    modelSet: args.modelSet,
    additionalContext: args.additionalContext,
    machineWake: args.machineWake,
    excludeMessageId: args.excludeMessageId,
    retrievalMessage: args.retrievalMessage,
    replyLanguageMessage: args.replyLanguageMessage,
    isSupervisorChat: args.isSupervisorChat,
    ...(args.isEscalation ? { isEscalation: true } : {}),
    ...(args.historyBeforeDate ? { historyBeforeDate: args.historyBeforeDate } : {}),
    ...(args.preloadedChatRec !== undefined ? { preloadedChatRec: args.preloadedChatRec } : {}),
    ...(args.ghostMode ? { ghostMode: true } : {}),
    ...(args.intentSteeringBlock ? { intentSteeringBlock: args.intentSteeringBlock } : {}),
    ...(args.assistant ? { assistant: args.assistant } : {}),
    ...(args.sharedTurn ? { sharedTurn: args.sharedTurn } : {}),
  });
  return {
    systemContext: out.systemContext || '',
    cacheStableContext: out.cacheStableContext || '',
    turnVolatileContext: out.turnVolatileContext || '',
    untruncatedHistory: out.untruncatedHistory || out.conversationHistory || [],
    skippedHeavyRetrievalOnAck: out.skippedHeavyRetrievalOnAck === true,
    conversationHistory: out.conversationHistory || [],
    retrievedSources: out.retrievedSources || [],
    projectId: out.projectId ?? null,
    projectName: out.projectName ?? null,
    projectMemoryIsolated: out.projectMemoryIsolated === true,
    followUpsSuppressed: out.followUpsSuppressed === true,
    ...(out.userTimezone ? { userTimezone: out.userTimezone } : {}),
    ...(out.uiLocale ? { uiLocale: out.uiLocale } : {}),
    ...(out.memorySummary ? { memorySummary: out.memorySummary } : {}),
    ...(out.connectedTools?.length ? { connectedTools: out.connectedTools } : {}),
    ...(typeof out.topicShifted === 'boolean' ? { topicShifted: out.topicShifted } : {}),
    queryMessage: out.message || args.message,
    rawMessage: args.message,
  };
}

/** Persist parsed [CANVAS:] artifacts and emit `canvas` SSE events with real DB ids.
 *
 * e2a8b4b2 (user_repair_friction — "still doesn't work even with the fix"):
 * a re-emitted canvas with the SAME title AND type in the SAME chat is an
 * UPDATE of that artifact (the answer-marker fix loop — the model regenerates
 * a canvas it just made with corrections), not a new artifact. Match the
 * chat's newest canvas row by (title, type) and rewrite it in place (version+1)
 * so:
 *   - the Files list stops accumulating one broken row per fix attempt,
 *   - older cards/links keep pointing at the LIVE id, and
 *   - the live SSE event carries the SAME id — the frontend's
 *     upsertCanvasItem replaces the open panel in place instead of stacking a
 *     duplicate entry.
 * Within one batch, duplicate (title,type) pairs are deduped (last wins)
 * before matching. The parser's untitled default ('Untitled',
 * langgraph/pipeline-utils.ts:480/494) is EXEMPT from both the match and the
 * dedupe (review F3): 'Untitled' is not an identity — an unrelated new
 * untitled canvas must never overwrite an existing one, and two untitled
 * canvases in one batch stay separate rows (pre-fix behaviour).
 */
export async function persistAndEmitCanvases(args: {
  userId: string | null | undefined;
  chatId: string | null | undefined;
  parsedCanvases: Array<{ type: string; language?: string | null; title: string; content: string }>;
  sendEvent: (type: string, data: any) => void;
}): Promise<string[]> {
  const { userId, chatId, parsedCanvases, sendEvent } = args;
  // Last-wins dedupe by (title,type) within the batch — EXCEPT the parser's
  // untitled default, which never dedupes and never update-matches (F3: a
  // default title is not an artifact identity; overwriting or collapsing on
  // it would destroy an unrelated canvas). Map preserves first-appearance
  // order; the value is the LAST entry with that key.
  const entries: Array<{ canvas: { type: string; language?: string | null; title: string; content: string }; matchable: boolean }> = [];
  const indexByKey = new Map<string, number>();
  for (const canvas of parsedCanvases) {
    if (!canvas || typeof canvas.title !== 'string' || !canvas.title.trim()) continue;
    if (canvas.title === 'Untitled') { entries.push({ canvas, matchable: false }); continue; }
    const key = `${canvas.type}::${canvas.title}`;
    const at = indexByKey.get(key);
    if (at !== undefined) entries[at] = { canvas, matchable: true };
    else { indexByKey.set(key, entries.length); entries.push({ canvas, matchable: true }); }
  }
  const saved: Array<{ id: string | null; version: number; created: boolean }> = [];
  if (userId && chatId && entries.length > 0) {
    for (const { canvas, matchable } of entries) {
      try {
        const existing = matchable
          ? await prisma.canvasDocument.findFirst({
              where: { chatId, title: canvas.title, type: canvas.type },
              orderBy: [{ version: 'desc' }, { updatedAt: 'desc' }],
              select: { id: true, version: true },
            })
          : null;
        if (existing) {
          const updated = await prisma.canvasDocument.update({
            where: { id: existing.id },
            data: {
              content: canvas.content,
              type: canvas.type,
              language: canvas.language || null,
              version: { increment: 1 },
            },
            select: { id: true, version: true },
          });
          void import('../canvas-revisions.service')
            .then((m) => m.recordCanvasRevisions(updated.id, [
              { version: updated.version, title: canvas.title, type: canvas.type, language: canvas.language || null, content: canvas.content, savedBy: 'assistant' as const },
            ]))
            .catch(() => undefined);
          saved.push({ id: updated.id, version: updated.version, created: false });
        } else {
          const created = await prisma.canvasDocument.create({
            data: {
              chatId,
              userId,
              title: canvas.title,
              type: canvas.type,
              language: canvas.language || null,
              content: canvas.content,
              version: 1,
            },
            select: { id: true, version: true },
          });
          void import('../canvas-revisions.service')
            .then((m) => m.recordCanvasRevisions(created.id, [
              { version: created.version, title: canvas.title, type: canvas.type, language: canvas.language || null, content: canvas.content, savedBy: 'assistant' as const },
            ]))
            .catch(() => undefined);
          saved.push({ id: created.id, version: created.version, created: true });
        }
      } catch (err) {
        logger.error(`Failed to save canvas "${canvas.title}" for chat ${chatId}:`, err);
        saved.push({ id: null, version: 1, created: false });
      }
    }
    logger.info(`Saved ${saved.filter((s) => s.id).length}/${entries.length} canvas(es) for chat ${chatId} (${saved.filter((s) => !s.created && s.id).length} update(s) in place)`);
  } else {
    for (const _entry of entries) saved.push({ id: null, version: 1, created: false });
  }
  for (let i = 0; i < entries.length; i++) {
    const canvas = entries[i].canvas;
    const s = saved[i];
    sendEvent('canvas', {
      type: canvas.type,
      language: canvas.language || null,
      title: canvas.title,
      content: canvas.content,
      id: s.id,
      // e2a8b4b2: the version rides the event so the client's upsert tracks
      // the artifact's revision (upsertCanvasItem uses it when present).
      version: s.version,
    });
    logger.info(`Canvas emitted: type=${canvas.type}, title="${canvas.title}", len=${canvas.content.length}, dbId=${s.id || 'none'}, v${s.version}${s.created ? '' : ' (updated in place)'}`);
  }
  return saved.map((s) => s.id).filter((id): id is string => !!id);
}

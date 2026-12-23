/**
 * Universal prompt-cache strategy across OpenAI-compatible provider routes
 * (SOTA Phase 1A — Anthropic, AWS Bedrock/OpenRouter Claude, OpenAI, Moonshot).
 *
 * Design:
 *   - Moonshot (`api.moonshot.ai`): delegates to `applyMoonshotCache`
 *     (`prompt_cache_key` + `stream_options`) so every existing Moonshot latch,
 *     env flag, and unit test stays byte-identical.
 *   - Anthropic-cache-capable routes (`api.anthropic.com`, OpenRouter
 *     `anthropic/*`, Bedrock/LiteLLM `claude-*` models):
 *       1. Demotes non-leading (`idx > 0`) `role: 'system'` transient notes to
 *          `role: 'user'` on the wire copy so Anthropic/OpenRouter does not hoist
 *          per-turn volatile notes into `system` and bust the prefix cache.
 *       2. Injects explicit `cache_control: { type: 'ephemeral' }` breakpoints on:
 *            a) the last tool definition (caches the full static tool schema prefix),
 *            b) the leading `role: 'system'` message (converted to a single text
 *               content block with `cache_control`), and
 *            c) the rolling conversation prefix boundary (the last eligible
 *               non-system message before the live tail turn when messages.length >= 4),
 *          strictly capped at Anthropic's 4-breakpoint limit (we emit at most 3).
 *       Never applied to ZAI/GLM, DeepSeek, Qwen, Moonshot, or generic endpoints
 *       that reject array `system.content` or `cache_control` fields.
 *   - OpenAI direct (`api.openai.com`): injects `prompt_cache_key` hashed off
 *     `(model, messages[0])` for optimal server-side prefix routing.
 *   - Per-`(url, model)` rejection latch: if any gateway/proxy rejects the added
 *     cache shape with HTTP 400 / 413 / 422, `runModelTurn` retries once with the
 *     exact uncached `basePayload` and latches caching off for that seat for the
 *     lifetime of the process (zero repeated round-trips, fail-open).
 */

import type { ProviderConfig } from './coding-model';
import {
  applyMoonshotCache,
  deriveCacheKey,
  isCacheParamRejection,
  isMoonshotProvider,
  latchCacheParamsOff,
  moonshotCacheEnabled,
  resetMoonshotCacheLatchForTests,
} from './moonshot-cache';
import {
  canonicalizeMessageToolCalls,
  canonicalizeToolCallArgs,
} from './prompt-cache-lifecycle';

export type PromptCacheStrategy = 'moonshot' | 'anthropic' | 'openai' | 'none';

export interface PromptCacheApplication {
  /** Cache-annotated shallow/selective copy — caller's `basePayload` is never mutated. */
  payload: any;
  /** Keys / annotations added, for fallback telemetry & warn logs. */
  addedKeys: string[];
  /** Which provider cache strategy produced this payload. */
  strategy: Exclude<PromptCacheStrategy, 'none'>;
}

const EPHEMERAL_CACHE_CONTROL = Object.freeze({ type: 'ephemeral' as const });
const ANTHROPIC_MAX_BREAKPOINTS = 3;

const ANTHROPIC_MODEL_RE =
  /^(?:(?:global|us|eu|ca|apac)\.)?(?:anthropic[./:])?claude[-_./\s]/i;

const OPENAI_GATEWAY_MODEL_RE =
  /^(?:openrouter\/)?openai\/(?:gpt-[456]|o[134](?:[-.]|$))/i;

const TRANSIENT_HARNESS_NOTE_RE =
  /^\s*(?:\[HARNESS CLOCK|\[EVIDENCE LEDGER|\[HARNESS NOTE|<plan>|\[TOOL GROUPS|\[system note\])/i;

function isTransientHarnessNote(msg: any): boolean {
  if (!msg || typeof msg !== 'object') return false;
  const content = msg.content;
  if (typeof content === 'string') return TRANSIENT_HARNESS_NOTE_RE.test(content);
  if (Array.isArray(content) && content.length === 1 && content[0]?.type === 'text' && typeof content[0]?.text === 'string') {
    return TRANSIENT_HARNESS_NOTE_RE.test(content[0].text);
  }
  return false;
}

/**
 * True when this seat targets Anthropic or a Claude model via an OpenAI-compat
 * gateway (Anthropic direct, OpenRouter, AWS Bedrock, Vertex AI, LiteLLM Claude).
 * Explicitly excludes Moonshot, DeepSeek, ZAI/GLM, OpenAI, and Gemini models.
 */
export function isAnthropicCacheProvider(
  provider: Pick<ProviderConfig, 'url' | 'model'>,
): boolean {
  const url = String(provider?.url ?? '').toLowerCase();
  const model = String(provider?.model ?? '').trim();
  if (url.includes('api.anthropic.com')) return true;
  if (!model) return false;
  if (ANTHROPIC_MODEL_RE.test(model)) return true;
  // OpenRouter / Bedrock / Vertex / LiteLLM proxy model ids like
  // "openrouter/anthropic/claude-sonnet-4", "bedrock/global.anthropic.claude-*",
  // "vertex_ai/claude-sonnet-4", "litellm/claude-opus-4"
  if (/(?:^|[/:.])(?:anthropic[./:])?claude[-_./\s]/i.test(model)) return true;
  return false;
}

/** True when this seat targets OpenAI's official API or OpenAI-routed gateway models (supports `prompt_cache_key`). */
export function isOpenAiCacheProvider(
  provider: Pick<ProviderConfig, 'url' | 'model'>,
): boolean {
  const url = String(provider?.url ?? '').toLowerCase();
  if (url.includes('api.openai.com')) return true;
  const model = String(provider?.model ?? '').trim();
  return Boolean(model && OPENAI_GATEWAY_MODEL_RE.test(model));
}

/** Classify which prompt-cache wire strategy applies to this seat. Pure. */
export function detectPromptCacheStrategy(
  provider: Pick<ProviderConfig, 'url' | 'model'>,
): PromptCacheStrategy {
  if (isMoonshotProvider(provider)) return 'moonshot';
  if (isAnthropicCacheProvider(provider)) return 'anthropic';
  if (isOpenAiCacheProvider(provider)) return 'openai';
  return 'none';
}

// ── Per-(url, model) rejection latch for Anthropic / OpenAI strategies ────────
// Moonshot keeps its own per-model latch in moonshot-cache.ts so all existing
// Moonshot unit tests and helpers behave identically.
const rejectedSeats = new Set<string>();

function seatKey(provider: Pick<ProviderConfig, 'url' | 'model'>): string {
  const url = String(provider?.url ?? '').trim();
  const model = String(provider?.model ?? '').trim();
  return `${url}|${model}`;
}

export function promptCacheLatchedOff(
  provider: Pick<ProviderConfig, 'url' | 'model'>,
): boolean {
  const strategy = detectPromptCacheStrategy(provider);
  if (strategy === 'none') return true;
  if (strategy === 'moonshot') return false; // delegated to applyMoonshotCache
  return rejectedSeats.has(seatKey(provider));
}

export function latchPromptCacheOff(
  provider: Pick<ProviderConfig, 'url' | 'model'>,
  strategy?: PromptCacheStrategy,
): void {
  const s = strategy ?? detectPromptCacheStrategy(provider);
  if (s === 'moonshot') {
    latchCacheParamsOff(provider.model);
    return;
  }
  if (s === 'anthropic' || s === 'openai') {
    rejectedSeats.add(seatKey(provider));
  }
}

export function resetPromptCacheLatchForTests(): void {
  rejectedSeats.clear();
  resetMoonshotCacheLatchForTests();
}

/**
 * Mark a message's content with Anthropic's `cache_control: { type: 'ephemeral' }`
 * without mutating the original message. Returns null if the message has no
 * cacheable text/content block (e.g., an empty assistant tool_calls-only message).
 */
function markMessageCacheControl(msg: any): any | null {
  if (!msg || typeof msg !== 'object') return null;
  const content = msg.content;
  if (typeof content === 'string') {
    if (!content.trim()) return null;
    return {
      ...msg,
      content: [{ type: 'text', text: content, cache_control: { ...EPHEMERAL_CACHE_CONTROL } }],
    };
  }
  if (Array.isArray(content) && content.length > 0) {
    // Attach cache_control to the last non-empty block (preferring a text block).
    let targetIdx = -1;
    for (let i = content.length - 1; i >= 0; i--) {
      const part = content[i];
      if (!part || typeof part !== 'object') continue;
      if (part.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
        targetIdx = i;
        break;
      }
      if (targetIdx < 0) targetIdx = i;
    }
    if (targetIdx < 0) return null;
    const nextContent = content.map((part: any, i: number) =>
      i === targetIdx && part && typeof part === 'object'
        ? { ...part, cache_control: { ...EPHEMERAL_CACHE_CONTROL } }
        : part,
    );
    return { ...msg, content: nextContent };
  }
  return null;
}

/**
 * Apply Anthropic ephemeral cache breakpoints (Tools → System → Rolling Prefix)
 * plus trailing-system-note demotion so volatile per-turn notes do not get
 * hoisted into Anthropic's top-level `system` block and bust the cache.
 * Pure & non-mutating.
 */
export function applyAnthropicCacheControl(basePayload: any): PromptCacheApplication | null {
  if (!basePayload || typeof basePayload !== 'object') return null;
  const origMessages: any[] = Array.isArray(basePayload.messages) ? basePayload.messages : [];
  if (!origMessages.length) return null;

  const addedKeys: string[] = [];
  let breakpoints = 0;

  // Step 1: Canonicalize replayed tool_calls[].function.arguments (deterministic key-sorted
  // JSON) and demote non-leading role:'system' messages (idx > 0) to role:'user'
  // so Anthropic / OpenRouter / Bedrock does not fold per-turn volatile notes
  // ([HARNESS CLOCK], <plan>, tool-group notes) into the top-level system block.
  const canonicalMessages = canonicalizeMessageToolCalls(origMessages);
  let demotedTrailingSystem = false;
  const demotedIndices = new Set<number>();
  const nextMessages = canonicalMessages.map((m: any, idx: number) => {
    if (idx > 0 && m && typeof m === 'object' && m.role === 'system') {
      demotedTrailingSystem = true;
      demotedIndices.add(idx);
      return { ...m, role: 'user' };
    }
    return m;
  });

  // Step 2: Breakpoint #1 — last tool definition (caches the full tool schema block).
  let nextTools = basePayload.tools;
  if (Array.isArray(basePayload.tools) && basePayload.tools.length > 0 && breakpoints < ANTHROPIC_MAX_BREAKPOINTS) {
    const lastIdx = basePayload.tools.length - 1;
    const lastTool = basePayload.tools[lastIdx];
    if (lastTool && typeof lastTool === 'object') {
      nextTools = basePayload.tools.map((t: any, i: number) =>
        i === lastIdx ? { ...t, cache_control: { ...EPHEMERAL_CACHE_CONTROL } } : t,
      );
      breakpoints += 1;
      addedKeys.push('tools.cache_control');
    }
  }

  // Step 3: Breakpoint #2 — leading static system message.
  if (nextMessages[0]?.role === 'system' && breakpoints < ANTHROPIC_MAX_BREAKPOINTS) {
    const marked = markMessageCacheControl(nextMessages[0]);
    if (marked) {
      nextMessages[0] = marked;
      breakpoints += 1;
      addedKeys.push('system.cache_control');
    }
  }

  // Step 4: Breakpoint #3 — rolling conversation history prefix before the live tail turn.
  // Walk backwards from messages.length - 2 down to index 1 for a cacheable stable message,
  // skipping demoted transient system notes ([HARNESS CLOCK], <plan>, [EVIDENCE LEDGER], etc.)
  // that are spliced out after this turn and would otherwise yield a 0% rolling-prefix hit on turn N+1.
  if (nextMessages.length >= 4 && breakpoints < ANTHROPIC_MAX_BREAKPOINTS) {
    for (let i = nextMessages.length - 2; i >= 1; i--) {
      const m = nextMessages[i];
      if (!m || typeof m !== 'object' || m.role === 'system') continue;
      if (demotedIndices.has(i) || isTransientHarnessNote(m)) continue;
      // Avoid marking an assistant message that only carries tool_calls with no text content
      const marked = markMessageCacheControl(m);
      if (marked) {
        nextMessages[i] = marked;
        breakpoints += 1;
        addedKeys.push('messages.cache_control');
        break;
      }
    }
  }

  if (breakpoints === 0 && !demotedTrailingSystem) return null;
  if (demotedTrailingSystem && !addedKeys.includes('system_prefix_stabilized')) {
    addedKeys.push('system_prefix_stabilized');
  }

  const payload = {
    ...basePayload,
    messages: nextMessages,
    ...(nextTools !== basePayload.tools ? { tools: nextTools } : {}),
  };
  return { payload, addedKeys, strategy: 'anthropic' };
}

/**
 * Unified prompt-cache strategy entry point for `runModelTurn`.
 * Never mutates `basePayload`; returns null when caching is off, unsupported,
 * or latched off for this `(url, model)` seat.
 */
export function applyPromptCache(
  provider: Pick<ProviderConfig, 'url' | 'model'>,
  basePayload: any,
  messages: any[],
): PromptCacheApplication | null {
  const strategy = detectPromptCacheStrategy(provider);
  if (strategy === 'none') return null;

  if (strategy === 'moonshot') {
    const app = applyMoonshotCache(provider, basePayload, messages);
    return app ? { ...app, strategy: 'moonshot' } : null;
  }

  // Honor MOONSHOT_CONTEXT_CACHE=0 only for Moonshot; non-Moonshot strategies
  // latch off automatically on any 400/413/422 shape rejection.
  if (promptCacheLatchedOff(provider)) return null;

  if (strategy === 'anthropic') {
    return applyAnthropicCacheControl(basePayload);
  }

  if (strategy === 'openai') {
    if (!basePayload || typeof basePayload !== 'object') return null;
    const origMsgs = Array.isArray(basePayload.messages) ? basePayload.messages : null;
    const canonMsgs = origMsgs ? canonicalizeMessageToolCalls(origMsgs) : null;
    const payload = {
      ...basePayload,
      ...(canonMsgs && canonMsgs !== origMsgs ? { messages: canonMsgs } : {}),
      prompt_cache_key: deriveCacheKey(provider.model, messages),
    };
    return { payload, addedKeys: ['prompt_cache_key'], strategy: 'openai' };
  }

  return null;
}

export {
  isCacheParamRejection,
  moonshotCacheEnabled,
  canonicalizeToolCallArgs,
  canonicalizeMessageToolCalls,
};

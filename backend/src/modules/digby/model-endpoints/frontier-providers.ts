/**
 * Frontier API providers — canonical presets, strict env-key allowlist, and
 * vendor protocol helpers for OpenAI, Anthropic, Google Gemini, and xAI.
 *
 * Pure ZERO-DEPENDENCY leaf (no DB, no config/env at import time — safe for
 * keyless Jest suites and validation schemas).
 *
 * Security contract:
 *  - `FRONTIER_API_KEY_ENV_KEYS` is a CLOSED allowlist of the four frontier
 *    vendor API keys. Endpoints bound to `settings.apiKeyEnv` may ONLY read
 *    one of these four env vars — never arbitrary process.env secrets such as
 *    JWT_SECRET or DATABASE_URL.
 *  - Key values are NEVER serialized in any API response; views carry only
 *    boolean presence (`envKeyPresent`) and the env var name (`envKey`).
 *
 * Roster policy contract (F1/F2):
 *  - Frontier endpoints carry `providerClass: 'frontier'` via provider-class.ts,
 *    so automatic pickers NEVER select them (`autoEligible: false`).
 *  - They populate the Reflection Council (`reflection-council.service.ts`)
 *    across vendors and are also explicitly selectable by admins in
 *    Account → Admin → Endpoints / Model roles.
 */

import type { ProviderClass as VendorProviderClass } from '../coding/provider-limits';
import { sovereignStrictMode } from '../platform/sovereign-strict';

export const FRONTIER_API_KEY_ENV_KEYS = [
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GOOGLE_GEMINI_API_KEY',
  'XAI_GROK_API_KEY',
] as const;

export type FrontierApiKeyEnvKey = (typeof FRONTIER_API_KEY_ENV_KEYS)[number];
export type FrontierProviderId = 'openai' | 'anthropic' | 'gemini' | 'xai';

export interface FrontierProviderPreset {
  id: FrontierProviderId;
  /** Default ModelEndpoint label when registered (prefixes `<label>:<modelId>`). */
  label: string;
  /** Human-readable vendor name for Admin UI. */
  name: string;
  /** Canonical OpenAI-compatible base URL (without trailing slash). */
  baseUrl: string;
  /** Allowlisted server env variable holding the vendor API key. */
  envKey: FrontierApiKeyEnvKey;
  /** Model family key (matches model-catalog.ts FAMILY_RULES). */
  family: string;
  /** Tool-cap provider class (matches provider-limits.ts). */
  providerClass: VendorProviderClass;
  /** Short operator hint shown in Admin → Endpoints. */
  description: string;
}

export const FRONTIER_PROVIDERS: readonly FrontierProviderPreset[] = [
  {
    id: 'openai',
    label: 'openai',
    name: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    envKey: 'OPENAI_API_KEY',
    family: 'gpt',
    providerClass: 'openai',
    description: 'OpenAI API (GPT-5 / GPT-6 / o-series)',
  },
  {
    id: 'anthropic',
    label: 'anthropic',
    name: 'Anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    envKey: 'ANTHROPIC_API_KEY',
    family: 'claude',
    providerClass: 'anthropic',
    description: 'Anthropic Claude API (OpenAI-compatible /v1/chat/completions)',
  },
  {
    id: 'gemini',
    label: 'gemini',
    name: 'Google Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    envKey: 'GOOGLE_GEMINI_API_KEY',
    family: 'gemini',
    providerClass: 'google',
    description: 'Google Gemini API (OpenAI-compatible /v1beta/openai)',
  },
  {
    id: 'xai',
    label: 'xai',
    name: 'xAI (Grok)',
    baseUrl: 'https://api.x.ai/v1',
    envKey: 'XAI_GROK_API_KEY',
    family: 'grok',
    providerClass: 'other',
    description: 'xAI API (Grok models)',
  },
];

export const FRONTIER_PROVIDER_IDS: readonly FrontierProviderId[] = FRONTIER_PROVIDERS.map(p => p.id);

const ENV_KEY_SET = new Set<string>(FRONTIER_API_KEY_ENV_KEYS);

/** Strict allowlist guard — only the 4 frontier API key env vars are ever accepted. */
export function isFrontierApiKeyEnv(value: unknown): value is FrontierApiKeyEnvKey {
  return typeof value === 'string' && ENV_KEY_SET.has(value);
}

/** Read an allowlisted frontier env key from `env`, trimmed; null when unset, not allowlisted, or blocked by SOVEREIGN_STRICT_MODE=1. */
export function resolveFrontierEnvKey(
  envKey: unknown,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (sovereignStrictMode(env)) return null;
  if (!isFrontierApiKeyEnv(envKey)) return null;
  const raw = String(env[envKey] ?? '').trim();
  return raw || null;
}

export function frontierProviderById(id: string | undefined | null): FrontierProviderPreset | undefined {
  const key = String(id ?? '').trim().toLowerCase();
  return FRONTIER_PROVIDERS.find(p => p.id === key);
}

function hostOf(baseUrl: string | undefined | null): string {
  try {
    return new URL(String(baseUrl ?? '').trim()).hostname.toLowerCase();
  } catch {
    return '';
  }
}

export function isAnthropicHost(baseUrl: string | undefined | null): boolean {
  return /(^|\.)anthropic\.com$/.test(hostOf(baseUrl));
}

export function frontierProviderForBaseUrl(baseUrl: string | undefined | null): FrontierProviderPreset | undefined {
  const host = hostOf(baseUrl);
  if (!host) return undefined;
  if (/(^|\.)openai\.com$/.test(host)) return frontierProviderById('openai');
  if (/(^|\.)anthropic\.com$/.test(host)) return frontierProviderById('anthropic');
  if (/^generativelanguage\.googleapis\.com$/.test(host)) return frontierProviderById('gemini');
  if (/(^|\.)x\.ai$/.test(host)) return frontierProviderById('xai');
  return undefined;
}

import { pickProviderKey } from '../coding/provider-key-pool';

/**
 * Auth headers for GET `<baseUrl>/models`.
 * Anthropic's `/v1/models` endpoint requires `x-api-key` + `anthropic-version`
 * (while its `/v1/chat/completions` OpenAI compatibility layer uses Bearer auth).
 */
export function endpointModelsHeaders(
  baseUrl: string,
  apiKey: string | null | undefined,
): Record<string, string> {
  const key = pickProviderKey(apiKey, baseUrl);
  if (!key) return {};
  if (isAnthropicHost(baseUrl)) {
    return {
      'x-api-key': key,
      'anthropic-version': '2023-06-01',
      Authorization: `Bearer ${key}`,
    };
  }
  return { Authorization: `Bearer ${key}` };
}

/**
 * OpenAI reasoning / GPT-5+ models reject `max_tokens` on `/chat/completions`
 * with HTTP 400: "Unsupported parameter: 'max_tokens' is not supported with
 * this model. Use 'max_completion_tokens' instead."
 */
export function isMaxCompletionTokensRejection(detail: string | undefined | null): boolean {
  const s = String(detail ?? '');
  if (!s) return false;
  return /max_tokens[^\n]{0,120}max_completion_tokens|use ['"`]?max_completion_tokens['"`]?/i.test(s);
}

/**
 * Non-chat-completions model IDs returned by frontier vendor `/models` routes
 * (audio, realtime, moderation, legacy completions, Responses-only `-pro` /
 * `-codex` routes, embeddings, image/video generators). Kept out of default
 * frontier chat registration and pushed to the back of connectivity auth walks.
 */
const NON_CHAT_COMPLETIONS_RE = /(?:^|[-_/.])(?:embed(?:ding)?|rerank|whisper|transcribe|asr|tts|audio|realtime|moderation|dall-e|gpt-image|chatgpt-image|imagen|veo|sora|babbage|davinci|instruct|computer-use|codex|aqa|robotics|deep-research|search-preview)(?:$|[-_/.])|^ft:/i;
const RESPONSES_ONLY_PRO_RE = /^(?:o[134]-pro|gpt-5(?:\.\d+)?-pro)(?:$|[-_])/i;

export function isNonChatCompletionsModelId(id: string): boolean {
  const s = String(id ?? '').trim();
  if (!s) return true;
  return NON_CHAT_COMPLETIONS_RE.test(s) || RESPONSES_ONLY_PRO_RE.test(s);
}

/**
 * Filter a frontier vendor's raw `/models` listing down to chat-completions
 * models for one-click registration (e.g., OpenAI's `/v1/models` returns 100+
 * routes including tts, whisper, dall-e, realtime, moderation, and Responses-only
 * `-pro` variants). Falls back to the raw list if every entry were filtered out.
 */
export function filterFrontierChatModels(
  providerId: FrontierProviderId,
  ids: readonly string[],
): string[] {
  const clean = [...new Set(ids.map(s => String(s ?? '').trim()).filter(Boolean))];
  if (!clean.length) return [];
  let filtered = clean.filter(id => !isNonChatCompletionsModelId(id));
  if (providerId === 'openai') {
    // Keep modern GPT-4+ / GPT-5+ / GPT-6+ / o-series / chatgpt chat models.
    const modern = filtered.filter(id => /(?:^|[-_/])(?:gpt-[4-9]|chatgpt|o[134])(?![0-9])/i.test(id));
    if (modern.length) filtered = modern;
  } else if (providerId === 'gemini') {
    const gem = filtered.filter(id => /gemini/i.test(id));
    if (gem.length) filtered = gem;
  } else if (providerId === 'anthropic') {
    const claude = filtered.filter(id => /claude/i.test(id));
    if (claude.length) filtered = claude;
  } else if (providerId === 'xai') {
    const grok = filtered.filter(id => /grok/i.test(id));
    if (grok.length) filtered = grok;
  }
  return filtered.length ? filtered : clean;
}

/**
 * Order chat-candidate model IDs for connectivity auth probing (first 3 tried)
 * so fast, standard `/chat/completions` models are probed before Responses-only,
 * realtime, audio, or codex routes on large vendor catalogs like OpenAI.
 * Leaves non-frontier endpoint lists in their exact original order.
 */
export function preferProbeChatOrder(baseUrl: string, ids: readonly string[]): string[] {
  if (!frontierProviderForBaseUrl(baseUrl)) return [...ids];
  const score = (id: string): number => {
    const low = id.toLowerCase();
    if (isNonChatCompletionsModelId(low)) return 100;
    // Prefer fast/cheap stable chat models for the 1-token auth probe.
    if (/(?:gpt-4o-mini|gpt-4\.1-mini|gpt-5-mini|gpt-5-nano|haiku|flash|mini|fast)/i.test(low)) return 0;
    if (/(?:claude-|gpt-[4-9]|gemini-|grok-)/i.test(low)) return 10;
    return 50;
  };
  return ids
    .map((id, i) => ({ id, i, s: score(id) }))
    .sort((a, b) => a.s - b.s || a.i - b.i)
    .map(x => x.id);
}

const GEMINI_MULTIMODAL_CHAT_RE = /(?:^|[/\-_])gemini-(?:1\.5|[2-9])(?:\.|-|$)/i;
const GEMINI_NON_VISION_RE = /(?:^|[/\-_.])(?:embed(?:ding)?|imagen|veo|tts|audio|aqa|rerank)(?:$|[/\-_.])/i;

/**
 * Resolve whether a registry model entry accepts image input.
 * Explicit `vision: true/false`, an admin's manual clear (`manualFlags`
 * containing `'vision'`), or a live capability-detect probe that proved
 * `vision: false` always win. Otherwise, modern Google Gemini chat models
 * (`gemini-1.5+`, `gemini-2+`, `gemini-3+`, `gemini-4+`) are natively
 * multimodal and default to vision-capable even before capability detection
 * has been run.
 */
export function entrySupportsVision(
  entry: {
    id: string;
    vision?: boolean;
    manualFlags?: readonly string[];
    detected?: { checks?: ReadonlyArray<{ capability?: string; ok?: boolean; value?: unknown }> };
  },
  kind: string = 'chat',
): boolean {
  if (entry.vision === true) return true;
  if (entry.vision === false) return false;
  if (Array.isArray(entry.manualFlags) && entry.manualFlags.includes('vision')) return false;
  if (entry.detected?.checks?.some((c) => c?.capability === 'vision' && c?.ok === true && c?.value === false)) return false;
  return kind === 'chat' && GEMINI_MULTIMODAL_CHAT_RE.test(entry.id) && !GEMINI_NON_VISION_RE.test(entry.id);
}

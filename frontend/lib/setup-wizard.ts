/**
 * setup-wizard — pure helpers, deployment presets, intelligent model-to-seat
 * auto-mapping, and optional .env snippet generation for the interactive
 * self-hosted Digby setup wizard (`/setup` and Account → Admin → Setup).
 *
 * React-free on purpose so every preset, classifier, seat plan, and readiness
 * rule can be exhaustively unit-tested without DOM boilerplate.
 */

import type { InstanceSetup, WebSearchProviderId } from '@/lib/api/digby';
import {
  heuristicModelKind,
  type EndpointModel,
  type EndpointModelKind,
  type FrontierProviderId,
} from '@/lib/api/model-endpoints';

export type SetupPresetId =
  | 'local_ollama'
  | 'selfhost_cluster'
  | 'sovereign_cql'
  | 'cloud_frontier'
  | 'hybrid_custom';

export interface EndpointQuickChip {
  id: string;
  label: string;
  endpointLabel: string;
  baseUrl: string;
  requiresKey: boolean;
  frontierProvider?: FrontierProviderId;
  hint: string;
}

export interface SetupPreset {
  id: SetupPresetId;
  title: string;
  subtitle: string;
  badge: string;
  description: string;
  defaultEndpointLabel: string;
  defaultBaseUrl: string;
  requiresApiKey: boolean;
  defaultSearchProvider: WebSearchProviderId | 'none';
  defaultDetectCapabilities: boolean;
  highlights: string[];
  quickChips: EndpointQuickChip[];
}

export const ENDPOINT_QUICK_CHIPS: Record<string, EndpointQuickChip> = {
  ollama: {
    id: 'ollama',
    label: 'Ollama',
    endpointLabel: 'ollama',
    baseUrl: 'http://host.docker.internal:11434/v1',
    requiresKey: false,
    hint: 'Local Ollama server on your host machine (port 11434).',
  },
  lmstudio: {
    id: 'lmstudio',
    label: 'LM Studio',
    endpointLabel: 'lm-studio',
    baseUrl: 'http://host.docker.internal:1234/v1',
    requiresKey: false,
    hint: 'LM Studio local OpenAI-compatible server (port 1234).',
  },
  vllm: {
    id: 'vllm',
    label: 'vLLM',
    endpointLabel: 'local-vllm',
    baseUrl: 'http://host.docker.internal:8000/v1',
    requiresKey: false,
    hint: 'OpenAI-compatible vLLM or SGLang inference server (port 8000).',
  },
  litellm: {
    id: 'litellm',
    label: 'LiteLLM Gateway',
    endpointLabel: 'litellm-gateway',
    baseUrl: 'http://host.docker.internal:4000/v1',
    requiresKey: true,
    hint: 'Multi-model LiteLLM proxy routing chat, vision, embeddings, and audio.',
  },
  cql: {
    id: 'cql',
    label: 'Canada Quant Labs',
    endpointLabel: 'api-cql',
    baseUrl: 'https://api.cql.ca/v1',
    requiresKey: true,
    hint: 'Canadian sovereign inference endpoint (Digby Dart 1, DeepSeek, Muse Glimmer).',
  },
  openai: {
    id: 'openai',
    label: 'OpenAI',
    endpointLabel: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    requiresKey: true,
    frontierProvider: 'openai',
    hint: 'OpenAI API (GPT-5, GPT-4o, embeddings, Whisper, TTS).',
  },
  anthropic: {
    id: 'anthropic',
    label: 'Anthropic',
    endpointLabel: 'anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    requiresKey: true,
    frontierProvider: 'anthropic',
    hint: 'Anthropic Claude API via OpenAI-compatible endpoint.',
  },
  gemini: {
    id: 'gemini',
    label: 'Google Gemini',
    endpointLabel: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    requiresKey: true,
    frontierProvider: 'gemini',
    hint: 'Google Gemini OpenAI-compatible endpoint.',
  },
  openrouter: {
    id: 'openrouter',
    label: 'OpenRouter',
    endpointLabel: 'openrouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    requiresKey: true,
    hint: 'Unified gateway to 200+ open-weight and frontier models.',
  },
  deepseek: {
    id: 'deepseek',
    label: 'DeepSeek',
    endpointLabel: 'deepseek',
    baseUrl: 'https://api.deepseek.com/v1',
    requiresKey: true,
    hint: 'DeepSeek direct API endpoint.',
  },
};

export const SETUP_PRESETS: readonly SetupPreset[] = [
  {
    id: 'local_ollama',
    title: 'Local Machine',
    subtitle: 'Ollama · LM Studio · llama.cpp',
    badge: '100% Private',
    description:
      'Run everything on your own Mac or Linux workstation with zero cloud API keys or external traffic.',
    defaultEndpointLabel: 'ollama',
    defaultBaseUrl: ENDPOINT_QUICK_CHIPS.ollama.baseUrl,
    requiresApiKey: false,
    defaultSearchProvider: 'none',
    defaultDetectCapabilities: true,
    highlights: [
      'Auto-discovers pulled local models',
      'Zero external cloud keys required',
      'Optional self-hosted SearXNG web search',
    ],
    quickChips: [
      ENDPOINT_QUICK_CHIPS.ollama,
      ENDPOINT_QUICK_CHIPS.lmstudio,
      ENDPOINT_QUICK_CHIPS.vllm,
    ],
  },
  {
    id: 'selfhost_cluster',
    title: 'Self-Hosted GPU Cluster',
    subtitle: 'LiteLLM · vLLM · SGLang',
    badge: 'Multi-Model',
    description:
      'Connect your on-prem GPU lab or LiteLLM gateway and auto-wire chat, coding, vision, embeddings, rerank, and audio seats in one pass.',
    defaultEndpointLabel: 'litellm-gateway',
    defaultBaseUrl: ENDPOINT_QUICK_CHIPS.litellm.baseUrl,
    requiresApiKey: true,
    defaultSearchProvider: 'searxng',
    defaultDetectCapabilities: true,
    highlights: [
      'Smart multi-model seat & checker pool mapping',
      'Auto-wires embeddings, reranker, ASR, TTS & decision models',
      'Live streaming & tool-calling probe before launch',
    ],
    quickChips: [
      ENDPOINT_QUICK_CHIPS.litellm,
      ENDPOINT_QUICK_CHIPS.vllm,
      ENDPOINT_QUICK_CHIPS.ollama,
    ],
  },
  {
    id: 'sovereign_cql',
    title: 'Canadian Sovereign API',
    subtitle: 'api.cql.ca · Sovereign Inference',
    badge: 'Canadian Hosted',
    description:
      'Zero-setup sovereign inference hosted in Canada — connect once with your API key and get chat, vision, grounding, and coding ready in seconds.',
    defaultEndpointLabel: 'api-cql',
    defaultBaseUrl: ENDPOINT_QUICK_CHIPS.cql.baseUrl,
    requiresApiKey: true,
    defaultSearchProvider: 'brave',
    defaultDetectCapabilities: false,
    highlights: [
      'Pre-configured for https://api.cql.ca/v1',
      '1M context window & vision ready out of the box',
      'No local GPU hardware required',
    ],
    quickChips: [ENDPOINT_QUICK_CHIPS.cql],
  },
  {
    id: 'cloud_frontier',
    title: 'Cloud APIs',
    subtitle: 'OpenAI · Anthropic · Gemini · OpenRouter',
    badge: 'Fastest Start',
    description:
      'Bring your own API key from OpenAI, Anthropic, Google Gemini, OpenRouter, or DeepSeek and start chatting in under 60 seconds.',
    defaultEndpointLabel: 'openrouter',
    defaultBaseUrl: ENDPOINT_QUICK_CHIPS.openrouter.baseUrl,
    requiresApiKey: true,
    defaultSearchProvider: 'brave',
    defaultDetectCapabilities: false,
    highlights: [
      'One-click presets for major API providers',
      'Auto-detects any keys already present in .env',
      'Clean per-seat customization anytime',
    ],
    quickChips: [
      ENDPOINT_QUICK_CHIPS.openai,
      ENDPOINT_QUICK_CHIPS.anthropic,
      ENDPOINT_QUICK_CHIPS.gemini,
      ENDPOINT_QUICK_CHIPS.openrouter,
      ENDPOINT_QUICK_CHIPS.deepseek,
    ],
  },
  {
    id: 'hybrid_custom',
    title: 'Custom & Advanced',
    subtitle: 'Any OpenAI-compatible server',
    badge: 'Full Control',
    description:
      'Fine-tune endpoint slugs, provider shapes, tool caps, per-seat fallbacks, autonomy switches, and optional .env integrations step by step.',
    defaultEndpointLabel: 'custom-llm',
    defaultBaseUrl: 'http://localhost:8000/v1',
    requiresApiKey: false,
    defaultSearchProvider: 'none',
    defaultDetectCapabilities: true,
    highlights: [
      'Custom endpoint URL, headers & tool cap',
      'Full per-seat primary + fallback blueprint',
      'Optional .env snippet generator for OAuth & TLS',
    ],
    quickChips: [
      ENDPOINT_QUICK_CHIPS.ollama,
      ENDPOINT_QUICK_CHIPS.vllm,
      ENDPOINT_QUICK_CHIPS.litellm,
      ENDPOINT_QUICK_CHIPS.openrouter,
      ENDPOINT_QUICK_CHIPS.openai,
    ],
  },
];

export function getSetupPreset(id: SetupPresetId): SetupPreset {
  return SETUP_PRESETS.find((p) => p.id === id) ?? SETUP_PRESETS[0];
}

export interface WizardStepMeta {
  index: number;
  id: 'preset' | 'models' | 'seats' | 'capabilities' | 'provision' | 'complete';
  label: string;
  shortLabel: string;
}

export const WIZARD_STEPS: readonly WizardStepMeta[] = [
  { index: 0, id: 'preset', label: 'Deployment preset', shortLabel: 'Preset' },
  { index: 1, id: 'models', label: 'Connect AI models', shortLabel: 'Models' },
  { index: 2, id: 'seats', label: 'Seat blueprint', shortLabel: 'Seats' },
  { index: 3, id: 'capabilities', label: 'Search & workspace', shortLabel: 'Capabilities' },
  { index: 4, id: 'provision', label: 'Review & provision', shortLabel: 'Provision' },
  { index: 5, id: 'complete', label: 'Ready to launch', shortLabel: 'Ready' },
];

/** Normalise an arbitrary label into a valid backend endpoint slug (`^[a-z0-9][a-z0-9-]{0,31}$`). */
export function slugifyEndpointLabel(raw: string, fallback = 'local-llm'): string {
  const cleaned = String(raw ?? '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/, '');
  return cleaned || fallback;
}

const VISION_ID_RE =
  /(vision|vl\b|-vl|llava|pixtral|gpt-4o|gpt-5|claude-3|claude-4|claude-5|gemini|digby-dart|muse-glimmer|qwen2\.?5-vl|qwen3\.?5|qwen3\.?6|qwen3\.?8|qwen4|glm-4v|glm-5|kimi|internvl|minicpm-v|mistral-small-3|gemma-3)/i;

const FAST_MODEL_RE =
  /(mini|nano|haiku|lite|fast|utility|small|turbo|tiny|1\.5b|3b|4b|7b|8b|9b|14b|digby-dart|(?<!deepseek-v4\.1-)flash)/i;

const FLAGSHIP_MODEL_RE =
  /(deepseek|opus|sonnet|gpt-5|gpt-4o|o3|o4|gemini-2\.5-pro|gemini-3|qwen4|qwen3\.8-max|qwen3\.7-max|glm-5\.3|glm-5\.4|kimi-k3|llama-3\.3-70b|70b|72b|120b|405b|glimmer)/i;

const PRIMARY_LEAD_RE =
  /(deepseek-v4|deepseek-r1|opus|sonnet|gpt-5(?![.-](mini|nano))|qwen4-max|glm-5\.4|kimi-k3)/i;

const MATRYOSHKA_ID_RE = /(qwen3-embed|text-embedding-3|nomic-embed|mxbai-embed)/i;

export interface ClassifiedModel {
  id: string;
  kind: EndpointModelKind;
  vision: boolean;
  matryoshka: boolean;
  fast: boolean;
  flagship: boolean;
  family: string;
}

/** Coarse model-family bucket so Checker & Reviewer seats prefer a genuinely distinct family from Lead. */
export function inferModelFamily(id: string): string {
  const s = id.toLowerCase();
  if (s.includes('deepseek')) return 'deepseek';
  if (s.includes('claude')) return 'claude';
  if (s.includes('gpt') || /\bo[134]\b/.test(s)) return 'openai';
  if (s.includes('gemini')) return 'gemini';
  if (s.includes('glimmer') || s.includes('muse')) return 'glimmer';
  if (s.includes('dart') || s.includes('digby')) return 'digby';
  if (s.includes('qwen')) return 'qwen';
  if (s.includes('glm')) return 'glm';
  if (s.includes('kimi') || s.includes('moonshot')) return 'kimi';
  if (s.includes('llama')) return 'llama';
  if (s.includes('mistral') || s.includes('mixtral')) return 'mistral';
  if (s.includes('gemma')) return 'gemma';
  if (s.includes('grok')) return 'grok';
  return s.replace(/[^a-z0-9]/g, '').slice(0, 12) || 'other';
}

export function classifyDiscoveredModel(
  id: string,
  existing?: Partial<EndpointModel>,
): ClassifiedModel {
  const kind: EndpointModelKind = existing?.kind ?? heuristicModelKind(id) ?? 'chat';
  const vision =
    kind === 'chat' && (existing?.vision === true || (existing?.vision !== false && VISION_ID_RE.test(id)));
  const matryoshka =
    kind === 'embeddings' && (existing?.matryoshka === true || MATRYOSHKA_ID_RE.test(id));
  return {
    id,
    kind,
    vision,
    matryoshka,
    fast: kind === 'chat' && FAST_MODEL_RE.test(id),
    flagship: kind === 'chat' && FLAGSHIP_MODEL_RE.test(id),
    family: inferModelFamily(id),
  };
}

/** Convert discovered model IDs into persisted EndpointModel entries with smart defaults. */
export function buildEndpointModelsPayload(
  selectedIds: string[],
  existingModels: EndpointModel[] = [],
): EndpointModel[] {
  const existingById = new Map(existingModels.map((m) => [m.id, m]));
  return selectedIds.map((id) => {
    const prev = existingById.get(id);
    const info = classifyDiscoveredModel(id, prev);
    const entry: EndpointModel = {
      ...(prev ?? {}),
      id,
      kind: info.kind,
    };
    if (info.kind === 'chat') {
      entry.coding = true;
      if (info.vision) entry.vision = true;
    }
    if (info.kind === 'embeddings' && info.matryoshka) {
      entry.matryoshka = true;
    }
    return entry;
  });
}

export interface AutoSeatPlan {
  /** Role key → "<endpointLabel>:<modelId>" */
  roles: Record<string, string>;
  /** Role key → "<endpointLabel>:<modelId>" */
  fallbacks: Record<string, string>;
  /** Autonomous Checker models pool (distinct non-lead models when available) */
  checkerPool: string[];
  /** Human-readable summary of auto-mapping decisions */
  notes: string[];
}

function scoreLeadCandidate(m: ClassifiedModel): number {
  let score = 0;
  if (PRIMARY_LEAD_RE.test(m.id)) score += 30;
  if (m.flagship) score += 40;
  if (!m.fast) score += 15;
  if (m.vision) score += 5;
  // Deprioritize tiny utility-named models as Lead when stronger models exist
  if (/utility|helper|decision/i.test(m.id)) score -= 30;
  return score;
}

function scoreFastCandidate(m: ClassifiedModel, leadId: string): number {
  let score = 0;
  if (m.fast) score += 35;
  if (/utility|helper|nano|1\.5b|3b|4b/i.test(m.id)) score += 25;
  else if (/mini|flash|7b|8b|dart/i.test(m.id)) score += 15;
  if (m.id !== leadId) score += 5;
  if (/decision/i.test(m.id)) score -= 25;
  return score;
}

/**
 * Given an endpoint label and its selected models, compute a complete, ready-to-serve
 * seat blueprint across chat, coding, checkers, vision, embeddings, rerank, audio,
 * and typed decisions. Works gracefully from 1 model up to full multi-model clusters.
 */
export function computeAutoSeatPlan(
  endpointLabel: string,
  models: EndpointModel[],
): AutoSeatPlan {
  const label = slugifyEndpointLabel(endpointLabel);
  const spec = (id: string) => `${label}:${id}`;
  const classified = models.map((m) => classifyDiscoveredModel(m.id, m));

  const chats = classified.filter((m) => m.kind === 'chat');
  const embeddings = classified.filter((m) => m.kind === 'embeddings');
  const rerankers = classified.filter((m) => m.kind === 'rerank');
  const asrs = classified.filter((m) => m.kind === 'asr');
  const ttss = classified.filter((m) => m.kind === 'tts');
  const decisions = classified.filter((m) => m.kind === 'decision');
  const images = classified.filter((m) => m.kind === 'image');
  const videos = classified.filter((m) => m.kind === 'video');

  const roles: Record<string, string> = {};
  const fallbacks: Record<string, string> = {};
  const checkerPool: string[] = [];
  const notes: string[] = [];

  if (chats.length > 0) {
    const sortedLead = [...chats].sort((a, b) => scoreLeadCandidate(b) - scoreLeadCandidate(a));
    const lead = sortedLead[0];

    // Prefer a distinct family for Checker & Code Reviewer
    const nonUtilityChats = sortedLead.filter((m) => !/utility|decision/i.test(m.id));
    const distinctChecker =
      nonUtilityChats.find((m) => m.id !== lead.id && m.family !== lead.family) ??
      nonUtilityChats.find((m) => m.id !== lead.id) ??
      null;
    const secondChecker =
      nonUtilityChats.find(
        (m) => m.id !== lead.id && m.id !== distinctChecker?.id && m.family !== lead.family,
      ) ??
      nonUtilityChats.find((m) => m.id !== lead.id && m.id !== distinctChecker?.id) ??
      null;

    const sortedFast = [...chats].sort(
      (a, b) => scoreFastCandidate(b, lead.id) - scoreFastCandidate(a, lead.id),
    );
    const fast = sortedFast[0] ?? lead;
    // Prefer a tool-capable quick model (not a pure tiny utility if a mid-size fast chat exists)
    const quick =
      nonUtilityChats.find((m) => m.fast && m.id !== lead.id) ??
      fast;

    const visionCandidates = chats.filter((m) => m.vision && !/utility|decision/i.test(m.id));
    const primaryVision =
      visionCandidates.find((m) => m.fast) ??
      visionCandidates[0] ??
      null;
    const fallbackVision =
      visionCandidates.find((m) => m.id !== primaryVision?.id) ?? null;

    // Core lead & coding seats
    roles.chat_orchestrator = spec(lead.id);
    roles.supervisor = spec(lead.id);
    roles.project_supervisor = spec(lead.id);
    roles.coding_default = spec(lead.id);
    roles.coding_architect = spec(lead.id);

    // Quick, utility, explorer & helper
    roles.chat_quick = spec(quick.id);
    roles.coding_explorer = spec(quick.id);
    roles.utility = spec(fast.id);
    roles.coding_helper = spec(fast.id);
    roles.kids = spec(quick.id);

    // Checkers & Reviewer (independent model family when available)
    if (distinctChecker) {
      roles.double_checker = spec(distinctChecker.id);
      roles.coding_reviewer = spec(distinctChecker.id);
      checkerPool.push(spec(distinctChecker.id));
      fallbacks.chat_orchestrator = spec(distinctChecker.id);
      fallbacks.supervisor = spec(distinctChecker.id);
      fallbacks.project_supervisor = spec(distinctChecker.id);
      fallbacks.coding_default = spec(distinctChecker.id);
      fallbacks.coding_architect = spec(distinctChecker.id);
      if (secondChecker) {
        roles.triple_checker = spec(secondChecker.id);
        checkerPool.push(spec(secondChecker.id));
        fallbacks.double_checker = spec(secondChecker.id);
        fallbacks.coding_reviewer = spec(secondChecker.id);
      } else {
        roles.triple_checker = spec(lead.id);
        fallbacks.double_checker = spec(lead.id);
        fallbacks.coding_reviewer = spec(lead.id);
      }
      notes.push(
        `Assigned ${lead.id} as Lead & Coding, with ${distinctChecker.id} as independent Checker & Code Reviewer.`,
      );
    } else {
      roles.double_checker = spec(lead.id);
      roles.coding_reviewer = spec(lead.id);
      notes.push(`Assigned ${lead.id} across Lead, Coding, Quick, and Utility seats.`);
    }

    if (fast.id !== lead.id) {
      fallbacks.utility = spec(lead.id);
      fallbacks.coding_helper = spec(lead.id);
    }
    if (quick.id !== fast.id) {
      fallbacks.chat_quick = spec(fast.id);
      fallbacks.coding_explorer = spec(fast.id);
    }

    // Vision & multimodal seats
    if (primaryVision) {
      roles.vision_describe = spec(primaryVision.id);
      roles.pdf_ocr = spec(primaryVision.id);
      roles.browser_agent = spec(primaryVision.id);
      roles.computer_vision = spec(primaryVision.id);
      roles.grounding = spec(primaryVision.id);
      if (fallbackVision) {
        fallbacks.vision_describe = spec(fallbackVision.id);
        fallbacks.pdf_ocr = spec(fallbackVision.id);
        fallbacks.browser_agent = spec(fallbackVision.id);
        fallbacks.computer_vision = spec(fallbackVision.id);
        fallbacks.grounding = spec(fallbackVision.id);
      }
      notes.push(`Mapped vision-capable ${primaryVision.id} to Image Reader, OCR, Browser Agent & Grounding.`);
    }
  }

  if (embeddings.length > 0) {
    roles.embeddings = spec(embeddings[0].id);
    notes.push(`Mapped ${embeddings[0].id} to Embeddings for file & memory search.`);
  }
  if (rerankers.length > 0) {
    roles.rerank = spec(rerankers[0].id);
    notes.push(`Mapped ${rerankers[0].id} to Reranker.`);
  }
  if (asrs.length > 0) {
    roles.asr = spec(asrs[0].id);
    notes.push(`Mapped ${asrs[0].id} to Speech-to-Text.`);
  }
  if (ttss.length > 0) {
    roles.tts = spec(ttss[0].id);
    notes.push(`Mapped ${ttss[0].id} to Text-to-Speech.`);
  }
  if (decisions.length > 0) {
    roles.decision = spec(decisions[0].id);
    notes.push(`Mapped ${decisions[0].id} to Decision Gate.`);
  }
  if (images.length > 0) {
    roles.image_generate = spec(images[0].id);
  }
  if (videos.length > 0) {
    roles.video_generate = spec(videos[0].id);
  }

  return { roles, fallbacks, checkerPool, notes };
}

const VISION_SEAT_KEYS = new Set(['vision_describe', 'pdf_ocr', 'computer_vision', 'grounding']);
const IMAGE_SEAT_KEYS = new Set(['image_generate']);
const VIDEO_SEAT_KEYS = new Set(['video_generate']);
const NON_CHAT_SEAT_KEYS = new Set(['embeddings', 'rerank', 'asr', 'tts', 'decision']);

function isSavedModelChatCapable(m: EndpointModel): boolean {
  if (m.unservable === true) return false;
  if (m.kind) return m.kind === 'chat';
  if (m.image === true || m.video === true || Boolean(m.decision)) return false;
  return m.coding !== false;
}

function isSavedModelCompatibleWithSeat(seatKey: string, m: EndpointModel): boolean {
  if (m.unservable === true) return false;
  if (IMAGE_SEAT_KEYS.has(seatKey)) return m.image === true;
  if (VIDEO_SEAT_KEYS.has(seatKey)) return m.video === true;
  if (NON_CHAT_SEAT_KEYS.has(seatKey)) return true;
  if (VISION_SEAT_KEYS.has(seatKey)) return isSavedModelChatCapable(m) && m.vision === true;
  return isSavedModelChatCapable(m);
}

/**
 * Rewrite `<oldLabel>:<modelId>` specs in roles, fallbacks, and checkerPool
 * when the operator renames an endpoint label during Step 2 so Step 3 never
 * keeps stale specs referencing the previous slug.
 */
export function rewriteSeatPlanEndpointLabel(
  oldLabel: string,
  newLabel: string,
  roles: Record<string, string>,
  fallbacks: Record<string, string>,
  checkerPool: string[],
): { roles: Record<string, string>; fallbacks: Record<string, string>; checkerPool: string[] } {
  const from = slugifyEndpointLabel(oldLabel);
  const to = slugifyEndpointLabel(newLabel);
  if (!from || !to || from === to) return { roles, fallbacks, checkerPool };
  const prefix = `${from}:`;
  const rewrite = (spec: string) => (spec.startsWith(prefix) ? `${to}:${spec.slice(prefix.length)}` : spec);

  const nextRoles: Record<string, string> = {};
  for (const [k, v] of Object.entries(roles)) nextRoles[k] = v ? rewrite(v) : v;
  const nextFallbacks: Record<string, string> = {};
  for (const [k, v] of Object.entries(fallbacks)) nextFallbacks[k] = v ? rewrite(v) : v;
  const nextCheckerPool = checkerPool.map(rewrite);

  return { roles: nextRoles, fallbacks: nextFallbacks, checkerPool: nextCheckerPool };
}

export interface ReconciledSeatPlan {
  roles: Record<string, string>;
  fallbacks: Record<string, string>;
  checkerPool: string[];
  /** Human-readable notes describing any seat swapped or skipped after live capability detection. */
  adjustments: string[];
}

/**
 * Reconcile a wizard seat blueprint against the endpoint's ACTUAL persisted
 * `EndpointModel[]` entries (for example right after `POST /detect` updates
 * `[vision]`, `[image]`, `[video]`, `kind`, or `unservable`).
 *
 * Prevents provisioning from deadlocking with a 400 when heuristic pre-mapping
 * assumed `[vision]` (or another optional flag) on a model whose live probe
 * returned `false`: incompatible optional seats are swapped to another
 * verified model on the same endpoint or cleanly omitted with a clear note.
 */
export function reconcileSeatPlanWithEndpointModels(input: {
  endpointLabel: string;
  models: EndpointModel[];
  roles: Record<string, string>;
  fallbacks: Record<string, string>;
  checkerPool: string[];
}): ReconciledSeatPlan {
  const label = slugifyEndpointLabel(input.endpointLabel);
  const prefix = `${label}:`;
  const byId = new Map(input.models.map((m) => [m.id, m]));
  const specOf = (id: string) => `${label}:${id}`;

  const verifiedVision = input.models.filter((m) => isSavedModelCompatibleWithSeat('vision_describe', m));
  const verifiedChats = input.models.filter((m) => isSavedModelChatCapable(m));
  const verifiedImages = input.models.filter((m) => isSavedModelCompatibleWithSeat('image_generate', m));
  const verifiedVideos = input.models.filter((m) => isSavedModelCompatibleWithSeat('video_generate', m));

  const roles: Record<string, string> = {};
  const fallbacks: Record<string, string> = {};
  const adjustments: string[] = [];
  const droppedVisionModels = new Set<string>();
  const swappedVisionNotes = new Set<string>();

  const findReplacement = (seatKey: string, excludeId?: string): EndpointModel | null => {
    const pool = VISION_SEAT_KEYS.has(seatKey)
      ? verifiedVision
      : IMAGE_SEAT_KEYS.has(seatKey)
        ? verifiedImages
        : VIDEO_SEAT_KEYS.has(seatKey)
          ? verifiedVideos
          : NON_CHAT_SEAT_KEYS.has(seatKey)
            ? []
            : verifiedChats;
    return pool.find((m) => m.id !== excludeId) ?? null;
  };

  for (const [seatKey, rawSpec] of Object.entries(input.roles)) {
    const spec = rawSpec?.trim();
    if (!spec) continue;
    if (!spec.startsWith(prefix)) {
      roles[seatKey] = spec;
      continue;
    }
    const modelId = spec.slice(prefix.length);
    const entry = byId.get(modelId);
    if (entry && isSavedModelCompatibleWithSeat(seatKey, entry)) {
      roles[seatKey] = spec;
      continue;
    }
    const replacement = findReplacement(seatKey, modelId);
    if (replacement) {
      roles[seatKey] = specOf(replacement.id);
      if (VISION_SEAT_KEYS.has(seatKey)) {
        swappedVisionNotes.add(`Vision seats switched to ${replacement.id} (${modelId} did not pass [vision] check).`);
      } else {
        adjustments.push(`Swapped ${seatKey} to ${replacement.id} (${modelId} was not eligible after detection).`);
      }
    } else if (VISION_SEAT_KEYS.has(seatKey)) {
      droppedVisionModels.add(modelId);
    } else {
      adjustments.push(`Skipped optional seat "${seatKey}" (${modelId} did not pass capability checks).`);
    }
  }

  for (const note of swappedVisionNotes) adjustments.push(note);
  if (droppedVisionModels.size > 0) {
    const names = [...droppedVisionModels].join(', ');
    adjustments.push(
      `Skipped Vision seats (${names} did not pass live [vision] detection — you can toggle [vision] later in Admin → Models & endpoints).`,
    );
  }

  for (const [seatKey, rawSpec] of Object.entries(input.fallbacks)) {
    const spec = rawSpec?.trim();
    if (!spec || !roles[seatKey] || spec === roles[seatKey]) continue;
    if (!spec.startsWith(prefix)) {
      fallbacks[seatKey] = spec;
      continue;
    }
    const modelId = spec.slice(prefix.length);
    const entry = byId.get(modelId);
    if (entry && isSavedModelCompatibleWithSeat(seatKey, entry)) {
      fallbacks[seatKey] = spec;
    } else {
      const replacement = findReplacement(seatKey, roles[seatKey].startsWith(prefix) ? roles[seatKey].slice(prefix.length) : undefined);
      if (replacement && specOf(replacement.id) !== roles[seatKey]) {
        fallbacks[seatKey] = specOf(replacement.id);
      }
    }
  }

  const checkerPool = input.checkerPool.filter((spec) => {
    if (!spec.startsWith(prefix)) return true;
    const entry = byId.get(spec.slice(prefix.length));
    return Boolean(entry && isSavedModelChatCapable(entry));
  });

  return { roles, fallbacks, checkerPool, adjustments };
}

export type OptionalEnvExtraId = 'google' | 'github' | 'microsoft' | 'telegram' | 'tls_domain';

export interface OptionalEnvExtraMeta {
  id: OptionalEnvExtraId;
  label: string;
  description: string;
  envVars: string[];
  oauthProvider?: string;
}

export const OPTIONAL_ENV_EXTRAS: readonly OptionalEnvExtraMeta[] = [
  {
    id: 'google',
    label: 'Google Workspace (Gmail, Calendar & Drive)',
    description: 'Connect Gmail, Calendar, Drive, and Docs via OAuth.',
    envVars: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'],
    oauthProvider: 'google',
  },
  {
    id: 'github',
    label: 'GitHub OAuth (Coding Sessions & PRs)',
    description: 'Let users connect GitHub repositories for coding lanes and PR workflows.',
    envVars: ['GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET', 'GITHUB_TOKEN_ENCRYPTION_KEY'],
    oauthProvider: 'github',
  },
  {
    id: 'microsoft',
    label: 'Microsoft 365 (Outlook, Calendar & OneDrive)',
    description: 'Connect Outlook mail, calendar, and OneDrive accounts.',
    envVars: ['MICROSOFT_CLIENT_ID', 'MICROSOFT_CLIENT_SECRET'],
    oauthProvider: 'microsoft',
  },
  {
    id: 'telegram',
    label: 'Telegram Bot Bridge',
    description: 'Chat with Digby directly from Telegram with webhook delivery.',
    envVars: ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_BOT_USERNAME', 'TELEGRAM_WEBHOOK_SECRET'],
  },
  {
    id: 'tls_domain',
    label: 'Custom Domain & HTTPS (Caddy TLS)',
    description: 'Expose your self-hosted instance securely on your own domain.',
    envVars: ['SELFHOST_PUBLIC_URL', 'COOKIE_SECURE'],
  },
];

/**
 * Generate a clean, copyable `.env` block for any optional env-only extras the
 * admin selected during Step 4. Uses placeholders only — never real values.
 */
export function buildOptionalEnvSnippet(
  selectedExtras: OptionalEnvExtraId[],
  publicUrl?: string | null,
): string {
  if (selectedExtras.length === 0) return '';
  const cleanOrigin = (publicUrl || 'https://digby.your-domain.com').replace(/\/+$/, '');
  const lines: string[] = [
    '# Optional Digby self-hosted integrations — add to .env, then run:',
    '#   docker compose -f docker-compose.selfhost.yml up -d',
    '',
  ];

  for (const id of selectedExtras) {
    if (id === 'google') {
      lines.push('# Google Workspace OAuth');
      lines.push(`# Callback URL: ${cleanOrigin}/api/digby/google/callback`);
      lines.push('GOOGLE_CLIENT_ID=<your-google-client-id>');
      lines.push('GOOGLE_CLIENT_SECRET=<your-google-client-secret>');
      lines.push('');
    } else if (id === 'github') {
      lines.push('# GitHub OAuth (Coding & Repositories)');
      lines.push(`# Callback URL: ${cleanOrigin}/api/digby/github/callback`);
      lines.push('GITHUB_CLIENT_ID=<your-github-client-id>');
      lines.push('GITHUB_CLIENT_SECRET=<your-github-client-secret>');
      lines.push('GITHUB_TOKEN_ENCRYPTION_KEY=<64-char-hex-key>');
      lines.push('');
    } else if (id === 'microsoft') {
      lines.push('# Microsoft 365 OAuth');
      lines.push(`# Callback URL: ${cleanOrigin}/api/digby/microsoft/callback`);
      lines.push('MICROSOFT_CLIENT_ID=<your-microsoft-client-id>');
      lines.push('MICROSOFT_CLIENT_SECRET=<your-microsoft-client-secret>');
      lines.push('');
    } else if (id === 'telegram') {
      lines.push('# Telegram Bot Bridge');
      lines.push(`# Webhook URL: ${cleanOrigin}/api/digby/telegram/webhook`);
      lines.push('TELEGRAM_BOT_TOKEN=<token-from-BotFather>');
      lines.push('TELEGRAM_BOT_USERNAME=<your_bot_username>');
      lines.push('TELEGRAM_WEBHOOK_SECRET=<random-secret>');
      lines.push('');
    } else if (id === 'tls_domain') {
      lines.push('# Custom Domain & HTTPS');
      lines.push(`SELFHOST_PUBLIC_URL=${cleanOrigin}`);
      lines.push('COOKIE_SECURE=true');
      lines.push('');
    }
  }

  return lines.join('\n').trim();
}

export const SETUP_WIZARD_BANNER_DISMISS_KEY = 'digby_setup_wizard_banner_dismissed_v1';

/**
 * Show the subtle first-run admin banner on the home screen ONLY when:
 *   1. The viewer is an admin on a self-hosted instance,
 *   2. At least one required setup item is still missing (e.g., lead_seat), and
 *   3. The admin has not dismissed the banner in this browser.
 */
export function shouldShowFirstRunSetupBanner(
  setup: InstanceSetup | null | undefined,
  dismissed: boolean,
): boolean {
  if (dismissed || !setup) return false;
  if (!setup.instance.selfHosted || !setup.viewer.admin) return false;
  return (setup.summary.missingRequired?.length ?? 0) > 0;
}

/**
 * Show the "Claim administrator & finish setup" home card when a signed-in
 * non-admin opens a freshly unpacked self-hosted instance that has NO usable
 * administrator yet.
 */
export function shouldShowClaimFirstAdminPrompt(
  setup: InstanceSetup | null | undefined,
  dismissed: boolean,
): boolean {
  if (dismissed || !setup) return false;
  if (!setup.instance.selfHosted || setup.viewer.admin) return false;
  return setup.bootstrap?.hasAdmin === false;
}

/**
 * True when a newly authenticated self-host admin (or first user on an
 * unclaimed self-hosted instance) should be guided straight into `/setup`.
 */
export function shouldAutoLaunchSetupWizard(
  setup: InstanceSetup | null | undefined,
): boolean {
  if (!setup?.instance.selfHosted) return false;
  if (setup.viewer.admin) {
    return (setup.summary.missingRequired?.length ?? 0) > 0;
  }
  return setup.bootstrap?.hasAdmin === false;
}

/** Primary seats surfaced directly on Step 3 (with specialized seats inside Advanced). */
export interface WizardSeatCardMeta {
  key: string;
  label: string;
  description: string;
  group: 'primary' | 'advanced';
  kindFilter: 'chat' | 'vision' | 'embeddings' | 'rerank' | 'asr' | 'tts' | 'decision';
}

export const WIZARD_SEAT_CARDS: readonly WizardSeatCardMeta[] = [
  {
    key: 'chat_orchestrator',
    label: 'Digby Lead',
    description: 'Primary conversational & reasoning model for every chat.',
    group: 'primary',
    kindFilter: 'chat',
  },
  {
    key: 'coding_default',
    label: 'Coding Agent',
    description: 'Writes code, runs tests, and manages repository sessions.',
    group: 'primary',
    kindFilter: 'chat',
  },
  {
    key: 'chat_quick',
    label: 'Quick Answers',
    description: 'Fast lookups, definitions, and quick checks.',
    group: 'primary',
    kindFilter: 'chat',
  },
  {
    key: 'double_checker',
    label: 'Autonomous Checker',
    description: 'Independent second model for verification and code review.',
    group: 'primary',
    kindFilter: 'chat',
  },
  {
    key: 'utility',
    label: 'Utility & Memory',
    description: 'Chat titles, memory extraction, and background helpers.',
    group: 'primary',
    kindFilter: 'chat',
  },
  {
    key: 'vision_describe',
    label: 'Vision & OCR',
    description: 'Reads attached images, screenshots, and scanned PDFs.',
    group: 'primary',
    kindFilter: 'vision',
  },
  {
    key: 'embeddings',
    label: 'Embeddings',
    description: 'Vector indexing for uploaded files and semantic memory.',
    group: 'advanced',
    kindFilter: 'embeddings',
  },
  {
    key: 'rerank',
    label: 'Reranker',
    description: 'Re-scores retrieved passages for higher recall accuracy.',
    group: 'advanced',
    kindFilter: 'rerank',
  },
  {
    key: 'asr',
    label: 'Speech-to-Text (ASR)',
    description: 'Transcribes voice dictation and audio clips.',
    group: 'advanced',
    kindFilter: 'asr',
  },
  {
    key: 'tts',
    label: 'Text-to-Speech (TTS)',
    description: 'Reads assistant replies aloud.',
    group: 'advanced',
    kindFilter: 'tts',
  },
  {
    key: 'decision',
    label: 'Decision Gate',
    description: 'Typed-decision model for fast structured routing.',
    group: 'advanced',
    kindFilter: 'decision',
  },
  {
    key: 'coding_reviewer',
    label: 'Code Reviewer',
    description: 'Reviews diffs independently from the Coding Agent.',
    group: 'advanced',
    kindFilter: 'chat',
  },
  {
    key: 'supervisor',
    label: 'Fleet Supervisor',
    description: 'Coordinates autonomous multi-lane background work.',
    group: 'advanced',
    kindFilter: 'chat',
  },
  {
    key: 'kids',
    label: 'Digby Kids',
    description: 'Serves child sub-accounts with age-appropriate guardrails.',
    group: 'advanced',
    kindFilter: 'chat',
  },
];

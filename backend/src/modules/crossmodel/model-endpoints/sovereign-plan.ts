/**
 * Sovereign endpoint PLAN (Gap-Closure Roadmap SEC-2) — pure: env → the
 * self-hosted endpoints to register and the seat each model serves.
 *
 * One OpenAI-compatible base URL (vLLM, SGLang, LiteLLM, Ollama's /v1…) is the
 * whole configuration for the common case:
 *
 *   MODEL_PROFILE=sovereign
 *   SOVEREIGN_BASE_URL=http://vllm:8000/v1
 *   SOVEREIGN_CHAT_MODEL=<served chat model id>
 *
 * Optional per-capability models, each served by SOVEREIGN_BASE_URL unless its
 * own SOVEREIGN_<KIND>_BASE_URL (and optional SOVEREIGN_<KIND>_API_KEY) is set —
 * vLLM serves one model per server, so separate URLs are normal:
 *
 *   SOVEREIGN_FAST_MODEL         background utility + The Helper (default: chat model)
 *   SOVEREIGN_VISION_MODEL       image reader, PDF OCR, computer-use vision
 *                                (default: the chat model when SOVEREIGN_CHAT_VISION=1)
 *   SOVEREIGN_EMBEDDINGS_MODEL   RAG/memory embeddings — must return 1536 dims, or set
 *                                SOVEREIGN_EMBEDDINGS_MATRYOSHKA=1 for an MRL model with more
 *   SOVEREIGN_RERANK_MODEL       RAG reranker
 *   SOVEREIGN_ASR_MODEL          speech-to-text (default: the bundled local STT service)
 *   SOVEREIGN_TTS_MODEL          text-to-speech
 *   SOVEREIGN_IMAGE_MODEL        image generation (POST /images/generations)
 *   SOVEREIGN_VIDEO_MODEL        video generation (OpenAI Videos API)
 *
 * Nothing here touches the network or the database: sovereign-endpoint.ts turns
 * the plan into registry rows at boot, and model-roles.service reads
 * sovereignRoleDefault() so an UNSET seat runs the self-hosted model instead of
 * a vendor built-in. An admin's explicit seat assignment always wins.
 */
import type { EndpointModelEntry, EndpointModelKind } from './model-endpoints.service';
import { isSovereignProfile } from '../../../config/model-profile';

export type SovereignCapability =
  | 'chat' | 'fast' | 'vision' | 'embeddings' | 'rerank' | 'asr' | 'tts' | 'image' | 'video';

export const SOVEREIGN_CAPABILITIES: readonly SovereignCapability[] = [
  'chat', 'fast', 'vision', 'embeddings', 'rerank', 'asr', 'tts', 'image', 'video',
];

/** The reserved registry label of the primary env-managed endpoint. */
export const SOVEREIGN_LABEL = 'sovereign';

export interface SovereignEndpointPlan {
  label: string;
  baseUrl: string;
  apiKey: string;
  models: EndpointModelEntry[];
}

export interface SovereignPlan {
  endpoints: SovereignEndpointPlan[];
  /** capability → '<label>:<modelId>' run spec */
  specs: Partial<Record<SovereignCapability, string>>;
}

const KIND_OF: Record<SovereignCapability, EndpointModelKind> = {
  chat: 'chat', fast: 'chat', vision: 'chat',
  embeddings: 'embeddings', rerank: 'rerank', asr: 'asr', tts: 'tts', image: 'image', video: 'video',
};

const envKey = (cap: SovereignCapability, suffix: 'MODEL' | 'BASE_URL' | 'API_KEY') =>
  `SOVEREIGN_${cap.toUpperCase()}_${suffix}`;

const truthy = (v: unknown) => ['1', 'true', 'yes', 'on'].includes(String(v ?? '').trim().toLowerCase());

function trimSlash(u: string): string { return u.trim().replace(/\/+$/, ''); }

/** Pure: read the SOVEREIGN_* env into endpoints + per-capability specs. */
export function buildSovereignPlan(env: NodeJS.ProcessEnv = process.env): SovereignPlan {
  const defaultBase = trimSlash(String(env.SOVEREIGN_BASE_URL ?? ''));
  const defaultKey = String(env.SOVEREIGN_API_KEY ?? '').trim();
  const chatVision = truthy(env.SOVEREIGN_CHAT_VISION);

  const wanted: Array<{ cap: SovereignCapability; id: string; baseUrl: string; apiKey: string }> = [];
  for (const cap of SOVEREIGN_CAPABILITIES) {
    let id = String(env[envKey(cap, 'MODEL')] ?? '').trim();
    const chatId = String(env.SOVEREIGN_CHAT_MODEL ?? '').trim();
    if (!id && cap === 'fast') id = chatId;
    if (!id && cap === 'vision' && chatVision) id = chatId;
    if (!id) continue;
    const ownBase = trimSlash(String(env[envKey(cap, 'BASE_URL')] ?? ''));
    // A defaulted fast/vision model rides the chat model's server.
    const inheritsChat = (cap === 'fast' || cap === 'vision') && !String(env[envKey(cap, 'MODEL')] ?? '').trim();
    const baseUrl = ownBase || (inheritsChat ? trimSlash(String(env.SOVEREIGN_CHAT_BASE_URL ?? '')) : '') || defaultBase;
    if (!baseUrl) continue;
    const apiKey = String(env[envKey(cap, 'API_KEY')] ?? '').trim()
      || (inheritsChat ? String(env.SOVEREIGN_CHAT_API_KEY ?? '').trim() : '')
      || defaultKey;
    wanted.push({ cap, id, baseUrl, apiKey });
  }

  // One registry endpoint per distinct (baseUrl, apiKey). The group that holds
  // the chat model (else the first group) is the reserved `sovereign` label.
  const groups: Array<{ baseUrl: string; apiKey: string; caps: SovereignCapability[]; models: Map<string, EndpointModelEntry> }> = [];
  for (const w of wanted) {
    let g = groups.find(x => x.baseUrl === w.baseUrl && x.apiKey === w.apiKey);
    if (!g) { g = { baseUrl: w.baseUrl, apiKey: w.apiKey, caps: [], models: new Map() }; groups.push(g); }
    g.caps.push(w.cap);
    const kind = KIND_OF[w.cap];
    const prev = g.models.get(w.id);
    const entry: EndpointModelEntry = prev ? { ...prev } : { id: w.id, kind };
    if (w.cap === 'vision' || (w.cap === 'chat' && chatVision)) entry.vision = true;
    if (w.cap === 'embeddings' && truthy(env.SOVEREIGN_EMBEDDINGS_MATRYOSHKA)) entry.matryoshka = true;
    if (w.cap === 'image') entry.image = true;
    if (w.cap === 'video') entry.video = true;
    // The same id asked for two different KINDS on one server is an operator
    // error we cannot represent in one entry — the first kind wins.
    g.models.set(w.id, entry);
  }
  const primaryIdx = Math.max(0, groups.findIndex(g => g.caps.includes('chat')));
  const usedLabels = new Set<string>();
  const endpoints: SovereignEndpointPlan[] = groups.map((g, i) => {
    let label = i === primaryIdx ? SOVEREIGN_LABEL : `${SOVEREIGN_LABEL}-${g.caps[0]}`;
    for (let n = 2; usedLabels.has(label); n++) label = `${SOVEREIGN_LABEL}-${g.caps[0]}-${n}`;
    usedLabels.add(label);
    return { label, baseUrl: g.baseUrl, apiKey: g.apiKey, models: [...g.models.values()] };
  });

  const specs: SovereignPlan['specs'] = {};
  for (const w of wanted) {
    const idx = groups.findIndex(x => x.baseUrl === w.baseUrl && x.apiKey === w.apiKey);
    specs[w.cap] = `${endpoints[idx].label}:${w.id}`;
  }
  return { endpoints, specs };
}

/**
 * Which capability serves each seat in sovereign mode. Seats that INHERIT
 * another seat (chat_quick, project_supervisor, coding_reviewer) or default to
 * the lane's own model (coding_architect, coding_explorer) are deliberately
 * absent — they keep following their parent, which is now sovereign. The
 * decision seat stays unset: it needs a typed-decision endpoint, and without
 * one the harness gates fall back to their deterministic rules.
 */
export const SOVEREIGN_SEAT_CAPABILITY: Readonly<Record<string, SovereignCapability>> = {
  chat_orchestrator: 'chat',
  supervisor: 'chat',
  double_checker: 'chat',
  triple_checker: 'chat',
  coding_default: 'chat',
  browser_agent: 'chat',
  kids: 'chat',
  coding_helper: 'fast',
  utility: 'fast',
  vision_describe: 'vision',
  pdf_ocr: 'vision',
  computer_vision: 'vision',
  embeddings: 'embeddings',
  rerank: 'rerank',
  asr: 'asr',
  tts: 'tts',
  image_generate: 'image',
  video_generate: 'video',
};

let memo: { key: string; plan: SovereignPlan } | null = null;
function planFromProcessEnv(): SovereignPlan {
  const key = Object.keys(process.env)
    .filter(k => k.startsWith('SOVEREIGN_'))
    .sort()
    .map(k => `${k}=${process.env[k]}`)
    .join('\n');
  if (!memo || memo.key !== key) memo = { key, plan: buildSovereignPlan(process.env) };
  return memo.plan;
}

/**
 * The sovereign default for a seat — a '<label>:<modelId>' spec — or null when
 * the profile is not sovereign, the seat has no sovereign mapping, or the
 * operator did not configure that capability (the seat then keeps its normal
 * resolution, and with the vendor keys stripped a vendor built-in is simply
 * unservable rather than reachable).
 */
export function sovereignRoleDefault(roleKey: string): string | null {
  if (!isSovereignProfile()) return null;
  const cap = SOVEREIGN_SEAT_CAPABILITY[roleKey];
  if (!cap) return null;
  return planFromProcessEnv().specs[cap] ?? null;
}

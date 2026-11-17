/**
 * Video generation — the "Video generator" SEAT's runtime (owner ask
 * 2026-11-16: "add a video generation model as an option for the endpoints and
 * for the framework architecture and agents understand how to use it and also
 * display videos in chat ui"). The generate_video tool, POST
 * /api/crossmodel/videos/generate and the admin Test button all call
 * `generateVideo` here.
 *
 * A LEAF like image-generate.ts / speech.ts: axios + logger are the only
 * static imports; the seat config and the endpoint registry are
 * dynamic-imported so model-roles.service may dynamic-import THIS module
 * (servability + Test) without a cycle.
 *
 * ── WHY EVERY VIDEO PROVIDER IS ASYNC ────────────────────────────────────────
 * A still takes seconds; a clip takes MINUTES. Every provider here answers the
 * SUBMIT with a job handle and the clip arrives on a status route:
 *   - DashScope native (the same host speech.ts / image-generate.ts use):
 *     POST {DASHSCOPE_BASE}/services/aigc/video-generation/video-synthesis with
 *     header `X-DashScope-Async: enable`, body { model, input:{prompt,img_url?},
 *     parameters:{ size 'W*H', duration, prompt_extend, watermark:false } } →
 *     { output: { task_id, task_status } }; then GET {DASHSCOPE_BASE}/tasks/{id}
 *     until output.task_status is SUCCEEDED (output.video_url) / FAILED /
 *     CANCELED. The URL is a SIGNED URL valid ~24 h — downloaded inside the
 *     call, never persisted.
 *   - Z.AI built-ins: POST {ZAI_BASE}/videos/generations → { id, task_status:
 *     'PROCESSING' }; GET {ZAI_BASE}/async-result/{id} until task_status is
 *     SUCCESS (video_result[0].url) / FAIL.
 *   - Any registry endpoint model flagged [video]: the **OpenAI Videos API**
 *     (what LiteLLM 1.92+ routes at POST /v1/videos, and what a self-hosted
 *     Pika-H3-Flex / Sora-compatible shim serves):
 *       POST {base}/videos  { model, prompt, seconds: "5", size: 'WxH' }
 *         → { id, status: 'queued' }        (asynchronous by contract)
 *       GET  {base}/videos/{id}             until status 'completed' | 'failed'
 *       GET  {base}/videos/{id}/content     → the mp4 bytes
 *     `seconds` is sent as a STRING (the OpenAI Videos object types it as a
 *     string; a numeric reply from a proxy 500s the client's own validation —
 *     measured on LiteLLM 1.92.0). A backend that instead answers a SYNC
 *     { data: [{ b64_json | url }] }, or the older {base}/videos/generations
 *     shape, is also accepted: a 404/405 on {base}/videos retries
 *     {base}/videos/generations once, and the status/derived URLs follow the
 *     route that actually accepted the submit.
 *
 * The clip lands with whatever the provider produced — a Pika-H3-Flex render
 * carries synchronized stereo audio in the same mp4, and nothing here strips
 * it (the chat player and Files both play the stored file as-is).
 *
 * CHAIN (first servable leg wins; deduplicated): the seat's effective model →
 * the admin's custom fallback → VIDEO_BUILT_IN_CHAIN (wan2.7-t2v-flash, the
 * same-key high-RPM absorber → cogvideox-3, a DIFFERENT vendor = the
 * provider-outage hedge). Keyless built-ins are skipped naming the env var; a
 * 429 with Retry-After ≤ 5 s waits once; a content-safety refusal stops the
 * chain — no cascade of paid attempts. `spec` pins exactly ONE leg (the admin
 * probe); `probe` picks the smallest size and the shortest duration.
 *
 * IMAGE-TO-VIDEO: a reference still rides `input.img_url` on a DashScope
 * animate-capable leg (wan2.7-i2v) or `image_url` on Z.AI / a custom leg whose
 * registry entry is flagged [animate]. A leg that cannot animate is not in the
 * run set when a reference is present; when NO animate-capable leg is
 * servable, the call is refused honestly (never a silent text-only render of
 * "animate this picture").
 *
 * BUDGET: one call may run up to VIDEO_TOTAL_BUDGET_MS (10 min) across all
 * legs; the whole-call deadline is the polling ceiling, so no single request
 * hangs. This stays under the agent tool's 15-min hard race
 * (coding/agent.ts TOOL_HARD_TIMEOUT_MS).
 *
 * KEY HYGIENE: no request body or header is ever logged (bodies carry base64
 * stills); warn lines carry model / provider / HTTP status / a key-scrubbed
 * message; an axios error's `.config` (Authorization + body) is never
 * stringified.
 */

import axios from 'axios';
import logger from '../../utils/logger';

const DASHSCOPE_BASE = 'https://dashscope-intl.aliyuncs.com/api/v1';
const ZAI_BASE_URL = 'https://api.z.ai/api/paas/v4';

/** The seat key (model-roles.service ModelRoleKey). */
export const VIDEO_GENERATE_ROLE = 'video_generate' as const;
/** The seat's built-in default — mirrored by MODEL_ROLES (drift-pinned in model-roles.service.test.ts). */
export const VIDEO_DEFAULT_MODEL = 'wan2.7-t2v';

export type VideoAspect = 'landscape' | 'portrait' | 'square';
export const VIDEO_ASPECTS: readonly VideoAspect[] = ['landscape', 'portrait', 'square'];
export type VideoProvider = 'dashscope' | 'zai' | 'custom';
export type VideoMime = 'video/mp4' | 'video/webm' | 'video/quicktime';
/** 'none' = text-to-video; 'native' = the still was the FIRST frame (image-to-video). */
export type VideoReferenceMode = 'none' | 'native';

/** Shortest / longest clip the providers accept (seconds). */
export const VIDEO_MIN_DURATION_SEC = 4;
/** 15 s: the ceiling a self-hosted omni model serves (Pika-H3-Flex: 5/10/15 s).
 *  Built-ins clamp to their own shorter lists — see VIDEO_BUILT_INS.durations. */
export const VIDEO_MAX_DURATION_SEC = 15;
export const VIDEO_DEFAULT_DURATION_SEC = 5;

export interface GenerateVideoInput {
  prompt: string;
  /** Shape; default landscape (16:9). */
  aspect?: VideoAspect;
  /** Clip length in seconds, clamped [VIDEO_MIN_DURATION_SEC, VIDEO_MAX_DURATION_SEC]; default 5. */
  duration?: number;
  /** A still to animate (image-to-video). Only animate-capable legs run it. */
  reference?: { bytes: Buffer; mimeType: string; name?: string };
  /** Pin exactly ONE leg (a built-in id or '<label>:<modelId>') — the admin probe. Empty = the seat chain. */
  spec?: string;
  /** Smallest size + shortest duration — the admin Test button. */
  probe?: boolean;
  /** Total wall-clock budget for the call (all legs); default VIDEO_TOTAL_BUDGET_MS. */
  timeoutMs?: number;
}

export interface GeneratedVideo {
  bytes: Buffer;
  mimeType: VideoMime;
  /** Provider-reported pixel size when it tells us; otherwise undefined. */
  width?: number;
  height?: number;
  /** Clip length the provider says it produced (seconds), when reported. */
  durationSec?: number;
  /** The provider's model id that served. */
  model: string;
  provider: VideoProvider;
  /** The seat/leg spec that served (built-in id or '<label>:<modelId>'). */
  spec: string;
  latencyMs: number;
  referenceMode: VideoReferenceMode;
  /**
   * When the SERVING leg is not the SEAT's effective spec (specs[0]), this
   * names the seat's effective spec. Present ONLY on a substituted serve — the
   * generate_video tool result, the `video_generation` loop_metric and the
   * REST response all read it, so a fallback serve is never a silent swap.
   */
  substitutedFor?: string;
  /** The failure class of the leg named above: 'timeout' | 'provider', or
   *  'unavailable' when it never resolved as a runnable leg. */
  substitutionReason?: 'timeout' | 'provider' | 'unavailable';
}

/** One line naming what the owner's seat picked vs what actually served. */
export function describeVideoSubstitution(v: GeneratedVideo): string {
  if (!v.substitutedFor) return '';
  const reason = v.substitutionReason === 'timeout' ? 'timed out' : v.substitutionReason === 'unavailable' ? 'was unavailable' : 'failed';
  return `served by ${v.spec} (fallback) — the seated model ${v.substitutedFor} ${reason} before the clip was rendered`;
}

export type VideoGenerationErrorCode = 'unconfigured' | 'refused' | 'provider' | 'timeout' | 'no-animate-leg';

export class VideoGenerationError extends Error {
  constructor(public readonly code: VideoGenerationErrorCode, message: string) {
    super(message);
    this.name = 'VideoGenerationError';
    Object.setPrototypeOf(this, VideoGenerationError.prototype);
  }
}

export interface VideoBuiltIn {
  provider: 'dashscope' | 'zai';
  envKey: 'DASHSCOPE_API_KEY' | 'ZAI_API_KEY';
  /** Accepts a still as the first frame (image-to-video). */
  animate: boolean;
  /** Per-aspect size string in the provider's grammar ('W*H' DashScope, 'WxH' Z.AI). */
  sizes: Record<VideoAspect, string>;
  /** The size the admin probe requests (smallest the model accepts). */
  probeSize: string;
  /** Durations the model accepts (seconds). */
  durations: readonly number[];
  /** Per-request timeout — a clip takes minutes, so these are large on purpose. */
  timeoutMs: number;
  retries: number;
  /** For the admin model map (read-only). */
  price: string;
  rpm?: number;
  notes: string;
}

const DASHSCOPE_SIZES: Record<VideoAspect, string> = {
  landscape: '1280*720', portrait: '720*1280', square: '960*960',
};
const ZAI_SIZES: Record<VideoAspect, string> = {
  landscape: '1920x1080', portrait: '1080x1920', square: '1024x1024',
};
/**
 * Custom (registry) video legs: the sizes a self-hosted omni model actually
 * SERVES. A Pika-H3-Flex-class pipeline rejects an arbitrary (w, h) pair and
 * snaps to its named ratios (21:9 / 16:9 / 4:3 / 1:1 / 3:4 / 9:16, short edge
 * 768, area ≤ 768×1344) — and it has NO 480p path, so a "small" probe is the
 * SMALLEST-AREA served canvas (1:1 at 768²), not a 640×360. Sending a served
 * ratio keeps any shim from silently re-snapping a request.
 */
const CUSTOM_SIZES: Record<VideoAspect, string> = {
  landscape: '1344x768', portrait: '768x1344', square: '768x768',
};
const CUSTOM_PROBE_SIZE = '768x768';
/** Durations a custom leg offers: the omni-model grid (Pika: 5/10/15 s). */
const CUSTOM_DURATIONS: readonly number[] = [5, 10, 15];

/**
 * Every built-in the seat offers, mirroring the naming/versioning style of the
 * image lineup (qwen-image-3.0, wan2.7-image, glm-5.3). Keys ==
 * model-roles VIDEO_BUILT_IN_OPTIONS (drift-pinned). The premium tiers
 * (wan2.7-t2v-pro, cogvideox-3-pro) are deliberately NOT offered.
 */
export const VIDEO_BUILT_INS: Record<string, VideoBuiltIn> = {
  'wan2.7-t2v': {
    provider: 'dashscope', envKey: 'DASHSCOPE_API_KEY', animate: false, sizes: DASHSCOPE_SIZES, probeSize: '832*480',
    durations: [5, 10], timeoutMs: 300_000, retries: 0, price: '$0.05 / second (5 s ≈ $0.25)', rpm: 20,
    notes: 'text-to-video; 5 s 720p ≈ 90 s render, 1080p ≈ 3 min; native sync-quality output, watermark off',
  },
  'wan2.7-i2v': {
    provider: 'dashscope', envKey: 'DASHSCOPE_API_KEY', animate: true, sizes: DASHSCOPE_SIZES, probeSize: '832*480',
    durations: [5, 10], timeoutMs: 300_000, retries: 0, price: '$0.05 / second', rpm: 20,
    notes: 'image-to-video: the attached still is the FIRST frame and the prompt describes the motion; also renders text-to-video when no still is given',
  },
  'wan2.7-t2v-flash': {
    provider: 'dashscope', envKey: 'DASHSCOPE_API_KEY', animate: false, sizes: DASHSCOPE_SIZES, probeSize: '832*480',
    durations: [5], timeoutMs: 240_000, retries: 0, price: '$0.02 / second (5 s ≈ $0.10)', rpm: 120,
    notes: 'cheapest fast tier; 5 s only; the same-key high-RPM fallback for wan2.7-t2v',
  },
  'cogvideox-3': {
    provider: 'zai', envKey: 'ZAI_API_KEY', animate: true, sizes: ZAI_SIZES, probeSize: '1280x720',
    durations: [5, 10], timeoutMs: 420_000, retries: 1, price: '$0.04 / second', rpm: 10,
    notes: 'different vendor from DashScope (the provider-outage hedge); 5–10 s, 1080p; also animates a still',
  },
};
export const VIDEO_BUILT_IN_IDS: readonly string[] = Object.keys(VIDEO_BUILT_INS);
/** The built-in fallback order appended after the seat model + its custom fallback. */
export const VIDEO_BUILT_IN_CHAIN: readonly string[] = ['wan2.7-t2v-flash', 'cogvideox-3'];
/** Animate-capable legs appended when a REFERENCE still is present and the seat chain has none. */
export const VIDEO_ANIMATE_FALLBACK_CHAIN: readonly string[] = ['wan2.7-i2v', 'cogvideox-3'];

/** Total wall-clock budget for one generateVideo call across all legs (10 min). */
export const VIDEO_TOTAL_BUDGET_MS = 600_000;
/** Hard ceiling on the whole-call budget (12 min — real margin under the agent tool's 15-min race). */
export const VIDEO_CALL_BUDGET_MAX_MS = 720_000;
/** The admin Test button's budget: a 5 s 480p clip is the cheapest honest proof. */
export const VIDEO_PROBE_TIMEOUT_MS = 300_000;
export function videoProbeTimeoutMs(): number {
  const n = Number(process.env.VIDEO_PROBE_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? Math.min(600_000, Math.max(120_000, Math.floor(n))) : VIDEO_PROBE_TIMEOUT_MS;
}
export const VIDEO_PROBE_PROMPT = 'Digby connection test: a single blue circle slowly rotating on a plain white background';
/** A leg is not started with less than this left of the budget. */
const MIN_LEG_MS = 20_000;
/** Largest clip bytes accepted from a provider (a 10 s 1080p mp4 is ~10–25 MB). */
export const MAX_VIDEO_OUTPUT_BYTES = 96 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 180_000;
/** A 429's Retry-After above this is not worth waiting for — the next leg serves. */
const RETRY_AFTER_MAX_MS = 5_000;
/** Job-status poll cadence (a clip takes minutes — 5 s is plenty and cheap). */
export const VIDEO_POLL_INTERVAL_MS = 5_000;
/** One status GET's own axios timeout. */
const VIDEO_POLL_TIMEOUT_MS = 30_000;
/** The poll loop stops (timeout) with less than this left of the call budget. */
const MIN_POLL_MS = 2_000;
/** Consecutive transient (network / 429 / 5xx) status-GET failures tolerated before giving up. */
const VIDEO_POLL_MAX_ERRORS = 8;
/** Consecutive status bodies carrying NO recognizable job state before the poll loop gives up. */
const VIDEO_POLL_MAX_UNPARSEABLE = 4;
const ASYNC_JOB_DONE = new Set(['succeeded', 'success', 'completed', 'complete', 'done', 'finished']);
const ASYNC_JOB_FAILED = new Set(['failed', 'failure', 'error', 'errored', 'cancelled', 'canceled', 'rejected', 'fail']);
const PROMPT_MAX_CHARS = 2_000;

/** 2026-11-16: instance-wide per-request timeout for custom (registry) video
 *  legs, clamped [120 s, 12 min]. A slow local backend (a ComfyUI / Wan stack)
 *  can be unblocked here (every custom leg) or per model via the registry
 *  entry's videoTimeoutMs (which wins). Built-in providers keep their tuned
 *  timeouts. */
export const VIDEO_CUSTOM_TIMEOUT_MAX_MS = 720_000;
export function videoCustomTimeoutMs(): number {
  const n = Number(process.env.VIDEO_CUSTOM_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? Math.min(VIDEO_CUSTOM_TIMEOUT_MAX_MS, Math.max(120_000, Math.floor(n))) : 300_000;
}

/** The whole-call budget: the explicit value when given, else the default,
 *  raised to cover a custom leg that needs more than the default, capped. */
export function videoCallBudgetMs(explicitTimeoutMs: number | undefined, maxCustomLegTimeoutMs: number): number {
  const base = explicitTimeoutMs && explicitTimeoutMs > 0 ? explicitTimeoutMs : VIDEO_TOTAL_BUDGET_MS;
  const raised = maxCustomLegTimeoutMs > 0 ? maxCustomLegTimeoutMs + DOWNLOAD_TIMEOUT_MS : 0;
  return Math.min(VIDEO_CALL_BUDGET_MAX_MS, Math.max(base, raised));
}

/** Which .env variable a seat value needs: built-ins name their provider key; '<label>:<modelId>' specs → null. */
export function videoSpecEnvKey(spec: string): 'DASHSCOPE_API_KEY' | 'ZAI_API_KEY' | null {
  return VIDEO_BUILT_INS[String(spec || '').trim()]?.envKey ?? null;
}

/** Clamp a requested duration to what the model accepts (nearest allowed, never below the floor). */
export function videoDurationFor(durations: readonly number[], requested: number | undefined, probe: boolean): number {
  const allowed = durations.length ? durations : [VIDEO_DEFAULT_DURATION_SEC];
  if (probe) return Math.min(...allowed);
  const want = Number(requested);
  const target = Number.isFinite(want) ? want : VIDEO_DEFAULT_DURATION_SEC;
  if (allowed.includes(target)) return target;
  // Nearest allowed value; ties go to the SHORTER clip (cheaper, faster).
  return allowed.reduce((best, d) => (Math.abs(d - target) < Math.abs(best - target) ? d : best), allowed[0]);
}

// ── Chain resolution ─────────────────────────────────────────────────────────

interface VideoLeg {
  spec: string;
  model: string;
  provider: VideoProvider;
  apiKey: string;
  animate: boolean;
  sizes: Record<VideoAspect, string>;
  probeSize: string;
  durations: readonly number[];
  timeoutMs: number;
  retries: number;
  /** The submit route (all three providers). */
  videosUrl: string;
  /** DashScope's native task route base (absent for zai / custom). */
  dashscopeTasksUrl?: string;
  /** Z.AI's async-result route base (absent for dashscope / custom). */
  zaiResultUrl?: string;
  /** A custom leg's per-model timeout, when the registry entry carried one. */
  videoTimeoutMs?: number;
}

/** The seat's effective model, its custom fallback and the built-in chain (fail-open to the default). */
async function seatChainSpecs(): Promise<string[]> {
  let effective = VIDEO_DEFAULT_MODEL;
  let fallback = '';
  try {
    const roles = await import('./model-endpoints/model-roles.service');
    const overrides = await roles.getModelRoleOverrides();
    effective = overrides[VIDEO_GENERATE_ROLE] || roles.roleDefaultModel(VIDEO_GENERATE_ROLE, overrides) || VIDEO_DEFAULT_MODEL;
    fallback = (await roles.resolveRoleFallback(VIDEO_GENERATE_ROLE)) || '';
  } catch (err: any) {
    logger.warn(`video-generate: seat config unreadable (${err?.message || err}) — using the built-in default ${VIDEO_DEFAULT_MODEL}`);
  }
  const out: string[] = [];
  for (const s of [effective, fallback, ...VIDEO_BUILT_IN_CHAIN]) {
    const v = String(s || '').trim();
    if (v && !out.includes(v)) out.push(v);
  }
  return out;
}

/** One spec → a runnable leg, or null (reason appended to `skipped`). */
async function legForSpec(spec: string, skipped: string[], probe = false): Promise<VideoLeg | null> {
  const builtIn = VIDEO_BUILT_INS[spec];
  if (builtIn) {
    const apiKey = (process.env[builtIn.envKey] || '').trim();
    if (!apiKey) { skipped.push(`${spec} needs ${builtIn.envKey}`); return null; }
    return {
      spec, model: spec, provider: builtIn.provider, apiKey, animate: builtIn.animate, sizes: builtIn.sizes,
      probeSize: builtIn.probeSize, durations: builtIn.durations, timeoutMs: builtIn.timeoutMs, retries: builtIn.retries,
      videosUrl: builtIn.provider === 'dashscope'
        ? `${DASHSCOPE_BASE}/services/aigc/video-generation/video-synthesis`
        : `${ZAI_BASE_URL}/videos/generations`,
      ...(builtIn.provider === 'dashscope' ? { dashscopeTasksUrl: `${DASHSCOPE_BASE}/tasks` } : {}),
      ...(builtIn.provider === 'zai' ? { zaiResultUrl: `${ZAI_BASE_URL}/async-result` } : {}),
    };
  }
  if (!spec.includes(':')) {
    logger.warn(`video-generate: "${spec}" is not a video model Digby knows — skipping this leg`);
    skipped.push(`"${spec}" is not a known video model`);
    return null;
  }
  try {
    const { resolveRegistryModel } = await import('./model-endpoints/model-endpoints.service');
    const reg = await resolveRegistryModel(spec);
    if (!reg) {
      logger.warn(`video-generate: "${spec}" no longer resolves (endpoint deleted/disabled/renamed) — skipping this leg`);
      skipped.push(`"${spec}" no longer resolves`);
      return null;
    }
    if (reg.video !== true) {
      logger.warn(`video-generate: "${spec}" is registered but not flagged [video] — skipping this leg`);
      skipped.push(`"${spec}" is not flagged [video]`);
      return null;
    }
    const perModelMs = reg.videoTimeoutMs && reg.videoTimeoutMs > 0 ? reg.videoTimeoutMs : undefined;
    return {
      spec, model: reg.model, provider: 'custom', apiKey: reg.apiKey ?? '', animate: reg.animate === true,
      sizes: CUSTOM_SIZES, probeSize: CUSTOM_PROBE_SIZE, durations: CUSTOM_DURATIONS,
      timeoutMs: probe ? Math.max(perModelMs ?? videoCustomTimeoutMs(), videoProbeTimeoutMs()) : (perModelMs ?? videoCustomTimeoutMs()),
      retries: 0,
      // The entry's videosUrl, when set, is the videos-route BASE override for
      // the long-running video class (tailnet-direct — e.g.
      // http://100.106.130.29:8092/v1 for a Pika-H3-Flex shim) — same rule as
      // the image seat's imagesUrl. Absent = the endpoint's baseUrl. The route
      // is the OpenAI Videos API (POST {base}/videos); a backend that only
      // serves {base}/videos/generations is detected on the first 404 and
      // retried there (customVideoLeg).
      videosUrl: `${reg.videosUrl ?? reg.baseUrl}/videos`,
      ...(perModelMs ? { videoTimeoutMs: perModelMs } : {}),
    };
  } catch (err: any) {
    logger.warn(`video-generate: registry lookup for "${spec}" failed (${err?.message || err}) — skipping this leg`);
    skipped.push(`"${spec}" could not be resolved`);
    return null;
  }
}

export function videoUnconfiguredMessage(skipped: string[] = []): string {
  return 'Video generation is not configured on this instance: assign a model to the Video generator seat (Account → Admin → Endpoints → Model roles) or set DASHSCOPE_API_KEY / ZAI_API_KEY.'
    + (skipped.length ? ` (${skipped.join('; ')})` : '');
}

// ── Helpers ──────────────────────────────────────────────────────────────────

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

function isTimeout(err: any): boolean {
  return err?.code === 'ECONNABORTED' || err?.code === 'ETIMEDOUT' || /timeout|timed out/i.test(String(err?.message || ''));
}

/** Key-material scrub shared by every error/log surface here. */
function redactKeyMaterial(s: string, apiKey?: string): string {
  let out = s.replace(/Bearer\s+[^\s"'\\)]+/gi, 'Bearer •••');
  if (apiKey) {
    out = out.split(apiKey).join('•••');
    const escaped = JSON.stringify(apiKey).slice(1, -1);
    if (escaped !== apiKey) out = out.split(escaped).join('•••');
    for (const part of apiKey.split('.')) if (part.length >= 8) out = out.split(part).join('•••');
  }
  return out;
}

/** Key-scrubbed one-line error text. */
function describeError(err: any, apiKey?: string): string {
  const redact = (s: string): string => redactKeyMaterial(s, apiKey);
  if (err instanceof VideoGenerationError) return redact(err.message).slice(0, 500);
  const status = err?.response?.status;
  let body = '';
  try {
    const data = err?.response?.data;
    body = data == null || Buffer.isBuffer(data) || data instanceof ArrayBuffer ? '' : redact(JSON.stringify(data) ?? '').slice(0, 200);
  } catch { body = ''; }
  if (status) return `HTTP ${status}${body && body !== '{}' ? ` — ${body}` : ''}`;
  if (isTimeout(err)) return `timed out${err?.message ? ` (${redact(String(err.message)).slice(0, 120)})` : ''}`;
  return redact(String(err?.message || err?.code || 'connection failed')).slice(0, 300);
}

function summarize(x: unknown): string {
  try { return (JSON.stringify(x) ?? '').slice(0, 200); } catch { return ''; }
}

/** Truncate a job identifier for log/throw surfaces (a job id may BE a signed URL). */
function safeJobLabel(jobId: string): string {
  const t = String(jobId || '').trim();
  if (/^https?:\/\//i.test(t)) {
    try { const u = new URL(t); return `${u.origin}${u.pathname}`; } catch { return t.slice(0, 120); }
  }
  return t.length > 120 ? `${t.slice(0, 117)}…` : t;
}

/** DashScope content-safety code (input or output) — a refusal, not a retryable failure. */
function isDashScopeRefusalCode(code: unknown): boolean {
  return typeof code === 'string' && /DataInspectionFailed|InappropriateContent/i.test(code);
}
/** Z.AI / Zhipu content-safety code ("1301: sensitive content"). */
function isZaiRefusalCode(code: unknown): boolean {
  return String(code ?? '') === '1301';
}

function retryAfterMs(header: unknown): number | null {
  if (header == null) return null;
  const s = String(Array.isArray(header) ? header[0] : header).trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) return Number(s) * 1000;
  const at = Date.parse(s);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : null;
}

/**
 * Magic-byte sniff for the clip containers the providers return. Trusted OVER
 * any declared mime/extension: a provider may serve a QuickTime file labelled
 * mp4, and a wrong format column would mislabel the Files page + the inline
 * route's Content-Type.
 */
export function sniffGeneratedVideoMime(buf: Buffer): VideoMime | null {
  if (!buf || buf.length < 12) return null;
  // ISO-BMFF (mp4 / m4v / mov): size(4) + 'ftyp' + brand.
  if (buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = buf.subarray(8, 12).toString('ascii');
    if (brand === 'qt  ') return 'video/quicktime';
    return 'video/mp4';
  }
  // WebM / Matroska: EBML magic 0x1A45DFA3.
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return 'video/webm';
  return null;
}

/** Smallest timeout a clamped request is given — a 0 ms axios timeout means "no timeout". */
const MIN_REQUEST_MS = 1_000;
function clampToDeadline(timeoutMs: number, deadline: number): number {
  return Math.max(MIN_REQUEST_MS, Math.min(timeoutMs, deadline - Date.now()));
}

interface LegOutput { bytes: Buffer; mimeType: VideoMime; width?: number; height?: number; durationSec?: number }

/** Sniff + bound the bytes a leg produced (a provider error page is not a clip). */
function acceptVideoBytes(bytes: Buffer, model: string): LegOutput {
  if (!bytes?.length) throw new VideoGenerationError('provider', `${model} returned an empty video`);
  if (bytes.length > MAX_VIDEO_OUTPUT_BYTES) {
    throw new VideoGenerationError('provider', `${model} returned ${(bytes.length / 1024 / 1024).toFixed(1)} MB — above the ${MAX_VIDEO_OUTPUT_BYTES / 1024 / 1024} MB limit`);
  }
  const sniffed = sniffGeneratedVideoMime(bytes);
  if (!sniffed) throw new VideoGenerationError('provider', `${model} returned bytes that are not an MP4/WebM/QuickTime video`);
  return { bytes, mimeType: sniffed };
}

/**
 * Provider URLs expire (DashScope signed, Z.AI temporary) — fetch NOW, keep the
 * bytes. `auth` (2026-11-17, measured): a CUSTOM leg's content route is the
 * provider's OWN API (`/v1/videos/{id}/content` behind LiteLLM) and needs the
 * bearer key, while a built-in's is a pre-signed CDN URL that must NOT receive
 * it — so the key rides only to the submit endpoint's own origin.
 */
async function downloadVideo(
  url: string,
  model: string,
  deadline: number,
  auth?: { apiKey?: string; origin?: string },
): Promise<Buffer> {
  const sameOrigin = (() => {
    if (!auth?.origin) return true;
    try { return new URL(url).origin === new URL(auth.origin).origin; } catch { return true; }
  })();
  const resp = await axios.get(url, {
    responseType: 'arraybuffer',
    timeout: clampToDeadline(DOWNLOAD_TIMEOUT_MS, deadline),
    maxContentLength: MAX_VIDEO_OUTPUT_BYTES + 1024,
    ...(auth?.apiKey && sameOrigin ? { headers: { Authorization: `Bearer ${auth.apiKey}` } } : {}),
  });
  const bytes = Buffer.from(resp.data ?? []);
  if (!bytes.length) throw new VideoGenerationError('provider', `${model}: the video URL returned no bytes`);
  return bytes;
}

/**
 * The CONTENT fetch, with a bounded readiness retry (2026-11-17, measured on
 * LiteLLM 1.92 + a Pika-H3-Flex shim): the job's status flips to 'completed'
 * a beat before the proxy's own content route can serve the bytes, and that
 * window answers 401/404/409/425 (not 500). One attempt would fail a render
 * that is, in fact, finished — so a transient auth/not-ready/5xx status is
 * retried up to CONTENT_FETCH_ATTEMPTS times, 5 s apart (≤ 60 s), inside the
 * call's deadline — the measured window was still open 12 s after the status
 * said 'completed', because the proxy's OWN record of the job lags the
 * provider's. A 401 from a genuinely wrong key still fails, a minute later.
 */
const CONTENT_FETCH_ATTEMPTS = 12;
const CONTENT_FETCH_GAP_MS = 5_000;
async function downloadVideoWhenReady(
  url: string,
  model: string,
  deadline: number,
  auth?: { apiKey?: string; origin?: string },
): Promise<Buffer> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await downloadVideo(url, model, deadline, auth);
    } catch (err: any) {
      const status: number | undefined = err?.response?.status;
      const transient = status === undefined || status === 401 || status === 403 || status === 404
        || status === 409 || status === 425 || status === 429 || status >= 500;
      const remaining = deadline - Date.now();
      if (err instanceof VideoGenerationError || !transient || attempt >= CONTENT_FETCH_ATTEMPTS || remaining < CONTENT_FETCH_GAP_MS + 5_000) throw err;
      logger.warn(`video-generate: ${model} content fetch answered ${status ?? 'a network error'} — retrying (${attempt}/${CONTENT_FETCH_ATTEMPTS})`);
      await sleep(CONTENT_FETCH_GAP_MS);
    }
  }
}

function buildPrompt(prompt: string): string {
  return String(prompt || '').trim().slice(0, PROMPT_MAX_CHARS);
}

/** Read "W*H" / "WxH" into pixels (best effort — a provider may override). */
function parseSize(size: string): { width?: number; height?: number } {
  const m = /^(\d+)[*x](\d+)$/.exec(String(size || '').trim());
  if (!m) return {};
  return { width: Number(m[1]), height: Number(m[2]) };
}

// ── Adapters ─────────────────────────────────────────────────────────────────

interface LegRequest {
  prompt: string;
  size: string;
  durationSec: number;
  probe: boolean;
  /** Present ONLY for animate-capable legs (referenceMode 'native'). */
  reference?: { bytes: Buffer; mimeType: string };
  /** Absolute wall-clock deadline of the whole generateVideo call. */
  deadline: number;
}

/** The data URL a still rides as on every provider (DashScope img_url / Z.AI image_url / custom image_url). */
function referenceDataUrl(reference: { bytes: Buffer; mimeType: string }): string {
  return `data:${reference.mimeType};base64,${reference.bytes.toString('base64')}`;
}

/**
 * DashScope native video-synthesis submit (ASYNC-ONLY route: the sync
 * multimodal route used for images does not serve video). The body shape was
 * chosen to match the documented wan2.x contract: input { prompt, img_url? },
 * parameters { size 'W*H', duration, prompt_extend, watermark }.
 */
async function dashscopeSubmit(leg: VideoLeg, req: LegRequest, timeoutMs: number): Promise<string> {
  const body = {
    model: leg.model,
    input: {
      prompt: req.prompt,
      ...(req.reference ? { img_url: referenceDataUrl(req.reference) } : {}),
    },
    parameters: {
      size: req.size,
      duration: req.durationSec,
      prompt_extend: !req.probe,
      watermark: false,
    },
  };
  const resp = await axios.post(leg.videosUrl, body, {
    headers: { Authorization: `Bearer ${leg.apiKey}`, 'Content-Type': 'application/json', 'X-DashScope-Async': 'enable' },
    timeout: timeoutMs,
    maxBodyLength: 40 * 1024 * 1024,
  });
  const data = resp.data ?? {};
  const code = data.code || data.output?.code;
  if (code) {
    const message = data.message || data.output?.message || '';
    if (isDashScopeRefusalCode(code)) throw new VideoGenerationError('refused', `${leg.model} refused the request on content-safety grounds (${code}${message ? `: ${String(message).slice(0, 160)}` : ''})`);
    throw new VideoGenerationError('provider', `DashScope ${leg.model}: ${code}${message ? ` ${String(message).slice(0, 160)}` : ''}`);
  }
  const taskId: string | undefined = data.output?.task_id || data.task_id;
  if (!taskId) {
    // Some DashScope deployments answer the sync shape when the model supports
    // it — accept a URL rather than failing the leg.
    const url = data.output?.video_url || data.output?.results?.[0]?.url;
    if (typeof url === 'string' && url) return `url:${url}`;
    throw new VideoGenerationError('provider', `DashScope ${leg.model} returned no task id (${summarize(data)})`);
  }
  return taskId;
}

/** Z.AI CogVideoX submit. */
async function zaiSubmit(leg: VideoLeg, req: LegRequest, timeoutMs: number): Promise<string> {
  const body: Record<string, unknown> = {
    model: leg.model,
    prompt: req.prompt,
    size: req.size,
    duration: req.durationSec,
    quality: req.probe ? 'speed' : 'quality',
    with_audio: false,
  };
  if (req.reference) body.image_url = referenceDataUrl(req.reference);
  const resp = await axios.post(leg.videosUrl, body, {
    headers: { Authorization: `Bearer ${leg.apiKey}`, 'Content-Type': 'application/json' },
    timeout: timeoutMs,
    maxBodyLength: 40 * 1024 * 1024,
  });
  const data = resp.data ?? {};
  const code = data.code ?? data.error?.code;
  if (code) {
    const message = data.message ?? data.error?.message ?? '';
    if (isZaiRefusalCode(code)) throw new VideoGenerationError('refused', `${leg.model} refused the request on content-safety grounds (${code}${message ? `: ${String(message).slice(0, 160)}` : ''})`);
    throw new VideoGenerationError('provider', `Z.AI ${leg.model}: ${code}${message ? ` ${String(message).slice(0, 160)}` : ''}`);
  }
  const id: string | undefined = data.id || data.task_id;
  if (!id) {
    const url = data.video_result?.[0]?.url || data.data?.[0]?.url;
    if (typeof url === 'string' && url) return `url:${url}`;
    throw new VideoGenerationError('provider', `Z.AI ${leg.model} returned no task id (${summarize(data)})`);
  }
  return id;
}

/** The job id a custom 200/202 body carries. */
function extractAsyncJobId(data: unknown): string | null {
  if (typeof data === 'string') {
    const t = data.trim();
    return t && t.length <= 512 ? t : null;
  }
  if (data && typeof data === 'object') {
    const d = data as Record<string, unknown>;
    for (const k of ['job_id', 'jobId', 'task_id', 'taskId', 'video_id']) {
      const v = d[k];
      if (typeof v === 'string' && v.trim() && v.length <= 512) return v.trim();
    }
    const id = d['id'];
    if (typeof id === 'string' && id.trim() && id.length <= 512) {
      const objStr = typeof d['object'] === 'string' ? d['object'] : '';
      const typeStr = typeof d['type'] === 'string' ? d['type'] : '';
      const corroborated =
        /job|task|generation|video/i.test(objStr) || /job|task|video/i.test(typeStr)
        || typeof d['status'] === 'string' || typeof d['state'] === 'string'
        || d['job'] != null || d['task'] != null
        || typeof d['status_url'] === 'string' || typeof d['statusUrl'] === 'string' || typeof d['location'] === 'string';
      if (corroborated) return id.trim();
    }
  }
  return null;
}

/** Resolve a status reference against the submit endpoint. */
function resolveStatusRef(ref: string, leg: VideoLeg): string {
  if (/^https?:\/\//i.test(ref)) return ref;
  try { return new URL(ref, leg.videosUrl).toString(); } catch { return ref; }
}

/** Where a job's status lives. Explicit status_url wins; then the provider's own
 *  route; then the documented custom contract {base}/videos/generations/{id}. */
function jobStatusUrl(leg: VideoLeg, jobId: string | null, locationRef: string | null, data: unknown, legacyGenerations = false): string {
  const explicit: string =
    ((typeof (data as any)?.status_url === 'string' && (data as any).status_url.trim()) as string | false)
    || ((typeof (data as any)?.statusUrl === 'string' && (data as any).statusUrl.trim()) as string | false)
    || ((typeof (data as any)?.location === 'string' && (data as any).location.trim()) as string | false)
    || '';
  if (explicit) return resolveStatusRef(explicit, leg);
  if (locationRef) return resolveStatusRef(locationRef, leg);
  if (jobId && /^https?:\/\//i.test(jobId)) return jobId;
  if (leg.dashscopeTasksUrl) return `${leg.dashscopeTasksUrl}/${encodeURIComponent(jobId!)}`;
  if (leg.zaiResultUrl) return `${leg.zaiResultUrl}/${encodeURIComponent(jobId!)}`;
  // OpenAI Videos: GET {base}/videos/{id}. Legacy generations: {base}/videos/generations/{id}.
  return `${leg.videosUrl}${legacyGenerations ? '/generations' : ''}/${encodeURIComponent(jobId!)}`;
}

/** A parsed status answer: terminal state + the payload to fetch. */
interface JobStatus {
  state: 'running' | 'done' | 'failed';
  payload?: { bytes?: Buffer; url?: string } | null;
  detail?: string;
  /** The provider's own reported clip length, when it publishes one. */
  durationSec?: number;
  recognized: boolean;
  preview: string;
}

/**
 * Read one status GET's answer across the three providers' grammars:
 *   DashScope  { output: { task_status: 'SUCCEEDED', video_url } }
 *   Z.AI        { task_status: 'SUCCESS', video_result: [{ url }] }
 *   custom      { status|state, data[0].url | video_result[0].url | output.video_url }
 * `recognized:false` = the body carries NO recognizable job state (a broken
 * status route), which the poll loop bounds instead of spinning to the budget.
 */
function parseJobStatus(resp: any): JobStatus {
  const contentType = String(resp?.headers?.['content-type'] || '');
  let raw: any = resp?.data;
  const isBytes = Buffer.isBuffer(raw) || raw instanceof ArrayBuffer || (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(raw));
  const buf = isBytes ? Buffer.from(raw as any) : null;
  if (buf) raw = buf.toString('utf8');
  const preview = typeof raw === 'string' ? raw.trim().slice(0, 200) : '';
  // A shim that answers the FINAL poll with the clip bytes directly.
  if (buf && buf.length > 0 && (/^video\//i.test(contentType) || sniffGeneratedVideoMime(buf))) {
    if (sniffGeneratedVideoMime(buf)) return { state: 'done', payload: { bytes: buf }, recognized: true, preview };
  }
  let parsed: any = raw;
  let parsedJson = false;
  if (typeof parsed === 'string' && parsed.trim()) {
    try { parsed = JSON.parse(parsed); parsedJson = true; } catch { parsed = { detail: parsed }; }
  } else if (parsed && typeof parsed === 'object') {
    parsedJson = true;
  }
  parsed = parsed || {};

  const output = parsed.output ?? {};
  const rawStatus: unknown =
    typeof output.task_status === 'string' ? output.task_status
      : typeof parsed.task_status === 'string' ? parsed.task_status
        : typeof parsed.status === 'string' ? parsed.status
          : typeof parsed.state === 'string' ? parsed.state
            : typeof parsed?.job?.status === 'string' ? parsed.job.status
              : undefined;
  const flatStatus = String(rawStatus ?? '').trim().toLowerCase();
  const detail = String(
    output.message ?? output.code ?? parsed.error?.message ?? parsed.message ?? parsed.detail ?? '',
  ).trim();

  const failed =
    ASYNC_JOB_FAILED.has(flatStatus)
    || /fail|error|cancel|reject/i.test(String(parsed?.error?.code ?? (parsed?.error && typeof parsed.error === 'object' ? '' : parsed?.error) ?? ''))
    || String(output.code ?? '') !== '' && !ASYNC_JOB_DONE.has(flatStatus) && /fail|error|invalid/i.test(String(output.code ?? ''));
  if (failed) return { state: 'failed', detail: detail || summarize(parsed), recognized: true, preview };

  const url: string | undefined =
    (typeof output.video_url === 'string' && output.video_url)
    || (Array.isArray(output.results) && typeof output.results[0]?.url === 'string' && output.results[0].url)
    || (Array.isArray(parsed.video_result) && typeof parsed.video_result[0]?.url === 'string' && parsed.video_result[0].url)
    || (Array.isArray(parsed.data) && typeof parsed.data[0]?.url === 'string' && parsed.data[0].url)
    || (Array.isArray(parsed.data) && typeof parsed.data[0]?.video?.url === 'string' && parsed.data[0].video.url)
    || (typeof parsed.url === 'string' && parsed.url)
    || undefined;
  const b64: string | undefined =
    (Array.isArray(parsed.data) && typeof parsed.data[0]?.b64_json === 'string' && parsed.data[0].b64_json)
    || (Array.isArray(parsed.video_result) && typeof parsed.video_result[0]?.b64_json === 'string' && parsed.video_result[0].b64_json)
    || undefined;

  // `seconds` is the OpenAI Videos field and is typed STRING by the API (a
  // proxy may echo "5" or 5); duration / video_duration are the other shapes.
  const durRaw = Number(output.duration ?? parsed.duration ?? parsed.video_duration ?? parsed.seconds);
  const durationSec = Number.isFinite(durRaw) && durRaw > 0 ? durRaw : undefined;

  if (b64 || url) return { state: 'done', payload: b64 ? { bytes: Buffer.from(b64, 'base64') } : { url: url! }, durationSec, recognized: true, preview };
  if (ASYNC_JOB_DONE.has(flatStatus)) {
    return { state: 'done', payload: null, durationSec, recognized: true, preview };
  }
  const recognized = parsedJson
    && (flatStatus !== '' || parsed?.id != null || parsed?.task_id != null || parsed?.job != null || parsed?.task != null);
  return { state: 'running', detail, durationSec, recognized, preview };
}

/**
 * Poll a submitted job until it finishes. Each status GET is a fresh short
 * request (≤ 30 s) so nothing hangs; the loop runs INSIDE the whole-call
 * deadline, which is the polling ceiling.
 */
async function pollJob(leg: VideoLeg, statusUrl: string, jobLabelRaw: string, req: LegRequest, opts?: { contentUrl?: string }): Promise<LegOutput> {
  const jobLabel = safeJobLabel(jobLabelRaw);
  // The bearer key rides a poll ONLY to the submit endpoint's own origin — an
  // explicit status URL is provider-controlled text and may be cross-origin.
  const pollAuth: boolean = (() => {
    try { return new URL(statusUrl).origin === new URL(leg.videosUrl).origin; } catch { return true; }
  })();
  let consecutiveErrors = 0;
  let consecutiveUnparseable = 0;
  let polls = 0;
  for (;;) {
    polls++;
    let resp: any;
    try {
      resp = await axios.get(statusUrl, {
        headers: { ...((leg.apiKey && pollAuth) ? { Authorization: `Bearer ${leg.apiKey}` } : {}) },
        timeout: clampToDeadline(VIDEO_POLL_TIMEOUT_MS, req.deadline),
        maxContentLength: 2 * MAX_VIDEO_OUTPUT_BYTES,
        responseType: 'arraybuffer',
      });
    } catch (pollErr: any) {
      const status: number | undefined = pollErr?.response?.status;
      if (typeof status === 'number' && status >= 400 && status < 500 && status !== 429) {
        throw new VideoGenerationError('provider', `${leg.model} job ${jobLabel}: status endpoint answered HTTP ${status}`);
      }
      if (++consecutiveErrors > VIDEO_POLL_MAX_ERRORS) {
        throw new VideoGenerationError('provider', `${leg.model} job ${jobLabel}: the status endpoint failed ${VIDEO_POLL_MAX_ERRORS}+ times in a row (${describeError(pollErr, leg.apiKey)})`);
      }
      logger.warn(`video-generate: job ${jobLabel} status poll failed (${describeError(pollErr, leg.apiKey)}) — poll ${polls}, tolerated ${consecutiveErrors}/${VIDEO_POLL_MAX_ERRORS}`);
    }
    if (resp) {
      consecutiveErrors = 0;
      const finished = parseJobStatus(resp);
      if (!finished.recognized) {
        if (++consecutiveUnparseable >= VIDEO_POLL_MAX_UNPARSEABLE) {
          throw new VideoGenerationError(
            'provider',
            `${leg.model} job ${jobLabel}: ${VIDEO_POLL_MAX_UNPARSEABLE} consecutive status responses carried no recognizable job state (broken status route? last body: ${(finished.preview || '').slice(0, 160)})`,
          );
        }
      } else {
        consecutiveUnparseable = 0;
      }
      if (finished.state === 'failed') {
        throw new VideoGenerationError('provider', `${leg.model} job ${jobLabel} failed${finished.detail ? ` — ${redactKeyMaterial(finished.detail, leg.apiKey).slice(0, 200)}` : ''}`);
      }
      if (finished.state === 'done') {
        const payload = finished.payload;
        // The OpenAI Videos API carries NO url in the status body — the bytes
        // live on the job's own content route (opts.contentUrl). A legacy /
        // custom body that DOES carry a url uses it; neither is an error.
        const url = payload?.url ?? opts?.contentUrl;
        if (payload == null && !url) {
          throw new VideoGenerationError('provider', `${leg.model} job ${jobLabel} completed with no video${finished.detail ? ` — ${redactKeyMaterial(finished.detail, leg.apiKey).slice(0, 200)}` : ''}`);
        }
        const bytes = payload?.bytes ?? await downloadVideoWhenReady(url!, leg.model, req.deadline, { apiKey: leg.apiKey, origin: leg.videosUrl });
        const out = acceptVideoBytes(bytes, leg.model);
        return { ...out, ...(finished.durationSec ? { durationSec: finished.durationSec } : {}) };
      }
    }
    const remaining = req.deadline - Date.now();
    if (remaining < MIN_POLL_MS + VIDEO_POLL_TIMEOUT_MS) {
      throw new VideoGenerationError('timeout', `${leg.model} job ${jobLabel} timed out: the polling budget ran out (${Math.max(0, remaining)} ms left, ${polls} polls) before the clip completed`);
    }
    await sleep(Math.min(VIDEO_POLL_INTERVAL_MS, Math.max(MIN_POLL_MS, remaining - VIDEO_POLL_TIMEOUT_MS)));
  }
}

/**
 * One custom (registry) leg. The PRIMARY shape is the **OpenAI Videos API** —
 * the contract LiteLLM 1.92+ routes at POST /v1/videos and a self-hosted
 * Pika-H3-Flex / Sora-compatible shim serves:
 *
 *   POST {base}/videos  { model, prompt, seconds: "5", size: '1344x768' }
 *     → { id: 'video_…', status: 'queued' }        (async by contract)
 *   GET  {base}/videos/{id}          → status 'queued' | 'in_progress' | 'completed' | 'failed'
 *   GET  {base}/videos/{id}/content  → the mp4 bytes
 *
 * `seconds` is sent as a STRING: the OpenAI Videos object types it as one,
 * and LiteLLM validates its own response against that type (a numeric reply
 * 500s the proxy's client — measured 2026-11-17). A backend that answers the
 * finished clip INLINE ({data:[{b64_json|url}]}) is accepted too, and a
 * backend that only serves the older {base}/videos/generations shape is
 * retried there on a 404/405 — after which the status and content URLs follow
 * the route that actually accepted the submit.
 */
async function customVideoLeg(leg: VideoLeg, req: LegRequest, timeoutMs: number): Promise<LegOutput> {
  // The OpenAI Videos body is MINIMAL on purpose: LiteLLM (and strict
  // OpenAI-compatible proxies) raise an unsupported-parameter 400 for keys the
  // Videos schema does not know, so the legacy extras only ride the legacy
  // route below.
  const openAiBody: Record<string, unknown> = {
    model: leg.model,
    prompt: req.prompt,
    // STRING on purpose — see the doc comment (LiteLLM's VideoObject contract).
    seconds: String(req.durationSec),
    size: req.size,
  };
  // A reference on the OpenAI-Videos route rides as `image_url` — the
  // convention Sora-compatible shims use (the official field is a multipart
  // `input_reference`, which a JSON submit cannot carry). Absent = text-to-video.
  if (req.reference) openAiBody.image_url = referenceDataUrl(req.reference);
  const legacyBody: Record<string, unknown> = {
    model: leg.model,
    prompt: req.prompt,
    size: req.size,
    duration: req.durationSec,
    n: 1,
    response_format: 'b64_json',
    ...(req.reference ? { image_url: referenceDataUrl(req.reference) } : {}),
  };
  const post = (url: string, body: Record<string, unknown>) => axios.post(url, body, {
    headers: { ...(leg.apiKey ? { Authorization: `Bearer ${leg.apiKey}` } : {}), 'Content-Type': 'application/json' },
    timeout: timeoutMs,
    maxContentLength: 2 * MAX_VIDEO_OUTPUT_BYTES,
    maxBodyLength: 40 * 1024 * 1024,
  });

  // The OpenAI Videos route is {base}/videos; the legacy shape is
  // {base}/videos/generations. Detect the legacy backend ONCE on 404/405.
  const openAiSubmit = leg.videosUrl; // '…/videos'
  const legacySubmit = `${leg.videosUrl}/generations`;
  let submitUrl = openAiSubmit;
  let resp: any;
  try {
    resp = await post(openAiSubmit, openAiBody);
  } catch (err: any) {
    const status = err?.response?.status;
    if (status === 404 || status === 405) {
      submitUrl = legacySubmit;
      logger.info(`video-generate: ${leg.model} has no POST /videos route (HTTP ${status}) — retrying the /videos/generations shape`);
      resp = await post(legacySubmit, legacyBody);
    } else {
      throw err;
    }
  }
  const data = resp.data ?? {};
  const first = Array.isArray(data.data) ? data.data[0] : undefined;
  const b64: string | undefined = typeof first?.b64_json === 'string' && first.b64_json ? first.b64_json : undefined;
  const inlineUrl: string | undefined = typeof first?.url === 'string' && first.url ? first.url : undefined;
  if (b64 || inlineUrl) {
    const bytes = b64 ? Buffer.from(b64, 'base64') : await downloadVideo(inlineUrl!, leg.model, req.deadline, { apiKey: leg.apiKey, origin: leg.videosUrl });
    return acceptVideoBytes(bytes, leg.model);
  }
  const jobId = extractAsyncJobId(data);
  const headerStatusUrl = typeof resp.headers?.location === 'string' && resp.headers.location.trim() ? resp.headers.location : '';
  if (!jobId && !headerStatusUrl) {
    const filter = Array.isArray(data.content_filter) && data.content_filter.length;
    if (filter) throw new VideoGenerationError('refused', `${leg.model} refused the request on content-safety grounds (content_filter)`);
    throw new VideoGenerationError('provider', `${leg.model} returned no video and no job id (${summarize(data)})`);
  }
  const legacy = submitUrl === legacySubmit;
  // OpenAI Videos: poll the job, then fetch its content route. Legacy: poll
  // the derived job route and read the URL out of the final body.
  const statusUrl = jobStatusUrl(leg, jobId, headerStatusUrl || null, data, legacy);
  const contentUrl = legacy || !jobId || /^https?:\/\//i.test(jobId)
    ? undefined
    : `${openAiSubmit}/${encodeURIComponent(jobId)}/content`;
  logger.info(`video-generate: ${leg.model} accepted a job (${safeJobLabel(jobId || headerStatusUrl)}) — polling until the clip completes`);
  return pollJob(leg, statusUrl, jobId || headerStatusUrl, req, contentUrl ? { contentUrl } : undefined);
}

/**
 * One leg with its retry rules: a 429 with a short Retry-After waits once; a
 * 5xx retries `leg.retries` times; a refusal propagates. Every ATTEMPT is
 * clamped to the call's deadline.
 */
async function runLeg(leg: VideoLeg, req: LegRequest, timeoutMs: number): Promise<LegOutput> {
  let attempt = 0;
  let waited = false;
  for (;;) {
    try {
      const attemptTimeout = clampToDeadline(timeoutMs, req.deadline);
      if (leg.provider === 'dashscope') {
        const handle = await dashscopeSubmit(leg, req, attemptTimeout);
        if (handle.startsWith('url:')) {
          const out = acceptVideoBytes(await downloadVideo(handle.slice(4), leg.model, req.deadline), leg.model);
          return out;
        }
        return await pollJob(leg, jobStatusUrl(leg, handle, null, null), handle, req);
      }
      if (leg.provider === 'zai') {
        const handle = await zaiSubmit(leg, req, attemptTimeout);
        if (handle.startsWith('url:')) {
          return acceptVideoBytes(await downloadVideo(handle.slice(4), leg.model, req.deadline), leg.model);
        }
        return await pollJob(leg, jobStatusUrl(leg, handle, null, null), handle, req);
      }
      return await customVideoLeg(leg, req, attemptTimeout);
    } catch (err: any) {
      if (err instanceof VideoGenerationError) throw err;
      const status: number | undefined = err?.response?.status;
      const data = err?.response?.data;
      const code = data?.code ?? data?.error?.code;
      if (isDashScopeRefusalCode(code) || (leg.provider !== 'dashscope' && isZaiRefusalCode(code))) {
        const message = String(data?.message ?? data?.error?.message ?? '').slice(0, 160);
        throw new VideoGenerationError('refused', `${leg.model} refused the request on content-safety grounds (${code}${message ? `: ${message}` : ''})`);
      }
      const remaining = req.deadline - Date.now();
      // A self-hosted omni-model shim is EXCLUSIVE (one render at a time) and
      // answers a concurrent submit with 503 — a transient busy, not a broken
      // backend. Wait once (Retry-After when given, else 3 s) before falling
      // through to the next leg. Never for a pinned `spec` probe? It is safe
      // there too: the wait is bounded and the probe budget is minutes.
      if (status === 503 && leg.provider === 'custom' && !waited) {
        const wait = retryAfterMs(err?.response?.headers?.['retry-after']) ?? 3_000;
        if (wait <= RETRY_AFTER_MAX_MS && remaining - wait >= MIN_LEG_MS) {
          waited = true;
          logger.warn(`video-generate: ${leg.model} (custom) busy (HTTP 503) — waiting ${wait} ms once`);
          await sleep(wait);
          continue;
        }
      }
      if (status === 429 && !waited) {
        const wait = retryAfterMs(err?.response?.headers?.['retry-after']);
        if (wait != null && wait <= RETRY_AFTER_MAX_MS && remaining - wait >= MIN_LEG_MS) {
          waited = true;
          logger.warn(`video-generate: ${leg.model} (${leg.provider}) rate-limited — waiting ${wait} ms once (Retry-After)`);
          await sleep(wait);
          continue;
        }
      }
      if (typeof status === 'number' && status >= 500 && attempt < leg.retries) {
        if (remaining < MIN_LEG_MS) {
          logger.warn(`video-generate: ${leg.model} (${leg.provider}) HTTP ${status}${code ? ` code ${code}` : ''} — no retry, ${Math.max(0, remaining)} ms of the budget left`);
          throw err;
        }
        attempt++;
        logger.warn(`video-generate: ${leg.model} (${leg.provider}) HTTP ${status}${code ? ` code ${code}` : ''} — retrying once`);
        continue;
      }
      throw err;
    }
  }
}

// ── Public API ───────────────────────────────────────────────────────────────

export async function generateVideo(input: GenerateVideoInput): Promise<GeneratedVideo> {
  const t0 = Date.now();
  const prompt = buildPrompt(input.prompt);
  if (!prompt) throw new VideoGenerationError('provider', 'A prompt is required to generate a video');
  const aspect: VideoAspect = VIDEO_ASPECTS.includes(input.aspect as VideoAspect) ? (input.aspect as VideoAspect) : 'landscape';
  const pinned = String(input.spec || '').trim();
  const specs = pinned ? [pinned] : await seatChainSpecs();
  const skipped: string[] = [];
  const legs: VideoLeg[] = [];
  for (const s of specs) {
    const leg = await legForSpec(s, skipped, input.probe === true);
    if (leg) legs.push(leg);
  }
  if (!legs.length) throw new VideoGenerationError('unconfigured', videoUnconfiguredMessage(skipped));

  let referenceMode: VideoReferenceMode = 'none';
  let runLegs = legs;
  if (input.reference?.bytes?.length) {
    const animateLegs = legs.filter(l => l.animate);
    // Same-key / same-vendor animate fallbacks (never for a pinned spec) — a
    // seat chain with no animate-capable leg still animates the still instead
    // of silently rendering a text-only clip.
    if (!pinned) {
      for (const s of VIDEO_ANIMATE_FALLBACK_CHAIN) {
        if (animateLegs.some(l => l.spec === s)) continue;
        const extra = await legForSpec(s, skipped);
        if (extra?.animate) animateLegs.push(extra);
      }
    }
    if (!animateLegs.length) {
      throw new VideoGenerationError(
        'no-animate-leg',
        'No animate-capable video model is servable for the reference image (image-to-video). Assign wan2.7-i2v (DashScope) or a [video] endpoint model flagged [animate], or call generate_video without a reference for text-to-video.',
      );
    }
    runLegs = animateLegs;
    referenceMode = 'native';
  }
  const maxCustomLegTimeoutMs = legs.reduce((m, l) => l.provider === 'custom' ? Math.max(m, l.timeoutMs) : m, 0);
  const deadline = t0 + videoCallBudgetMs(input.timeoutMs, maxCustomLegTimeoutMs);
  const size = input.probe === true ? runLegs[0].probeSize : runLegs[0].sizes[aspect];

  let lastErr: any = null;
  let lastLeg: VideoLeg | null = null;
  let budgetDied = false;
  const seatSpec = pinned ? '' : (specs[0] || '');
  let seatSpecReason: 'timeout' | 'provider' | 'unavailable' | null =
    seatSpec && !legs.some(l => l.spec === seatSpec) ? 'unavailable' : null;

  for (const leg of runLegs) {
    const remaining = deadline - Date.now();
    if (remaining < MIN_LEG_MS) {
      if (!lastErr) { lastErr = new Error('the time budget is exhausted'); budgetDied = true; }
      break;
    }
    const durationSec = videoDurationFor(leg.durations, input.duration, input.probe === true);
    const req: LegRequest = {
      prompt,
      size: input.probe === true ? leg.probeSize : leg.sizes[aspect],
      durationSec,
      probe: input.probe === true,
      ...(referenceMode === 'native' ? { reference: { bytes: input.reference!.bytes, mimeType: input.reference!.mimeType } } : {}),
      deadline,
    };
    try {
      const out = await runLeg(leg, req, Math.min(leg.timeoutMs, remaining));
      const dims = parseSize(req.size);
      return {
        ...out,
        ...(out.width || out.height ? {} : dims),
        model: leg.model, provider: leg.provider, spec: leg.spec, latencyMs: Date.now() - t0, referenceMode,
        ...(out.durationSec ? {} : { durationSec }),
        ...(seatSpec && seatSpecReason && leg.spec !== seatSpec
          ? { substitutedFor: seatSpec, substitutionReason: seatSpecReason }
          : {}),
      };
    } catch (err: any) {
      if (err instanceof VideoGenerationError && err.code === 'refused') throw err;
      lastErr = err;
      lastLeg = leg;
      if (leg.spec === seatSpec) seatSpecReason = isTimeout(err) ? 'timeout' : 'provider';
      logger.warn(`video-generate: leg ${leg.model} (${leg.provider}) failed — ${describeError(err, leg.apiKey)}`);
    }
  }
  const code: VideoGenerationErrorCode = budgetDied || isTimeout(lastErr) ? 'timeout' : 'provider';
  throw new VideoGenerationError(code, `Video generation failed${lastLeg ? ` (last leg ${lastLeg.model} via ${lastLeg.provider})` : ''}: ${describeError(lastErr, lastLeg?.apiKey)}`);
}

export interface VideoProbeResult {
  ok: boolean;
  latencyMs: number;
  detail: string;
  /** The generated clip (the admin page renders it inline). */
  video?: { mediaType: string; data: string; durationSec?: number };
}

/**
 * The admin Test button: render the smallest/shallowest clip the pinned leg
 * allows and hand the bytes back as base64 — the page plays it, which proves
 * more than "HTTP 200". Never throws; errors come back key-scrubbed in
 * `detail`.
 */
export async function probeVideoGenerate(spec: string, timeoutMs: number = videoProbeTimeoutMs()): Promise<VideoProbeResult> {
  const t0 = Date.now();
  try {
    const v = await generateVideo({ prompt: VIDEO_PROBE_PROMPT, aspect: 'landscape', probe: true, spec, timeoutMs });
    const dims = v.width && v.height ? `${v.width}×${v.height} ` : '';
    const dur = v.durationSec ? `${v.durationSec}s ` : '';
    return {
      ok: true,
      latencyMs: v.latencyMs,
      detail: `${v.model} OK — ${dims}${dur}${v.mimeType}, ${v.bytes.length.toLocaleString()} bytes (${v.provider}, ${(v.latencyMs / 1000).toFixed(1)}s)`,
      video: { mediaType: v.mimeType, data: v.bytes.toString('base64'), ...(v.durationSec ? { durationSec: v.durationSec } : {}) },
    };
  } catch (err: any) {
    return { ok: false, latencyMs: Date.now() - t0, detail: describeError(err) };
  }
}

export default { generateVideo, probeVideoGenerate, videoSpecEnvKey };

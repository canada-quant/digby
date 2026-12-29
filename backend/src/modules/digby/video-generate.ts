/**
 * Video generation — the "Video generator" SEAT's runtime (owner ask
 * 2026-11-16: "add a video generation model as an option for the endpoints and
 * for the framework architecture and agents understand how to use it and also
 * display videos in chat ui"). The generate_video tool, POST
 * /api/digby/videos/generate and the admin Test button all call
 * `generateVideo` here.
 *
 * PRIVATE PORT of public canada-quant/digby c8f80ec (#57), 2026-11-20. No
 * frontier vendor is ever a leg (owner 2026-09-22): the built-ins are
 * DashScope (wan2.7) and Z.AI (CogVideoX) — the same two providers the Image
 * generator seat already uses — and a custom leg is whatever registered
 * endpoint model the admin flags [video]. With no key and no override the seat
 * is unservable and every surface answers "not set up on this instance".
 * VIDEO_GENERATION_DISABLED=1 (ops) turns the seat off.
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
 *     header `X-DashScope-Async: enable`, body { model,
 *     input:{ prompt, media?: [{ type 'first_frame', url }] }, parameters:{
 *     resolution '720P'|'1080P', ratio?, duration, prompt_extend,
 *     watermark:false } } — the wan2.7/3.0 contract (they REJECT the wan2.x
 *     `size`/`img_url` shape) →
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
 * the admin's custom fallback → VIDEO_BUILT_IN_CHAIN (wan2.7-t2v, the same-key
 * DashScope fallback → cogvideox-3, a DIFFERENT vendor = the
 * provider-outage hedge). Keyless built-ins are skipped naming the env var; a
 * 429 with Retry-After ≤ 5 s waits once; a content-safety refusal stops the
 * chain — no cascade of paid attempts. `spec` pins exactly ONE leg (the admin
 * probe); `probe` picks the smallest size and the shortest duration.
 *
 * IMAGE-TO-VIDEO: a reference still rides `input.media[0]` ({ type
 * 'first_frame', url: a data: URI }) on a DashScope animate-capable leg
 * (wan2.7-i2v) or `image_url` on Z.AI / a custom leg whose registry entry is
 * flagged [animate]. A leg that cannot animate is not in the run set when a
 * reference is present; when NO animate-capable leg is servable, the call is
 * refused honestly (never a silent text-only render of "animate this
 * picture"). Only ADMIN-placed legs (seat / custom fallback / LOCAL) may LEAD
 * an i2v run: the T2V built-in tail's animate member (cogvideox-3) never
 * preempts VIDEO_ANIMATE_FALLBACK_CHAIN's fast primary (wan2.7-i2v).
 *
 * BUDGET: one call may run up to VIDEO_TOTAL_BUDGET_MS (10 min) across all
 * legs; each leg's submit/poll window is capped by its OWN deadline —
 * min(the call deadline, legStart + leg.timeoutMs, the call deadline minus the
 * reserve owed to the legs after it) — so no single request hangs AND a slow
 * leg 0 can never starve its fallbacks. A leg is never STARTED below
 * VIDEO_MIN_LEG_MS (> the reserve poll #1 needs), so no paid job is submitted
 * only to die before its first status answer can mean anything. This stays
 * under the agent tool's 15-min hard race (coding/agent.ts
 * TOOL_HARD_TIMEOUT_MS).
 *
 * KEY HYGIENE: no request body or header is ever logged (bodies carry base64
 * stills); warn lines carry model / provider / HTTP status / a key-scrubbed
 * message; an axios error's `.config` (Authorization + body) is never
 * stringified.
 */

import axios from 'axios';
import logger from '../../utils/logger';
import { externalProviderEnvKey, isExternalThirdPartyVendorUrl, sovereignStrictMode } from './platform/sovereign-strict';
import { providerAuthHeaders } from './coding/provider-key-pool';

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
 * (wan2.7-t2v-pro, cogvideox-3-pro) are deliberately NOT offered, and the
 * wan2.7-t2v-flash entry was REMOVED 2026-12-06 (a3e6b358 reopen): the id has
 * never existed on Model Studio — every submit answered HTTP 404
 * {"code":"InvalidParameter","message":"Model not exist."} (6 in 24 h). The
 * official Wan index has no flash tier in wan2.7; wan2.7-t2v IS the current
 * text-to-video id.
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
    notes: 'image-to-video: the attached still is the FIRST frame and the prompt describes the motion (input.media is required — a text-only call is refused; seat wan2.7-t2v for text-to-video)',
  },
  'cogvideox-3': {
    provider: 'zai', envKey: 'ZAI_API_KEY', animate: true, sizes: ZAI_SIZES, probeSize: '1280x720',
    // timeoutMs covers the MEASURED healthy envelope — 329.7–549.7 s for the
    // 9 successes of 2026-12-06, quality mode (ticket a3e6b358) — plus the
    // 32 s poll reserve. Z.AI documents an async PROCESSING task with NO
    // published latency ceiling, and the old 420 s own-deadline killed healthy
    // renders at ~389 s / 72 polls (reopen row e5f32b4e, 2026-12-06T21:09:44Z:
    // "31185 ms left, 72 polls"). As the built-in chain TAIL the leg deadline
    // spans the whole call budget, so the effective poll ceiling is 600 s − 32 s
    // = 568 s, above the 549.7 s healthy max.
    durations: [5, 10], timeoutMs: 600_000, retries: 1, price: '$0.04 / second', rpm: 10,
    notes: 'different vendor from DashScope (the provider-outage hedge); 5–10 s, 1080p; also animates a still; a healthy quality-mode render is 5.5–9.2 min (measured 2026-12-06)',
  },
};
export const VIDEO_BUILT_IN_IDS: readonly string[] = Object.keys(VIDEO_BUILT_INS);
/**
 * The built-in fallback order appended after the seat model + its custom
 * fallback. wan2.7-t2v — the only CURRENT DashScope text-to-video id (the
 * Model Studio Wan index lists no flash tier in wan2.7) — is the same-key
 * fallback; the nonexistent wan2.7-t2v-flash sat here until 2026-12-06
 * (ticket a3e6b358 reopen) 404-ing on every call.
 */
export const VIDEO_BUILT_IN_CHAIN: readonly string[] = ['wan2.7-t2v', 'cogvideox-3'];
/**
 * Animate-capable legs appended when a REFERENCE still is present and the
 * admin-placed prefix (seat / custom fallback / LOCAL) has no animate leg.
 * Fast primary first (wan2.7-i2v, ~90 s for a 5 s clip): the T2V built-in
 * tail's animate member (cogvideox-3, 5.5–9.5 min a clip) joins the run set
 * only VIA this chain — never ahead of its primary (measured 2026-12-06,
 * ticket a3e6b358).
 */
export const VIDEO_ANIMATE_FALLBACK_CHAIN: readonly string[] = ['wan2.7-i2v', 'cogvideox-3'];

// ── The LOCAL leg: the runner image's bundled video-generation model seat ────
/**
 * The FREE/LOCAL path (docs/CODING_RUNNER_IMAGE.md § "The video-generation
 * model seat", todo 064c5006): the Digby coding-runner image ships
 * `digby-video-serve` — a stdlib-only OpenAI-Videos-API server over a
 * LOCALLY-served model (weights installed by the operator's explicit opt-in
 * `digby-video-install`; multi-GB, so NEVER a build-time layer; NEVER a paid
 * provider, NEVER a new signup). This leg points the seat at it. The contract
 * is exactly the custom registry leg's (POST {base}/videos → job → content),
 * so it rides the same customVideoLeg machinery — with NO api key: a local
 * server needs none.
 *
 * Config (plain env, NO switch suffix — the same class as DASHSCOPE_BASE /
 * VIDEO_CUSTOM_TIMEOUT_MS, so the switch registry does not count them; the
 * seat's own VIDEO_GENERATION_DISABLED ops switch gates the whole seat):
 *   DIGBY_VIDEO_LOCAL_URL      base of the local server (e.g. http://127.0.0.1:8945
 *                              or http://<tailnet-host>:8945/v1); ''/unset = the
 *                              leg is ABSENT and the chain is byte-identical to
 *                              before (off by default)
 *   DIGBY_VIDEO_LOCAL_MODEL    model id sent in submits (default wan2.1-t2v-1.3b —
 *                              the image's documented default local model)
 *   DIGBY_VIDEO_LOCAL_ANIMATE  '1' when the INSTALLED local model animates a still
 *                              (image-to-video weights); default off — the default
 *                              T2V install cannot, and a leg that cannot animate
 *                              never joins an image-to-video run set
 */
export const VIDEO_LOCAL_SPEC = 'local-video';
export const VIDEO_LOCAL_DEFAULT_MODEL = 'wan2.1-t2v-1.3b';
export function videoLocalUrl(env: Record<string, string | undefined> = process.env): string {
  return String(env.DIGBY_VIDEO_LOCAL_URL ?? '').trim().replace(/\/+$/, '');
}
export function videoLocalModel(env: Record<string, string | undefined> = process.env): string {
  return String(env.DIGBY_VIDEO_LOCAL_MODEL ?? '').trim() || VIDEO_LOCAL_DEFAULT_MODEL;
}
export function videoLocalAnimate(env: Record<string, string | undefined> = process.env): boolean {
  const v = String(env.DIGBY_VIDEO_LOCAL_ANIMATE ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'on';
}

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
/**
 * A leg is not started with less than this left of the whole-call budget.
 * MUST exceed VIDEO_MIN_POLL_MS + VIDEO_POLL_TIMEOUT_MS (the reserve poll #1
 * needs): a leg started below that submits a PAID job only to die before its
 * first status answer can mean anything (measured 2026-12-06: fallback legs
 * entered with 26–31 s, polled once, timed out — ticket a3e6b358).
 */
export const VIDEO_MIN_LEG_MS = 60_000;
/**
 * What a leg OWES each leg after it before it may burn the rest of the budget:
 * the round-trip of the FASTEST fallback render (submit + ~90 s render + first
 * polls + download). Applied per later leg, capped at what is actually left.
 */
const FALLBACK_RESERVE_MS = 120_000;
/** Largest clip bytes accepted from a provider (a 10 s 1080p mp4 is ~10–25 MB). */
export const MAX_VIDEO_OUTPUT_BYTES = 96 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 180_000;
/** A 429's Retry-After above this is not worth waiting for — the next leg serves. */
const RETRY_AFTER_MAX_MS = 5_000;
/** Job-status poll cadence (a clip takes minutes — 5 s is plenty and cheap). */
export const VIDEO_POLL_INTERVAL_MS = 5_000;
/** One status GET's own axios timeout. */
export const VIDEO_POLL_TIMEOUT_MS = 30_000;
/** The poll loop stops (timeout) with less than this left of the leg budget. */
export const VIDEO_MIN_POLL_MS = 2_000;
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

/** The seat's effective model, its custom fallback, the LOCAL leg and the
 *  built-in chain, plus whether the admin EXPLICITLY seated the video model.
 *  The LOCAL leg (the free/local path — runner image's digby-video-serve)
 *  joins only when DIGBY_VIDEO_LOCAL_URL is set: unset, the list is
 *  byte-identical to before the local seat existed. An EXPLICIT seat choice
 *  still wins over the free local leg; with NO explicit choice the local leg
 *  runs BEFORE the paid default chain — an operator who configures the local
 *  path and has no provider keys serves every clip free, and no new paid
 *  capacity is ever activated by turning it on. */
async function seatChainSpecs(): Promise<{ specs: string[]; explicitSeat: boolean; prefixCount: number }> {
  let effective = VIDEO_DEFAULT_MODEL;
  let fallback = '';
  let explicitSeat = false;
  try {
    const roles = await import('./model-endpoints/model-roles.service');
    const overrides = await roles.getModelRoleOverrides();
    effective = overrides[VIDEO_GENERATE_ROLE] || roles.roleDefaultModel(VIDEO_GENERATE_ROLE, overrides) || VIDEO_DEFAULT_MODEL;
    explicitSeat = Boolean(overrides[VIDEO_GENERATE_ROLE]);
    fallback = (await roles.resolveRoleFallback(VIDEO_GENERATE_ROLE)) || '';
  } catch (err: any) {
    logger.warn(`video-generate: seat config unreadable (${err?.message || err}) — using the built-in default ${VIDEO_DEFAULT_MODEL}`);
  }
  const localSpec = videoLocalUrl() ? VIDEO_LOCAL_SPEC : '';
  // The ADMIN-placed prefix ahead of the built-in tail. `prefixCount` = how
  // many specs came from it: image-to-video lets ONLY prefix legs lead, so the
  // T2V built-in tail's animate member (cogvideox-3) never preempts
  // VIDEO_ANIMATE_FALLBACK_CHAIN's fast primary (see generateVideo).
  const rawPrefix = explicitSeat
    ? [effective, fallback, localSpec]
    : [localSpec, effective, fallback];
  const prefix: string[] = [];
  for (const s of rawPrefix) {
    const v = String(s || '').trim();
    if (v && !prefix.includes(v)) prefix.push(v);
  }
  const tail = sovereignStrictMode() ? [] : VIDEO_BUILT_IN_CHAIN.filter(s => !prefix.includes(s));
  return { specs: [...prefix, ...tail], explicitSeat, prefixCount: prefix.length };
}

/** One spec → a runnable leg, or null (reason appended to `skipped`). */
async function legForSpec(spec: string, skipped: string[], probe = false): Promise<VideoLeg | null> {
  if (spec === VIDEO_LOCAL_SPEC) {
    const url = videoLocalUrl();
    if (!url) { skipped.push(`${VIDEO_LOCAL_SPEC} needs DIGBY_VIDEO_LOCAL_URL`); return null; }
    // No key, no registry row: the local server is the whole leg. The instance-
    // wide VIDEO_CUSTOM_TIMEOUT_MS already covers slow local backends (its own
    // doc names the ComfyUI / Wan stack case), and the busy-503 wait in runLeg
    // applies (the server renders one clip at a time).
    return {
      spec, model: videoLocalModel(), provider: 'custom', apiKey: '',
      animate: videoLocalAnimate(), sizes: CUSTOM_SIZES, probeSize: CUSTOM_PROBE_SIZE,
      durations: CUSTOM_DURATIONS, retries: 0,
      timeoutMs: probe ? Math.max(videoCustomTimeoutMs(), videoProbeTimeoutMs()) : videoCustomTimeoutMs(),
      videosUrl: `${url}/videos`,
    };
  }
  const builtIn = VIDEO_BUILT_INS[spec];
  if (builtIn) {
    if (sovereignStrictMode()) {
      skipped.push(`${spec} blocked by SOVEREIGN_STRICT_MODE=1`);
      return null;
    }
    const apiKey = (externalProviderEnvKey(builtIn.envKey) || '').trim();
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
    // 2026-11-25: a plan row whose plan is known spent is skipped (the next
    // leg of the chain serves) instead of paying a refused call first.
    const { nonChatPlanRowHeldUntil } = await import('./coding/serving-plans-hook');
    const heldUntil = await nonChatPlanRowHeldUntil(spec);
    if (heldUntil) {
      logger.info(`video-generate: "${spec}" — its plan's quota is spent until ${new Date(heldUntil).toISOString()} — skipping this leg`);
      skipped.push(`"${spec}" — its plan's quota is spent (resets ${new Date(heldUntil).toISOString().slice(0, 16)}Z)`);
      return null;
    }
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
    const videosBase = reg.videosUrl ?? reg.baseUrl;
    if (sovereignStrictMode() && isExternalThirdPartyVendorUrl(videosBase)) {
      skipped.push(`"${spec}" blocked by SOVEREIGN_STRICT_MODE=1 (external vendor host)`);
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
      // http://<tailnet-host>:<port>/v1 for a self-hosted shim) — same rule as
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

/**
 * DashScope poll-time job-failure detail for the async "Green net" content
 * check — the POLL-TIME sibling of the submit-time DataInspectionFailed code
 * (the moderation runs AFTER the async submit, so an input-side flag arrives
 * as a FAILED task_status whose detail carries the provider's text, not as
 * an error code). The detail names WHICH side was flagged (live rows, ticket
 * a3e6b358 reopen 2, 2026-12-07 12:51–12:54):
 *   "Green net check failed for image (input): Input data may contain
 *    inappropriate content." — the FIRST FRAME the caller attached. The same
 *    bytes are refused on resubmission, so this is TERMINAL: 'refused' stops
 *    the leg chain exactly like a submit-time refusal (the fallback provider
 *    measured 2/2 refusing the same flagged image — two paid cogvideox-3
 *    submits that only answered HTTP 400, rows 100a5e86/620eb865).
 *   "Green net check failed for image (output): Output data may contain
 *    inappropriate content." — the RENDERED clip was flagged after the input
 *    passed. A different vendor's model may render the same still clean (the
 *    cogvideox-3 fallback DELIVERED the clip 2 min after a wan2.7-i2v output
 *    flag, 12:54:29→12:56:45), so it stays provider-class and the fallback
 *    legs still run.
 */
function dashScopePollRefusalKind(detail: unknown): 'input' | 'output' | null {
  const s = typeof detail === 'string' ? detail : '';
  if (!s) return null;
  if (/green net check failed for image \(input\)|input data may contain inappropriate content/i.test(s)) return 'input';
  if (/green net check failed for image \(output\)|output data may contain inappropriate content/i.test(s)) return 'output';
  return null;
}

/**
 * The body of a 4xx status-poll failure, decoded and key-scrubbed. A
 * provider's async refusal can arrive as an HTTP 4xx ON the status endpoint,
 * and the reason (Zhipu's 1301 "content contains sensitive content") lives
 * in that body, not the status line — the live 2026-12-07 400 rows carried no
 * reason at all after the throw (ticket a3e6b358 reopen 2). The poll response
 * is an ARRAYBUFFER (parseJobStatus decodes it), so accept Buffer, string or
 * a plain object (the test harness hands objects).
 */
function pollStatusBody(pollErr: any, apiKey?: string): string {
  try {
    const d = pollErr?.response?.data;
    if (d == null || d === '') return '';
    let text = '';
    if (typeof d === 'string') text = d;
    else if (Buffer.isBuffer(d) || d instanceof ArrayBuffer || ArrayBuffer.isView(d)) text = Buffer.from(d as any).toString('utf8');
    else { try { text = JSON.stringify(d) ?? ''; } catch { return ''; } }
    const flat = text.replace(/\s+/g, ' ').trim();
    return flat ? redactKeyMaterial(flat, apiKey).slice(0, 160) : '';
  } catch { return ''; }
}

/**
 * A content-safety refusal found in a status-endpoint error body: a Zhipu
 * 1301 / DashScope DataInspectionFailed code, or the provider's own
 * content-safety phrasing. Terminal like a submit-time refusal.
 */
function pollStatusRefusal(body: string): string {
  if (!body) return '';
  const m = /"(?:code|error_code)"\s*:\s*"([^"]{1,64})"/.exec(body);
  const code = m?.[1] ?? '';
  if (isZaiRefusalCode(code) || isDashScopeRefusalCode(code)) return code;
  if (/sensitive content|inappropriate content|content policy|data inspection/i.test(body)) return 'content-safety';
  return '';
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
    ...(auth?.apiKey && sameOrigin ? { headers: providerAuthHeaders(auth.apiKey, auth.origin ?? url) } : {}),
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
  /**
   * Absolute wall-clock deadline of THIS leg — the ceiling for its submit,
   * status polls and in-leg waits: min(call deadline, legStart +
   * leg.timeoutMs, call deadline − the reserve owed to the legs after it).
   * pollJob honors THIS, not the call deadline, so a slow leg 0 can never
   * starve its fallbacks (measured 2026-12-06: cogvideox-3 polled 148 s past
   * its own 420 s timeoutMs until the call budget hit 32 s, and the i2v
   * fallback then died after ONE poll — ticket a3e6b358). A finished clip's
   * byte DOWNLOAD still rides the call deadline — no later leg runs after a
   * success, and the render is already paid for.
   */
  legDeadline: number;
}

/** The data URL a still rides as on every provider (DashScope img_url / Z.AI image_url / custom image_url). */
function referenceDataUrl(reference: { bytes: Buffer; mimeType: string }): string {
  return `data:${reference.mimeType};base64,${reference.bytes.toString('base64')}`;
}

/**
 * DashScope native video-synthesis submit (ASYNC-ONLY route: the sync
 * multimodal route used for images does not serve video). The wan2.7/3.0
 * family speaks the CURRENT Model Studio contract (verified 2026-12-06
 * against the official image-to-video / text-to-video references, ticket
 * a3e6b358): a still rides `input.media: [{ type: 'first_frame', url }]` (a
 * data: URI is accepted), `parameters` carries `resolution` ('720P'/'1080P')
 * and `ratio` (t2v only — i2v follows the still's aspect) and NO `size`
 * (wan2.7/3.0 reject it; the live error was `Field required: input.media`
 * because the legacy shape never carries it). Older wan2.x kept input.img_url
 * + size 'W*H' — retained for any future legacy model.
 */
const DASHSCOPE_MEDIA_FAMILY = /^wan(2\.7|3\.0)/;

/** The wan2.7-family resolution tier for a 'W*H' size (720p-class stays 720P; 1080P bills 1.5×). */
function dashscopeResolution(size: string): '720P' | '1080P' {
  const { width, height } = parseSize(size);
  return Math.max(width ?? 0, height ?? 0) >= 1440 ? '1080P' : '720P';
}

/** The wan2.7-family aspect ratio for a 'W*H' size (t2v models only — i2v follows the still). */
function dashscopeRatio(size: string): '16:9' | '9:16' | '1:1' {
  const { width, height } = parseSize(size);
  if (width && height) return width > height ? '16:9' : height > width ? '9:16' : '1:1';
  return '16:9';
}

async function dashscopeSubmit(leg: VideoLeg, req: LegRequest, timeoutMs: number): Promise<string> {
  const family = DASHSCOPE_MEDIA_FAMILY.test(leg.model);
  const body: Record<string, unknown> = {
    model: leg.model,
    input: {
      prompt: req.prompt,
      ...(req.reference ? {
        ...(family
          ? { media: [{ type: 'first_frame', url: referenceDataUrl(req.reference) }] }
          : { img_url: referenceDataUrl(req.reference) }),
      } : {}),
    },
    parameters: family
      ? {
          resolution: dashscopeResolution(req.size),
          // i2v (any run with a still, and the -i2v model family) takes NO
          // ratio: the output follows the first frame's aspect.
          ...(req.reference || /-i2v/.test(leg.model) ? {} : { ratio: dashscopeRatio(req.size) }),
          duration: req.durationSec,
          prompt_extend: !req.probe,
          watermark: false,
        }
      : {
          size: req.size,
          duration: req.durationSec,
          prompt_extend: !req.probe,
          watermark: false,
        },
  };
  const resp = await axios.post(leg.videosUrl, body, {
    headers: providerAuthHeaders(leg.apiKey, leg.videosUrl, { 'Content-Type': 'application/json', 'X-DashScope-Async': 'enable' }),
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
    headers: providerAuthHeaders(leg.apiKey, leg.videosUrl, { 'Content-Type': 'application/json' }),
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
 * request (≤ 30 s) so nothing hangs; the loop runs INSIDE the leg's OWN
 * deadline (req.legDeadline — the call deadline clamped by the leg's
 * timeoutMs and the fallback reserve), which is the polling ceiling.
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
        headers: pollAuth ? providerAuthHeaders(leg.apiKey, leg.videosUrl) : {},
        timeout: clampToDeadline(VIDEO_POLL_TIMEOUT_MS, req.legDeadline),
        maxContentLength: 2 * MAX_VIDEO_OUTPUT_BYTES,
        responseType: 'arraybuffer',
      });
    } catch (pollErr: any) {
      const status: number | undefined = pollErr?.response?.status;
      if (typeof status === 'number' && status >= 400 && status < 500 && status !== 429) {
        // The body says WHY the provider killed the job — keep it (the live
        // 2026-12-07 rows answered a bare "HTTP 400" while the refusal sat in
        // the discarded body, ticket a3e6b358 reopen 2). A body-carried
        // content-safety refusal is terminal like a submit-time one — EXCEPT
        // an OUTPUT-side flag, which keeps the fallback legs eligible exactly
        // as in the failed-state path below (review MINOR-1); any other 4xx
        // stays provider-class but now carries its reason.
        const body = pollStatusBody(pollErr, leg.apiKey);
        const refusal = dashScopePollRefusalKind(body) === 'output' ? '' : pollStatusRefusal(body);
        if (refusal) {
          throw new VideoGenerationError('refused', `${leg.model} job ${jobLabel} refused on content-safety grounds — the status endpoint answered HTTP ${status} (${refusal}${body ? `: ${body}` : ''})`);
        }
        throw new VideoGenerationError('provider', `${leg.model} job ${jobLabel}: status endpoint answered HTTP ${status}${body ? ` — ${body}` : ''}`);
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
        // An INPUT-side content flag is terminal (the same image is refused on
        // resubmit — stop the chain like a submit-time refusal, and never
        // submit the fallback legs the same flagged bytes will only 400 on);
        // an OUTPUT-side flag stays provider-class so the fallback legs still
        // run (a different vendor's model may render the same still clean —
        // ticket a3e6b358 reopen 2, measured 2026-12-07 12:51–12:54).
        if (dashScopePollRefusalKind(finished.detail) === 'input') {
          throw new VideoGenerationError('refused', `${leg.model} job ${jobLabel} refused on content-safety grounds — the attached image was flagged by the provider's content check${finished.detail ? ` (${redactKeyMaterial(finished.detail, leg.apiKey).slice(0, 200)})` : ''}; the same image is refused on resubmission, so attach a different image or reword the request`);
        }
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
    const remaining = req.legDeadline - Date.now();
    if (remaining < VIDEO_MIN_POLL_MS + VIDEO_POLL_TIMEOUT_MS) {
      const ceiling = req.legDeadline < req.deadline ? 'this leg' : 'the call';
      throw new VideoGenerationError('timeout', `${leg.model} job ${jobLabel} timed out: ${ceiling} polling budget ran out (${Math.max(0, remaining)} ms left, ${polls} polls) before the clip completed`);
    }
    await sleep(Math.min(VIDEO_POLL_INTERVAL_MS, Math.max(VIDEO_MIN_POLL_MS, remaining - VIDEO_POLL_TIMEOUT_MS)));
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
    headers: providerAuthHeaders(leg.apiKey, url, { 'Content-Type': 'application/json' }),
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
 * clamped to the leg's OWN deadline (req.legDeadline). A leg that answered
 * with a direct URL downloads against the CALL deadline (the render is done).
 */
async function runLeg(leg: VideoLeg, req: LegRequest, timeoutMs: number): Promise<LegOutput> {
  let attempt = 0;
  let waited = false;
  for (;;) {
    try {
      const attemptTimeout = clampToDeadline(timeoutMs, req.legDeadline);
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
      const remaining = req.legDeadline - Date.now();
      // A self-hosted omni-model shim is EXCLUSIVE (one render at a time) and
      // answers a concurrent submit with 503 — a transient busy, not a broken
      // backend. Wait once (Retry-After when given, else 3 s) before falling
      // through to the next leg. Never for a pinned `spec` probe? It is safe
      // there too: the wait is bounded and the probe budget is minutes.
      if (status === 503 && leg.provider === 'custom' && !waited) {
        const wait = retryAfterMs(err?.response?.headers?.['retry-after']) ?? 3_000;
        if (wait <= RETRY_AFTER_MAX_MS && remaining - wait >= VIDEO_MIN_LEG_MS) {
          waited = true;
          logger.warn(`video-generate: ${leg.model} (custom) busy (HTTP 503) — waiting ${wait} ms once`);
          await sleep(wait);
          continue;
        }
      }
      if (status === 429 && !waited) {
        const wait = retryAfterMs(err?.response?.headers?.['retry-after']);
        if (wait != null && wait <= RETRY_AFTER_MAX_MS && remaining - wait >= VIDEO_MIN_LEG_MS) {
          waited = true;
          logger.warn(`video-generate: ${leg.model} (${leg.provider}) rate-limited — waiting ${wait} ms once (Retry-After)`);
          await sleep(wait);
          continue;
        }
      }
      if (typeof status === 'number' && status >= 500 && attempt < leg.retries) {
        if (remaining < VIDEO_MIN_LEG_MS) {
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

/**
 * Ops kill switch (private port of public c8f80ec / #57): VIDEO_GENERATION_DISABLED=1
 * turns the Video generator seat OFF instance-wide without a deploy — a paid,
 * minutes-long provider call reachable from every human chat turn needs a
 * one-env-change stand-down (a provider incident, a spend spike, a content
 * review). The tool STAYS in the surface and answers honestly ("not set up on
 * this instance … turned off"), so the doctrine's "call it, and if the call
 * fails quote its error" holds and the capability-negation guard sees a call,
 * not a silent gap. Read per call.
 */
export function videoGenerationDisabled(env: Record<string, string | undefined> = process.env): boolean {
  const v = String(env.VIDEO_GENERATION_DISABLED ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'on';
}

export async function generateVideo(input: GenerateVideoInput): Promise<GeneratedVideo> {
  if (videoGenerationDisabled()) {
    throw new VideoGenerationError('unconfigured', 'Video generation is turned off on this instance by its operator (VIDEO_GENERATION_DISABLED=1).');
  }
  const t0 = Date.now();
  const prompt = buildPrompt(input.prompt);
  if (!prompt) throw new VideoGenerationError('provider', 'A prompt is required to generate a video');
  const aspect: VideoAspect = VIDEO_ASPECTS.includes(input.aspect as VideoAspect) ? (input.aspect as VideoAspect) : 'landscape';
  const pinned = String(input.spec || '').trim();
  const chain = pinned ? { specs: [pinned], explicitSeat: true, prefixCount: 1 } : await seatChainSpecs();
  const specs = chain.specs;
  // When the admin never seated a model, the LOCAL leg is the PRIMARY, not a
  // substitute: a serve by it is not narrated as "stood in for wan2.7-t2v".
  const localPrimary = !pinned && !chain.explicitSeat;
  const skipped: string[] = [];
  const legs: VideoLeg[] = [];
  // The ADMIN-placed legs (spec index < chain.prefixCount: the seat model, its
  // custom fallback, the LOCAL leg) — the only legs that may LEAD an
  // image-to-video run.
  const prefixLegs: VideoLeg[] = [];
  for (const [i, s] of specs.entries()) {
    const leg = await legForSpec(s, skipped, input.probe === true);
    if (!leg) continue;
    legs.push(leg);
    if (i < chain.prefixCount) prefixLegs.push(leg);
  }
  if (!legs.length) throw new VideoGenerationError('unconfigured', videoUnconfiguredMessage(skipped));

  let referenceMode: VideoReferenceMode = 'none';
  let runLegs = legs;
  if (input.reference?.bytes?.length) {
    // ONLY admin-placed legs may lead an i2v run: the T2V built-in tail's
    // animate member (cogvideox-3, 5.5–9.5 min a clip) must not preempt
    // VIDEO_ANIMATE_FALLBACK_CHAIN's fast primary (wan2.7-i2v, ~90 s) — it
    // joins the run set only VIA that chain (measured 2026-12-06, ticket
    // a3e6b358).
    const animateLegs = prefixLegs.filter(l => l.animate);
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
        'No animate-capable video model is servable for the reference image (image-to-video). Assign wan2.7-i2v (DashScope) or a [video] endpoint model flagged [animate], set DIGBY_VIDEO_LOCAL_ANIMATE=1 on a local install with image-to-video weights (docs/CODING_RUNNER_IMAGE.md), or call generate_video without a reference for text-to-video.',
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
  let budgetSkippedLegs = 0;
  const seatSpec = pinned ? '' : (specs.find(s => s !== VIDEO_LOCAL_SPEC) || '');
  let seatSpecReason: 'timeout' | 'provider' | 'unavailable' | null =
    seatSpec && !legs.some(l => l.spec === seatSpec) ? 'unavailable' : null;

  for (const [legIndex, leg] of runLegs.entries()) {
    const remaining = deadline - Date.now();
    if (remaining < VIDEO_MIN_LEG_MS) {
      // Record the starvation even when an earlier leg already failed — the
      // final message must say the remaining legs were never attempted and
      // the failure class must stay `timeout` (review MINOR-2, ticket
      // a3e6b358).
      budgetDied = true;
      budgetSkippedLegs = runLegs.length - legIndex;
      if (!lastErr) lastErr = new Error(`the time budget is exhausted (${Math.max(0, remaining)} ms left; a video leg needs ${VIDEO_MIN_LEG_MS} ms to start)`);
      break;
    }
    // The leg's OWN ceiling: min(the call deadline, this leg's timeoutMs, the
    // call deadline minus what the legs after it are owed). pollJob honors
    // THIS, so a slow leg 0 can never poll past its own budget into the
    // fallbacks' share (measured 2026-12-06: cogvideox-3 polled 148 s past
    // its 420 s timeoutMs; the i2v fallback then got 26 s and died after ONE
    // poll — ticket a3e6b358).
    const legsAfter = runLegs.length - 1 - legIndex;
    const reserve = Math.min(legsAfter * FALLBACK_RESERVE_MS, Math.max(0, remaining - VIDEO_MIN_LEG_MS));
    const legDeadline = Math.min(deadline, Date.now() + leg.timeoutMs, deadline - reserve);
    const durationSec = videoDurationFor(leg.durations, input.duration, input.probe === true);
    const req: LegRequest = {
      prompt,
      size: input.probe === true ? leg.probeSize : leg.sizes[aspect],
      durationSec,
      probe: input.probe === true,
      ...(referenceMode === 'native' ? { reference: { bytes: input.reference!.bytes, mimeType: input.reference!.mimeType } } : {}),
      deadline,
      legDeadline,
    };
    try {
      const out = await runLeg(leg, req, leg.timeoutMs);
      const dims = parseSize(req.size);
      return {
        ...out,
        ...(out.width || out.height ? {} : dims),
        model: leg.model, provider: leg.provider, spec: leg.spec, latencyMs: Date.now() - t0, referenceMode,
        ...(out.durationSec ? {} : { durationSec }),
        ...(seatSpec && seatSpecReason && leg.spec !== seatSpec
          && !(localPrimary && leg.spec === VIDEO_LOCAL_SPEC)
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
  const budgetNote = budgetSkippedLegs > 0
    ? ` (${budgetSkippedLegs} leg${budgetSkippedLegs === 1 ? '' : 's'} never attempted: budget exhausted)`
    : '';
  throw new VideoGenerationError(code, `Video generation failed${lastLeg ? ` (last leg ${lastLeg.model} via ${lastLeg.provider})` : ''}: ${describeError(lastErr, lastLeg?.apiKey)}${budgetNote}`);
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

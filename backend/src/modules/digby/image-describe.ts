/**
 * Shared vision capability — describe an image with the IMAGE READER seat
 * (model role `vision_describe`; built-in default glm-5.3-flash on Z.AI, the
 * natively-multimodal member of the GLM-5 series). Extracted 2026-08-24 from
 * documents.controller.ts so the feedback-ticket pipeline
 * (feedback/feedback-images.ts) can reuse the SAME vision hop instead of
 * growing a second one.
 *
 * Model history: qwen-vl-max (DashScope) → gpt-5.6-luna (2026-08-24) →
 * glm-5.3-flash (owner wave 2026-09-03: native-vision cutover) → the
 * `vision_describe` SEAT (2026-09-22, owner: every model call admin-editable —
 * Account → Admin → Endpoints → Model roles → "Image reader"). The seat's
 * chain: its model, the admin's custom fallback, then the built-in default.
 *
 * Contract: returns the RAW description text (callers add their own framing —
 * the knowledge-base path wraps it in `[IMAGE: <filename>]`, the feedback
 * path caps it and inlines it into a dispatch brief). Throws when no provider
 * in the chain can be called (keyless), on an unsupported type, or when every
 * provider returned nothing — callers that must never fail (feedback dispatch)
 * wrap the call in try/catch and degrade.
 */

import { convertHeicToJpeg, isHeicMime } from './heic';
import { imageUrlPart, providerKeyMissing, resolveSeat, seatCompletion, seatProviderChain, warnSeatFailure } from './seat-call';
import { noteProviderQuotaHoldUntil, providerCooldownUntil } from './coding/provider-cooldown';
import { isProviderPlanWindowQuota, parseQuotaResetText, quotaObservationHoldUntil } from './coding/provider-quota';

function shouldSkipCooledVisionProvider<T extends { label?: string }>(chain: readonly T[], idx: number): boolean {
  if (!providerCooldownUntil(chain[idx]?.label)) return false;
  return chain.some((p, i) => i !== idx && !providerKeyMissing(p as any) && !providerCooldownUntil(p?.label));
}

/** Process-wide concurrency cap on vision describe/question hops (Wave 9B Class 3.2). */
export const MAX_CONCURRENT_VISION_DESCRIBE = 2;
const MAX_VISION_TRANSIENT_RETRIES = 2;
const VISION_RETRY_BASE_MS = [300, 900];
const VISION_RETRY_JITTER_MS = 200;
const VISION_RETRY_AFTER_CAP_MS = 3_000;

let activeVisionDescribeCalls = 0;
const visionDescribeWaitQueue: Array<() => void> = [];

async function withVisionDescribeSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeVisionDescribeCalls < MAX_CONCURRENT_VISION_DESCRIBE) {
    activeVisionDescribeCalls += 1;
  } else {
    await new Promise<void>((resolve) => { visionDescribeWaitQueue.push(resolve); });
  }
  try {
    return await fn();
  } finally {
    const next = visionDescribeWaitQueue.shift();
    if (next) {
      next();
    } else {
      activeVisionDescribeCalls = Math.max(0, activeVisionDescribeCalls - 1);
    }
  }
}

function visionErrorStatus(err: unknown): number | undefined {
  const errObj = err as any;
  const rawStatus = errObj?.response?.status ?? errObj?.status;
  if (typeof rawStatus === 'number') return rawStatus;
  const msg = err instanceof Error ? err.message : String(err ?? '');
  const m = /\bHTTP\s+(\d{3})\b/i.exec(msg);
  return m ? Number(m[1]) : undefined;
}

function isTransientVisionStatus(status: number | undefined): boolean {
  return status === 429 || (typeof status === 'number' && status >= 500 && status <= 599);
}

function parseVisionRetryAfterMs(err: unknown): number | null {
  const headers = (err as any)?.response?.headers;
  const raw = headers?.['retry-after'] ?? headers?.['Retry-After'];
  if (raw == null) return null;
  const s = String(raw).trim();
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    return Math.min(Math.max(0, Math.round(Number(s) * 1000)), VISION_RETRY_AFTER_CAP_MS);
  }
  const when = Date.parse(s);
  if (!Number.isNaN(when)) {
    return Math.min(Math.max(0, when - Date.now()), VISION_RETRY_AFTER_CAP_MS);
  }
  return null;
}

const sleepVisionRetry = (ms: number): Promise<void> => new Promise((resolve) => {
  const t = setTimeout(resolve, ms);
  (t as any).unref?.();
});

function maybeLatchVisionQuotaHold(provider: { label?: string }, err: unknown): boolean {
  const errObj = err as any;
  const body = errObj?.response?.data;
  const bodyText = typeof body === 'string'
    ? body
    : body && typeof body === 'object'
      ? JSON.stringify(body)
      : '';
  const msg = [err instanceof Error ? err.message : String(err ?? ''), bodyText].filter(Boolean).join(' ');
  const parsedStatus = typeof errObj?.response?.status === 'number'
    ? errObj.response.status
    : typeof errObj?.status === 'number'
      ? errObj.status
      : (() => {
        const m = /\bHTTP\s+(402|403|429)\b/i.exec(msg);
        return m ? Number(m[1]) : undefined;
      })();
  if (!isProviderPlanWindowQuota({ errorStatus: parsedStatus, errorMessage: msg })) return false;
  const resetText = parseQuotaResetText(msg);
  const holdUntil = quotaObservationHoldUntil({ at: new Date().toISOString(), ...(resetText ? { resetText } : {}) });
  if (holdUntil !== null) {
    noteProviderQuotaHoldUntil(provider?.label, holdUntil);
    return true;
  }
  return false;
}

/** The Image reader seat's BUILT-IN default (exported so ensemble callers can
 *  label their injections; prefer resolveVisionDescribeModel() for the live one). */
export const VISION_UTILITY_MODEL = 'glm-5.3-flash';
export const VISION_DESCRIBE_ROLE = 'vision_describe';

/** The model id the Image reader seat runs RIGHT NOW (override or built-in). */
export async function resolveVisionDescribeModel(): Promise<string> {
  try {
    return (await resolveSeat(VISION_DESCRIBE_ROLE, VISION_UTILITY_MODEL)).provider.model;
  } catch {
    return VISION_UTILITY_MODEL;
  }
}

const DESCRIBE_PROMPT = `Analyze this image thoroughly for use as reference material in a knowledge base. Include:
- A comprehensive description of what is shown
- Any text visible in the image (transcribed exactly, word for word)
- Charts, graphs, tables: describe the data completely with all values
- Diagrams, screenshots, UI elements: describe in detail
- Key details, labels, numbers, dates, measurements
- The overall context and purpose of the image

File: `;

// glm-5.3-flash REASONS before answering (prod probe MP0903: 96/100 tokens
// went to reasoning on a trivial image) — the budget must cover thinking +
// the full description or the description gets truncated.
const DESCRIBE_MAX_TOKENS = 4000;
const DESCRIBE_TIMEOUT_MS = 45_000;

export async function describeImageWithVision(
  buffer: Buffer,
  mimeType: string,
  filename: string,
): Promise<string> {
  // HEIC/HEIF (owner report 2026-09-03): iPhone uploads arrive as .heic and
  // vision endpoints reject the format outright — convert to JPEG for the hop
  // (pure-JS/WASM heic-convert). Only a decoder failure keeps the old
  // "convert first" error (a genuinely unreadable file, honestly reported).
  if (isHeicMime(mimeType)) {
    const jpeg = await convertHeicToJpeg(buffer);
    if (!jpeg) throw new Error('HEIC/HEIF images are not supported. Please convert to JPEG or PNG first.');
    buffer = jpeg;
    mimeType = 'image/jpeg';
  }
  const base64 = buffer.toString('base64');
  const messages = [{
    role: 'user',
    content: [
      imageUrlPart(mimeType, base64),
      { type: 'text', text: `${DESCRIBE_PROMPT}${filename}` },
    ],
  }];

  return withVisionDescribeSlot(async () => {
    const chain = await seatProviderChain(VISION_DESCRIBE_ROLE, VISION_UTILITY_MODEL, { requiresVision: true });
    let lastError: Error | null = null;
    for (let round = 0; round <= MAX_VISION_TRANSIENT_RETRIES; round += 1) {
      let retryableThisRound = false;
      let retryAfterMs: number | null = null;
      for (let i = 0; i < chain.length; i += 1) {
        const provider = chain[i];
        const keyless = providerKeyMissing(provider);
        if (keyless) { lastError = new Error(`Image reader seat: ${keyless}`); continue; }
        if (round > 0 && providerCooldownUntil(provider?.label)) continue;
        if (shouldSkipCooledVisionProvider(chain, i)) continue;
        try {
          const r = await seatCompletion(provider, messages, { maxTokens: DESCRIBE_MAX_TOKENS, timeoutMs: DESCRIBE_TIMEOUT_MS });
          if (r.text) return r.text;
          lastError = new Error(`Image reader seat: ${provider.model} returned no description${r.hadReasoning ? ' (it spent the budget reasoning)' : ''}`);
        } catch (err: any) {
          const quotaLatched = maybeLatchVisionQuotaHold(provider, err);
          warnSeatFailure(VISION_DESCRIBE_ROLE, provider, err);
          lastError = err instanceof Error ? err : new Error(String(err));
          if (!quotaLatched && !providerCooldownUntil(provider?.label) && isTransientVisionStatus(visionErrorStatus(err))) {
            retryableThisRound = true;
            const parsedRa = parseVisionRetryAfterMs(err);
            if (parsedRa !== null) {
              retryAfterMs = retryAfterMs === null ? parsedRa : Math.max(retryAfterMs, parsedRa);
            }
          }
        }
      }
      if (!retryableThisRound || round >= MAX_VISION_TRANSIENT_RETRIES) break;
      const base = VISION_RETRY_BASE_MS[round] ?? VISION_RETRY_BASE_MS[VISION_RETRY_BASE_MS.length - 1];
      const delay = Math.min(
        VISION_RETRY_AFTER_CAP_MS,
        Math.max(base, retryAfterMs ?? 0) + Math.floor(Math.random() * VISION_RETRY_JITTER_MS),
      );
      await sleepVisionRetry(delay);
    }
    throw lastError ?? new Error('No description could be extracted from the image');
  });
}

// ── Question-directed reading (2026-10-01, the coding `view_image` tool) ─────
// The TB 2.1 chess-best-move trial: a text-only coding lead (glm-5.3) was told
// to find the best move from /app/chess_board.png, had no way to SEE the
// image, and spent ~2 h building pixel template matchers that misread the
// board. answerImageQuestion asks the SAME Image reader seat chain a precise
// question instead of the knowledge-base description above: transcribe text
// exactly, read grids / boards / tables cell by cell with coordinates, and
// say what is uncertain instead of guessing.

const QUESTION_PROMPT = `You are the eyes of an agent that cannot see this image. Answer the question below precisely, from what is VISIBLE in the image.
Rules:
- Transcribe any text exactly, character for character (case, punctuation, numbers, units).
- For a grid, board, table, chart or diagram: give a cell-by-cell (element-by-element) reading with explicit coordinates — rows and columns, or the image's own labels (for example chess squares a1-h8, spreadsheet cells A1) — and state the orientation you used (which side or corner is which).
- Count carefully and list every item; do not summarize a list you were asked to read.
- When something is unclear, ambiguous, cropped or too small to read, say exactly what is uncertain and give the plausible alternatives — never guess silently.

Question: `;

/** Default question when the caller passes none. */
export const DEFAULT_IMAGE_QUESTION = 'Describe this image in full detail, transcribing any text exactly.';

// Generous on purpose: the seat model REASONS before answering (see
// DESCRIBE_MAX_TOKENS above), and a cell-by-cell reading of a board or a
// table is long — 4k would truncate it. 180 s per provider in the chain.
export const ANSWER_MAX_TOKENS = 16_000;
export const ANSWER_TIMEOUT_MS = 180_000;

export interface ImageAnswer {
  /** The answer prose. */
  answer: string;
  /** The model id that answered (the seat's own, its custom fallback, or the built-in). */
  model: string;
}

export interface AnswerImageQuestionOpts {
  userId?: string;
  maxTokens?: number;
  timeoutMs?: number;
}

/**
 * Ask the Image reader seat a QUESTION about an image. Same seat chain and
 * contract as describeImageWithVision (HEIC converted to JPEG first; throws
 * when no provider in the chain can be called, or every provider failed or
 * answered nothing), but returns the model that answered with the text.
 */
export async function answerImageQuestion(
  buffer: Buffer,
  mimeType: string,
  filename: string,
  question: string,
  opts: AnswerImageQuestionOpts = {},
): Promise<ImageAnswer> {
  if (isHeicMime(mimeType)) {
    const jpeg = await convertHeicToJpeg(buffer);
    if (!jpeg) throw new Error('HEIC/HEIF image could not be decoded. Convert it to JPEG or PNG first.');
    buffer = jpeg;
    mimeType = 'image/jpeg';
  }
  const q = String(question || '').trim() || DEFAULT_IMAGE_QUESTION;
  const messages = [{
    role: 'user',
    content: [
      imageUrlPart(mimeType, buffer.toString('base64')),
      { type: 'text', text: `${QUESTION_PROMPT}${q}\n\nFile: ${filename}` },
    ],
  }];

  const maxTokens = opts.maxTokens ?? ANSWER_MAX_TOKENS;
  const timeoutMs = opts.timeoutMs ?? ANSWER_TIMEOUT_MS;
  return withVisionDescribeSlot(async () => {
    const chain = await seatProviderChain(VISION_DESCRIBE_ROLE, VISION_UTILITY_MODEL, { ...(opts.userId ? { userId: opts.userId } : {}), requiresVision: true });
    let lastError: Error | null = null;
    for (let round = 0; round <= MAX_VISION_TRANSIENT_RETRIES; round += 1) {
      let retryableThisRound = false;
      let retryAfterMs: number | null = null;
      for (let i = 0; i < chain.length; i += 1) {
        const provider = chain[i];
        const keyless = providerKeyMissing(provider);
        if (keyless) { lastError = new Error(`Image reader seat: ${keyless}`); continue; }
        if (round > 0 && providerCooldownUntil(provider?.label)) continue;
        if (shouldSkipCooledVisionProvider(chain, i)) continue;
        try {
          // keepThinking: a precise reading benefits from the model's reasoning
          // (DeepSeek built-ins otherwise pin thinking off on bounded seats).
          const r = await seatCompletion(provider, messages, { maxTokens, timeoutMs, keepThinking: true });
          if (r.text) return { answer: r.text, model: provider.model };
          lastError = new Error(`Image reader seat: ${provider.model} returned no answer${r.hadReasoning ? ' (it spent the budget reasoning)' : ''}`);
        } catch (err: any) {
          const quotaLatched = maybeLatchVisionQuotaHold(provider, err);
          warnSeatFailure(VISION_DESCRIBE_ROLE, provider, err);
          lastError = err instanceof Error ? err : new Error(String(err));
          if (!quotaLatched && !providerCooldownUntil(provider?.label) && isTransientVisionStatus(visionErrorStatus(err))) {
            retryableThisRound = true;
            const parsedRa = parseVisionRetryAfterMs(err);
            if (parsedRa !== null) {
              retryAfterMs = retryAfterMs === null ? parsedRa : Math.max(retryAfterMs, parsedRa);
            }
          }
        }
      }
      if (!retryableThisRound || round >= MAX_VISION_TRANSIENT_RETRIES) break;
      const base = VISION_RETRY_BASE_MS[round] ?? VISION_RETRY_BASE_MS[VISION_RETRY_BASE_MS.length - 1];
      const delay = Math.min(
        VISION_RETRY_AFTER_CAP_MS,
        Math.max(base, retryAfterMs ?? 0) + Math.floor(Math.random() * VISION_RETRY_JITTER_MS),
      );
      await sleepVisionRetry(delay);
    }
    throw lastError ?? new Error('No answer could be extracted from the image');
  });
}

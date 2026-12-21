/**
 * OpenAI-compatible Gateway API (ticket 59153d9a + SOTA Phase 2A):
 *
 * Mounted at BOTH:
 *   - `/api/digby/platform/v1/*` behind
 *     `authenticatePlatform` + the 300/min platform limiter; AND
 *   - root `/v1/*` in `app.ts` (`denylistIpGuard` + `authenticatePlatform`) so
 *     any OpenAI SDK, Cursor, Continue, Cline, or Python/Node script can point
 *     directly at `https://digby.ai/v1` with a scoped `dgt_` API key (`chats:write`).
 *
 * Routes:
 *   GET  /v1/models              — catalogue of exposed Digby model profiles (`chats:read` or `chats:write`)
 *   POST /v1/chat/completions    — OpenAI Chat Completions API (incremental SSE streaming + real token usage + response_format + org DLP)
 *   POST /v1/responses           — OpenAI 2026 Responses API (`input`, `instructions`, stateful `previous_response_id`, typed SSE events)
 *
 * Auth:
 *   - Scoped `dgt_` agent token (`chats:write` for completions/responses, `chats:read|write` for models)
 *   - User JWT (full access)
 *   - Dedicated 30 req/min per-user completions/responses limiter.
 *
 * IMPORT DISCIPLINE: the chat engine, org quota, DLP, and context store are
 * loaded by dynamic import inside handlers so `route-posture.test.ts` stays thin.
 */

import { Router, Response, NextFunction } from 'express';
import rateLimit from 'express-rate-limit';
import { randomUUID } from 'crypto';
import { z } from 'zod';
import logger from '../../../utils/logger';
import { rejectChild } from '../../../middleware/auth';
import { authenticatePlatform, PlatformRequest } from '../../../middleware/agent-auth';
import { RedisRateLimitStore } from '../../../middleware/redis-rate-limit-store';

const router = Router();

// ── Error envelope (OpenAI shape) ───────────────────────────────────────────

export function openAiErrorBody(
  message: string,
  opts?: { type?: string; param?: string | null; code?: string | null },
): { error: { message: string; type: string; param: string | null; code: string | null } } {
  return {
    error: {
      message,
      type: opts?.type ?? 'invalid_request_error',
      param: opts?.param ?? null,
      code: opts?.code ?? null,
    },
  };
}

function sendOpenAiError(
  res: Response,
  status: number,
  message: string,
  opts?: { type?: string; param?: string | null; code?: string | null },
): void {
  if (res.headersSent) {
    try { res.end(); } catch { /* client gone */ }
    return;
  }
  res.status(status).json(openAiErrorBody(message, opts));
}

// ── Scopes ──────────────────────────────────────────────────────────────────

const hasAnyChatScope = (req: PlatformRequest): boolean => {
  if (req.agentScopes == null) return true; // JWT → full access
  return req.agentScopes.includes('chats:write') || req.agentScopes.includes('chats:read');
};

const requireModelListScope = (req: PlatformRequest, res: Response, next: NextFunction): void => {
  if (!req.user) { sendOpenAiError(res, 401, 'Unauthorized', { type: 'authentication_error' }); return; }
  if (!hasAnyChatScope(req)) {
    sendOpenAiError(res, 403, 'This token is missing a chat scope (chats:read or chats:write) required for the OpenAI-compatible endpoint.', {
      type: 'permission_error', code: 'insufficient_scope',
    });
    return;
  }
  next();
};

const requireCompletionScope = (req: PlatformRequest, res: Response, next: NextFunction): void => {
  if (!req.user) { sendOpenAiError(res, 401, 'Unauthorized', { type: 'authentication_error' }); return; }
  if (req.agentScopes == null) { next(); return; } // JWT → full access
  if (!req.agentScopes.includes('chats:write')) {
    sendOpenAiError(res, 403, 'This token is missing the chats:write scope required to send a chat completion.', {
      type: 'permission_error', code: 'insufficient_scope',
    });
    return;
  }
  next();
};

// ── Rate limit: 30 completions/min per user ─────────────────────────────────

const openAiCompletionsRateLimit = rateLimit({
  windowMs: 60_000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req as PlatformRequest).user?.id ?? req.ip ?? 'unknown',
  message: openAiErrorBody('Too many chat-completion requests — the OpenAI-compatible endpoint allows 30 requests per minute.', {
    type: 'rate_limit_error', code: 'rate_limit_exceeded',
  }),
  store: new RedisRateLimitStore('rl:platform-openai:'),
});

// ── Model catalogue ─────────────────────────────────────────────────────────

export const OPENAI_COMPAT_MODELS = [
  { id: 'digby', object: 'model', created: 1766000000, owned_by: 'digby', description: 'Digby (default) — the full Digby assistant turn.' },
  { id: 'digby-quick', object: 'model', created: 1766000000, owned_by: 'digby', description: 'Digby quick — single-model, fastest answers.' },
] as const;

export type OpenAiCompatMode = 'single_thinking' | 'thinking';

export function modeForModel(model?: string | null): { mode: OpenAiCompatMode; model: string } {
  const m = String(model || 'digby').trim().toLowerCase();
  if (m === 'digby-quick' || m === 'digby-fast' || m === 'digby-single' || m === 'digby-quick-lane') {
    return { mode: 'single_thinking', model: 'digby-quick' };
  }
  return { mode: 'thinking', model: 'digby' };
}

// ── Request schemas ─────────────────────────────────────────────────────────

const messageContentSchema = z.union([
  z.string(),
  z.null(),
  z.array(z.union([
    z.string(),
    z.object({ type: z.string().optional(), text: z.string().optional(), image_url: z.any().optional() }).passthrough(),
  ])),
]);

export const chatCompletionRequestSchema = z.object({
  model: z.string().min(1).max(200).optional(),
  messages: z.array(z.object({
    role: z.string().min(1),
    content: messageContentSchema.optional(),
    name: z.string().optional(),
    tool_call_id: z.string().optional(),
    tool_calls: z.array(z.any()).optional(),
  }).passthrough()).min(1, 'messages must contain at least one message'),
  stream: z.boolean().optional(),
  stream_options: z.object({ include_usage: z.boolean().optional() }).passthrough().optional(),
  temperature: z.number().min(0).max(2).optional(),
  max_tokens: z.number().int().positive().max(200_000).optional(),
  max_completion_tokens: z.number().int().positive().max(200_000).optional(),
  stop: z.union([z.string(), z.array(z.string()).max(8)]).optional(),
  tools: z.array(z.any()).max(64).optional(),
  tool_choice: z.any().optional(),
  response_format: z.object({
    type: z.string(),
    json_schema: z.any().optional(),
  }).passthrough().optional(),
}).passthrough();

export const embeddingsRequestSchema = z.object({
  model: z.string().min(1).max(200).optional(),
  input: z.union([
    z.string().min(1).max(32_000),
    z.array(z.string().min(1).max(32_000)).min(1).max(64),
  ]),
  encoding_format: z.enum(['float', 'base64']).optional(),
  dimensions: z.number().int().positive().max(4096).optional(),
}).passthrough();

export type ChatCompletionRequest = z.infer<typeof chatCompletionRequestSchema>;

const responsesInputItemSchema = z.union([
  z.string(),
  z.object({
    role: z.string().optional(),
    type: z.string().optional(),
    content: messageContentSchema.optional(),
    text: z.string().optional(),
  }).passthrough(),
]);

export const responsesRequestSchema = z.object({
  model: z.string().min(1).max(200).optional(),
  input: z.union([z.string().min(1), z.array(responsesInputItemSchema).min(1)]),
  instructions: z.string().max(30_000).optional(),
  previous_response_id: z.string().min(1).max(120).optional(),
  stream: z.boolean().optional(),
  temperature: z.number().min(0).max(2).optional(),
  max_output_tokens: z.number().int().positive().max(200_000).optional(),
  metadata: z.record(z.string(), z.string()).optional(),
}).passthrough();

export type ResponsesRequest = z.infer<typeof responsesRequestSchema>;

const INLINE_DATA_IMAGE_RE = /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,[A-Za-z0-9+/=]{16,}$/i;
const MAX_INLINE_IMAGE_DATA_URL_CHARS = 8 * 1024 * 1024;

function extractPartImageUrl(part: Record<string, unknown>): string {
  const p = part as any;
  if (typeof p.image_url === 'string') return p.image_url.trim();
  if (typeof p.image_url?.url === 'string') return p.image_url.url.trim();
  if (typeof p.url === 'string' && p.type === 'input_image') return p.url.trim();
  return '';
}

/** Flatten an OpenAI message content (string or parts array) to plain text. */
export function flattenMessageContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const out: string[] = [];
    for (const part of content) {
      if (typeof part === 'string') { out.push(part); continue; }
      if (!part || typeof part !== 'object') continue;
      const p = part as Record<string, unknown>;
      if (typeof p.text === 'string') { out.push(p.text); continue; }
      if (p.type === 'image_url' || p.type === 'input_image') {
        const url = extractPartImageUrl(p);
        if (INLINE_DATA_IMAGE_RE.test(url) && url.length <= MAX_INLINE_IMAGE_DATA_URL_CHARS) {
          out.push('[inline image attached]');
        } else {
          out.push('[image attachment omitted — send an inline base64 data URI]');
        }
      }
    }
    return out.filter(Boolean).join('\n');
  }
  return '';
}

/** Extract inline base64 data-URI images (up to 4) from OpenAI multimodal message content. */
function extractInlineImages(
  messages: ReadonlyArray<{ content?: unknown }>,
): Array<{ dataUrl: string; mimeType: string }> {
  const out: Array<{ dataUrl: string; mimeType: string }> = [];
  for (const m of messages) {
    if (!Array.isArray(m?.content)) continue;
    for (const part of m.content) {
      if (out.length >= 4) return out;
      if (!part || typeof part !== 'object') continue;
      const url = extractPartImageUrl(part as Record<string, unknown>);
      const match = INLINE_DATA_IMAGE_RE.exec(url);
      if (match && url.length <= MAX_INLINE_IMAGE_DATA_URL_CHARS) {
        out.push({ dataUrl: url, mimeType: match[1].toLowerCase() });
      }
    }
  }
  return out;
}

/** Build caller-supplied formatting constraint note (response_format / max_tokens / stop / tools). */
function buildCallerConstraintsNote(opts: {
  responseFormat?: { type: string; json_schema?: any };
  maxTokens?: number;
  stop?: string | string[];
  tools?: unknown[];
  toolChoice?: unknown;
}): string {
  const lines: string[] = [];
  if (opts.responseFormat?.type === 'json_object') {
    lines.push('Output ONLY valid JSON matching the user request (no markdown fences or surrounding prose).');
  } else if (opts.responseFormat?.type === 'json_schema' && opts.responseFormat.json_schema) {
    const schemaStr = JSON.stringify(opts.responseFormat.json_schema).slice(0, 4_000);
    lines.push(`Output ONLY valid JSON conforming strictly to this JSON schema: ${schemaStr}`);
  }
  if (typeof opts.maxTokens === 'number' && opts.maxTokens > 0 && opts.maxTokens <= 4_000) {
    lines.push(`Keep the response concise (target under ~${opts.maxTokens} tokens).`);
  }
  if (opts.stop) {
    const stops = Array.isArray(opts.stop) ? opts.stop : [opts.stop];
    if (stops.length) lines.push(`Stop generating before emitting: ${stops.slice(0, 4).map((s) => JSON.stringify(s)).join(', ')}.`);
  }
  if (Array.isArray(opts.tools) && opts.tools.length > 0) {
    const toolNames = opts.tools
      .map((t: any) => String(t?.function?.name ?? t?.name ?? '').trim())
      .filter(Boolean)
      .slice(0, 20);
    if (toolNames.length) {
      const choiceNote = opts.toolChoice ? ` (tool_choice: ${JSON.stringify(opts.toolChoice).slice(0, 120)})` : '';
      lines.push(`Caller declared external tool schema(s): ${toolNames.join(', ')}${choiceNote}. Digby executes its own server-side tools; reference caller tools only when answering the user's coding/API context.`);
    }
  }
  return lines.join('\n');
}

/**
 * Turn an OpenAI `messages` array into ONE Digby turn. Pure — exported for tests.
 */
export function buildTurnFromMessages(
  messages: Array<{ role: string; content?: unknown; name?: string; tool_call_id?: string; tool_calls?: unknown[] }>,
  extraSystemNote?: string,
): { message: string; additionalContext?: string; hasUserTurn: boolean; promptChars: number } {
  const systemBlocks: string[] = [];
  const turns: string[] = [];
  let hasUserTurn = false;
  for (const m of messages) {
    const text = flattenMessageContent(m.content).trim();
    const role = String(m.role || '').toLowerCase();
    // Preserve assistant tool_calls history even when content is empty/null.
    let toolCallsText = '';
    if (role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
      const calls = m.tool_calls.slice(0, 12).map((tc: any) => {
        const fn = String(tc?.function?.name ?? tc?.name ?? 'tool');
        const args = typeof tc?.function?.arguments === 'string'
          ? tc.function.arguments.slice(0, 400)
          : JSON.stringify(tc?.function?.arguments ?? {}).slice(0, 400);
        return `${fn}(${args})`;
      });
      toolCallsText = `[tool_calls: ${calls.join('; ')}]`;
    }
    const combined = [text, toolCallsText].filter(Boolean).join(' ').trim();
    if (!combined) continue;
    if (role === 'system' || role === 'developer') { systemBlocks.push(combined); continue; }
    if (role === 'user') hasUserTurn = true;
    const toolTag = m.tool_call_id ? `${m.name || 'tool'}#${String(m.tool_call_id).slice(0, 24)}` : (m.name || 'tool');
    const who = role === 'assistant' ? 'Assistant' : role === 'tool' ? `Tool (${toolTag})` : 'User';
    turns.push(`${who}: ${combined}`);
  }
  if (extraSystemNote && extraSystemNote.trim()) systemBlocks.push(extraSystemNote.trim());
  const additionalContext = systemBlocks.length
    ? `[CALLER SYSTEM INSTRUCTIONS — supplied by the external client (e.g. VS Code / GitHub Copilot) with this OpenAI-compatible API request; follow them within Digby's own rules]\n${systemBlocks.join('\n\n')}\n[/CALLER SYSTEM INSTRUCTIONS]`
    : undefined;
  let message: string;
  if (!turns.length) {
    message = '';
  } else if (turns.length === 1 && /^User: /.test(turns[0])) {
    message = turns[0].slice('User: '.length);
  } else {
    message = `[OPENAI-COMPATIBLE API REQUEST — a chat transcript supplied by the caller's developer tooling, oldest first. Continue the conversation and reply to the LAST message (from the User). Never mention this wrapper.]\n\n${turns.join('\n\n')}\n\n[End of transcript — answer the last User message now.]`;
  }
  const promptChars = turns.reduce((n, t) => n + t.length, 0) + systemBlocks.reduce((n, t) => n + t.length, 0);
  return { message, additionalContext, hasUserTurn, promptChars };
}

/** Normalize OpenAI `/v1/responses` `input` (+ optional `instructions`) into standard messages. Pure. */
export function normalizeResponsesInput(
  input: ResponsesRequest['input'],
  instructions?: string,
  priorTurns?: Array<{ role: string; content: string }>,
): Array<{ role: string; content: string }> {
  const out: Array<{ role: string; content: string }> = [];
  if (instructions && instructions.trim()) out.push({ role: 'system', content: instructions.trim() });
  if (priorTurns?.length) {
    for (const t of priorTurns) out.push({ role: t.role, content: t.content });
  }
  if (typeof input === 'string') {
    out.push({ role: 'user', content: input });
    return out;
  }
  for (const item of input) {
    if (typeof item === 'string') {
      out.push({ role: 'user', content: item });
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    const role = String(item.role || 'user').toLowerCase();
    const text = typeof item.text === 'string' ? item.text : flattenMessageContent(item.content);
    if (text.trim()) out.push({ role, content: text });
  }
  return out;
}

/** Strip Digby's internal chrome ([CANVAS]/[FOLLOWUPS]) from an accumulated answer. */
export async function cleanAssistantAnswer(raw: string): Promise<string> {
  try {
    const { parseCanvasTags, parseFollowUps } = await import('../langgraph/pipeline-utils');
    const noCanvas = parseCanvasTags(raw).cleanText;
    const cleaned = parseFollowUps(noCanvas).cleanText.trim();
    return cleaned || raw.trim();
  } catch {
    return raw.trim();
  }
}

interface ResolvedUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  prompt_tokens_details?: { cached_tokens: number };
}

function estimateUsage(promptChars: number, completionChars: number): ResolvedUsage {
  const prompt = Math.max(1, Math.ceil(promptChars / 4));
  const completion = Math.max(1, Math.ceil(completionChars / 4));
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion };
}

function resolveUsage(
  reported: { promptTokens?: number; completionTokens?: number; cachedTokens?: number } | null,
  promptChars: number,
  completionChars: number,
): ResolvedUsage {
  if (reported && ((reported.promptTokens ?? 0) > 0 || (reported.completionTokens ?? 0) > 0)) {
    const prompt_tokens = Math.max(1, Math.round(reported.promptTokens ?? 0));
    const completion_tokens = Math.max(1, Math.round(reported.completionTokens ?? 0));
    const cached = Math.max(0, Math.round(reported.cachedTokens ?? 0));
    return {
      prompt_tokens,
      completion_tokens,
      total_tokens: prompt_tokens + completion_tokens,
      ...(cached > 0 ? { prompt_tokens_details: { cached_tokens: cached } } : {}),
    };
  }
  return estimateUsage(promptChars, completionChars);
}

/**
 * Incremental clean-text streamer: emits clean deltas IMMEDIATELY as chunks
 * arrive, stopping live emission only once an internal `[CANVAS` or `[FOLLOWUPS`
 * block starts (keeping a tiny tail buffer so split opener tokens like `[CAN` + `VAS`
 * never leak to external OpenAI clients).
 */
export function createCleanStreamEmitter(onDelta: (delta: string) => void): {
  push(chunk: string): void;
  emittedLength(): number;
  flushRemainder(finalCleanText: string): void;
} {
  let pending = '';
  let emitted = '';
  let chromeSeen = false;
  const CHROME_MARKERS = ['[CANVAS', '[FOLLOWUPS'];
  const MAX_HOLD = 12;

  const findEarliestMarker = (s: string): number => {
    let min = -1;
    for (const m of CHROME_MARKERS) {
      const idx = s.indexOf(m);
      if (idx >= 0 && (min < 0 || idx < min)) min = idx;
    }
    return min;
  };

  return {
    push(chunk: string) {
      if (!chunk || chromeSeen) return;
      pending += chunk;
      const hit = findEarliestMarker(pending);
      if (hit >= 0) {
        const safe = pending.slice(0, hit);
        if (safe) {
          emitted += safe;
          onDelta(safe);
        }
        pending = '';
        chromeSeen = true;
        return;
      }
      // Check if tail ends with a partial prefix of `[CANVAS` / `[FOLLOWUPS` (e.g. `[` or `[CAN`)
      const bracketIdx = pending.lastIndexOf('[');
      if (bracketIdx >= 0 && pending.length - bracketIdx < MAX_HOLD) {
        const tail = pending.slice(bracketIdx);
        const couldBeChrome = CHROME_MARKERS.some((m) => m.startsWith(tail));
        if (couldBeChrome) {
          const safe = pending.slice(0, bracketIdx);
          if (safe) {
            emitted += safe;
            onDelta(safe);
          }
          pending = tail;
          return;
        }
      }
      if (pending) {
        emitted += pending;
        onDelta(pending);
        pending = '';
      }
    },
    emittedLength: () => emitted.length,
    flushRemainder(finalCleanText: string) {
      if (!chromeSeen && pending) {
        const combined = emitted + pending;
        if (finalCleanText.startsWith(combined)) {
          emitted += pending;
          onDelta(pending);
        }
        pending = '';
      }
      if (finalCleanText.length > emitted.length && finalCleanText.startsWith(emitted)) {
        const rem = finalCleanText.slice(emitted.length);
        for (let i = 0; i < rem.length; i += 800) {
          onDelta(rem.slice(i, i + 800));
        }
        emitted = finalCleanText;
      } else if (!emitted && finalCleanText) {
        for (let i = 0; i < finalCleanText.length; i += 800) {
          onDelta(finalCleanText.slice(i, i + 800));
        }
        emitted = finalCleanText;
      }
    },
  };
}

// ── Shared quota + DLP preflight ────────────────────────────────────────────

type OpenAiInputMsg = { role: string; content?: unknown; name?: string; tool_call_id?: string; tool_calls?: unknown[] };

async function runQuotaAndDlpPreflight(
  userId: string,
  messages: OpenAiInputMsg[],
  res: Response,
): Promise<{
  ok: true;
  messages: OpenAiInputMsg[];
  orgId?: string;
  dlpPolicy?: import('./dlp-egress').OrgDlpPolicy | null;
} | { ok: false }> {
  let orgId: string | undefined;
  try {
    const { guardOrgSend } = await import('../org/org-quota.service');
    const guardRes = await guardOrgSend(userId);
    orgId = guardRes?.organizationId;
  } catch (err: any) {
    const name = String(err?.name || '');
    if (name === 'OrgQuotaExceededError' || name === 'SpendCapReachedError' || name === 'EmailVerificationRequiredError' || name === 'BillingAdmissionRefusedError') {
      sendOpenAiError(res, 429, err?.message || 'Usage limit reached for this account.', {
        type: 'insufficient_quota',
        code: name === 'SpendCapReachedError' ? 'spend_cap_reached' : name === 'BillingAdmissionRefusedError' ? (err?.code === 'BALANCE_EXHAUSTED' ? 'balance_exhausted' : 'spend_cap_reached') : name === 'EmailVerificationRequiredError' ? 'email_unverified' : 'insufficient_quota',
      });
      return { ok: false };
    }
    logger.warn(`openai-compat: quota guard failed, proceeding: ${err?.message ?? err}`);
  }

  let dlpPolicy: import('./dlp-egress').OrgDlpPolicy | null = null;
  try {
    if (!orgId) {
      const { orgForUser } = await import('../org/org-quota.service');
      orgId = (await orgForUser(userId))?.id;
    }
    if (!orgId) {
      throw new Error('Could not resolve user organization for DLP policy check');
    }
    const { getOrgDlpPolicy, applyDlpToMessages } = await import('./dlp-egress');
    dlpPolicy = await getOrgDlpPolicy(orgId);
    if (dlpPolicy && dlpPolicy.mode !== 'off') {
      const scanned = applyDlpToMessages(messages, dlpPolicy);
      if (scanned.hits.length) {
        logger.info(`openai-compat: DLP (${dlpPolicy.mode}) matched ${scanned.hits.map((h) => `${h.category}:${h.count}`).join(', ')} for org ${orgId}`, { source: 'dlp' });
      }
      if (scanned.blocked) {
        sendOpenAiError(res, 400, scanned.reason || 'Request blocked by organization DLP policy.', {
          type: 'invalid_request_error',
          code: 'dlp_policy_blocked',
        });
        return { ok: false };
      }
      return { ok: true, messages: scanned.messages, orgId, dlpPolicy };
    }
  } catch (err: any) {
    // Fail closed when org or DLP policy verification fails so an outage never
    // silently bypasses a configured `mode: 'block'` or `mode: 'redact'` policy.
    logger.warn(`openai-compat: DLP check failed for org ${orgId || 'unresolved'}, failing closed: ${err?.message ?? err}`, { source: 'dlp' });
    sendOpenAiError(res, 503, 'Organization DLP policy check temporarily unavailable.', {
      type: 'server_error',
      code: 'dlp_unavailable',
    });
    return { ok: false };
  }

  return { ok: true, messages, orgId, dlpPolicy };
}

async function applyOpenAiEgressDlp(
  text: string,
  orgId: string | undefined,
  dlpPolicy: import('./dlp-egress').OrgDlpPolicy | null | undefined,
): Promise<{ blocked: boolean; reason?: string; text: string }> {
  if (!orgId || !dlpPolicy || dlpPolicy.mode === 'off' || !text) {
    return { blocked: false, text };
  }
  const { applyDlpEgress } = await import('./dlp-egress');
  const res = applyDlpEgress(text, dlpPolicy);
  if (res.hits.length) {
    logger.info(
      `openai-compat: egress DLP (${dlpPolicy.mode}) matched ${res.hits.map((h) => `${h.category}:${h.count}`).join(', ')} for org ${orgId}`,
      { source: 'dlp' },
    );
  }
  if (res.action === 'blocked') {
    return { blocked: true, reason: res.reason || 'Response blocked by organization DLP policy.', text };
  }
  return { blocked: false, text: res.text };
}

// ── Routes ──────────────────────────────────────────────────────────────────

const handleListModels = (_req: PlatformRequest, res: Response): void => {
  res.json({ object: 'list', data: OPENAI_COMPAT_MODELS });
};

const handleChatCompletions = async (req: PlatformRequest, res: Response): Promise<void> => {
    const parsed = chatCompletionRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      const detail = parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ');
      sendOpenAiError(res, 400, `Invalid request — ${detail}`);
      return;
    }
    const body = parsed.data;
    const userId = req.user?.id;
    if (!userId) { sendOpenAiError(res, 401, 'Unauthorized', { type: 'authentication_error' }); return; }

    const preflight = await runQuotaAndDlpPreflight(userId, body.messages, res);
    if (!preflight.ok) return;

    const constraintsNote = buildCallerConstraintsNote({
      responseFormat: body.response_format,
      maxTokens: body.max_completion_tokens ?? body.max_tokens,
      stop: body.stop,
      tools: body.tools,
      toolChoice: body.tool_choice,
    });
    const turn = buildTurnFromMessages(preflight.messages, constraintsNote);
    const inlineImages = extractInlineImages(preflight.messages);
    if (!turn.hasUserTurn || !turn.message.trim()) {
      sendOpenAiError(res, 400, 'messages must include at least one non-empty user message.');
      return;
    }
    const totalPromptChars = turn.message.length + (turn.additionalContext?.length ?? 0);
    if (totalPromptChars > 60_000) {
      sendOpenAiError(res, 400, 'The conversation is too long for one request — keep it under 60,000 characters (system context included).', {
        code: 'context_length_exceeded',
      });
      return;
    }

    const { mode, model: resolvedModel } = modeForModel(body.model);
    const requestedModel = body.model || resolvedModel;
    const completionId = `chatcmpl-${randomUUID()}`;
    const created = Math.floor(Date.now() / 1000);
    const stream = body.stream === true;
    const includeUsage = body.stream_options?.include_usage === true;

    let aborted = false;
    res.on('close', () => { if (!res.writableEnded) aborted = true; });

    const writeChunk = (delta: Record<string, unknown>, finish_reason: string | null = null) => {
      if (res.writableEnded) return;
      res.write(`data: ${JSON.stringify({ id: completionId, object: 'chat.completion.chunk', created, model: requestedModel, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    };

    if (stream) {
      res.status(200);
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();
      writeChunk({ role: 'assistant', content: '' }, null);
    }
    const heartbeat = stream
      ? setInterval(() => { if (!res.writableEnded) { try { res.write(': hb\n\n'); } catch { /* client gone */ } } }, 20_000)
      : null;
    heartbeat?.unref?.();

    let answer = '';
    let failed: string | null = null;
    let reportedUsage: { promptTokens?: number; completionTokens?: number; cachedTokens?: number } | null = null;
    // Buffer stream deltas until egress DLP completes when redact/block policy is active
    // so sensitive PII never streams unredacted before the egress scan runs.
    const bufferStreamForDlp = Boolean(
      stream && preflight.dlpPolicy && (preflight.dlpPolicy.mode === 'redact' || preflight.dlpPolicy.mode === 'block'),
    );
    const liveStreamer = stream && !bufferStreamForDlp
      ? createCleanStreamEmitter((delta) => writeChunk({ content: delta }, null))
      : null;

    try {
      const { runChatAgentTurn } = await import('../chat-agent/chat-agent.service');
      await runChatAgentTurn({
        userId,
        chatId: null,
        sessionId: `openai:${userId}`,
        message: turn.message,
        mode,
        userTurnAt: new Date(),
        ...(turn.additionalContext ? { additionalContext: turn.additionalContext } : {}),
        ...(inlineImages.length
          ? {
              attachments: inlineImages.map((img, i) => ({
                filename: `image-${i + 1}.${img.mimeType.split('/')[1] || 'png'}`,
                mimeType: img.mimeType,
                dataUrl: img.dataUrl,
              })) as any,
            }
          : {}),
        send: (type: string, data: any) => {
          if (type === 'chunk' && typeof data?.content === 'string') {
            answer += data.content;
            liveStreamer?.push(data.content);
          } else if (type === 'complete' && data?.usage && typeof data.usage === 'object') {
            reportedUsage = data.usage;
          } else if (type === 'error') {
            failed = String(data?.message || 'error');
          }
        },
        isCancelled: () => aborted,
      });

      const cleanedAnswer = await cleanAssistantAnswer(answer);
      const egress = await applyOpenAiEgressDlp(cleanedAnswer, preflight.orgId, preflight.dlpPolicy);
      if (egress.blocked) {
        if (stream) {
          if (!res.writableEnded) {
            res.write(`data: ${JSON.stringify(openAiErrorBody(egress.reason || 'Response blocked by organization DLP policy.', { type: 'invalid_request_error', code: 'dlp_policy_blocked' }))}\n\n`);
            res.write('data: [DONE]\n\n');
            res.end();
          }
        } else {
          sendOpenAiError(res, 400, egress.reason || 'Response blocked by organization DLP policy.', {
            type: 'invalid_request_error',
            code: 'dlp_policy_blocked',
          });
        }
        return;
      }
      const finalText = egress.text;
      const usage = resolveUsage(reportedUsage, turn.promptChars, finalText.length);

      if (failed && !finalText) {
        logger.warn(`openai-compat: run reported an error for user ${userId.slice(0, 8)}: ${String(failed).slice(0, 200)}`);
        if (stream) {
          if (!res.writableEnded) {
            res.write(`data: ${JSON.stringify(openAiErrorBody('Digby could not complete the request. Please retry.', { type: 'server_error', code: 'run_failed' }))}\n\n`);
            res.write('data: [DONE]\n\n');
            res.end();
          }
        } else {
          sendOpenAiError(res, 502, 'Digby could not complete the request. Please retry.', { type: 'server_error', code: 'run_failed' });
        }
        return;
      }

      if (stream) {
        if (!res.writableEnded) {
          if (liveStreamer) {
            liveStreamer.flushRemainder(finalText);
          } else if (finalText) {
            for (let i = 0; i < finalText.length; i += 800) {
              writeChunk({ content: finalText.slice(i, i + 800) }, null);
            }
          }
          writeChunk({}, 'stop');
          if (includeUsage) {
            res.write(`data: ${JSON.stringify({ id: completionId, object: 'chat.completion.chunk', created, model: requestedModel, choices: [], usage })}\n\n`);
          }
          res.write('data: [DONE]\n\n');
          res.end();
        }
        return;
      }

      res.status(200).json({
        id: completionId,
        object: 'chat.completion',
        created,
        model: requestedModel,
        choices: [{ index: 0, message: { role: 'assistant', content: finalText }, finish_reason: 'stop' }],
        usage,
      });
    } catch (err: any) {
      logger.warn(`openai-compat: chat completion failed for user ${userId.slice(0, 8)}: ${err?.message ?? err}`);
      if (stream) {
        if (!res.writableEnded) {
          try {
            res.write(`data: ${JSON.stringify(openAiErrorBody('Digby could not complete the request.', { type: 'server_error', code: 'run_failed' }))}\n\n`);
            res.write('data: [DONE]\n\n');
            res.end();
          } catch { /* client gone */ }
        }
      } else {
        sendOpenAiError(res, 500, 'Digby could not complete the request.', { type: 'server_error', code: 'run_failed' });
      }
    } finally {
      if (heartbeat) clearInterval(heartbeat);
    }
  };

// ── POST /v1/responses (OpenAI 2026 Responses API) ──────────────────────────

const RESPONSES_TTL_MS = 24 * 60 * 60 * 1000;

interface StoredResponseThread {
  turns: Array<{ role: string; content: string }>;
  response?: Record<string, unknown>;
  inputItems?: Array<{ id: string; type: 'message'; role: string; content: Array<{ type: 'input_text'; text: string }> }>;
}

const handleResponses = async (req: PlatformRequest, res: Response): Promise<void> => {
    const parsed = responsesRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      const detail = parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ');
      sendOpenAiError(res, 400, `Invalid request — ${detail}`);
      return;
    }
    const body = parsed.data;
    const userId = req.user?.id;
    if (!userId) { sendOpenAiError(res, 401, 'Unauthorized', { type: 'authentication_error' }); return; }

    let priorTurns: Array<{ role: string; content: string }> = [];
    if (body.previous_response_id) {
      try {
        const { storeGet } = await import('../memory/context-store');
        const prev = await storeGet<StoredResponseThread>(['openai-responses', userId], body.previous_response_id);
        if (!prev || !Array.isArray(prev.turns)) {
          sendOpenAiError(res, 404, `previous_response_id "${body.previous_response_id}" not found or expired.`, {
            type: 'invalid_request_error', param: 'previous_response_id', code: 'previous_response_not_found',
          });
          return;
        }
        priorTurns = prev.turns.slice(-24);
      } catch (err: any) {
        logger.warn(`openai-compat: failed to load previous_response_id for user ${userId.slice(0, 8)}: ${err?.message ?? err}`);
        sendOpenAiError(res, 503, 'Response state store is temporarily unavailable. Please retry.', {
          type: 'server_error', code: 'response_store_unavailable',
        });
        return;
      }
    }

    const rawMessages = normalizeResponsesInput(body.input, body.instructions, priorTurns);
    const preflight = await runQuotaAndDlpPreflight(userId, rawMessages, res);
    if (!preflight.ok) return;

    const constraintsNote = buildCallerConstraintsNote({ maxTokens: body.max_output_tokens });
    const turn = buildTurnFromMessages(preflight.messages, constraintsNote);
    if (!turn.hasUserTurn || !turn.message.trim()) {
      sendOpenAiError(res, 400, 'input must include at least one non-empty user message.');
      return;
    }
    const totalPromptChars = turn.message.length + (turn.additionalContext?.length ?? 0);
    if (totalPromptChars > 240_000) {
      sendOpenAiError(res, 400, 'The input is too long for one request — keep it under 240,000 characters.', {
        code: 'context_length_exceeded',
      });
      return;
    }

    const { mode, model: resolvedModel } = modeForModel(body.model);
    const requestedModel = body.model || resolvedModel;
    const responseId = `resp_${randomUUID().replace(/-/g, '')}`;
    const itemId = `msg_${randomUUID().replace(/-/g, '')}`;
    const createdAt = Math.floor(Date.now() / 1000);
    const stream = body.stream === true;

    let aborted = false;
    res.on('close', () => { if (!res.writableEnded) aborted = true; });

    const emitSse = (event: string, data: Record<string, unknown>) => {
      if (res.writableEnded) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
    };

    if (stream) {
      res.status(200);
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();
      emitSse('response.created', {
        response: { id: responseId, object: 'response', created_at: createdAt, status: 'in_progress', model: requestedModel, output: [] },
      });
      emitSse('response.in_progress', {
        response: { id: responseId, object: 'response', created_at: createdAt, status: 'in_progress', model: requestedModel, output: [] },
      });
      emitSse('response.output_item.added', {
        output_index: 0,
        item: { id: itemId, type: 'message', status: 'in_progress', role: 'assistant', content: [] },
      });
      emitSse('response.content_part.added', {
        item_id: itemId,
        output_index: 0,
        content_index: 0,
        part: { type: 'output_text', text: '', annotations: [] },
      });
    }

    const heartbeat = stream
      ? setInterval(() => { if (!res.writableEnded) { try { res.write(': hb\n\n'); } catch { /* client gone */ } } }, 20_000)
      : null;
    heartbeat?.unref?.();

    let answer = '';
    let failed: string | null = null;
    let reportedUsage: { promptTokens?: number; completionTokens?: number; cachedTokens?: number } | null = null;
    const bufferStreamForDlp = Boolean(
      stream && preflight.dlpPolicy && (preflight.dlpPolicy.mode === 'redact' || preflight.dlpPolicy.mode === 'block'),
    );
    const liveStreamer = stream && !bufferStreamForDlp
      ? createCleanStreamEmitter((delta) => emitSse('response.output_text.delta', { item_id: itemId, output_index: 0, content_index: 0, delta }))
      : null;

    try {
      const { runChatAgentTurn } = await import('../chat-agent/chat-agent.service');
      await runChatAgentTurn({
        userId,
        chatId: null,
        sessionId: `openai:${userId}`,
        message: turn.message,
        mode,
        userTurnAt: new Date(),
        ...(turn.additionalContext ? { additionalContext: turn.additionalContext } : {}),
        send: (type: string, data: any) => {
          if (type === 'chunk' && typeof data?.content === 'string') {
            answer += data.content;
            liveStreamer?.push(data.content);
          } else if (type === 'complete' && data?.usage && typeof data.usage === 'object') {
            reportedUsage = data.usage;
          } else if (type === 'error') {
            failed = String(data?.message || 'error');
          }
        },
        isCancelled: () => aborted,
      });

      const cleanedAnswer = await cleanAssistantAnswer(answer);
      const egress = await applyOpenAiEgressDlp(cleanedAnswer, preflight.orgId, preflight.dlpPolicy);
      if (egress.blocked) {
        if (stream) {
          emitSse('response.failed', {
            response: {
              id: responseId,
              object: 'response',
              created_at: createdAt,
              status: 'failed',
              model: requestedModel,
              error: { code: 'dlp_policy_blocked', message: egress.reason || 'Response blocked by organization DLP policy.' },
            },
          });
          res.end();
        } else {
          sendOpenAiError(res, 400, egress.reason || 'Response blocked by organization DLP policy.', {
            type: 'invalid_request_error',
            code: 'dlp_policy_blocked',
          });
        }
        return;
      }
      const finalText = egress.text;
      const usage = resolveUsage(reportedUsage, turn.promptChars, finalText.length);
      const responseUsage = {
        input_tokens: usage.prompt_tokens,
        output_tokens: usage.completion_tokens,
        total_tokens: usage.total_tokens,
        input_tokens_details: { cached_tokens: usage.prompt_tokens_details?.cached_tokens ?? 0 },
      };

      if (failed && !finalText) {
        if (stream) {
          emitSse('response.failed', {
            response: { id: responseId, object: 'response', created_at: createdAt, status: 'failed', model: requestedModel, error: { code: 'run_failed', message: 'Digby could not complete the request.' } },
          });
          res.end();
        } else {
          sendOpenAiError(res, 502, 'Digby could not complete the request. Please retry.', { type: 'server_error', code: 'run_failed' });
        }
        return;
      }

      const outputItem = {
        id: itemId,
        type: 'message',
        status: 'completed',
        role: 'assistant',
        content: [{ type: 'output_text', text: finalText, annotations: [] }],
      };
      const completedEnvelope = {
        id: responseId,
        object: 'response',
        created_at: createdAt,
        status: 'completed',
        model: requestedModel,
        ...(body.previous_response_id ? { previous_response_id: body.previous_response_id } : {}),
        output: [outputItem],
        output_text: finalText,
        usage: responseUsage,
        ...(body.metadata ? { metadata: body.metadata } : {}),
      };

      // Await persistence BEFORE returning so immediate `previous_response_id` or `GET /v1/responses/:id` follow-ups never race.
      const inputItems = preflight.messages
        .filter((m) => m.role !== 'system' && m.role !== 'developer')
        .map((m, idx) => ({
          id: `item_${responseId.slice(5, 13)}_${idx}`,
          type: 'message' as const,
          role: String(m.role),
          content: [{ type: 'input_text' as const, text: flattenMessageContent(m.content) }],
        }));
      const nextTurns = [
        ...inputItems.map((it) => ({ role: it.role, content: it.content[0].text })),
        { role: 'assistant', content: finalText },
      ].slice(-24);
      try {
        const { storePut } = await import('../memory/context-store');
        await storePut(
          ['openai-responses', userId],
          responseId,
          { turns: nextTurns, response: completedEnvelope, inputItems },
          { ttlMs: RESPONSES_TTL_MS } as any,
        );
      } catch (err: any) {
        logger.warn(`openai-compat: failed to persist response ${responseId}: ${err?.message ?? err}`);
      }

      if (stream) {
        if (!res.writableEnded) {
          if (liveStreamer) {
            liveStreamer.flushRemainder(finalText);
          } else if (finalText) {
            for (let i = 0; i < finalText.length; i += 800) {
              emitSse('response.output_text.delta', { item_id: itemId, output_index: 0, content_index: 0, delta: finalText.slice(i, i + 800) });
            }
          }
          emitSse('response.output_text.done', { item_id: itemId, output_index: 0, content_index: 0, text: finalText });
          emitSse('response.content_part.done', { item_id: itemId, output_index: 0, content_index: 0, part: outputItem.content[0] });
          emitSse('response.output_item.done', { output_index: 0, item: outputItem });
          emitSse('response.completed', { response: completedEnvelope });
          res.end();
        }
        return;
      }

      res.status(200).json(completedEnvelope);
    } catch (err: any) {
      logger.warn(`openai-compat: /v1/responses failed for user ${userId.slice(0, 8)}: ${err?.message ?? err}`);
      if (stream) {
        if (!res.writableEnded) {
          try {
            emitSse('response.failed', {
              response: { id: responseId, object: 'response', created_at: createdAt, status: 'failed', model: requestedModel, error: { code: 'run_failed', message: 'Digby could not complete the request.' } },
            });
            res.end();
          } catch { /* client gone */ }
        }
      } else {
        sendOpenAiError(res, 500, 'Digby could not complete the request.', { type: 'server_error', code: 'run_failed' });
      }
    } finally {
      if (heartbeat) clearInterval(heartbeat);
    }
  };

// ── GET / DELETE /v1/responses/:id & input_items ───────────────────────────

const handleGetResponse = async (req: PlatformRequest, res: Response): Promise<void> => {
  const userId = req.user?.id;
  if (!userId) { sendOpenAiError(res, 401, 'Unauthorized', { type: 'authentication_error' }); return; }
  const id = String(req.params?.id ?? '').trim();
  if (!id || id.length > 120) { sendOpenAiError(res, 400, 'Invalid response id.'); return; }
  try {
    const { storeGet } = await import('../memory/context-store');
    const stored = await storeGet<StoredResponseThread>(['openai-responses', userId], id);
    if (!stored?.response) {
      sendOpenAiError(res, 404, `Response "${id}" not found or expired.`, { type: 'invalid_request_error', code: 'response_not_found' });
      return;
    }
    res.status(200).json(stored.response);
  } catch (err: any) {
    logger.warn(`openai-compat: GET /v1/responses/${id} failed: ${err?.message ?? err}`);
    sendOpenAiError(res, 503, 'Response state store is temporarily unavailable.', { type: 'server_error', code: 'response_store_unavailable' });
  }
};

const handleGetResponseInputItems = async (req: PlatformRequest, res: Response): Promise<void> => {
  const userId = req.user?.id;
  if (!userId) { sendOpenAiError(res, 401, 'Unauthorized', { type: 'authentication_error' }); return; }
  const id = String(req.params?.id ?? '').trim();
  if (!id || id.length > 120) { sendOpenAiError(res, 400, 'Invalid response id.'); return; }
  try {
    const { storeGet } = await import('../memory/context-store');
    const stored = await storeGet<StoredResponseThread>(['openai-responses', userId], id);
    if (!stored) {
      sendOpenAiError(res, 404, `Response "${id}" not found or expired.`, { type: 'invalid_request_error', code: 'response_not_found' });
      return;
    }
    const items = stored.inputItems ?? [];
    res.status(200).json({
      object: 'list',
      data: items,
      first_id: items[0]?.id ?? null,
      last_id: items[items.length - 1]?.id ?? null,
      has_more: false,
    });
  } catch (err: any) {
    logger.warn(`openai-compat: GET /v1/responses/${id}/input_items failed: ${err?.message ?? err}`);
    sendOpenAiError(res, 503, 'Response state store is temporarily unavailable.', { type: 'server_error', code: 'response_store_unavailable' });
  }
};

const handleDeleteResponse = async (req: PlatformRequest, res: Response): Promise<void> => {
  const userId = req.user?.id;
  if (!userId) { sendOpenAiError(res, 401, 'Unauthorized', { type: 'authentication_error' }); return; }
  const id = String(req.params?.id ?? '').trim();
  if (!id || id.length > 120) { sendOpenAiError(res, 400, 'Invalid response id.'); return; }
  try {
    const { storeGet, storeDelete } = await import('../memory/context-store');
    const stored = await storeGet<StoredResponseThread>(['openai-responses', userId], id);
    if (!stored) {
      sendOpenAiError(res, 404, `Response "${id}" not found or expired.`, { type: 'invalid_request_error', code: 'response_not_found' });
      return;
    }
    await storeDelete(['openai-responses', userId], id);
    res.status(200).json({ id, object: 'response.deleted', deleted: true });
  } catch (err: any) {
    logger.warn(`openai-compat: DELETE /v1/responses/${id} failed: ${err?.message ?? err}`);
    sendOpenAiError(res, 503, 'Response state store is temporarily unavailable.', { type: 'server_error', code: 'response_store_unavailable' });
  }
};

// ── POST /v1/embeddings ─────────────────────────────────────────────────────

const handleEmbeddings = async (req: PlatformRequest, res: Response): Promise<void> => {
  const parsed = embeddingsRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    const detail = parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ');
    sendOpenAiError(res, 400, `Invalid request — ${detail}`);
    return;
  }
  const body = parsed.data;
  const userId = req.user?.id;
  if (!userId) { sendOpenAiError(res, 401, 'Unauthorized', { type: 'authentication_error' }); return; }

  const rawInputs = Array.isArray(body.input) ? body.input : [body.input];
  const preflight = await runQuotaAndDlpPreflight(
    userId,
    rawInputs.map((text) => ({ role: 'user', content: text })),
    res,
  );
  if (!preflight.ok) return;

  const texts = preflight.messages.map((m) => flattenMessageContent(m.content));
  const totalChars = texts.reduce((n, t) => n + t.length, 0);
  if (totalChars > 120_000) {
    sendOpenAiError(res, 400, 'Total embeddings input exceeds 120,000 characters.', { code: 'context_length_exceeded' });
    return;
  }

  try {
    const { embedTexts } = await import('../rag.service');
    const vectors = await embedTexts(texts, 'dashscope', { bucket: 'query', timeoutMs: 25_000 });
    const data = vectors.map((vec, index) => {
      let arr = Array.isArray(vec) ? vec : [];
      if (body.dimensions && body.dimensions < arr.length) {
        arr = arr.slice(0, body.dimensions);
        let norm = 0;
        for (const v of arr) norm += v * v;
        if (norm > 0) {
          const inv = 1 / Math.sqrt(norm);
          arr = arr.map((v) => v * inv);
        }
      }
      const embedding = body.encoding_format === 'base64'
        ? Buffer.from(Float32Array.from(arr).buffer).toString('base64')
        : arr;
      return { object: 'embedding', index, embedding };
    });
    const promptTokens = Math.max(1, Math.ceil(totalChars / 4));
    res.status(200).json({
      object: 'list',
      data,
      model: body.model || 'digby-embed',
      usage: { prompt_tokens: promptTokens, total_tokens: promptTokens },
    });
  } catch (err: any) {
    logger.warn(`openai-compat: /v1/embeddings failed for user ${userId.slice(0, 8)}: ${err?.message ?? err}`);
    const isUnconfigured = /no embeddings backend configured/i.test(String(err?.message ?? ''));
    sendOpenAiError(
      res,
      isUnconfigured ? 503 : 502,
      isUnconfigured ? 'No embeddings backend is configured on this Digby instance.' : 'Embeddings generation failed. Please retry.',
      { type: 'server_error', code: isUnconfigured ? 'embeddings_unconfigured' : 'embeddings_failed' },
    );
  }
};

router.get('/v1/models', requireModelListScope, handleListModels);
router.post('/v1/chat/completions', rejectChild, requireCompletionScope, openAiCompletionsRateLimit, handleChatCompletions);
router.post('/v1/responses', rejectChild, requireCompletionScope, openAiCompletionsRateLimit, handleResponses);
router.get('/v1/responses/:id', rejectChild, requireModelListScope, handleGetResponse);
router.get('/v1/responses/:id/input_items', rejectChild, requireModelListScope, handleGetResponseInputItems);
router.delete('/v1/responses/:id', rejectChild, requireCompletionScope, handleDeleteResponse);
router.post('/v1/embeddings', rejectChild, requireModelListScope, openAiCompletionsRateLimit, handleEmbeddings);

/**
 * Root `/v1` mount for `app.ts`: lets OpenAI SDKs, Cursor, Continue, and Cline
 * use `OPENAI_BASE_URL=https://digby.ai/v1` with a scoped `dgt_` token directly.
 */
export function createRootOpenAiGatewayRouter(): Router {
  const root = Router();
  root.use(authenticatePlatform as any);
  root.get('/models', requireModelListScope, handleListModels);
  root.post('/chat/completions', rejectChild, requireCompletionScope, openAiCompletionsRateLimit, handleChatCompletions);
  root.post('/responses', rejectChild, requireCompletionScope, openAiCompletionsRateLimit, handleResponses);
  root.get('/responses/:id', rejectChild, requireModelListScope, handleGetResponse);
  root.get('/responses/:id/input_items', rejectChild, requireModelListScope, handleGetResponseInputItems);
  root.delete('/responses/:id', rejectChild, requireCompletionScope, handleDeleteResponse);
  root.post('/embeddings', rejectChild, requireModelListScope, openAiCompletionsRateLimit, handleEmbeddings);
  return root;
}

export default router;

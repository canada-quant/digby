/**
 * External Agent-to-Agent (A2A) Protocol (SOTA Phase 5B).
 *
 * Implements the Linux Foundation / AAIF A2A v0.3 discovery & JSON-RPC 2.0
 * task lifecycle:
 *   - `GET  /.well-known/agent-card.json` (canonical A2A discovery)
 *   - `GET  /.well-known/agent.json`      (back-compat alias)
 *   - `POST /a2a`                         (authenticated JSON-RPC 2.0:
 *       `tasks/send`, `message/send`, `tasks/get`, `tasks/cancel`)
 *
 * Security & governance invariants:
 *   - Both mounts sit behind `denylistIpGuard` in `app.ts`.
 *   - `POST /a2a` enforces `authenticatePlatform` (`dgt_` scoped PAT with
 *     `chats:write` or user JWT), `rejectChild`, dedicated per-user rate limit,
 *     org quota + spend cap (`guardOrgSend`), and org DLP egress policy.
 *   - Task state in `ContextStoreEntry` is strictly user-scoped (`[userId, 'a2a-tasks']`,
 *     24 h TTL): another caller can never read or cancel your tasks.
 *   - Agent Card contains strictly public capabilities — zero internal hostnames,
 *     model IDs, or secrets.
 */

import { Router, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { randomUUID } from 'crypto';
import logger from '../../../utils/logger';
import { rejectChild } from '../../../middleware/auth';
import { authenticatePlatform, PlatformRequest } from '../../../middleware/agent-auth';
import { RedisRateLimitStore } from '../../../middleware/redis-rate-limit-store';

export type A2aTaskState = 'submitted' | 'working' | 'completed' | 'failed' | 'canceled';

export interface A2aPart {
  kind?: 'text' | 'data';
  type?: 'text' | 'data';
  text?: string;
  data?: Record<string, unknown>;
}

export interface A2aMessage {
  role: 'user' | 'agent';
  parts: A2aPart[];
  messageId?: string;
}

export interface A2aArtifact {
  artifactId: string;
  name: string;
  parts: Array<{ kind: 'text'; text: string }>;
}

export interface A2aTask {
  id: string;
  contextId: string;
  kind: 'task';
  status: {
    state: A2aTaskState;
    timestamp: string;
    message?: A2aMessage;
  };
  artifacts?: A2aArtifact[];
  history?: A2aMessage[];
}

export interface A2aAgentCard {
  name: string;
  description: string;
  url: string;
  version: string;
  protocolVersion: string;
  capabilities: {
    streaming: boolean;
    pushNotifications: boolean;
    stateTransitionHistory: boolean;
  };
  defaultInputModes: string[];
  defaultOutputModes: string[];
  securitySchemes: Record<string, Record<string, unknown>>;
  security: Array<Record<string, string[]>>;
  skills: Array<{
    id: string;
    name: string;
    description: string;
    tags: string[];
    examples: string[];
  }>;
}

export const A2A_TASK_TTL_MS = 24 * 60 * 60 * 1000;
const A2A_MAX_PROMPT_CHARS = 64_000;

const SAFE_HOST_RE = /^[a-z0-9.-]+(?::\d{1,5})?$/i;

export function resolvePublicOrigin(req: Pick<Request, 'headers' | 'protocol'>): string {
  const configured = (process.env.SELFHOST_PUBLIC_URL || process.env.FRONTEND_URL || '').split(',')[0]?.trim();
  if (configured && /^https?:\/\//i.test(configured)) {
    return configured.replace(/\/+$/, '');
  }
  const protoRaw = String(req.protocol || 'https').toLowerCase();
  const proto = protoRaw === 'http' ? 'http' : 'https';
  const rawHost = String(req.headers.host || '').split(',')[0].trim();
  const host = SAFE_HOST_RE.test(rawHost) ? rawHost : 'digby.ai';
  return `${proto}://${host}`.replace(/\/+$/, '');
}

function hasConfiguredPublicOrigin(): boolean {
  const configured = (process.env.SELFHOST_PUBLIC_URL || process.env.FRONTEND_URL || '').split(',')[0]?.trim();
  return Boolean(configured && /^https?:\/\//i.test(configured));
}

export function buildDigbyAgentCard(publicOrigin: string): A2aAgentCard {
  const origin = publicOrigin.replace(/\/+$/, '');
  return {
    name: 'Digby AI',
    description: 'Sovereign multi-model AI assistant with research synthesis, coding workspaces, enterprise knowledge search, and verifiable tool execution.',
    url: `${origin}/a2a`,
    version: '1.0.0',
    protocolVersion: '0.3.0',
    capabilities: {
      streaming: false,
      pushNotifications: false,
      stateTransitionHistory: true,
    },
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain'],
    securitySchemes: {
      bearer: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'dgt_ scoped agent token (chats:write) or JWT',
      },
    },
    security: [{ bearer: [] }],
    skills: [
      {
        id: 'research-and-synthesis',
        name: 'Research & Multi-Model Synthesis',
        description: 'Answer complex analytical questions with web research, verification checks, and structured synthesis.',
        tags: ['research', 'analysis', 'synthesis'],
        examples: ['Compare architectural trade-offs and summarize key risks.'],
      },
      {
        id: 'software-engineering',
        name: 'Software Engineering & Code Review',
        description: 'Analyze code, design systems, review diffs, and propose concrete implementation plans.',
        tags: ['coding', 'architecture', 'review'],
        examples: ['Review this API contract for edge cases and idempotency bugs.'],
      },
      {
        id: 'enterprise-knowledge',
        name: 'Enterprise Knowledge Q&A',
        description: 'Query permission-scoped workspace documents and summarize actionable findings.',
        tags: ['knowledge', 'enterprise', 'search'],
        examples: ['Summarize our latest onboarding checklist from synced workspace docs.'],
      },
    ],
  };
}

export function extractTextFromA2aMessage(message: unknown): string {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return '';
  const parts = (message as Record<string, unknown>).parts;
  if (!Array.isArray(parts)) return '';
  const chunks: string[] = [];
  for (const p of parts) {
    if (!p || typeof p !== 'object') continue;
    const obj = p as Record<string, unknown>;
    const kind = obj.kind ?? obj.type;
    if ((kind === 'text' || (!kind && typeof obj.text === 'string')) && typeof obj.text === 'string') {
      chunks.push(obj.text);
    } else if (kind === 'data' && obj.data && typeof obj.data === 'object') {
      chunks.push(JSON.stringify(obj.data));
    }
  }
  return chunks.join('\n').trim();
}

export interface A2aHandlerDeps {
  executePrompt?: (args: { userId: string; prompt: string; taskId: string; contextId: string }) => Promise<string>;
  getTask?: (userId: string, taskId: string) => Promise<A2aTask | null>;
  saveTask?: (userId: string, task: A2aTask) => Promise<void>;
  checkQuota?: (userId: string) => Promise<{ ok: true; organizationId?: string } | { ok: false; status: number; message: string }>;
  applyDlp?: (userId: string, text: string, organizationId?: string) => Promise<{ blocked: boolean; text: string; reason?: string; unavailable?: boolean }>;
}

async function defaultGetTask(userId: string, taskId: string): Promise<A2aTask | null> {
  const { storeGet } = await import('../memory/context-store');
  return storeGet<A2aTask>([userId, 'a2a-tasks'], taskId);
}

async function defaultSaveTask(userId: string, task: A2aTask): Promise<void> {
  const { storePut } = await import('../memory/context-store');
  await storePut([userId, 'a2a-tasks'], task.id, task as unknown as Record<string, unknown>, { ttlMs: A2A_TASK_TTL_MS });
}

async function defaultCheckQuota(userId: string): Promise<{ ok: true; organizationId?: string } | { ok: false; status: number; message: string }> {
  try {
    const { guardOrgSend } = await import('../org/org-quota.service');
    const guardRes = await guardOrgSend(userId);
    return { ok: true, organizationId: guardRes?.organizationId };
  } catch (err: any) {
    const name = String(err?.name || '');
    if (name === 'OrgQuotaExceededError' || name === 'SpendCapReachedError' || name === 'EmailVerificationRequiredError' || name === 'BillingAdmissionRefusedError') {
      const status = (name === 'SpendCapReachedError' || (name === 'BillingAdmissionRefusedError' && err?.code === 'BALANCE_EXHAUSTED')) ? 402 : 429;
      return { ok: false, status, message: err?.message || 'Usage limit reached for this account.' };
    }
    logger.warn(`a2a: quota guard failed, proceeding to org/DLP resolution: ${err?.message ?? err}`);
    return { ok: true };
  }
}

async function defaultApplyDlp(
  userId: string,
  text: string,
  organizationId?: string,
): Promise<{ blocked: boolean; text: string; reason?: string; unavailable?: boolean }> {
  try {
    let orgId = organizationId;
    if (!orgId) {
      const { orgForUser } = await import('../org/org-quota.service');
      orgId = (await orgForUser(userId))?.id;
    }
    if (!orgId) {
      throw new Error('Could not resolve user organization for DLP policy check');
    }
    const { getOrgDlpPolicy, applyDlpToMessages } = await import('./dlp-egress');
    const policy = await getOrgDlpPolicy(orgId);
    if (!policy || policy.mode === 'off') return { blocked: false, text };
    const scanned = applyDlpToMessages([{ role: 'user', content: text }], policy);
    if (scanned.blocked) {
      return { blocked: true, text, reason: scanned.reason || 'Blocked by organization DLP policy' };
    }
    const nextText = typeof scanned.messages[0]?.content === 'string' ? scanned.messages[0].content : text;
    return { blocked: false, text: nextText };
  } catch (err: any) {
    // Fail closed when org/DLP lookup fails so a DB or store outage never
    // silently bypasses a configured `block` or `redact` egress policy.
    logger.warn(`a2a: DLP policy check failed for user ${userId}, failing closed: ${err?.message ?? err}`, { source: 'dlp' });
    return {
      blocked: true,
      unavailable: true,
      text,
      reason: 'Organization DLP policy check temporarily unavailable.',
    };
  }
}

async function defaultExecutePrompt(args: { userId: string; prompt: string; taskId: string; contextId: string }): Promise<string> {
  const { utilityLLM } = await import('../../../utils/utility-llm');
  const res = await utilityLLM(
    [
      {
        role: 'system',
        content: 'You are Digby AI responding to an external A2A (Agent-to-Agent) task request. Provide a clear, direct, accurate answer.',
      },
      { role: 'user', content: args.prompt },
    ],
    { maxTokens: 4096, temperature: 0.3, timeout: 45_000, contentOnly: true },
  );
  return String(res.content ?? '').trim();
}

export async function handleA2aJsonRpc(
  userId: string,
  body: unknown,
  deps: A2aHandlerDeps = {},
): Promise<{ status: number; payload: Record<string, unknown> }> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { status: 400, payload: { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid JSON-RPC request body' } } };
  }
  const rpc = body as Record<string, unknown>;
  const id = (typeof rpc.id === 'string' || typeof rpc.id === 'number') ? rpc.id : null;
  if (rpc.jsonrpc !== '2.0' || typeof rpc.method !== 'string') {
    return { status: 400, payload: { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request (expected jsonrpc "2.0" and string method)' } } };
  }

  const method = rpc.method;
  const params = rpc.params && typeof rpc.params === 'object' && !Array.isArray(rpc.params)
    ? (rpc.params as Record<string, unknown>)
    : {};

  const getTask = deps.getTask ?? defaultGetTask;
  const saveTask = deps.saveTask ?? defaultSaveTask;
  const checkQuota = deps.checkQuota ?? defaultCheckQuota;
  const applyDlp = deps.applyDlp ?? defaultApplyDlp;
  const executePrompt = deps.executePrompt ?? defaultExecutePrompt;

  if (method === 'tasks/get') {
    const taskId = typeof params.id === 'string' ? params.id.trim() : '';
    if (!taskId) {
      return { status: 200, payload: { jsonrpc: '2.0', id, error: { code: -32602, message: 'tasks/get requires params.id' } } };
    }
    const task = await getTask(userId, taskId);
    if (!task) {
      return { status: 200, payload: { jsonrpc: '2.0', id, error: { code: -32001, message: 'Task not found' } } };
    }
    return { status: 200, payload: { jsonrpc: '2.0', id, result: task } };
  }

  if (method === 'tasks/cancel') {
    const taskId = typeof params.id === 'string' ? params.id.trim() : '';
    if (!taskId) {
      return { status: 200, payload: { jsonrpc: '2.0', id, error: { code: -32602, message: 'tasks/cancel requires params.id' } } };
    }
    const task = await getTask(userId, taskId);
    if (!task) {
      return { status: 200, payload: { jsonrpc: '2.0', id, error: { code: -32001, message: 'Task not found' } } };
    }
    if (task.status.state === 'completed' || task.status.state === 'failed' || task.status.state === 'canceled') {
      return { status: 200, payload: { jsonrpc: '2.0', id, error: { code: -32002, message: `Task is already in terminal state "${task.status.state}"` } } };
    }
    const canceled: A2aTask = {
      ...task,
      status: { state: 'canceled', timestamp: new Date().toISOString() },
    };
    await saveTask(userId, canceled);
    return { status: 200, payload: { jsonrpc: '2.0', id, result: canceled } };
  }

  if (method === 'tasks/send' || method === 'message/send') {
    const rawPrompt = extractTextFromA2aMessage(params.message);
    if (!rawPrompt) {
      return { status: 200, payload: { jsonrpc: '2.0', id, error: { code: -32602, message: `${method} requires params.message with at least one text part` } } };
    }
    if (rawPrompt.length > A2A_MAX_PROMPT_CHARS) {
      return { status: 200, payload: { jsonrpc: '2.0', id, error: { code: -32602, message: `Prompt exceeds max length (${A2A_MAX_PROMPT_CHARS} chars)` } } };
    }

    const quota = await checkQuota(userId);
    if (!quota.ok) {
      return { status: quota.status, payload: { jsonrpc: '2.0', id, error: { code: -32003, message: quota.message } } };
    }

    const dlp = await applyDlp(userId, rawPrompt, quota.organizationId);
    if (dlp.blocked) {
      if (dlp.unavailable) {
        return {
          status: 503,
          payload: { jsonrpc: '2.0', id, error: { code: -32006, message: dlp.reason || 'Organization DLP policy check temporarily unavailable.' } },
        };
      }
      return { status: 200, payload: { jsonrpc: '2.0', id, error: { code: -32004, message: dlp.reason || 'Blocked by DLP policy' } } };
    }

    const taskId = typeof params.id === 'string' && params.id.trim() && params.id.trim().length <= 120
      ? params.id.trim()
      : `task_${randomUUID()}`;
    const contextId = typeof params.sessionId === 'string' && params.sessionId.trim()
      ? params.sessionId.trim().slice(0, 120)
      : typeof params.contextId === 'string' && params.contextId.trim()
        ? params.contextId.trim().slice(0, 120)
        : `ctx_${randomUUID()}`;

    const userMsg: A2aMessage = {
      role: 'user',
      messageId: randomUUID(),
      parts: [{ kind: 'text', text: dlp.text }],
    };

    const workingTask: A2aTask = {
      id: taskId,
      contextId,
      kind: 'task',
      status: { state: 'working', timestamp: new Date().toISOString() },
      history: [userMsg],
    };
    await saveTask(userId, workingTask);

    try {
      const answer = await executePrompt({ userId, prompt: dlp.text, taskId, contextId });
      const agentMsg: A2aMessage = {
        role: 'agent',
        messageId: randomUUID(),
        parts: [{ kind: 'text', text: answer }],
      };
      const completed: A2aTask = {
        id: taskId,
        contextId,
        kind: 'task',
        status: {
          state: 'completed',
          timestamp: new Date().toISOString(),
          message: agentMsg,
        },
        artifacts: [{
          artifactId: `art_${randomUUID()}`,
          name: 'response',
          parts: [{ kind: 'text', text: answer }],
        }],
        history: [userMsg, agentMsg],
      };
      await saveTask(userId, completed);
      return { status: 200, payload: { jsonrpc: '2.0', id, result: completed } };
    } catch (err: any) {
      logger.warn(`a2a: task ${taskId} failed: ${err?.message ?? err}`);
      const failed: A2aTask = {
        id: taskId,
        contextId,
        kind: 'task',
        status: {
          state: 'failed',
          timestamp: new Date().toISOString(),
          message: { role: 'agent', parts: [{ kind: 'text', text: String(err?.message ?? 'Task execution failed').slice(0, 300) }] },
        },
        history: [userMsg],
      };
      await saveTask(userId, failed);
      return { status: 200, payload: { jsonrpc: '2.0', id, result: failed } };
    }
  }

  return { status: 200, payload: { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } } };
}

// ── Express Routers ──────────────────────────────────────────────────────────

const a2aRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: PlatformRequest) => req.user?.id || req.ip || 'anon',
  store: new RedisRateLimitStore('rl:a2a-rpc:'),
  message: { jsonrpc: '2.0', id: null, error: { code: -32005, message: 'Rate limit exceeded for /a2a (30 req/min)' } },
});

/** Public A2A Agent Card discovery router — mounted at `/.well-known` behind `denylistIpGuard`. */
export const a2aWellKnownRoutes = Router();

a2aWellKnownRoutes.get('/agent-card.json', (req: Request, res: Response) => {
  res.setHeader('Cache-Control', hasConfiguredPublicOrigin() ? 'public, max-age=300' : 'private, no-store');
  res.json(buildDigbyAgentCard(resolvePublicOrigin(req)));
});

a2aWellKnownRoutes.get('/agent.json', (req: Request, res: Response) => {
  res.setHeader('Cache-Control', hasConfiguredPublicOrigin() ? 'public, max-age=300' : 'private, no-store');
  res.json(buildDigbyAgentCard(resolvePublicOrigin(req)));
});

/** Authenticated A2A JSON-RPC 2.0 router — mounted at `/a2a` behind `denylistIpGuard`. */
export const a2aJsonRpcRoutes = Router();

a2aJsonRpcRoutes.post('/', authenticatePlatform, rejectChild, a2aRateLimiter, async (req: PlatformRequest, res: Response) => {
  if (!req.user?.id) {
    res.status(401).json({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Unauthorized' } });
    return;
  }
  if (req.agentScopes != null && !req.agentScopes.includes('chats:write')) {
    res.status(403).json({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32000, message: 'Token requires chats:write scope for /a2a' },
    });
    return;
  }
  const { status, payload } = await handleA2aJsonRpc(req.user.id, req.body);
  res.status(status).json(payload);
});

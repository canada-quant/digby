/**
 * External Agent-to-Agent (A2A) Protocol (SOTA Phase 5B — Wave D Hardening).
 *
 * Implements the Linux Foundation / AAIF A2A v0.3 discovery & JSON-RPC 2.0
 * task lifecycle:
 *   - `GET  /.well-known/agent-card.json` (canonical A2A discovery)
 *   - `GET  /.well-known/agent.json`      (back-compat alias)
 *   - `POST /a2a`                         (authenticated JSON-RPC 2.0:
 *       `tasks/send`, `message/send`, `message/stream`, `tasks/sendSubscribe`,
 *       `tasks/get`, `tasks/cancel`)
 *
 * Security & governance invariants:
 *   - Both mounts sit behind `denylistIpGuard` in `app.ts`.
 *   - `POST /a2a` enforces `authenticatePlatform` (`dgt_` scoped PAT with
 *     `chats:write` or user JWT), `rejectChild`, dedicated per-user rate limit,
 *     org quota + cloud billing + spend cap (`guardOrgSend` incl.
 *     `BillingAdmissionRefusedError`), and fail-closed org DLP on BOTH input
 *     and agent output (egress).
 *   - Task state & multi-turn `contextId` history in `ContextStoreEntry` are
 *     strictly user-scoped (`[userId, 'a2a-tasks']` & `[userId, 'a2a-contexts']`,
 *     24 h TTL): another caller can never read or cancel your tasks.
 *   - `tasks/cancel` aborts live in-process execution via `AbortController` and
 *     guards completion writes so a canceled task never flips back to completed.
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
const A2A_MAX_CONTEXT_HISTORY = 20;

const SAFE_HOST_RE = /^[a-z0-9.-]+(?::\d{1,5})?$/i;

/** In-process AbortController registry for live A2A tasks (`${userId}:${taskId}`). */
const activeA2aControllers = new Map<string, AbortController>();

function activeRunKey(userId: string, taskId: string): string {
  return `${userId}:${taskId}`;
}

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
      streaming: true,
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

export interface A2aDlpResult {
  blocked: boolean;
  text: string;
  reason?: string;
  unavailable?: boolean;
  policyMode?: 'off' | 'audit' | 'redact' | 'block';
}

export interface A2aHandlerDeps {
  executePrompt?: (args: {
    userId: string;
    prompt: string;
    taskId: string;
    contextId: string;
    history?: A2aMessage[];
    signal?: AbortSignal;
    onDelta?: (chunk: string) => void;
  }) => Promise<string>;
  getTask?: (userId: string, taskId: string) => Promise<A2aTask | null>;
  saveTask?: (userId: string, task: A2aTask) => Promise<void>;
  getContextHistory?: (userId: string, contextId: string) => Promise<A2aMessage[]>;
  saveContextHistory?: (userId: string, contextId: string, history: A2aMessage[]) => Promise<void>;
  checkQuota?: (userId: string) => Promise<{ ok: true; organizationId?: string } | { ok: false; status: number; message: string }>;
  applyDlp?: (
    userId: string,
    text: string,
    organizationId?: string,
    direction?: 'input' | 'output',
  ) => Promise<A2aDlpResult>;
}

async function defaultGetTask(userId: string, taskId: string): Promise<A2aTask | null> {
  const { storeGet } = await import('../memory/context-store');
  return storeGet<A2aTask>([userId, 'a2a-tasks'], taskId);
}

async function defaultSaveTask(userId: string, task: A2aTask): Promise<void> {
  const { storePut } = await import('../memory/context-store');
  await storePut([userId, 'a2a-tasks'], task.id, task as unknown as Record<string, unknown>, { ttlMs: A2A_TASK_TTL_MS });
}

async function defaultGetContextHistory(userId: string, contextId: string): Promise<A2aMessage[]> {
  const { storeGet } = await import('../memory/context-store');
  const row = await storeGet<{ messages?: A2aMessage[] }>([userId, 'a2a-contexts'], contextId);
  return Array.isArray(row?.messages) ? row.messages.slice(-A2A_MAX_CONTEXT_HISTORY) : [];
}

async function defaultSaveContextHistory(userId: string, contextId: string, history: A2aMessage[]): Promise<void> {
  const { storePut } = await import('../memory/context-store');
  await storePut(
    [userId, 'a2a-contexts'],
    contextId,
    { messages: history.slice(-A2A_MAX_CONTEXT_HISTORY), updatedAt: new Date().toISOString() },
    { ttlMs: A2A_TASK_TTL_MS },
  );
}

async function defaultCheckQuota(userId: string): Promise<{ ok: true; organizationId?: string } | { ok: false; status: number; message: string }> {
  try {
    const { guardOrgSend } = await import('../org/org-quota.service');
    const guardRes = await guardOrgSend(userId);
    return { ok: true, organizationId: guardRes?.organizationId };
  } catch (err: any) {
    const name = String(err?.name || '');
    if (
      name === 'OrgQuotaExceededError'
      || name === 'SpendCapReachedError'
      || name === 'BillingAdmissionRefusedError'
      || name === 'EmailVerificationRequiredError'
    ) {
      const status = name === 'SpendCapReachedError' || name === 'BillingAdmissionRefusedError' ? 402 : 429;
      return { ok: false, status, message: err?.message || 'Usage or billing limit reached for this account.' };
    }
    logger.warn(`a2a: quota guard failed, proceeding to org/DLP resolution: ${err?.message ?? err}`);
    return { ok: true };
  }
}

async function resolveOrgIdForDlp(userId: string, explicitOrgId?: string): Promise<string> {
  if (explicitOrgId) return explicitOrgId;
  const { orgForUser } = await import('../org/org-quota.service');
  const orgId = (await orgForUser(userId))?.id;
  if (!orgId) {
    throw new Error('Could not resolve user organization for DLP policy check');
  }
  return orgId;
}

async function defaultApplyDlp(
  userId: string,
  text: string,
  organizationId?: string,
  direction: 'input' | 'output' = 'input',
): Promise<A2aDlpResult> {
  try {
    const orgId = await resolveOrgIdForDlp(userId, organizationId);
    if (!orgId) return { blocked: false, text, policyMode: 'off' };
    const { getOrgDlpPolicy, applyDlpToMessages } = await import('./dlp-egress');
    const policy = await getOrgDlpPolicy(orgId);
    if (!policy || policy.mode === 'off') return { blocked: false, text, policyMode: 'off' };
    const role = direction === 'output' ? 'assistant' : 'user';
    const scanned = applyDlpToMessages([{ role, content: text }], policy);
    if (scanned.blocked) {
      return {
        blocked: true,
        text,
        reason: scanned.reason || `Blocked by organization DLP policy (${direction})`,
        policyMode: policy.mode,
      };
    }
    const nextText = typeof scanned.messages[0]?.content === 'string' ? scanned.messages[0].content : text;
    return { blocked: false, text: nextText, policyMode: policy.mode };
  } catch (err: any) {
    logger.warn(`a2a: DLP policy check failed for user ${userId.slice(0, 8)} (failing closed): ${err?.message ?? err}`);
    return {
      blocked: true,
      unavailable: true,
      text,
      reason: 'Organization DLP policy check is temporarily unavailable.',
    };
  }
}

async function defaultExecutePrompt(args: {
  userId: string;
  prompt: string;
  taskId: string;
  contextId: string;
  history?: A2aMessage[];
  signal?: AbortSignal;
  onDelta?: (chunk: string) => void;
}): Promise<string> {
  const { runChatAgentTurn } = await import('../chat-agent/chat-agent.service');
  const priorHistory = (args.history ?? [])
    .map((m) => {
      const text = extractTextFromA2aMessage(m);
      return text ? `${m.role === 'agent' ? 'Assistant' : 'User'}: ${text}` : '';
    })
    .filter(Boolean);
  const additionalContext = [
    'You are Digby AI responding to an external A2A (Agent-to-Agent) task request. Use your tools when helpful and return a clear, accurate, direct answer.',
    priorHistory.length > 0 ? `Prior conversation in this A2A context:\n${priorHistory.join('\n')}` : '',
  ].filter(Boolean).join('\n\n');

  let answer = '';
  let failed: string | null = null;
  await runChatAgentTurn({
    userId: args.userId,
    chatId: null,
    sessionId: `a2a:${args.userId}:${args.contextId}`,
    message: args.prompt,
    mode: 'single_thinking',
    userTurnAt: new Date(),
    additionalContext,
    send: (type: string, data: any) => {
      if (type === 'chunk' && typeof data?.content === 'string') {
        answer += data.content;
        args.onDelta?.(data.content);
      } else if (type === 'error') {
        failed = String(data?.message || 'Task execution failed');
      }
    },
    isCancelled: () => Boolean(args.signal?.aborted),
  });
  if (failed && !answer.trim()) throw new Error(failed);
  return answer.trim();
}

export interface A2aStreamWriter {
  writeEvent: (payload: Record<string, unknown>) => void;
}

export async function handleA2aJsonRpc(
  userId: string,
  body: unknown,
  deps: A2aHandlerDeps = {},
  stream?: A2aStreamWriter,
): Promise<{ status: number; payload: Record<string, unknown>; streamed?: boolean }> {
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
  const getContextHistory = deps.getContextHistory ?? defaultGetContextHistory;
  const saveContextHistory = deps.saveContextHistory ?? defaultSaveContextHistory;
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
    const active = activeA2aControllers.get(activeRunKey(userId, taskId));
    if (active) active.abort();
    const canceled: A2aTask = {
      ...task,
      status: { state: 'canceled', timestamp: new Date().toISOString() },
    };
    await saveTask(userId, canceled);
    return { status: 200, payload: { jsonrpc: '2.0', id, result: canceled } };
  }

  const isSend = method === 'tasks/send' || method === 'message/send';
  const isStreamSend = method === 'message/stream' || method === 'tasks/sendSubscribe';
  if (isSend || isStreamSend) {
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

    const inputDlp = await applyDlp(userId, rawPrompt, quota.organizationId, 'input');
    if (inputDlp.unavailable) {
      return { status: 503, payload: { jsonrpc: '2.0', id, error: { code: -32006, message: inputDlp.reason || 'DLP policy check unavailable' } } };
    }
    if (inputDlp.blocked) {
      return { status: 200, payload: { jsonrpc: '2.0', id, error: { code: -32004, message: inputDlp.reason || 'Blocked by DLP policy' } } };
    }

    const explicitId = typeof params.id === 'string' && params.id.trim() && params.id.trim().length <= 120
      ? params.id.trim()
      : null;
    if (explicitId) {
      const existing = await getTask(userId, explicitId);
      if (existing) {
        return { status: 200, payload: { jsonrpc: '2.0', id, error: { code: -32002, message: `Task "${explicitId}" already exists` } } };
      }
    }
    const taskId = explicitId ?? `task_${randomUUID()}`;
    const hasExplicitContext = (typeof params.sessionId === 'string' && Boolean(params.sessionId.trim()))
      || (typeof params.contextId === 'string' && Boolean(params.contextId.trim()));
    const contextId = typeof params.sessionId === 'string' && params.sessionId.trim()
      ? params.sessionId.trim().slice(0, 120)
      : typeof params.contextId === 'string' && params.contextId.trim()
        ? params.contextId.trim().slice(0, 120)
        : `ctx_${randomUUID()}`;

    const priorHistory = hasExplicitContext
      ? await getContextHistory(userId, contextId).catch(() => [])
      : [];

    const userMsg: A2aMessage = {
      role: 'user',
      messageId: randomUUID(),
      parts: [{ kind: 'text', text: inputDlp.text }],
    };

    const workingTask: A2aTask = {
      id: taskId,
      contextId,
      kind: 'task',
      status: { state: 'working', timestamp: new Date().toISOString() },
      history: [...priorHistory, userMsg].slice(-A2A_MAX_CONTEXT_HISTORY),
    };
    await saveTask(userId, workingTask);

    const artifactId = `art_${randomUUID()}`;
    // When org DLP is in `redact` or `block` mode, buffer stream chunks until egress DLP scans the final text!
    const bufferForDlp = inputDlp.policyMode === 'redact' || inputDlp.policyMode === 'block';
    let emittedChunk = false;

    if (isStreamSend && stream) {
      stream.writeEvent({
        jsonrpc: '2.0',
        id,
        result: {
          kind: 'status-update',
          taskId,
          contextId,
          status: workingTask.status,
          final: false,
        },
      });
    }

    const ac = new AbortController();
    const runKey = activeRunKey(userId, taskId);
    activeA2aControllers.set(runKey, ac);

    try {
      const rawAnswer = await executePrompt({
        userId,
        prompt: inputDlp.text,
        taskId,
        contextId,
        history: priorHistory,
        signal: ac.signal,
        onDelta: isStreamSend && stream && !bufferForDlp
          ? (chunk: string) => {
              if (!chunk || ac.signal.aborted) return;
              const append = emittedChunk;
              emittedChunk = true;
              stream.writeEvent({
                jsonrpc: '2.0',
                id,
                result: {
                  kind: 'artifact-update',
                  taskId,
                  contextId,
                  append,
                  lastChunk: false,
                  artifact: { artifactId, name: 'response', parts: [{ kind: 'text', text: chunk }] },
                },
              });
            }
          : undefined,
      });

      // Respect concurrent tasks/cancel — never clobber a canceled task with `completed`.
      const latest = await getTask(userId, taskId);
      if (ac.signal.aborted || latest?.status.state === 'canceled') {
        const canceledTask: A2aTask = latest?.status.state === 'canceled'
          ? latest
          : { ...workingTask, status: { state: 'canceled', timestamp: new Date().toISOString() } };
        if (latest?.status.state !== 'canceled') await saveTask(userId, canceledTask);
        if (isStreamSend && stream) {
          stream.writeEvent({
            jsonrpc: '2.0',
            id,
            result: { kind: 'status-update', taskId, contextId, status: canceledTask.status, final: true },
          });
          return { status: 200, payload: { jsonrpc: '2.0', id, result: canceledTask }, streamed: true };
        }
        return { status: 200, payload: { jsonrpc: '2.0', id, result: canceledTask } };
      }

      // Egress DLP scan on agent output before persisting or returning!
      const outputDlp = await applyDlp(userId, rawAnswer, quota.organizationId, 'output');
      if (outputDlp.unavailable) {
        const errPayload = { jsonrpc: '2.0', id, error: { code: -32006, message: outputDlp.reason || 'DLP policy check unavailable' } };
        if (isStreamSend && stream) {
          stream.writeEvent(errPayload);
          return { status: 503, payload: errPayload, streamed: true };
        }
        return { status: 503, payload: errPayload };
      }
      if (outputDlp.blocked) {
        const blockedTask: A2aTask = {
          ...workingTask,
          status: {
            state: 'failed',
            timestamp: new Date().toISOString(),
            message: { role: 'agent', parts: [{ kind: 'text', text: outputDlp.reason || 'Response blocked by organization DLP policy.' }] },
          },
        };
        await saveTask(userId, blockedTask);
        const errPayload = { jsonrpc: '2.0', id, error: { code: -32004, message: outputDlp.reason || 'Response blocked by organization DLP policy' } };
        if (isStreamSend && stream) {
          stream.writeEvent(errPayload);
          return { status: 200, payload: errPayload, streamed: true };
        }
        return { status: 200, payload: errPayload };
      }

      const answer = outputDlp.text;
      const agentMsg: A2aMessage = {
        role: 'agent',
        messageId: randomUUID(),
        parts: [{ kind: 'text', text: answer }],
      };
      const nextHistory = [...priorHistory, userMsg, agentMsg].slice(-A2A_MAX_CONTEXT_HISTORY);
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
          artifactId,
          name: 'response',
          parts: [{ kind: 'text', text: answer }],
        }],
        history: nextHistory,
      };
      await saveTask(userId, completed);
      if (hasExplicitContext) {
        await saveContextHistory(userId, contextId, nextHistory).catch(() => {});
      }

      if (isStreamSend && stream) {
        if (!emittedChunk) {
          stream.writeEvent({
            jsonrpc: '2.0',
            id,
            result: {
              kind: 'artifact-update',
              taskId,
              contextId,
              append: false,
              lastChunk: true,
              artifact: completed.artifacts![0],
            },
          });
        } else {
          stream.writeEvent({
            jsonrpc: '2.0',
            id,
            result: {
              kind: 'artifact-update',
              taskId,
              contextId,
              append: true,
              lastChunk: true,
              artifact: { artifactId, name: 'response', parts: [{ kind: 'text', text: '' }] },
            },
          });
        }
        stream.writeEvent({
          jsonrpc: '2.0',
          id,
          result: { kind: 'status-update', taskId, contextId, status: completed.status, final: true },
        });
        return { status: 200, payload: { jsonrpc: '2.0', id, result: completed }, streamed: true };
      }

      return { status: 200, payload: { jsonrpc: '2.0', id, result: completed } };
    } catch (err: any) {
      if (ac.signal.aborted) {
        const canceled: A2aTask = {
          ...workingTask,
          status: { state: 'canceled', timestamp: new Date().toISOString() },
        };
        await saveTask(userId, canceled);
        if (isStreamSend && stream) {
          stream.writeEvent({
            jsonrpc: '2.0',
            id,
            result: { kind: 'status-update', taskId, contextId, status: canceled.status, final: true },
          });
          return { status: 200, payload: { jsonrpc: '2.0', id, result: canceled }, streamed: true };
        }
        return { status: 200, payload: { jsonrpc: '2.0', id, result: canceled } };
      }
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
        history: workingTask.history,
      };
      await saveTask(userId, failed);
      if (isStreamSend && stream) {
        stream.writeEvent({
          jsonrpc: '2.0',
          id,
          result: { kind: 'status-update', taskId, contextId, status: failed.status, final: true },
        });
        return { status: 200, payload: { jsonrpc: '2.0', id, result: failed }, streamed: true };
      }
      return { status: 200, payload: { jsonrpc: '2.0', id, result: failed } };
    } finally {
      if (activeA2aControllers.get(runKey) === ac) activeA2aControllers.delete(runKey);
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

  const rpcMethod = typeof req.body?.method === 'string' ? req.body.method : '';
  const wantsStream = rpcMethod === 'message/stream' || rpcMethod === 'tasks/sendSubscribe';
  if (wantsStream) {
    let headersSent = false;
    const ensureSseHeaders = () => {
      if (headersSent || res.headersSent) return;
      headersSent = true;
      res.status(200);
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();
    };
    const out = await handleA2aJsonRpc(req.user.id, req.body, {}, {
      writeEvent: (payload) => {
        if (res.writableEnded) return;
        ensureSseHeaders();
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      },
    });
    if (headersSent || out.streamed) {
      if (!res.writableEnded) res.end();
      return;
    }
    res.status(out.status).json(out.payload);
    return;
  }

  const { status, payload } = await handleA2aJsonRpc(req.user.id, req.body);
  res.status(status).json(payload);
});

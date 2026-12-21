/**
 * Outbound External A2A Client (SOTA Phase 5B — Wave D).
 *
 * Lets Digby discover external AAIF / Linux Foundation A2A v0.3 agents via
 * `/.well-known/agent-card.json` (with `/.well-known/agent.json` fallback) and
 * invoke `tasks/send`, `tasks/get`, and `tasks/cancel` safely:
 *   - Every URL passes `assertUserMcpUrl` (HTTPS only, public hosts only,
 *     DNS-pinned via `guardedLookup`, zero redirects).
 *   - Strict body size cap (2 MiB) & per-request timeout.
 *   - Secrets (bearer tokens) are never echoed into thrown error messages.
 */

import https from 'https';
import { randomUUID } from 'crypto';
import { assertUserMcpUrl, guardedLookup } from '../user-mcp/url-guard';
import type { A2aAgentCard, A2aMessage, A2aTask } from './a2a.routes';

function extractTextFromMessage(message: A2aMessage | undefined): string {
  if (!message || !Array.isArray(message.parts)) return '';
  return message.parts
    .map((p) => (p && typeof p.text === 'string' ? p.text : p && p.data && typeof p.data === 'object' ? JSON.stringify(p.data) : ''))
    .filter(Boolean)
    .join('\n')
    .trim();
}

const MAX_A2A_RESPONSE_BYTES = 2 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

export type A2aHttpTransport = (
  url: string,
  opts: { method: 'GET' | 'POST'; headers: Record<string, string>; body?: string; timeoutMs: number },
) => Promise<{ status: number; body: string }>;

function defaultA2aHttp(
  rawUrl: string,
  opts: { method: 'GET' | 'POST'; headers: Record<string, string>; body?: string; timeoutMs: number },
): Promise<{ status: number; body: string }> {
  const parsed = assertUserMcpUrl(rawUrl);
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const req = https.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || undefined,
        path: `${parsed.pathname}${parsed.search}`,
        method: opts.method,
        lookup: guardedLookup as any,
        timeout: opts.timeoutMs,
        headers: {
          Accept: 'application/json',
          'User-Agent': 'Digby-A2A-Client/1.0',
          ...opts.headers,
          ...(opts.body ? { 'Content-Length': String(Buffer.byteLength(opts.body, 'utf8')) } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        res.on('data', (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > MAX_A2A_RESPONSE_BYTES) {
            res.destroy();
            fail(new Error(`External A2A response exceeded ${MAX_A2A_RESPONSE_BYTES} bytes`));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          if (settled) return;
          settled = true;
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
        });
        res.on('error', fail);
      },
    );
    req.on('timeout', () => req.destroy(new Error(`External A2A request timed out after ${opts.timeoutMs} ms`)));
    req.on('error', fail);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

let transport: A2aHttpTransport = defaultA2aHttp;

/** Tests only: override outbound HTTP transport. */
export function __setA2aClientTransportForTests(fn: A2aHttpTransport | null): void {
  transport = fn ?? defaultA2aHttp;
}

function scrubToken(msg: string, token?: string): string {
  if (!token || token.length < 4) return msg;
  return msg.split(token).join('•••');
}

/**
 * Fetch and validate an external agent's A2A Agent Card from
 * `<origin>/.well-known/agent-card.json` (falling back to `/.well-known/agent.json`).
 */
export async function discoverExternalA2aAgent(
  originOrUrl: string,
  opts: { timeoutMs?: number } = {},
): Promise<A2aAgentCard> {
  const parsed = assertUserMcpUrl(originOrUrl);
  const origin = `${parsed.protocol}//${parsed.host}`;
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const candidates = [`${origin}/.well-known/agent-card.json`, `${origin}/.well-known/agent.json`];
  let lastErr: Error | null = null;
  for (const url of candidates) {
    try {
      const res = await transport(url, { method: 'GET', headers: {}, timeoutMs });
      if (res.status < 200 || res.status >= 300) {
        lastErr = new Error(`HTTP ${res.status} fetching ${url}`);
        continue;
      }
      const card = JSON.parse(res.body) as A2aAgentCard;
      if (!card || typeof card.name !== 'string' || typeof card.url !== 'string') {
        throw new Error('Malformed A2A Agent Card (missing name or url)');
      }
      // Validate the card's advertised RPC endpoint URL too (prevent SSRF pivot via card.url).
      assertUserMcpUrl(card.url);
      return card;
    } catch (err: any) {
      lastErr = err instanceof Error ? err : new Error(String(err));
    }
  }
  throw lastErr ?? new Error(`Failed to discover A2A Agent Card at ${origin}`);
}

export interface SendExternalA2aTaskInput {
  agentUrl: string;
  prompt: string;
  bearerToken?: string;
  taskId?: string;
  contextId?: string;
  timeoutMs?: number;
}

export interface ExternalA2aTaskResult {
  task: A2aTask;
  answerText: string;
}

/** Invoke an external A2A JSON-RPC 2.0 agent via `tasks/send` and extract its answer text. */
export async function sendExternalA2aTask(input: SendExternalA2aTaskInput): Promise<ExternalA2aTaskResult> {
  assertUserMcpUrl(input.agentUrl);
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(input.bearerToken ? { Authorization: `Bearer ${input.bearerToken}` } : {}),
  };
  const rpcBody = JSON.stringify({
    jsonrpc: '2.0',
    id: randomUUID(),
    method: 'tasks/send',
    params: {
      ...(input.taskId ? { id: input.taskId } : {}),
      ...(input.contextId ? { contextId: input.contextId } : {}),
      message: {
        role: 'user',
        messageId: randomUUID(),
        parts: [{ kind: 'text', text: input.prompt }],
      },
    },
  });
  try {
    const res = await transport(input.agentUrl, { method: 'POST', headers, body: rpcBody, timeoutMs });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`External A2A endpoint returned HTTP ${res.status}`);
    }
    const parsed = JSON.parse(res.body);
    if (parsed?.error) {
      throw new Error(`External A2A error ${parsed.error.code ?? ''}: ${String(parsed.error.message ?? 'unknown error').slice(0, 240)}`);
    }
    const task = parsed?.result as A2aTask | undefined;
    if (!task || typeof task.id !== 'string' || !task.status?.state) {
      throw new Error('Malformed A2A tasks/send response');
    }
    const artifactText = (task.artifacts ?? [])
      .flatMap((a) => a.parts ?? [])
      .map((p) => (typeof p?.text === 'string' ? p.text : ''))
      .filter(Boolean)
      .join('\n')
      .trim();
    const statusText = extractTextFromMessage(task.status.message);
    return { task, answerText: artifactText || statusText };
  } catch (err: any) {
    throw new Error(scrubToken(String(err?.message ?? err), input.bearerToken));
  }
}

/** Poll or cancel an external A2A task (`tasks/get` or `tasks/cancel`). */
export async function callExternalA2aTaskMethod(opts: {
  agentUrl: string;
  method: 'tasks/get' | 'tasks/cancel';
  taskId: string;
  bearerToken?: string;
  timeoutMs?: number;
}): Promise<A2aTask> {
  assertUserMcpUrl(opts.agentUrl);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(opts.bearerToken ? { Authorization: `Bearer ${opts.bearerToken}` } : {}),
  };
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: randomUUID(),
    method: opts.method,
    params: { id: opts.taskId },
  });
  try {
    const res = await transport(opts.agentUrl, { method: 'POST', headers, body, timeoutMs: opts.timeoutMs ?? 15_000 });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`External A2A ${opts.method} returned HTTP ${res.status}`);
    }
    const parsed = JSON.parse(res.body);
    if (parsed?.error) {
      throw new Error(`External A2A error ${parsed.error.code ?? ''}: ${String(parsed.error.message ?? 'unknown error').slice(0, 240)}`);
    }
    return parsed.result as A2aTask;
  } catch (err: any) {
    throw new Error(scrubToken(String(err?.message ?? err), opts.bearerToken));
  }
}

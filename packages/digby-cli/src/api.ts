/**
 * The Digby CLI API client — /api/digby/platform/code on the instance
 * (backend coding/code-cli.routes.ts). Node's global fetch, Bearer agent token,
 * no dependencies. The run stream is read as Server-Sent Events.
 */

import { SseParser, toRunEvent, type RunEvent } from './sse';
import { VERSION } from './version';
import type { PermissionMode } from './args';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class ApiError extends Error {
  constructor(public readonly status: number, message: string, public readonly code?: string, public readonly body?: any) {
    super(message);
    this.name = 'ApiError';
  }
}

export interface ClientWorkspaceView { root: string; name: string; platform: string; hostname?: string }

export interface SessionSummary {
  id: string;
  title: string;
  status: string;
  permissionMode: PermissionMode;
  model: string;
  folder: { id: string; name: string } | null;
  updatedAt: string;
  clientWorkspace: ClientWorkspaceView | null;
}

export interface SessionDetail extends SessionSummary {
  branch?: string;
  recent?: Array<{ role: string; content: string; createdAt: string }>;
}

export interface StatusInfo {
  ok: boolean;
  protocol: number;
  user: { id: string; email: string | null };
  auth: 'session' | 'agent_token';
  scopes: string[] | null;
  serverTime: string;
}

export interface LocalWorkspaceHints {
  guideFiles?: string[];
  skillRoots?: string[];
}

export interface ClientBinding {
  v: 1;
  clientId: string;
  root: string;
  name: string;
  platform: string;
  shell?: string;
  permissionAck: PermissionMode;
  opTimeoutMs: number;
  localHints?: LocalWorkspaceHints;
}

export interface CreateSessionBody {
  title?: string;
  permissionMode?: PermissionMode;
  model?: string;
  folderId?: string;
  local?: { root: string; name: string; fingerprint: string; platform: string; hostname?: string; gitBranch?: string };
}

export interface OpReply { ok: boolean; result?: unknown; error?: string; code?: string }

export interface CliSkillSummary {
  id: string;
  name: string;
  description: string;
  createdAt?: string;
  updatedAt?: string;
  scan?: { verdict: string; counts?: { block?: number; warn?: number } } | null;
}

export interface CliLibrarySkill {
  name: string;
  description: string;
  enabled?: boolean;
  category?: string;
}

export interface CliSkillSuggestion {
  id: string;
  name: string;
  description: string;
  rationale: string;
  status: string;
  trigger?: string;
  createdAt: string;
  scan?: { verdict: string; counts?: { block?: number; warn?: number } } | null;
}

export class DigbyApi {
  readonly base: string;
  private readonly fetchImpl: FetchLike;

  constructor(readonly url: string, private readonly token: string, fetchImpl?: FetchLike) {
    this.base = `${url.replace(/\/+$/, '')}/api/digby/platform/code`;
    this.fetchImpl = fetchImpl ?? ((i, init) => fetch(i, init));
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    return { authorization: `Bearer ${this.token}`, 'user-agent': `digby-cli/${VERSION}`, ...(extra ?? {}) };
  }

  async request<T = any>(method: string, path: string, body?: unknown, opts: { signal?: AbortSignal } = {}): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.base}${path}`, {
        method,
        headers: this.headers(body !== undefined ? { 'content-type': 'application/json' } : undefined),
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
    } catch (err: any) {
      if (err?.name === 'AbortError') throw err;
      throw new ApiError(0, `cannot reach ${this.url} (${err?.cause?.code || err?.message || err})`);
    }
    if (res.status === 204) return undefined as T;
    const text = await res.text();
    let parsed: any = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
    if (!res.ok) {
      const msg = parsed?.error || (res.status === 401 ? 'not authorized — check your token (digby login)' : `${res.status} ${res.statusText}`);
      throw new ApiError(res.status, String(msg), parsed?.code, parsed);
    }
    return parsed as T;
  }

  status(): Promise<StatusInfo> { return this.request('GET', '/status'); }
  listFolders(): Promise<{ folders: Array<{ id: string; name: string; provider: string; repoUrl: string | null; defaultBranch: string }> }> { return this.request('GET', '/folders'); }
  listSessions(q: { limit?: number; local?: boolean } = {}): Promise<{ sessions: SessionSummary[] }> {
    const qs = new URLSearchParams();
    if (q.limit) qs.set('limit', String(q.limit));
    if (q.local) qs.set('local', '1');
    const s = qs.toString();
    return this.request('GET', `/sessions${s ? `?${s}` : ''}`);
  }
  createSession(body: CreateSessionBody): Promise<SessionSummary & { folderId: string }> { return this.request('POST', '/sessions', body); }
  getSession(id: string): Promise<SessionDetail> { return this.request('GET', `/sessions/${encodeURIComponent(id)}`); }
  startRun(id: string, message: string, client?: ClientBinding): Promise<{ started: boolean; runId: string }> {
    return this.request('POST', `/sessions/${encodeURIComponent(id)}/run`, { message, ...(client ? { client } : {}) });
  }
  stop(id: string): Promise<unknown> { return this.request('POST', `/sessions/${encodeURIComponent(id)}/stop`, {}); }
  approve(approvalId: string, decision: 'allow' | 'always' | 'deny'): Promise<unknown> {
    return this.request('POST', `/approvals/${encodeURIComponent(approvalId)}`, { decision });
  }
  answer(questionId: string, answer: string): Promise<unknown> {
    return this.request('POST', `/questions/${encodeURIComponent(questionId)}`, { answer });
  }
  opReply(sessionId: string, opId: string, clientId: string, reply: OpReply): Promise<unknown> {
    return this.request('POST', `/sessions/${encodeURIComponent(sessionId)}/ops/${encodeURIComponent(opId)}`, { clientId, ...reply });
  }
  releaseClient(sessionId: string, clientId: string): Promise<unknown> {
    return this.request('DELETE', `/sessions/${encodeURIComponent(sessionId)}/client?clientId=${encodeURIComponent(clientId)}`);
  }
  listSkills(): Promise<{ skills: CliSkillSummary[]; library: CliLibrarySkill[]; pendingSuggestions: number; limit: number }> {
    return this.request('GET', '/skills');
  }
  importSkill(content: string, name?: string): Promise<CliSkillSummary & { ignoredKeys?: string[] }> {
    return this.request('POST', '/skills/import', { content, ...(name ? { name } : {}) });
  }
  importSkillUrl(url: string, name?: string): Promise<CliSkillSummary & { ignoredKeys?: string[]; sourceUrl?: string; resolvedUrl?: string }> {
    return this.request('POST', '/skills/import-url', { url, ...(name ? { name } : {}) });
  }
  listSkillSuggestions(): Promise<{ pending: CliSkillSuggestion[]; recent: CliSkillSuggestion[]; limit: number }> {
    return this.request('GET', '/skills/suggestions');
  }
  acceptSkillSuggestion(id: string, patch: { name?: string; description?: string; body?: string } = {}): Promise<{ suggestion: CliSkillSuggestion; skill: CliSkillSummary }> {
    return this.request('POST', `/skills/suggestions/${encodeURIComponent(id)}/accept`, patch);
  }
  rejectSkillSuggestion(id: string): Promise<{ suggestion: CliSkillSuggestion }> {
    return this.request('POST', `/skills/suggestions/${encodeURIComponent(id)}/reject`, {});
  }

  createSkill(input: { name: string; description: string; body: string }): Promise<{ id: string; name: string; description: string }> {
    return this.request('POST', '/skills', input);
  }

  updateSkill(id: string, patch: { name?: string; description?: string; body?: string }): Promise<{ id: string; name: string; description: string }> {
    return this.request('PATCH', `/skills/${encodeURIComponent(id)}`, patch);
  }

  /**
   * Attach to the session's run stream. Yields run events until the server
   * closes the stream; `lastEventId` resumes after a dropped connection.
   */
  async *stream(sessionId: string, opts: { clientId?: string; local?: boolean; lastEventId?: string; signal?: AbortSignal; onId?: (id: string) => void } = {}): AsyncGenerator<RunEvent> {
    const qs = new URLSearchParams();
    if (opts.local && opts.clientId) { qs.set('local', '1'); qs.set('clientId', opts.clientId); }
    const s = qs.toString();
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.base}/sessions/${encodeURIComponent(sessionId)}/stream${s ? `?${s}` : ''}`, {
        method: 'GET',
        headers: this.headers({ accept: 'text/event-stream', ...(opts.lastEventId ? { 'last-event-id': opts.lastEventId } : {}) }),
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
    } catch (err: any) {
      if (err?.name === 'AbortError') return;
      throw new ApiError(0, `cannot reach ${this.url} (${err?.cause?.code || err?.message || err})`);
    }
    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => '');
      let parsed: any = null;
      try { parsed = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
      throw new ApiError(res.status, parsed?.error || `stream failed: ${res.status}`, parsed?.code, parsed);
    }
    const parser = new SseParser();
    const decoder = new TextDecoder();
    const reader = res.body.getReader();
    try {
      for (;;) {
        let chunk: Awaited<ReturnType<typeof reader.read>>;
        try {
          chunk = await reader.read();
        } catch (err: any) {
          if (err?.name === 'AbortError' || opts.signal?.aborted) return;
          throw err;
        }
        if (chunk.done) {
          const tail = decoder.decode();
          if (tail) {
            for (const msg of parser.feed(tail)) {
              if (msg.id) opts.onId?.(msg.id);
              const ev = toRunEvent(msg);
              if (ev) yield ev;
            }
          }
          break;
        }
        for (const msg of parser.feed(decoder.decode(chunk.value, { stream: true }))) {
          if (msg.id) opts.onId?.(msg.id);
          const ev = toRunEvent(msg);
          if (ev) yield ev;
        }
      }
    } finally {
      reader.releaseLock?.();
      try { await res.body.cancel(); } catch { /* already closed */ }
    }
  }
}

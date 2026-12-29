/**
 * Named agents (SUP-2 / SUP-5 / SUP-8) — the "Agents" surface the mobile app
 * shows: the list, one agent, its activity feed, its proactive findings, hand
 * off work, pause / resume, and the counts-only widget summary.
 *
 * Backend: backend/src/modules/crossmodel/named-agents/named-agents.routes.ts,
 * mounted at both /api and /api/digby; every route is owner-only (another
 * user's agent is a 404) and refuses a child account (403). These ride the
 * client's normal Bearer + refresh loop.
 */

import { DigbyApiClient, ApiEnvelope } from './client';

export type NamedAgentStatus = 'active' | 'paused' | 'stopped';
export type NamedAgentColor = 'blue' | 'green' | 'coral' | 'violet' | 'amber' | 'teal' | 'pink' | 'olive';

/** GET /named-agents → data.agents[] (the card shape). Dates arrive as ISO strings. */
export interface NamedAgentSummary {
  id: string;
  name: string;
  description: string;
  emoji: string | null;
  color: NamedAgentColor | null;
  status: NamedAgentStatus;
  statusNote: string;
  statusChangedAt: string | null;
  homeChatId: string | null;
  scheduleCount: number;
  nextRunAt: string | null;
  running: boolean;
  /** Approvals and questions waiting on the owner. */
  waitingCount: number;
  lastHandoffAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface NamedAgentDetail extends NamedAgentSummary {
  instructions: string;
  memoryCount: number;
  schedules: Array<{ id: string; prompt: string; kind: string; intervalSec: number; nextRunAt: string | null; enabled: boolean }>;
}

export type AgentActivityKind =
  | 'handoff' | 'run_started' | 'output' | 'stopped' | 'action' | 'approval' | 'question' | 'lifecycle' | 'channel' | 'coordination' | 'proactive';

export interface AgentActivityItem {
  id: string;
  kind: AgentActivityKind;
  at: string;
  agent: { id: string; name: string; emoji: string | null; color: NamedAgentColor | null };
  chatId: string | null;
  title: string;
  detail?: string;
  status?: string;
  origin?: string;
  approvalId?: string;
  findingId?: string;
  findingKind?: string;
}

export interface AgentActivityPage {
  items: AgentActivityItem[];
  nextCursor: string | null;
}

export type FindingStatus = 'open' | 'done' | 'dismissed' | 'snoozed';

export interface AgentFinding {
  id: string;
  kind: 'deadline' | 'meeting' | 'open_loop' | 'decision' | string;
  status: FindingStatus;
  snoozedUntil: string | null;
  source: string;
  title: string;
  summary: string;
  dueAt: string | null;
  action?: Record<string, unknown> | null;
  createdAt: string;
}

export interface AgentFindingsPage {
  findings: AgentFinding[];
  nextCursor: string | null;
  counts: Record<FindingStatus, number>;
}

/** GET /named-agents/widget-summary → data (SUP-8). Counts only — safe for widget storage. */
export interface WidgetSummaryAgent {
  id: string;
  name: string;
  emoji: string | null;
  color: NamedAgentColor | null;
  status: NamedAgentStatus;
  /** SUP-6: the caller's relation — their own agent, or a team agent they work with (counts are then their own threads'). */
  role?: 'owner' | 'manager' | 'collaborator';
  running: boolean;
  openFindings: number;
  pendingApprovals: number;
  openQuestions: number;
  lastActivityAt: string | null;
}

export interface WidgetSummary {
  v: 1;
  generatedAt: string;
  agents: WidgetSummaryAgent[];
  totals: { openFindings: number; pendingApprovals: number; openQuestions: number };
}

export interface HandoffResult {
  chatId: string;
  /** 'started' = running now; 'queued' = waits behind a run in progress. */
  delivery: string;
  position?: number;
}

const BASE = '/api/digby/named-agents';
const enc = encodeURIComponent;

function query(params: Record<string, string | number | undefined | null>): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') parts.push(`${k}=${enc(String(v))}`);
  return parts.length ? `?${parts.join('&')}` : '';
}

export function fetchAgents(client: DigbyApiClient) {
  return {
    /** GET /named-agents — my live agents, newest activity first. */
    async list(): Promise<NamedAgentSummary[]> {
      const res = await client.request<ApiEnvelope<{ agents: NamedAgentSummary[]; limit: number }>>(BASE);
      return res.data.agents ?? [];
    },

    /** GET /named-agents/:id */
    async get(id: string): Promise<NamedAgentDetail> {
      const res = await client.request<ApiEnvelope<NamedAgentDetail>>(`${BASE}/${enc(id)}`);
      return res.data;
    },

    /** GET /named-agents/activity — the feed (one agent with agentId), cursor-paginated. */
    async activity(params: { agentId?: string; before?: string | null; limit?: number } = {}): Promise<AgentActivityPage> {
      const res = await client.request<ApiEnvelope<AgentActivityPage>>(
        `${BASE}/activity${query({ agentId: params.agentId, before: params.before, limit: params.limit })}`
      );
      return { items: res.data.items ?? [], nextCursor: res.data.nextCursor ?? null };
    },

    /** GET /named-agents/:id/findings — proactive findings by status ('all' = every status). */
    async findings(id: string, params: { status?: FindingStatus | 'all'; before?: string | null; limit?: number } = {}): Promise<AgentFindingsPage> {
      const res = await client.request<ApiEnvelope<AgentFindingsPage>>(
        `${BASE}/${enc(id)}/findings${query({ status: params.status, before: params.before, limit: params.limit })}`
      );
      return res.data;
    },

    /** PATCH /named-agents/:id/findings/:findingId — done, dismiss, snooze (hours) or reopen. */
    async updateFinding(id: string, findingId: string, body: { status: FindingStatus; snoozeHours?: number }): Promise<AgentFinding> {
      const res = await client.request<ApiEnvelope<AgentFinding>>(`${BASE}/${enc(id)}/findings/${enc(findingId)}`, { method: 'PATCH', body });
      return res.data;
    },

    /** POST /named-agents/:id/handoff — hand the agent a task (409 while paused or stopped). */
    async handoff(id: string, task: string): Promise<HandoffResult> {
      const res = await client.request<ApiEnvelope<HandoffResult>>(`${BASE}/${enc(id)}/handoff`, { method: 'POST', body: { task } });
      return res.data;
    },

    /** POST /named-agents/:id/pause */
    async pause(id: string): Promise<NamedAgentDetail> {
      const res = await client.request<ApiEnvelope<NamedAgentDetail>>(`${BASE}/${enc(id)}/pause`, { method: 'POST' });
      return res.data;
    },

    /** POST /named-agents/:id/resume */
    async resume(id: string): Promise<NamedAgentDetail> {
      const res = await client.request<ApiEnvelope<NamedAgentDetail>>(`${BASE}/${enc(id)}/resume`, { method: 'POST' });
      return res.data;
    },

    /** GET /named-agents/widget-summary — SUP-8, counts only (private; ETag-revalidated). */
    async widgetSummary(): Promise<WidgetSummary> {
      const res = await client.request<ApiEnvelope<WidgetSummary>>(`${BASE}/widget-summary`);
      return res.data;
    },
  };
}

/**
 * Agents (SUP-2 named agents) — API client.
 *
 *   GET    /crossmodel/named-agents                              → { agents, limit }
 *   GET    /crossmodel/named-agents/meta                         → form metadata (bounds, tool groups, colours, rule categories; models for admins)
 *   GET    /crossmodel/named-agents/activity                     → { items, nextCursor, agents }  (agentId, before, limit)
 *   POST   /crossmodel/named-agents                              → the new agent (201)
 *   GET    /crossmodel/named-agents/:id                          → one agent
 *   PATCH  /crossmodel/named-agents/:id                          → the edited agent
 *   DELETE /crossmodel/named-agents/:id                          → { archived: true }
 *   POST   /crossmodel/named-agents/:id/handoff                  → { chatId, delivery, position? } (202)
 *   POST   /crossmodel/named-agents/:id/pause | resume | stop    → the agent (stop adds { stopped })
 *   POST   /crossmodel/named-agents/:id/schedules                → the schedule (201)
 *   PATCH  /crossmodel/named-agents/:id/schedules/:scheduleId    → the schedule ({ enabled })
 *   DELETE /crossmodel/named-agents/:id/schedules/:scheduleId    → { removed: true }
 *   GET    /crossmodel/named-agents/:id/memories                 → { memories, limit }
 *   POST   /crossmodel/named-agents/:id/memories                 → { memories, limit } (201)
 *   DELETE /crossmodel/named-agents/:id/memories/:memoryId       → { deleted: true }
 *   POST   /crossmodel/named-agents/:id/memories/:memoryId/share → { shared: true }
 *   PATCH  /crossmodel/named-agents/:id/memories/:memoryId       → { memories, limit }  ({ channelShareable })
 *   GET    /crossmodel/named-agents/:id/channels                 → ChannelBindingsView (SUP-3)
 *   POST   /crossmodel/named-agents/:id/channels                 → ChannelBindingsView (201)
 *   PATCH  /crossmodel/named-agents/:id/channels/:bindingId      → ChannelBindingsView
 *   DELETE /crossmodel/named-agents/:id/channels/:bindingId      → ChannelBindingsView
 *
 * Every route is owner-only server-side. The `model` field is present only in
 * an admin's responses (model choice is admin-only) — never send it as a
 * non-admin.
 */

import apiClient from '../api-client';

export type NamedAgentStatus = 'active' | 'paused' | 'stopped';
export type NamedAgentColor = 'blue' | 'green' | 'coral' | 'violet' | 'amber' | 'teal' | 'pink' | 'olive';
export type NamedAgentRuleScope = 'tool' | 'category' | 'custom';
export type NamedAgentRuleDecision = 'ask' | 'handoff';

export interface NamedAgentRule {
  id: string;
  scope: NamedAgentRuleScope;
  match: string;
  decision: NamedAgentRuleDecision;
  note: string | null;
}

export interface NamedAgentSchedule {
  id: string;
  prompt: string;
  kind: 'once' | 'recurring';
  intervalSec: number | null;
  nextRunAt: string | null;
  enabled: boolean;
  lastFiredAt: string | null;
  lastStatus: string | null;
  runsCount: number;
  /** Set on create when the cadence burns most of the chat's daily cap. */
  warning?: string;
}

export interface NamedAgentSummary {
  id: string;
  name: string;
  description: string;
  emoji: string | null;
  color: NamedAgentColor | null;
  status: NamedAgentStatus;
  statusNote: string;
  statusChangedAt: string | null;
  toolGroups: string[] | null;
  readsUserMemory: boolean;
  homeChatId: string | null;
  ruleCount: number;
  scheduleCount: number;
  nextRunAt: string | null;
  running: boolean;
  waitingCount: number;
  lastHandoffAt: string | null;
  createdAt: string;
  updatedAt: string;
  /** Admins only. */
  model?: string | null;
}

export interface NamedAgent extends NamedAgentSummary {
  instructions: string;
  approvalRules: NamedAgentRule[];
  schedules: NamedAgentSchedule[];
  memoryCount: number;
}

export interface NamedAgentRuleInput {
  id?: string;
  scope: NamedAgentRuleScope;
  match: string;
  decision: NamedAgentRuleDecision;
  note?: string | null;
}

export interface NamedAgentInput {
  name: string;
  description?: string;
  emoji?: string | null;
  color?: NamedAgentColor | null;
  instructions?: string;
  toolGroups?: string[] | null;
  /** Admin-only. */
  model?: string | null;
  approvalRules?: NamedAgentRuleInput[];
  readsUserMemory?: boolean;
}

export interface NamedAgentMeta {
  limits: {
    maxPerUser: number; nameMax: number; descriptionMax: number; instructionsMax: number; emojiMax: number;
    rulesMax: number; ruleTextMax: number; ruleNoteMax: number; memoryMax: number; memoryKeyMax: number;
    memoryValueMax: number; handoffMax: number; schedulesMax: number;
  };
  toolGroups: Array<{ id: string; label: string; description: string }>;
  colors: NamedAgentColor[];
  ruleCategories: Array<{ id: string; label: string; description: string; decisions: NamedAgentRuleDecision[]; neverAutoApprovable: boolean }>;
  isAdmin: boolean;
  /** Admins only. */
  models?: Array<{ spec: string; name: string }>;
}

export interface NamedAgentMemory {
  id: string;
  key: string;
  value: string;
  source: 'agent' | 'user';
  chatId: string | null;
  sharedAt: string | null;
  /** SUP-3: shareable in Slack / Teams channels (the only facts a channel run sees). */
  channelShareable?: boolean;
  createdAt: string;
  updatedAt: string;
}

// ── SUP-3: agents in Slack / Teams channels ──

export type ChannelProvider = 'slack' | 'teams';
export type ChannelMode = 'mentions' | 'watch';

export interface ChannelAccess {
  /** The owner's connected accounts and devices (mail, calendar, files, Microsoft 365, Google, other connectors, browser). */
  connectors: boolean;
  /** The owner's general memory (when the agent itself may read it) and the memory tools. */
  ownerMemory: boolean;
  /** Code interpreter, coding sessions and the owner's chats / projects. */
  coding: boolean;
}

export interface ChannelBinding {
  id: string;
  provider: ChannelProvider;
  workspaceId: string;
  channelId: string;
  channelName: string | null;
  mode: ChannelMode;
  offerWork: boolean;
  allowedRequesters: string[];
  access: ChannelAccess;
  ownerExternalId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ChannelBindingsView {
  bindings: ChannelBinding[];
  providers: Array<{ id: ChannelProvider; label: string; configured: boolean; missing?: string[] }>;
  limits: { bindingsPerAgent: number; requestersMax: number; channelNameMax: number; followQuietMinutes: number; followMaxTurns: number; watchRepliesPerHour: number };
  owner: { slackPaired: boolean; teamsLinked: boolean };
}

export interface ChannelBindingInput {
  provider: ChannelProvider;
  workspaceId: string;
  channelId: string;
  channelName?: string | null;
  mode?: ChannelMode;
  offerWork?: boolean;
  allowedRequesters?: string[];
  access?: Partial<ChannelAccess>;
}

export type ChannelBindingPatch = Partial<Pick<ChannelBindingInput, 'channelName' | 'mode' | 'offerWork' | 'allowedRequesters' | 'access'>>;

export type ActivityKind = 'handoff' | 'run_started' | 'output' | 'stopped' | 'action' | 'approval' | 'question' | 'lifecycle' | 'channel' | 'coordination';
export type ActivityStatus = 'ok' | 'error' | 'waiting' | 'approved' | 'declined' | 'expired' | 'failed' | 'answered' | 'dismissed';

export interface ActivityAgentRef {
  id: string;
  name: string;
  emoji: string | null;
  color: NamedAgentColor | null;
}

export interface ActivityItem {
  id: string;
  kind: ActivityKind;
  at: string;
  agent: ActivityAgentRef;
  chatId: string | null;
  title: string;
  detail?: string;
  status?: ActivityStatus;
  origin?: 'user' | 'schedule' | 'hook' | 'agent' | 'webhook';
  approvalId?: string;
  tool?: string;
}

export interface ActivityPage {
  items: ActivityItem[];
  nextCursor: string | null;
  agents: ActivityAgentRef[];
}

export interface HandoffResult {
  chatId: string;
  delivery: 'started' | 'queued';
  position?: number;
}

const enc = encodeURIComponent;
const base = '/crossmodel/named-agents';

export const namedAgentsApi = {
  list: async (): Promise<{ agents: NamedAgentSummary[]; limit: number }> => (await apiClient.get(base)).data.data,

  meta: async (): Promise<NamedAgentMeta> => (await apiClient.get(`${base}/meta`)).data.data,

  activity: async (params: { agentId?: string; before?: string | null; limit?: number } = {}): Promise<ActivityPage> => {
    const qs = new URLSearchParams();
    if (params.agentId) qs.set('agentId', params.agentId);
    if (params.before) qs.set('before', params.before);
    if (params.limit) qs.set('limit', String(params.limit));
    const suffix = qs.toString() ? `?${qs}` : '';
    return (await apiClient.get(`${base}/activity${suffix}`)).data.data;
  },

  get: async (id: string): Promise<NamedAgent> => (await apiClient.get(`${base}/${enc(id)}`)).data.data,

  create: async (input: NamedAgentInput): Promise<NamedAgent> => (await apiClient.post(base, input)).data.data,

  update: async (id: string, patch: Partial<NamedAgentInput>): Promise<NamedAgent> => (await apiClient.patch(`${base}/${enc(id)}`, patch)).data.data,

  remove: async (id: string): Promise<void> => { await apiClient.delete(`${base}/${enc(id)}`); },

  handoff: async (id: string, task: string): Promise<HandoffResult> => (await apiClient.post(`${base}/${enc(id)}/handoff`, { task })).data.data,

  pause: async (id: string): Promise<NamedAgent> => (await apiClient.post(`${base}/${enc(id)}/pause`)).data.data,

  resume: async (id: string): Promise<NamedAgent> => (await apiClient.post(`${base}/${enc(id)}/resume`)).data.data,

  stop: async (id: string): Promise<NamedAgent & { stopped: { runsCancelled: number; queuedDropped: number } }> =>
    (await apiClient.post(`${base}/${enc(id)}/stop`)).data.data,

  addSchedule: async (id: string, input: { prompt: string; kind: 'once' | 'recurring'; intervalMinutes: number }): Promise<NamedAgentSchedule> =>
    (await apiClient.post(`${base}/${enc(id)}/schedules`, input)).data.data,

  setScheduleEnabled: async (id: string, scheduleId: string, enabled: boolean): Promise<NamedAgentSchedule> =>
    (await apiClient.patch(`${base}/${enc(id)}/schedules/${enc(scheduleId)}`, { enabled })).data.data,

  removeSchedule: async (id: string, scheduleId: string): Promise<void> => { await apiClient.delete(`${base}/${enc(id)}/schedules/${enc(scheduleId)}`); },

  memories: async (id: string): Promise<{ memories: NamedAgentMemory[]; limit: number }> => (await apiClient.get(`${base}/${enc(id)}/memories`)).data.data,

  addMemory: async (id: string, input: { key: string; value: string }): Promise<{ memories: NamedAgentMemory[]; limit: number }> =>
    (await apiClient.post(`${base}/${enc(id)}/memories`, input)).data.data,

  removeMemory: async (id: string, memoryId: string): Promise<void> => { await apiClient.delete(`${base}/${enc(id)}/memories/${enc(memoryId)}`); },

  shareMemory: async (id: string, memoryId: string): Promise<void> => { await apiClient.post(`${base}/${enc(id)}/memories/${enc(memoryId)}/share`); },

  setMemoryChannelShareable: async (id: string, memoryId: string, channelShareable: boolean): Promise<{ memories: NamedAgentMemory[]; limit: number }> =>
    (await apiClient.patch(`${base}/${enc(id)}/memories/${enc(memoryId)}`, { channelShareable })).data.data,

  channels: async (id: string): Promise<ChannelBindingsView> => (await apiClient.get(`${base}/${enc(id)}/channels`)).data.data,

  addChannel: async (id: string, input: ChannelBindingInput): Promise<ChannelBindingsView> => (await apiClient.post(`${base}/${enc(id)}/channels`, input)).data.data,

  updateChannel: async (id: string, bindingId: string, patch: ChannelBindingPatch): Promise<ChannelBindingsView> =>
    (await apiClient.patch(`${base}/${enc(id)}/channels/${enc(bindingId)}`, patch)).data.data,

  removeChannel: async (id: string, bindingId: string): Promise<ChannelBindingsView> => (await apiClient.delete(`${base}/${enc(id)}/channels/${enc(bindingId)}`)).data.data,
};

/**
 * The server's own sentence for a refused request (its `error`, or the first
 * zod issue on a 400 "Validation error"), else the fallback.
 */
export function namedAgentErrorMessage(err: unknown, fallback: string): string {
  const data = (err as { response?: { data?: { error?: unknown; details?: Array<{ message?: unknown }> } } })?.response?.data;
  if (data?.error === 'Validation error') {
    const detail = data.details?.find((d) => typeof d?.message === 'string')?.message;
    if (typeof detail === 'string' && detail) return detail;
  }
  if (typeof data?.error === 'string' && data.error) return data.error;
  return fallback;
}

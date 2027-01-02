/**
 * Agents (SUP-2 named agents) — API client.
 *
 *   GET    /digby/named-agents                              → { agents, limit }
 *   GET    /digby/named-agents/meta                         → form metadata (bounds, tool groups, colours, rule categories; models for admins)
 *   GET    /digby/named-agents/activity                     → { items, nextCursor, agents }  (agentId, before, limit)
 *   POST   /digby/named-agents                              → the new agent (201)
 *   GET    /digby/named-agents/:id                          → one agent
 *   PATCH  /digby/named-agents/:id                          → the edited agent
 *   DELETE /digby/named-agents/:id                          → { archived: true }
 *   POST   /digby/named-agents/:id/handoff                  → { chatId, delivery, position? } (202)
 *   POST   /digby/named-agents/:id/pause | resume | stop    → the agent (stop adds { stopped })
 *   POST   /digby/named-agents/:id/schedules                → the schedule (201)
 *   PATCH  /digby/named-agents/:id/schedules/:scheduleId    → the schedule ({ enabled })
 *   DELETE /digby/named-agents/:id/schedules/:scheduleId    → { removed: true }
 *   GET    /digby/named-agents/:id/memories                 → { memories, limit }
 *   POST   /digby/named-agents/:id/memories                 → { memories, limit } (201)
 *   DELETE /digby/named-agents/:id/memories/:memoryId       → { deleted: true }
 *   POST   /digby/named-agents/:id/memories/:memoryId/share → { shared: true }
 *   PATCH  /digby/named-agents/:id/memories/:memoryId       → { memories, limit }  ({ channelShareable })
 *   GET    /digby/named-agents/:id/channels                 → ChannelBindingsView (SUP-3)
 *   POST   /digby/named-agents/:id/channels                 → ChannelBindingsView (201)
 *   PATCH  /digby/named-agents/:id/channels/:bindingId      → ChannelBindingsView
 *   DELETE /digby/named-agents/:id/channels/:bindingId      → ChannelBindingsView
 *   GET    /digby/named-agents/:id/proactive                → ProactiveView (SUP-5)
 *   PUT    /digby/named-agents/:id/proactive                → ProactiveView ({ enabled?, sources?, cadenceHours?, … })
 *   POST   /digby/named-agents/:id/proactive/run            → { started, startedAt } (202)
 *   GET    /digby/named-agents/:id/findings                 → FindingsPage (status, before, limit)
 *   PATCH  /digby/named-agents/:id/findings/:findingId      → Finding ({ status, snoozeHours? })
 *   SUP-6 team agents:
 *   POST   /digby/named-agents/:id/thread                   → { chatId } (my conversation: the owner's home, a member's own thread)
 *   GET    /digby/named-agents/:id/team                     → TeamView
 *   POST   /digby/named-agents/:id/publish                  → TeamView ({ organizationId })
 *   POST   /digby/named-agents/:id/unpublish                → { unpublished }
 *   PATCH  /digby/named-agents/:id/team                     → TeamView ({ defaultRole?, identities?, acknowledgeOwnerAccounts? })
 *   POST   /digby/named-agents/:id/team/members             → TeamView ({ identifier, role, acknowledgeManager? })
 *   PATCH  /digby/named-agents/:id/team/members/:userId     → TeamView ({ role, acknowledgeManager? })
 *   DELETE /digby/named-agents/:id/team/members/:userId     → TeamView
 *   GET    /digby/named-agents/:id/learnings                → LearningsView (status, limit)
 *   POST   /digby/named-agents/:id/learnings                → TeamLearning ({ key, value })
 *   PATCH  /digby/named-agents/:id/learnings/:learningId    → TeamLearning ({ action, key?, value? })
 *   DELETE /digby/named-agents/:id/learnings/:learningId    → { deleted: true }
 *   GET    /digby/named-agents/:id/analytics?days=7|30      → AgentAnalytics
 *   Hermes-Plus (P1) — curated templates, Agent Packs and pinned skills:
 *   GET    /digby/named-agents/templates                    → { templates, categories }
 *   POST   /digby/named-agents/templates/:templateId/use    → { agent, template, imported } (201)
 *   POST   /digby/named-agents/import                       → { agent, imported, warnings } (201; { pack })
 *   GET    /digby/named-agents/:id/pack                     → raw Agent Pack v1 JSON download
 *   POST   /digby/named-agents/:id/clone                    → { agent, imported, warnings } (201)
 *   GET    /digby/named-agents/:id/skills                   → { skills, limit }
 *   POST   /digby/named-agents/:id/skills                   → { skill, scan } (201)
 *   PATCH  /digby/named-agents/:id/skills/:name             → { skill, scan } ({ description?, body? })
 *   DELETE /digby/named-agents/:id/skills/:name             → { removed: true, name }
 *
 * Every route is owner-only server-side unless the agent is a SUP-6 team
 * agent: then its managers and collaborators reach it per their role (the
 * `team.capabilities` on an agent say what the viewer may do). The `model` field is present only in
 * an admin's responses (model choice is admin-only) — never send it as a
 * non-admin.
 */

import apiClient from '../api-client';
import { filenameFromDisposition } from './chat-transfer';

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
  /** SUP-6: present on a published agent, and for every viewer who is not its owner. */
  team?: NamedAgentTeamInfo;
}

// ── SUP-6: team agents ──

export type TeamRole = 'owner' | 'manager' | 'collaborator';
export type TeamCapability = 'view' | 'handoff' | 'edit' | 'lifecycle' | 'schedules' | 'members' | 'identity' | 'learnings:review' | 'analytics:team' | 'unpublish';

export interface NamedAgentTeamInfo {
  /** null = an admin of the team with no role on the agent (see + unpublish only). */
  role: TeamRole | null;
  orgAdmin: boolean;
  published: boolean;
  organization: { id: string; name: string } | null;
  ownerName: string | null;
  capabilities: TeamCapability[];
}

export type IdentityMode = 'user' | 'owner' | 'bot';
export type IdentityUnavailableReason = 'personal_app' | 'instance_bot' | 'own_servers' | 'no_bot' | 'bot_not_configured' | 'not_in_tools';

export interface IdentityAppView {
  app: string;
  label: string;
  mode: IdentityMode;
  inTools: boolean;
  modes: Array<{ mode: IdentityMode; available: boolean; reason?: IdentityUnavailableReason }>;
}

export interface TeamMember {
  userId: string;
  name: string;
  email: string;
  role: 'manager' | 'collaborator';
  addedAt: string;
}

export interface TeamView {
  agentId: string;
  viewerRole: TeamRole;
  published: boolean;
  organization: { id: string; name: string } | null;
  publishTargets: Array<{ id: string; name: string }>;
  publishBlocked: 'ghost_home' | null;
  defaultRole: 'none' | 'collaborator';
  members: TeamMember[];
  identities: IdentityAppView[];
  canGrantManager: boolean;
  canUseOwnerAccounts: boolean;
  learningsWaiting: number;
  limits: { membersMax: number };
}

export type LearningStatus = 'proposed' | 'approved' | 'rejected' | 'superseded';

export interface TeamLearning {
  id: string;
  key: string;
  value: string;
  status: LearningStatus;
  proposedBy: { id: string; name: string } | null;
  reviewedBy: { id: string; name: string } | null;
  reviewedAt: string | null;
  createdAt: string;
  updatedAt: string;
  mine: boolean;
}

export interface LearningsView {
  learnings: TeamLearning[];
  reviewer: boolean;
  counts: { proposed: number; approved: number };
  limits: { approvedMax: number; proposedMax: number; keyMax: number; valueMax: number };
}

export interface AnalyticsMemberRow {
  userId: string;
  name: string;
  role: TeamRole | 'former';
  runs: number;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  handoffs: number;
  approvalsAsked: number;
  approvalsApproved: number;
  learningsProposed: number;
  learningsApproved: number;
}

export interface AgentAnalytics {
  agentId: string;
  days: number;
  since: string;
  scope: 'team' | 'self';
  totals: {
    runs: number; activeMembers: number; tokensIn: number; tokensOut: number; costUsd: number; costKnown: boolean; handoffs: number;
    approvalsAsked: number; approvalsApproved: number; ownerAccountApprovals?: { asked: number; approved: number }; findingsHandled?: number;
    learningsProposed: number; learningsApproved: number;
  };
  members: AnalyticsMemberRow[];
}

export interface TeamAgentNotice {
  agentId: string;
  agentName: string;
  reason: 'owner_left';
  organizationId: string | null;
  at: string;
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

// ── SUP-5: proactive work ──

export type ProactiveSource = 'mail' | 'calendar' | 'documents';
export type ProactiveProvider = 'google' | 'microsoft';

export interface ProactiveSettings {
  sources: Record<ProactiveSource, boolean>;
  cadenceHours: number;
  morningPass: boolean;
  workStartHour: number;
  workEndHour: number;
  weekdaysOnly: boolean;
  quietStartHour: number;
  quietEndHour: number;
  autoDraftFollowUps?: boolean;
}

export interface ProactivePassStats {
  trigger: 'schedule' | 'manual';
  read: { mail: number; events: number; docs: number; bodies: number };
  readErrors: number;
  found: number;
  new: number;
  seen: number;
  drafted: number;
  approvals: number;
  escalated: number;
  held: number;
  quiet: boolean;
}

export type FindingStatus = 'open' | 'done' | 'dismissed' | 'snoozed';
export type FindingKind = 'deadline' | 'meeting' | 'open_loop' | 'decision';

export interface ProactiveView {
  agentId: string;
  enabled: boolean;
  settings: ProactiveSettings;
  available: Record<ProactiveSource, ProactiveProvider[]>;
  timezone: string;
  timezoneKnown: boolean;
  agentStatus: NamedAgentStatus;
  nextPassAt: string | null;
  running: boolean;
  lastPass: { at: string | null; status: string | null; stats: ProactivePassStats | null } | null;
  counts: Record<FindingStatus, number>;
  limits: { cadenceHours: number[]; newPerPassMax: number; draftsPerPassMax: number; escalationsPerDayMax: number; waitingThresholdDays: number; snoozeMaxHours: number };
}

export type ProactiveUpdate = Partial<Omit<ProactiveSettings, 'sources'>> & { sources?: Partial<Record<ProactiveSource, boolean>>; enabled?: boolean };

export interface FindingDraft {
  state: 'saved' | 'approval' | 'handoff' | 'failed' | 'skipped';
  provider: ProactiveProvider;
  to: string[];
  subject: string;
  body: string;
  confirmationId?: string;
  draftId?: string;
  link?: string;
  links?: Record<string, string>;
  reason?: string;
  rule?: string;
}

export interface FindingAction {
  link?: string;
  checklist?: string[];
  prep?: { attendees: string[]; related: Array<{ ref: string; source: string; id: string; title: string; link?: string }>; openQuestions: string[] };
  loop?: 'promised' | 'waiting';
  draft?: FindingDraft;
  escalation?: { state: 'filed' | 'pending' | 'refused'; questionId?: string; question?: string; options?: string[]; recommendation?: string; reason?: string };
}

export interface Finding {
  id: string;
  kind: FindingKind;
  status: FindingStatus;
  snoozedUntil: string | null;
  source: string;
  title: string;
  summary: string;
  dueAt: string | null;
  action: FindingAction | null;
  seenCount: number;
  lastSeenAt: string;
  resolvedAt: string | null;
  createdAt: string;
}

export interface FindingsPage {
  findings: Finding[];
  nextCursor: string | null;
  counts: Record<FindingStatus, number>;
}

export type ActivityKind = 'handoff' | 'run_started' | 'output' | 'stopped' | 'action' | 'approval' | 'question' | 'lifecycle' | 'channel' | 'coordination' | 'proactive';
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
  /** SUP-5: the finding behind a 'proactive' row, and its kind. */
  findingId?: string;
  findingKind?: FindingKind;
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

// ── Hermes-Plus (P1): curated templates, Agent Packs, pinned skills ──

export interface AgentTemplateSummary {
  id: string;
  name: string;
  emoji: string;
  color: NamedAgentColor | string;
  category: string;
  description: string;
  instructions: string;
  pinnedLibrarySkills: string[];
  schedule: { name: string; prompt: string; intervalMinutes: number } | null;
  proactive: Record<string, unknown> | null;
}

export interface AgentTemplateGallery {
  templates: AgentTemplateSummary[];
  categories: string[];
}

export interface AgentPackCredentialPlaceholder {
  target: string;
  envKey: string;
  label?: string;
}

export interface AgentPackImportSummary {
  skills: string[];
  skillsSkipped: Array<{ name: string; reason: string }>;
  customTools: string[];
  customToolsPendingCredentials: Array<{ name: string; placeholders: AgentPackCredentialPlaceholder[] }>;
  customToolsSkipped: Array<{ name: string; reason: string }>;
  schedules: Array<{ id: string; name: string | null; enabled: boolean; warning?: string }>;
  proactive: { applied: boolean; enabled: boolean; note?: string } | null;
}

export interface AgentPackImportResult {
  agent: NamedAgent;
  imported: AgentPackImportSummary;
  warnings: string[];
}

export interface AgentTemplateUseResult {
  agent: NamedAgent;
  template: AgentTemplateSummary;
  imported: AgentPackImportSummary;
}

export interface AgentPackDownload {
  /** The raw Agent Pack v1 JSON text, exactly as the server sent it. */
  text: string;
  /** The Content-Disposition filename, else `<name>.agent-pack.json`. */
  filename: string;
  /** The X-Digby-Agent-Pack header (e.g. `v1`), when present. */
  version: string | null;
}

export interface AgentSkillDto {
  id: string;
  agentId: string;
  name: string;
  description: string;
  body: string;
  /** The complete SKILL.md definition (front-matter + body). */
  skillMd: string;
  createdAt: string;
  updatedAt: string;
}

export interface AgentSkillScan {
  verdict: string;
  warnings: number;
  blocks: number;
  summary: string;
}

export interface AgentSkillResult {
  skill: AgentSkillDto;
  scan: AgentSkillScan;
}

export type AgentSkillPinInput =
  | { librarySkill: string }
  | { skillMd: string }
  | { name: string; description: string; body: string };

/** `<slug>.agent-pack.json` for an agent name (the server's download name). */
export function agentPackFilename(name?: string | null): string {
  const slug = String(name ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'agent';
  return `${slug}.agent-pack.json`;
}

/** Read one response header case-insensitively (axios AxiosHeaders or a plain object). */
function headerOf(headers: unknown, name: string): string | null {
  const h = headers as Record<string, unknown> | undefined;
  if (!h) return null;
  const direct = h[name] ?? h[name.toLowerCase()];
  if (typeof direct === 'string') return direct;
  const get = (h as { get?: (n: string) => unknown }).get;
  if (typeof get === 'function') {
    const value = get.call(h, name);
    return typeof value === 'string' ? value : null;
  }
  return null;
}

/** A text-mode axios error carries its JSON body as a string — parse it back so callers read `.error`. */
function parseTextError(err: unknown): never {
  const response = (err as { response?: { data?: unknown } } | null)?.response;
  if (response && typeof response.data === 'string') {
    try {
      const parsed = JSON.parse(response.data);
      if (parsed && typeof parsed === 'object') response.data = parsed;
    } catch {
      /* not JSON — keep the raw text */
    }
  }
  throw err;
}

const enc = encodeURIComponent;
const base = '/digby/named-agents';

export const namedAgentsApi = {
  list: async (): Promise<{ agents: NamedAgentSummary[]; limit: number; teamAgents?: NamedAgentSummary[]; teamNotices?: TeamAgentNotice[] }> => (await apiClient.get(base)).data.data,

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

  // SUP-5: proactive work
  proactive: async (id: string): Promise<ProactiveView> => (await apiClient.get(`${base}/${enc(id)}/proactive`)).data.data,

  updateProactive: async (id: string, patch: ProactiveUpdate): Promise<ProactiveView> => (await apiClient.put(`${base}/${enc(id)}/proactive`, patch)).data.data,

  runProactive: async (id: string): Promise<{ started: true; startedAt: string }> => (await apiClient.post(`${base}/${enc(id)}/proactive/run`)).data.data,

  findings: async (id: string, params: { status?: FindingStatus | 'all'; before?: string | null; limit?: number } = {}): Promise<FindingsPage> => {
    const qs = new URLSearchParams();
    if (params.status) qs.set('status', params.status);
    if (params.before) qs.set('before', params.before);
    if (params.limit) qs.set('limit', String(params.limit));
    const suffix = qs.toString() ? `?${qs}` : '';
    return (await apiClient.get(`${base}/${enc(id)}/findings${suffix}`)).data.data;
  },

  updateFinding: async (id: string, findingId: string, body: { status: FindingStatus; snoozeHours?: number }): Promise<Finding> =>
    (await apiClient.patch(`${base}/${enc(id)}/findings/${enc(findingId)}`, body)).data.data,

  // SUP-6: team agents
  openThread: async (id: string): Promise<{ chatId: string }> => (await apiClient.post(`${base}/${enc(id)}/thread`)).data.data,

  team: async (id: string): Promise<TeamView> => (await apiClient.get(`${base}/${enc(id)}/team`)).data.data,

  publish: async (id: string, organizationId: string): Promise<TeamView> => (await apiClient.post(`${base}/${enc(id)}/publish`, { organizationId })).data.data,

  unpublish: async (id: string): Promise<{ unpublished: boolean }> => (await apiClient.post(`${base}/${enc(id)}/unpublish`)).data.data,

  updateTeam: async (id: string, patch: { defaultRole?: 'none' | 'collaborator'; identities?: Record<string, IdentityMode>; acknowledgeOwnerAccounts?: boolean }): Promise<TeamView> =>
    (await apiClient.patch(`${base}/${enc(id)}/team`, patch)).data.data,

  addMember: async (id: string, input: { identifier: string; role: 'manager' | 'collaborator'; acknowledgeManager?: boolean }): Promise<TeamView> =>
    (await apiClient.post(`${base}/${enc(id)}/team/members`, input)).data.data,

  updateMember: async (id: string, userId: string, input: { role: 'manager' | 'collaborator'; acknowledgeManager?: boolean }): Promise<TeamView> =>
    (await apiClient.patch(`${base}/${enc(id)}/team/members/${enc(userId)}`, input)).data.data,

  removeMember: async (id: string, userId: string): Promise<TeamView> => (await apiClient.delete(`${base}/${enc(id)}/team/members/${enc(userId)}`)).data.data,

  learnings: async (id: string, params: { status?: LearningStatus | 'all'; limit?: number } = {}): Promise<LearningsView> => {
    const qs = new URLSearchParams();
    if (params.status) qs.set('status', params.status);
    if (params.limit) qs.set('limit', String(params.limit));
    const suffix = qs.toString() ? `?${qs}` : '';
    return (await apiClient.get(`${base}/${enc(id)}/learnings${suffix}`)).data.data;
  },

  addLearning: async (id: string, input: { key: string; value: string }): Promise<TeamLearning> => (await apiClient.post(`${base}/${enc(id)}/learnings`, input)).data.data,

  reviewLearning: async (id: string, learningId: string, input: { action: 'approve' | 'reject'; key?: string; value?: string }): Promise<TeamLearning> =>
    (await apiClient.patch(`${base}/${enc(id)}/learnings/${enc(learningId)}`, input)).data.data,

  removeLearning: async (id: string, learningId: string): Promise<void> => { await apiClient.delete(`${base}/${enc(id)}/learnings/${enc(learningId)}`); },

  analytics: async (id: string, days: 7 | 30): Promise<AgentAnalytics> => (await apiClient.get(`${base}/${enc(id)}/analytics?days=${days}`)).data.data,

  // Hermes-Plus (P1): curated templates, Agent Packs and pinned skills
  templates: async (): Promise<AgentTemplateGallery> => (await apiClient.get(`${base}/templates`)).data.data,

  useTemplate: async (templateId: string): Promise<AgentTemplateUseResult> =>
    (await apiClient.post(`${base}/templates/${enc(templateId)}/use`)).data.data,

  importPack: async (pack: string | Record<string, unknown>): Promise<AgentPackImportResult> =>
    (await apiClient.post(`${base}/import`, { pack })).data.data,

  clone: async (id: string): Promise<AgentPackImportResult> => (await apiClient.post(`${base}/${enc(id)}/clone`)).data.data,

  /** GET /pack — the raw Agent Pack JSON text plus its download filename (never parsed through the envelope). */
  downloadPack: async (id: string, fallbackName?: string | null): Promise<AgentPackDownload> => {
    const res = await apiClient.get(`${base}/${enc(id)}/pack`, { responseType: 'text' }).catch(parseTextError);
    const text = typeof res.data === 'string' ? res.data : JSON.stringify(res.data);
    const filename = filenameFromDisposition(headerOf(res.headers, 'content-disposition')) ?? agentPackFilename(fallbackName);
    return { text, filename, version: headerOf(res.headers, 'x-digby-agent-pack') };
  },

  skills: async (id: string): Promise<{ skills: AgentSkillDto[]; limit: number }> =>
    (await apiClient.get(`${base}/${enc(id)}/skills`)).data.data,

  pinSkill: async (id: string, input: AgentSkillPinInput): Promise<AgentSkillResult> =>
    (await apiClient.post(`${base}/${enc(id)}/skills`, input)).data.data,

  updateSkill: async (id: string, name: string, patch: { description?: string; body?: string }): Promise<AgentSkillResult> =>
    (await apiClient.patch(`${base}/${enc(id)}/skills/${enc(name)}`, patch)).data.data,

  unpinSkill: async (id: string, name: string): Promise<{ removed: true; name: string }> =>
    (await apiClient.delete(`${base}/${enc(id)}/skills/${enc(name)}`)).data.data,
};

/** SUP-6: what the viewer may do with an agent — everything when they own it (no team block, or role owner). */
export function agentCan(agent: Pick<NamedAgentSummary, 'team'>, cap: TeamCapability): boolean {
  if (!agent.team || agent.team.role === 'owner') return true;
  return agent.team.capabilities.includes(cap);
}

/** SUP-6: does the viewer own this agent? */
export function ownsAgent(agent: Pick<NamedAgentSummary, 'team'>): boolean {
  return !agent.team || agent.team.role === 'owner';
}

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

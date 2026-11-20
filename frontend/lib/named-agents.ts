/**
 * Agents (SUP-2 named agents) — pure helpers for the Agents screens. The
 * bounds mirror backend named-agents/named-agent-limits.ts (the server is the
 * authority; these give an instant, field-level answer before a round trip).
 *
 * Colours ride the eight adaptive hues of the CHAT-13 speaker tokens (light
 * and dark), so an agent's avatar keeps its colour in both themes without any
 * raw palette utility.
 */

import type {
  ActivityItem,
  ChannelAccess,
  ChannelBinding,
  ChannelBindingInput,
  ChannelMode,
  ChannelProvider,
  NamedAgent,
  NamedAgentColor,
  NamedAgentInput,
  NamedAgentRule,
  NamedAgentRuleInput,
  NamedAgentStatus,
} from './api/named-agents';

export const NAMED_AGENT_LIMITS = Object.freeze({
  maxPerUser: 10,
  nameMax: 80,
  descriptionMax: 200,
  instructionsMax: 8_000,
  emojiMax: 16,
  rulesMax: 30,
  ruleTextMax: 500,
  memoryKeyMax: 60,
  memoryValueMax: 500,
  handoffMax: 8_000,
  schedulesMax: 5,
  /** The schedule floor and ceiling, in minutes (15 minutes … 30 days). */
  scheduleMinMinutes: 15,
  scheduleMaxMinutes: 30 * 24 * 60,
});

export const NAMED_AGENT_COLORS: readonly NamedAgentColor[] = ['blue', 'green', 'coral', 'violet', 'amber', 'teal', 'pink', 'olive'];

/** Utility classes per colour — written out in full so the CSS build sees them. */
export const AGENT_COLOR_CLASSES: Readonly<Record<NamedAgentColor, { text: string; soft: string; border: string; dot: string }>> = Object.freeze({
  blue: { text: 'text-speaker-1', soft: 'bg-speaker-1/10', border: 'border-speaker-1/40', dot: 'bg-speaker-1' },
  green: { text: 'text-speaker-2', soft: 'bg-speaker-2/10', border: 'border-speaker-2/40', dot: 'bg-speaker-2' },
  coral: { text: 'text-speaker-3', soft: 'bg-speaker-3/10', border: 'border-speaker-3/40', dot: 'bg-speaker-3' },
  violet: { text: 'text-speaker-4', soft: 'bg-speaker-4/10', border: 'border-speaker-4/40', dot: 'bg-speaker-4' },
  amber: { text: 'text-speaker-5', soft: 'bg-speaker-5/10', border: 'border-speaker-5/40', dot: 'bg-speaker-5' },
  teal: { text: 'text-speaker-6', soft: 'bg-speaker-6/10', border: 'border-speaker-6/40', dot: 'bg-speaker-6' },
  pink: { text: 'text-speaker-7', soft: 'bg-speaker-7/10', border: 'border-speaker-7/40', dot: 'bg-speaker-7' },
  olive: { text: 'text-speaker-8', soft: 'bg-speaker-8/10', border: 'border-speaker-8/40', dot: 'bg-speaker-8' },
});

export const COLOR_LABELS: Readonly<Record<NamedAgentColor, string>> = Object.freeze({
  blue: 'Blue', green: 'Green', coral: 'Coral', violet: 'Violet', amber: 'Amber', teal: 'Teal', pink: 'Pink', olive: 'Olive',
});

/** A few friendly defaults for the avatar picker. */
export const AGENT_EMOJI_CHOICES = ['📬', '📊', '🗓️', '🧾', '🔎', '✍️', '🛠️', '📣', '🧭', '🤝'] as const;

/** The status pill: label, the classes and what it means. */
export const STATUS_PILL: Readonly<Record<NamedAgentStatus, { label: string; className: string }>> = Object.freeze({
  active: { label: 'Active', className: 'border-success-border bg-success-soft text-success-strong' },
  paused: { label: 'Paused', className: 'border-warn/40 bg-warn/10 text-warn-ink' },
  stopped: { label: 'Stopped', className: 'border-destructive/40 bg-destructive/10 text-destructive' },
});

// ── The form draft ───────────────────────────────────────────────────────────

export interface ScheduleDraft {
  /** Off = the agent only works when you hand it something. */
  enabled: boolean;
  kind: 'recurring' | 'once';
  every: number;
  unit: 'minutes' | 'hours' | 'days';
  prompt: string;
}

export interface NamedAgentDraft {
  name: string;
  description: string;
  emoji: string;
  color: NamedAgentColor;
  instructions: string;
  /** null = all tools; an array = only these groups (+ the always-on basics). */
  toolGroups: string[] | null;
  /** Admin-only; '' = the instance default. */
  model: string;
  rules: NamedAgentRuleInput[];
  readsUserMemory: boolean;
  /** Create only: an optional first schedule. */
  schedule: ScheduleDraft;
}

export type NamedAgentDraftErrors = Partial<Record<'name' | 'description' | 'emoji' | 'instructions' | 'rules' | 'schedule', string>>;

export function emptyScheduleDraft(): ScheduleDraft {
  return { enabled: false, kind: 'recurring', every: 1, unit: 'days', prompt: '' };
}

export function emptyNamedAgentDraft(): NamedAgentDraft {
  return {
    name: '', description: '', emoji: '📬', color: 'teal', instructions: '', toolGroups: null, model: '',
    rules: [], readsUserMemory: false, schedule: emptyScheduleDraft(),
  };
}

export function draftFromNamedAgent(a: NamedAgent): NamedAgentDraft {
  return {
    name: a.name,
    description: a.description ?? '',
    emoji: a.emoji ?? '',
    color: a.color ?? 'teal',
    instructions: a.instructions ?? '',
    toolGroups: a.toolGroups ?? null,
    model: typeof a.model === 'string' ? a.model : '',
    rules: (a.approvalRules ?? []).map((r: NamedAgentRule) => ({ id: r.id, scope: r.scope, match: r.match, decision: r.decision, note: r.note })),
    readsUserMemory: a.readsUserMemory === true,
    schedule: emptyScheduleDraft(),
  };
}

const UNIT_MINUTES: Record<ScheduleDraft['unit'], number> = { minutes: 1, hours: 60, days: 1440 };

/** The schedule's interval in minutes. */
export function scheduleMinutes(s: Pick<ScheduleDraft, 'every' | 'unit'>): number {
  return Math.round(Number(s.every) * UNIT_MINUTES[s.unit]);
}

/** Field-level checks before a round trip (the server re-checks everything). */
export function validateNamedAgentDraft(d: NamedAgentDraft, opts: { creating: boolean } = { creating: true }): NamedAgentDraftErrors {
  const e: NamedAgentDraftErrors = {};
  const name = d.name.trim();
  if (!name) e.name = 'Give the agent a name';
  else if (name.length > NAMED_AGENT_LIMITS.nameMax) e.name = `Name must be at most ${NAMED_AGENT_LIMITS.nameMax} characters`;
  else if (/[\r\n]/.test(name)) e.name = 'Name must be a single line';
  if (d.description.trim().length > NAMED_AGENT_LIMITS.descriptionMax) e.description = `Description must be at most ${NAMED_AGENT_LIMITS.descriptionMax} characters`;
  else if (/[\r\n]/.test(d.description.trim())) e.description = 'Keep the description to one line';
  if (d.emoji.trim().length > NAMED_AGENT_LIMITS.emojiMax) e.emoji = 'Use a single emoji';
  if (d.instructions.length > NAMED_AGENT_LIMITS.instructionsMax) e.instructions = `Responsibilities must be at most ${NAMED_AGENT_LIMITS.instructionsMax.toLocaleString('en-US')} characters`;
  if (d.rules.length > NAMED_AGENT_LIMITS.rulesMax) e.rules = `Up to ${NAMED_AGENT_LIMITS.rulesMax} rules`;
  else if (d.rules.some((r) => !r.match.trim())) e.rules = 'Finish or remove the empty rule';
  else if (d.rules.some((r) => r.match.trim().length > NAMED_AGENT_LIMITS.ruleTextMax)) e.rules = `A rule must be at most ${NAMED_AGENT_LIMITS.ruleTextMax} characters`;
  else {
    const keys = d.rules.map((r) => `${r.scope}:${r.match.trim().toLowerCase()}`);
    if (new Set(keys).size !== keys.length) e.rules = 'The same rule is listed twice';
  }
  if (opts.creating && d.schedule.enabled) {
    const minutes = scheduleMinutes(d.schedule);
    if (!d.schedule.prompt.trim()) e.schedule = 'Say what the agent should do each time';
    else if (!Number.isFinite(minutes) || minutes < NAMED_AGENT_LIMITS.scheduleMinMinutes) e.schedule = 'The shortest interval is 15 minutes';
    else if (minutes > NAMED_AGENT_LIMITS.scheduleMaxMinutes) e.schedule = 'The longest interval is 30 days';
    else if (d.schedule.prompt.trim().length > NAMED_AGENT_LIMITS.handoffMax) e.schedule = 'That is too long for a schedule';
  }
  return e;
}

/** The request body for a draft. `model` is only ever sent by an admin. */
export function draftToInput(d: NamedAgentDraft, opts: { isAdmin: boolean; omitOwnerFields?: boolean }): NamedAgentInput {
  return {
    name: d.name.trim(),
    description: d.description.trim(),
    emoji: d.emoji.trim() || null,
    color: d.color,
    instructions: d.instructions,
    toolGroups: d.toolGroups,
    approvalRules: d.rules.map((r) => ({ ...(r.id ? { id: r.id } : {}), scope: r.scope, match: r.match.trim(), decision: r.decision, note: r.note?.trim() || null })),
    // SUP-6: a team agent's manager never sends the owner's memory switch.
    ...(opts.omitOwnerFields ? {} : { readsUserMemory: d.readsUserMemory }),
    ...(opts.isAdmin ? { model: d.model.trim() || null } : {}),
  };
}

// ── Display ──────────────────────────────────────────────────────────────────

/** "Every 2 hours", "Every day", "Once". */
export function describeInterval(kind: 'once' | 'recurring', intervalSec: number | null | undefined): string {
  if (kind === 'once') return 'Once';
  const min = Math.round(Number(intervalSec ?? 0) / 60);
  if (!min) return 'On a schedule';
  if (min % 1440 === 0) return min === 1440 ? 'Every day' : `Every ${min / 1440} days`;
  if (min % 60 === 0) return min === 60 ? 'Every hour' : `Every ${min / 60} hours`;
  return `Every ${min} minutes`;
}

/** A compact relative time ("in 3 h", "5 min ago"). */
export function relativeFrom(iso: string | null | undefined, now: number = Date.now()): string {
  if (!iso) return '';
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return '';
  const diff = t - now;
  const abs = Math.abs(diff);
  const fmt = (n: number, unit: string) => (diff >= 0 ? `in ${n} ${unit}` : `${n} ${unit} ago`);
  if (abs < 60_000) return diff >= 0 ? 'in a moment' : 'just now';
  if (abs < 3_600_000) return fmt(Math.round(abs / 60_000), 'min');
  if (abs < 86_400_000) return fmt(Math.round(abs / 3_600_000), 'h');
  return fmt(Math.round(abs / 86_400_000), abs < 2 * 86_400_000 ? 'day' : 'days');
}

/** Where to open the conversation a row happened in (the chat route). */
export function chatHref(chatId: string): string {
  return `/?chatId=${encodeURIComponent(chatId)}`;
}

/** The existing approval UI: the inbox's pending-action cards. */
export const APPROVALS_HREF = '/management?tab=inbox';

/** Does this row want the owner's attention (an approval / question waiting, or an error)? */
export function activityNeedsYou(i: Pick<ActivityItem, 'status'>): boolean {
  return i.status === 'waiting' || i.status === 'error' || i.status === 'failed';
}

/** The day a row falls on, for the feed's day headers ("Today", "Yesterday", "Mon 18 Nov"). */
export function activityDayLabel(iso: string, now: Date = new Date()): string {
  const d = new Date(iso);
  const day = (x: Date) => `${x.getFullYear()}-${x.getMonth()}-${x.getDate()}`;
  if (day(d) === day(now)) return 'Today';
  const y = new Date(now.getTime() - 86_400_000);
  if (day(d) === day(y)) return 'Yesterday';
  return d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
}

// ── SUP-3: agents in Slack / Teams channels ─────────────────────────────────
// The server (channel-agents/channel-binding.ts) is the authority; these give
// an instant, field-level answer in the Channels tab.

export const CHANNEL_LIMITS = Object.freeze({ bindingsPerAgent: 10, requestersMax: 50, channelNameMax: 80 });

export const CHANNEL_PROVIDER_LABEL: Readonly<Record<ChannelProvider, string>> = Object.freeze({ slack: 'Slack', teams: 'Microsoft Teams' });

/** What each channel-safe switch adds back, and the warning shown with it. */
export const CHANNEL_ACCESS_COPY: Readonly<Record<keyof ChannelAccess, { label: string; detail: string; warning: string }>> = Object.freeze({
  connectors: {
    label: 'My connected accounts',
    detail: 'Mail, calendar, files, Microsoft 365, Google and your other connectors, and browser or computer use.',
    warning: 'Anyone who can ask it in this channel could get it to read or act on your mail, calendar and files.',
  },
  ownerMemory: {
    label: 'My memory',
    detail: 'What Digby remembers about you (only if this agent may use your memory), and the memory tools.',
    warning: 'Anyone who can ask it in this channel could get it to repeat what Digby knows about you.',
  },
  coding: {
    label: 'Coding tools',
    detail: 'The code interpreter, coding sessions, and your chats and projects.',
    warning: 'Anyone who can ask it in this channel could get it to run code or read your other chats.',
  },
});

export interface ChannelDraft {
  provider: ChannelProvider;
  workspaceId: string;
  channelId: string;
  channelName: string;
  mode: ChannelMode;
  offerWork: boolean;
  /** Comma / space / newline separated ids. */
  requesters: string;
  access: ChannelAccess;
}

export function emptyChannelDraft(provider: ChannelProvider = 'slack'): ChannelDraft {
  return { provider, workspaceId: '', channelId: '', channelName: '', mode: 'mentions', offerWork: false, requesters: '', access: { connectors: false, ownerMemory: false, coding: false } };
}

const SLACK_TEAM = /^[TE][A-Z0-9]{2,30}$/;
const SLACK_CHANNEL = /^[CG][A-Z0-9]{2,30}$/;
const SLACK_USER = /^[UW][A-Z0-9]{2,30}$/;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TEAMS_CHANNEL = /^19:[A-Za-z0-9_\-.]{1,200}@thread\.(?:tacv2|skype)$/;

/** The requester ids in a free-text list (Slack `<@U…>` / `@U…` accepted). */
export function parseRequesterList(text: string): string[] {
  return String(text ?? '')
    .split(/[\s,;]+/)
    .map((s) => s.trim().replace(/^<@([A-Z0-9]+)(?:\|[^>]*)?>$/i, '$1').replace(/^@/, ''))
    .filter(Boolean);
}

/** Teams' "Get link to channel" URL → the channel id (URL-decoded), else the input unchanged. */
export function teamsChannelFromLink(raw: string): string {
  const m = /\/channel\/([^/?#]+)/.exec(String(raw ?? ''));
  if (!m) return String(raw ?? '').trim();
  try { return decodeURIComponent(m[1]); } catch { return m[1]; }
}

export type ChannelDraftErrors = Partial<Record<'workspaceId' | 'channelId' | 'channelName' | 'requesters' | 'offerWork', string>>;

export function validateChannelDraft(d: ChannelDraft): ChannelDraftErrors {
  const e: ChannelDraftErrors = {};
  const ws = d.workspaceId.trim();
  const ch = d.channelId.trim();
  if (d.provider === 'slack') {
    if (!SLACK_TEAM.test(ws)) e.workspaceId = 'A Slack workspace id starts with T (for example T024BE7LF).';
    if (/^D[A-Z0-9]+$/.test(ch)) e.channelId = 'An agent joins channels, not direct messages.';
    else if (!SLACK_CHANNEL.test(ch)) e.channelId = 'A Slack channel id starts with C (open the channel details; the id is at the bottom).';
  } else {
    if (!GUID.test(ws)) e.workspaceId = 'A Microsoft tenant id is a GUID.';
    if (!TEAMS_CHANNEL.test(teamsChannelFromLink(ch))) e.channelId = 'A Teams channel id looks like 19:…@thread.tacv2 (paste "Get link to channel").';
  }
  if (d.channelName.length > CHANNEL_LIMITS.channelNameMax) e.channelName = `At most ${CHANNEL_LIMITS.channelNameMax} characters.`;
  if (/[\r\n]/.test(d.channelName)) e.channelName = 'One line.';
  const ids = parseRequesterList(d.requesters);
  if (ids.length > CHANNEL_LIMITS.requestersMax) e.requesters = `Up to ${CHANNEL_LIMITS.requestersMax} people.`;
  const bad = ids.find((id) => (d.provider === 'slack' ? !SLACK_USER.test(id.toUpperCase()) : !GUID.test(id)));
  if (bad) e.requesters = d.provider === 'slack' ? `"${bad.slice(0, 40)}" is not a Slack member id (it starts with U).` : `"${bad.slice(0, 40)}" is not an Entra object id (a GUID).`;
  if (d.offerWork && d.mode !== 'watch') e.offerWork = 'Offers come from messages it watches — choose "Watching the channel".';
  return e;
}

/** The POST body for a draft. */
export function channelDraftToInput(d: ChannelDraft): ChannelBindingInput {
  return {
    provider: d.provider,
    workspaceId: d.workspaceId.trim(),
    channelId: d.provider === 'teams' ? teamsChannelFromLink(d.channelId) : d.channelId.trim(),
    channelName: d.channelName.trim().replace(/^#/, '') || null,
    mode: d.mode,
    offerWork: d.mode === 'watch' && d.offerWork,
    allowedRequesters: parseRequesterList(d.requesters).map((id) => (d.provider === 'slack' ? id.toUpperCase() : id.toLowerCase())),
    access: { ...d.access },
  };
}

/** "Slack #eng-help" — a binding's label. */
export function bindingPlace(b: Pick<ChannelBinding, 'provider' | 'channelId' | 'channelName'>): string {
  return `${CHANNEL_PROVIDER_LABEL[b.provider]} #${b.channelName || b.channelId}`;
}

/** Has the owner widened this binding past the channel-safe default? */
export function bindingWidened(b: Pick<ChannelBinding, 'access'>): boolean {
  return b.access.connectors || b.access.ownerMemory || b.access.coding;
}

// ── SUP-5: proactive work ──

/** The managed proactive schedule's prompt starts with this marker (backend proactive-limits.ts PROACTIVE_PASS_MARKER). */
export const PROACTIVE_PASS_MARKER = '[PROACTIVE PASS]';

/** Is this the schedule that paces the agent's proactive work (managed from its Proactive tab)? */
export function isProactiveSchedulePrompt(prompt: string | null | undefined): boolean {
  return typeof prompt === 'string' && prompt.trimStart().startsWith(PROACTIVE_PASS_MARKER);
}

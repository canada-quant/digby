/**
 * SUP-3 — an agent's CHANNEL BINDINGS: the shape stored in
 * `named_agents.channelBindings`, its validation, the defensive read of the
 * stored JSON, and the channel-safe tool set a channel run gets.
 *
 * A binding says: this agent is a teammate in this Slack / Teams channel.
 *
 *   provider           'slack' | 'teams'
 *   workspaceId        Slack team id (T… / E…) | Teams tenant id (a GUID)
 *   channelId          Slack channel id (C… public, G… private) |
 *                      Teams channel id (19:…@thread.tacv2)
 *   channelName        a display label only (never used for routing)
 *   mode               'mentions' — answers when named, follows its threads;
 *                      'watch'    — also sees the channel's top-level messages
 *                                   and answers (or offers to take work) when
 *                                   triage says it is relevant
 *   offerWork          watch only: post "I can take this" offers with buttons
 *   allowedRequesters  external user ids (Slack U…/W…, Teams Entra object ids)
 *                      who may give the agent work here, besides the owner.
 *                      Empty = anyone in the channel may mention it, and only
 *                      the owner may accept its offers.
 *   access             the CHANNEL-SAFE widening switches, all false by default
 *                      (see channelRunToolGroups). Persisted per binding and
 *                      shown in the Channels tab with a warning.
 *   ownerExternalId    Teams only: the owner's Entra object id, read from
 *                      their Microsoft 365 connection at bind time, so their
 *                      own clicks on an offer count as the owner's.
 *
 * EXCLUSIVITY: at most one live agent per (provider, workspace, channel) in
 * watch mode (enforced by channel-bindings.service.ts under an advisory lock).
 * Mentions route by which agent is named (channel-router.ts).
 *
 * Pure leaf: no database, no env reads, no I/O.
 */

import { ASSISTANT_TOOL_GROUP_IDS, CHANNEL_SAFE_MARKER, CHANNEL_SAFE_PLUS, type AssistantToolGroupId } from '../assistants/assistant-tools';
import { UUID_SHAPE } from '../../../utils/zod-uuid';

export const CHANNEL_PROVIDERS = ['slack', 'teams'] as const;
export type ChannelProvider = (typeof CHANNEL_PROVIDERS)[number];
export const CHANNEL_MODES = ['mentions', 'watch'] as const;
export type ChannelMode = (typeof CHANNEL_MODES)[number];

export const CHANNEL_PROVIDER_LABEL: Readonly<Record<ChannelProvider, string>> = Object.freeze({ slack: 'Slack', teams: 'Microsoft Teams' });

export const CHANNEL_LIMITS = Object.freeze({
  /** Bindings on one agent. */
  bindingsPerAgent: 10,
  /** Ids in allowedRequesters. */
  requestersMax: 50,
  /** Characters in the display label. */
  channelNameMax: 80,
  /** A thread is followed (no new mention needed) for this long after the agent's last reply. */
  followQuietMinutes: 30,
  /** Agent turns a thread may take on follow-ups alone, before someone names the agent again. */
  followMaxTurns: 8,
  /** Watch-mode replies + offers one channel may get per hour (all agents together). */
  watchRepliesPerHour: 4,
  /** Triage calls (the utility model) one watched channel may spend per 10 minutes. */
  triagePerTenMinutes: 30,
  /** Agent → agent hand-offs: how deep a chain may go. */
  handoffDepthMax: 3,
  /** Agent → agent hand-offs one run may make. */
  handoffsPerRun: 3,
  /** An offer's buttons work for this long. */
  offerTtlHours: 72,
  /** Characters of the offered message carried in the offer's button. */
  offerTaskMax: 1_500,
  /** Characters of the triage's one-line summary shown in an offer. */
  offerSummaryMax: 160,
});

export interface ChannelAccess {
  /** The owner's connected accounts and devices: mail, calendar, files, Microsoft 365, Google, other connectors, browser / computer use. */
  connectors: boolean;
  /** The owner's general memory (when the agent itself is allowed it) and the memory tools. */
  ownerMemory: boolean;
  /** Code interpreter, coding sessions and the owner's chats / projects / schedules. */
  coding: boolean;
}

export const NO_CHANNEL_ACCESS: Readonly<ChannelAccess> = Object.freeze({ connectors: false, ownerMemory: false, coding: false });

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

export interface ChannelBindingInput {
  provider?: unknown;
  workspaceId?: unknown;
  channelId?: unknown;
  channelName?: unknown;
  mode?: unknown;
  offerWork?: unknown;
  allowedRequesters?: unknown;
  access?: unknown;
}

const SLACK_TEAM = /^[TE][A-Z0-9]{2,30}$/;
const SLACK_CHANNEL = /^[CG][A-Z0-9]{2,30}$/;
const SLACK_USER = /^[UW][A-Z0-9]{2,30}$/;
const TEAMS_CHANNEL = /^19:[A-Za-z0-9_\-.]{1,200}@thread\.(?:tacv2|skype)$/;

export const isChannelProvider = (v: unknown): v is ChannelProvider => typeof v === 'string' && (CHANNEL_PROVIDERS as readonly string[]).includes(v);
export const isChannelMode = (v: unknown): v is ChannelMode => typeof v === 'string' && (CHANNEL_MODES as readonly string[]).includes(v);

/** The (provider, workspace, channel) a binding routes on — one key, case as the provider sends it. */
export function channelKey(b: { provider: string; workspaceId: string; channelId: string }): string {
  return `${b.provider}:${b.workspaceId}:${b.channelId}`;
}

function cleanId(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

/** One external user id, normalised for its provider, or '' when it is not one. Pure. */
export function normalizeRequester(provider: ChannelProvider, raw: unknown): string {
  let s = cleanId(raw);
  if (provider === 'slack') {
    s = s.replace(/^<@([A-Z0-9]+)(?:\|[^>]*)?>$/i, '$1').replace(/^@/, '').toUpperCase();
    return SLACK_USER.test(s) ? s : '';
  }
  s = s.toLowerCase();
  return UUID_SHAPE.test(s) ? s : '';
}

function accessOf(raw: unknown): ChannelAccess {
  const a = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return { connectors: a.connectors === true, ownerMemory: a.ownerMemory === true, coding: a.coding === true };
}

export type BindingValidation =
  | { ok: true; value: Omit<ChannelBinding, 'id' | 'ownerExternalId' | 'createdAt' | 'updatedAt'> }
  | { ok: false; error: string };

/**
 * Validate a binding create (full) or edit (`base` = the stored binding; only
 * the fields present change — provider, workspace and channel never change on
 * an edit, the binding is removed and added instead). Pure.
 */
export function validateChannelBinding(input: ChannelBindingInput, base?: ChannelBinding): BindingValidation {
  const provider = base ? base.provider : input.provider;
  if (!isChannelProvider(provider)) return { ok: false, error: 'Choose Slack or Microsoft Teams.' };
  let workspaceId = base ? base.workspaceId : cleanId(input.workspaceId);
  const channelId = base ? base.channelId : cleanId(input.channelId);
  if (!base) {
    if (provider === 'slack') {
      // Slack ids are upper-case; a lower-case word ("general") is a channel NAME, not an id.
      if (!SLACK_TEAM.test(workspaceId)) return { ok: false, error: 'That is not a Slack workspace id. It starts with T (for example T024BE7LD) — find it in Slack under the workspace menu → Settings.' };
      if (/^D[A-Z0-9]+$/.test(channelId)) return { ok: false, error: 'An agent joins channels, not direct messages. DM the Digby bot to talk to your own Digby.' };
      if (!SLACK_CHANNEL.test(channelId)) return { ok: false, error: 'That is not a Slack channel id. It starts with C (or G for an older private channel) — open the channel details and copy the id at the bottom.' };
    } else {
      workspaceId = workspaceId.toLowerCase();
      if (!UUID_SHAPE.test(workspaceId)) return { ok: false, error: 'That is not a Microsoft tenant id. It is a GUID (for example 72f988bf-86f1-41af-91ab-2d7cd011db47).' };
      if (!TEAMS_CHANNEL.test(channelId)) return { ok: false, error: 'That is not a Teams channel id. Use "Get link to channel" in Teams and copy the part that looks like 19:…@thread.tacv2.' };
    }
  }

  let channelName = base ? base.channelName : null;
  if (input.channelName !== undefined) {
    if (input.channelName === null || input.channelName === '') channelName = null;
    else if (typeof input.channelName !== 'string') return { ok: false, error: 'The channel name must be text.' };
    else {
      const n = input.channelName.trim().replace(/^#/, '').trim();
      if (/[\r\n\u0000]/.test(n)) return { ok: false, error: 'The channel name must be a single line.' };
      if (n.length > CHANNEL_LIMITS.channelNameMax) return { ok: false, error: `The channel name must be at most ${CHANNEL_LIMITS.channelNameMax} characters.` };
      channelName = n || null;
    }
  }

  let mode: ChannelMode = base ? base.mode : 'mentions';
  if (input.mode !== undefined) {
    if (!isChannelMode(input.mode)) return { ok: false, error: 'Choose when it joins in: when mentioned, or watching the channel.' };
    mode = input.mode;
  }

  let offerWork = base ? base.offerWork : false;
  if (input.offerWork !== undefined) {
    if (typeof input.offerWork !== 'boolean') return { ok: false, error: 'offerWork must be true or false.' };
    offerWork = input.offerWork;
  }
  // Offers come from watched messages: a mentions-only binding never offers.
  if (mode !== 'watch') {
    if (input.offerWork === true) return { ok: false, error: 'Offers come from messages the agent watches — choose "Watch the channel" to let it offer to take work.' };
    offerWork = false;
  }

  let allowedRequesters = base ? [...base.allowedRequesters] : [];
  if (input.allowedRequesters !== undefined) {
    if (!Array.isArray(input.allowedRequesters)) return { ok: false, error: 'allowedRequesters must be a list.' };
    if (input.allowedRequesters.length > CHANNEL_LIMITS.requestersMax) return { ok: false, error: `Up to ${CHANNEL_LIMITS.requestersMax} people.` };
    const out: string[] = [];
    for (const r of input.allowedRequesters) {
      const id = normalizeRequester(provider, r);
      if (!id) {
        return {
          ok: false,
          error: provider === 'slack'
            ? `"${String(r).slice(0, 40)}" is not a Slack member id. It starts with U or W — open their profile → ⋯ → Copy member ID.`
            : `"${String(r).slice(0, 40)}" is not a Microsoft Entra object id (a GUID).`,
        };
      }
      if (!out.includes(id)) out.push(id);
    }
    allowedRequesters = out;
  }

  let access = base ? { ...base.access } : { ...NO_CHANNEL_ACCESS };
  if (input.access !== undefined) {
    if (!input.access || typeof input.access !== 'object' || Array.isArray(input.access)) return { ok: false, error: 'access must be an object.' };
    const a = input.access as Record<string, unknown>;
    for (const k of Object.keys(a)) {
      if (!['connectors', 'ownerMemory', 'coding'].includes(k)) return { ok: false, error: `Unknown access switch "${k.slice(0, 40)}".` };
      if (typeof a[k] !== 'boolean') return { ok: false, error: `access.${k} must be true or false.` };
    }
    access = { ...access, ...accessOf({ ...access, ...a }) };
  }

  return { ok: true, value: { provider, workspaceId, channelId, channelName, mode, offerWork, allowedRequesters, access } };
}

/** The stored JSON read defensively: anything malformed is dropped (never widened). Pure. */
export function normalizeChannelBindings(raw: unknown): ChannelBinding[] {
  if (!Array.isArray(raw)) return [];
  const out: ChannelBinding[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const b = item as Record<string, unknown>;
    if (!isChannelProvider(b.provider) || typeof b.id !== 'string' || !b.id) continue;
    const workspaceId = cleanId(b.workspaceId);
    const channelId = cleanId(b.channelId);
    if (!workspaceId || !channelId) continue;
    const key = channelKey({ provider: b.provider, workspaceId, channelId });
    if (seen.has(key)) continue;
    seen.add(key);
    const mode: ChannelMode = isChannelMode(b.mode) ? b.mode : 'mentions';
    const provider = b.provider;
    out.push({
      id: String(b.id).slice(0, 40),
      provider,
      workspaceId,
      channelId,
      channelName: typeof b.channelName === 'string' && b.channelName.trim() ? b.channelName.trim().slice(0, CHANNEL_LIMITS.channelNameMax) : null,
      mode,
      offerWork: mode === 'watch' && b.offerWork === true,
      allowedRequesters: Array.isArray(b.allowedRequesters)
        ? [...new Set(b.allowedRequesters.map((r) => normalizeRequester(provider, r)).filter(Boolean))].slice(0, CHANNEL_LIMITS.requestersMax)
        : [],
      access: accessOf(b.access),
      ownerExternalId: typeof b.ownerExternalId === 'string' && b.ownerExternalId ? b.ownerExternalId : null,
      createdAt: typeof b.createdAt === 'string' ? b.createdAt : new Date(0).toISOString(),
      updatedAt: typeof b.updatedAt === 'string' ? b.updatedAt : new Date(0).toISOString(),
    });
    if (out.length >= CHANNEL_LIMITS.bindingsPerAgent) break;
  }
  return out;
}

/** "#general", "Slack #C024BE91L" — a label for a binding (copy only). Pure. */
export function bindingLabel(b: Pick<ChannelBinding, 'provider' | 'channelId' | 'channelName'>): string {
  return `${CHANNEL_PROVIDER_LABEL[b.provider]} #${b.channelName || b.channelId}`;
}

// ── The channel-safe tool set ────────────────────────────────────────────────

/** What each access switch adds back, as assistant tool groups. */
export const CHANNEL_ACCESS_GROUPS: Readonly<Record<keyof ChannelAccess, readonly AssistantToolGroupId[]>> = Object.freeze({
  connectors: [
    'connector_google', 'connector_microsoft', 'connector_slack', 'connector_github', 'connector_asana', 'connector_x',
    'connector_xero', 'connector_plaid', 'connector_imessage', 'connector_discord', 'connector_mcp', 'browser',
  ],
  ownerMemory: ['memory'],
  coding: ['code', 'platform', 'skills', 'plugins'],
});

/**
 * The tool groups a CHANNEL-originated run of an agent is narrowed to: web
 * search, plus what this binding's switches add back, INTERSECTED with the
 * agent's own groups (null = all) — so a channel run is never wider than the
 * agent, and by default it is web search only. The channel-safe markers ride
 * along so the always-on base is narrowed too (assistant-tools.ts: no owner
 * files, no session-memory search, no self-scheduling unless switched on).
 * Image generation never runs from a channel. Pure.
 */
export function channelRunToolGroups(agentGroups: readonly string[] | null, access: ChannelAccess | null | undefined): string[] {
  const a = access ?? NO_CHANNEL_ACCESS;
  const wanted = new Set<string>(['web']);
  for (const k of Object.keys(CHANNEL_ACCESS_GROUPS) as Array<keyof ChannelAccess>) {
    if (a[k]) for (const g of CHANNEL_ACCESS_GROUPS[k]) wanted.add(g);
  }
  const agentSet = agentGroups === null ? new Set<string>(ASSISTANT_TOOL_GROUP_IDS) : new Set(agentGroups);
  const groups = [...wanted].filter((g) => agentSet.has(g));
  const markers = [CHANNEL_SAFE_MARKER];
  if (a.connectors) markers.push(CHANNEL_SAFE_PLUS.files);
  if (a.ownerMemory) markers.push(CHANNEL_SAFE_PLUS.memory);
  if (a.coding) markers.push(CHANNEL_SAFE_PLUS.coding);
  return [...groups, ...markers];
}

/** The plain-English list of what a channel run may use (prompt + UI). Pure. */
export function describeChannelAccess(access: ChannelAccess | null | undefined): string {
  const a = access ?? NO_CHANNEL_ACCESS;
  const parts = ['web search', 'its responsibilities', 'the memory facts the owner marked shareable in channels'];
  if (a.connectors) parts.push("the owner's connected accounts (mail, calendar, files, Microsoft 365, Google and other connectors)");
  if (a.ownerMemory) parts.push("the owner's general memory");
  if (a.coding) parts.push("the code interpreter, coding sessions and the owner's chats and projects");
  return parts.join(', ');
}

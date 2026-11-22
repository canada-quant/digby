/**
 * SUP-6 team agents — the vocabulary: roles, what each role may do, the apps
 * whose identity a team agent chooses, and the bounds. Pure leaf (imports only
 * the assistant tool-group leaf), so the route schemas, the runtime and the
 * tests share ONE table.
 *
 * ROLES on a published agent:
 *   owner         the creator — exactly one (named_agents.ownerId). Everything.
 *   manager       edits responsibilities, rules (stricter only), tools (fewer
 *                 only), schedules, collaborators, the per-app identity (never
 *                 turning on the owner's account) and team learnings; sees
 *                 the team's analytics. Granted by the owner alone, behind a
 *                 warning (a manager's edits steer the owner's own runs too).
 *   collaborator  hands work to the agent in their OWN thread and sees what is
 *                 relevant to their own work (their thread, their numbers,
 *                 the approved learnings and their own proposals).
 * An ORG ADMIN (org-access `agents:manage`) without a grant gets no role: they
 * may see the org's team agents and unpublish one, nothing else.
 */

import type { AssistantToolGroupId } from '../../assistants/assistant-tools';

export const TEAM_ROLES = ['owner', 'manager', 'collaborator'] as const;
export type TeamRole = (typeof TEAM_ROLES)[number];

/** The roles a grant can carry (the owner is never a grant). */
export const GRANT_ROLES = ['manager', 'collaborator'] as const;
export type GrantRole = (typeof GRANT_ROLES)[number];

/** What everyone in the org gets without a grant. */
export const DEFAULT_ROLES = ['none', 'collaborator'] as const;
export type DefaultRole = (typeof DEFAULT_ROLES)[number];

export function isGrantRole(x: unknown): x is GrantRole {
  return x === 'manager' || x === 'collaborator';
}

export function normalizeDefaultRole(x: unknown): DefaultRole {
  return x === 'collaborator' ? 'collaborator' : 'none';
}

/**
 * What a person may DO with a team agent. Coarse, user-visible powers — the
 * routes map onto these (team.service.ts / named-agents.service.ts).
 */
export type TeamCapability =
  /** See the agent (its card and page). */
  | 'view'
  /** Hand it work (in your own thread) and open your thread. */
  | 'handoff'
  /** Edit name, description, avatar, responsibilities, rules (stricter only), tools (fewer only). */
  | 'edit'
  /** Pause, resume and stop it. */
  | 'lifecycle'
  /** Add, pause and remove its schedules. */
  | 'schedules'
  /** Add, change and remove collaborators; set the org-wide default. */
  | 'members'
  /** Choose each app's identity (user / bot; never turn on the owner's account). */
  | 'identity'
  /** Review the team learnings queue (approve, edit then approve, reject, add, remove). */
  | 'learnings:review'
  /** The whole team's usage analytics. */
  | 'analytics:team'
  /** Unpublish it (the owner, or an org admin). */
  | 'unpublish';

const CAPS: Record<TeamRole | 'org_admin', ReadonlySet<TeamCapability>> = {
  owner: new Set<TeamCapability>(['view', 'handoff', 'edit', 'lifecycle', 'schedules', 'members', 'identity', 'learnings:review', 'analytics:team', 'unpublish']),
  manager: new Set<TeamCapability>(['view', 'handoff', 'edit', 'lifecycle', 'schedules', 'members', 'identity', 'learnings:review', 'analytics:team']),
  collaborator: new Set<TeamCapability>(['view', 'handoff']),
  org_admin: new Set<TeamCapability>(['view', 'unpublish']),
};

/** Does a person with this role (and org-admin flag) hold the capability? Pure, total, deny by default. */
export function teamRoleCan(role: TeamRole | null | undefined, orgAdmin: boolean, cap: TeamCapability): boolean {
  if (role && CAPS[role]?.has(cap)) return true;
  return orgAdmin && CAPS.org_admin.has(cap);
}

export function teamCapabilitiesOf(role: TeamRole | null | undefined, orgAdmin: boolean): TeamCapability[] {
  const out = new Set<TeamCapability>([...(role ? CAPS[role] ?? [] : []), ...(orgAdmin ? CAPS.org_admin : [])]);
  return [...out];
}

// ── Per-app identity ─────────────────────────────────────────────────────────

export const IDENTITY_MODES = ['user', 'owner', 'bot'] as const;
export type IdentityMode = (typeof IDENTITY_MODES)[number];

/** Why a mode is not offered for an app (the UI shows it disabled with this reason). */
export type IdentityUnavailableReason =
  | 'personal_app'      // owner mode: banking and the paired Mac are never lent
  | 'instance_bot'      // owner mode: Discord already runs as the instance's bot
  | 'own_servers'       // owner mode: MCP servers belong to the person who added them
  | 'no_bot'            // bot mode: there is no bot identity for this app
  | 'bot_not_configured' // bot mode: the instance has not set the bot up
  | 'not_in_tools';     // the agent's tools do not include this app

/**
 * The apps a team agent chooses an identity for: the CONNECTOR tool groups
 * (each is one connected app). Memory, files, coding and computer use are not
 * apps here — a member's run always uses their own, and the owner's are never
 * reachable (no owner mode exists for them by construction).
 */
export const IDENTITY_APPS: readonly AssistantToolGroupId[] = Object.freeze([
  'connector_google',
  'connector_microsoft',
  'connector_slack',
  'connector_github',
  'connector_asana',
  'connector_x',
  'connector_xero',
  'connector_plaid',
  'connector_imessage',
  'connector_discord',
  'connector_mcp',
]);
export type IdentityApp = (typeof IDENTITY_APPS)[number];

export function isIdentityApp(x: unknown): x is IdentityApp {
  return typeof x === 'string' && (IDENTITY_APPS as readonly string[]).includes(x);
}

/**
 * Owner mode is offered only for apps whose tools run through the integration
 * executor keyed by a person's own connection — so a call can run as the owner
 * and a write can be staged on the owner's own approval card. Never for the
 * owner's bank, paired Mac, the instance's Discord bot or the owner's MCP
 * servers.
 */
export const OWNER_MODE_UNAVAILABLE: Readonly<Partial<Record<IdentityApp, IdentityUnavailableReason>>> = Object.freeze({
  connector_plaid: 'personal_app',
  connector_imessage: 'personal_app',
  connector_discord: 'instance_bot',
  connector_mcp: 'own_servers',
});

/**
 * Bot mode: a bot / service identity exists only for Slack (the SUP-3 Slack
 * bot, which posts into the channels this agent was added to). The Teams bot
 * only answers inside the threads it was added to as a teammate and has no
 * Microsoft 365 mailbox, calendar or files, so Microsoft 365 has no bot mode.
 */
export const BOT_APPS: readonly IdentityApp[] = Object.freeze(['connector_slack']);

/** The tools a bot can perform for an app (everything else in the app is withheld in bot mode). */
export const BOT_TOOLS: Readonly<Partial<Record<IdentityApp, readonly string[]>>> = Object.freeze({
  connector_slack: Object.freeze(['slack_post_message']),
});

/** The stored identity map, normalized: known apps and modes only; 'user' is the default and is not stored. */
export function normalizeAppIdentities(v: unknown): Partial<Record<IdentityApp, IdentityMode>> {
  const out: Partial<Record<IdentityApp, IdentityMode>> = {};
  if (!v || typeof v !== 'object' || Array.isArray(v)) return out;
  for (const [k, mode] of Object.entries(v as Record<string, unknown>)) {
    if (!isIdentityApp(k)) continue;
    if (mode === 'owner' && !OWNER_MODE_UNAVAILABLE[k]) out[k] = 'owner';
    else if (mode === 'bot' && BOT_APPS.includes(k)) out[k] = 'bot';
  }
  return out;
}

// ── Bounds ───────────────────────────────────────────────────────────────────

export const TEAM_LIMITS = Object.freeze({
  /** Explicit grants per agent. */
  membersMax: 100,
  /** Proposals waiting for review per agent (a member's run proposing more is told the queue is full). */
  proposedMax: 50,
  /** Approved learnings per agent (the agent memory cap). */
  approvedMax: 200,
  learningKeyMax: 60,
  learningValueMax: 500,
  /** The prompt budget for approved learnings (chars). */
  learningsPromptChars: 4_000,
  /** Analytics windows (days). */
  analyticsWindows: [7, 30] as readonly number[],
  /** How long a manager sees the "unpublished because its owner left" notice. */
  noticeDays: 14,
  /** Lookup identifier bound (email or username). */
  identifierMax: 254,
  learningsPageMax: 100,
});

/**
 * SUP-6 team agents — PER-APP IDENTITY: whose account a member's run uses for
 * each connected app.
 *
 *   user   (the default) the requesting member's OWN connection. Nothing to
 *          route: the run already executes as the member (their own thread),
 *          so a member who has not connected the app gets the executor's own
 *          "not connected — Account → Integrations" answer.
 *   owner  the OWNER's connection. Only the owner can turn it on, per app,
 *          behind a warning (team.service.ts requires the acknowledgement).
 *          Reads run on the owner's account; EVERY write is staged as an
 *          approval card in the OWNER's inbox (on the agent's home
 *          conversation) and never auto-allowed — a member can never confirm
 *          it (a confirmationId re-call is refused here). Never offered for
 *          the owner's bank, paired Mac, MCP servers or the instance Discord
 *          bot, and memory / files / coding / computer use are not apps at all.
 *   bot    a bot identity — only Slack (the SUP-3 bot, when configured). The
 *          bot posts (slack_post_message, signed with the agent's name) only
 *          into the Slack channels this agent was added to; every other Slack
 *          tool is withheld. A post passes the requester's SUP-1 rules (the
 *          public-post content check included); "ask" stages a card in the
 *          REQUESTER's inbox whose Confirm posts through the bot
 *          (confirmations.controller → postTeamBotMessage).
 *
 * ENFORCED TWICE (coding/agent.ts, like the assistant narrowing): the tool
 * list a member's run sees is filtered (narrowToolSchemasForTeamIdentity) and
 * every call is routed at execution (routeTeamIdentityCall) — a by-name call
 * cannot reach an identity the policy does not allow. Workers inherit it.
 *
 * The owner's own runs always use the owner's own connections (no policy).
 */

import { assistantGroupForTool, normalizeAssistantToolGroups, ASSISTANT_TOOL_GROUPS } from '../../assistants/assistant-tools';
import { INTEGRATION_WRITE_TOOL_NAMES, isIntegrationTool } from '../../../digby/coding/integration-tool-schema';
import { evaluateActionRules, summarizeRuleGovernedCall } from '../../action-rules/action-gate';
import {
  BOT_APPS, BOT_TOOLS, IDENTITY_APPS, OWNER_MODE_UNAVAILABLE, isIdentityApp, normalizeAppIdentities,
  type IdentityApp, type IdentityMode, type IdentityUnavailableReason,
} from './team-limits';

/** A member's run's identity policy (serializable: it rides the run input and the tool context). */
export interface TeamIdentityPolicy {
  agentId: string;
  agentName: string;
  agentEmoji: string | null;
  ownerId: string;
  ownerName: string;
  /** The member whose run this is (the chat's own user). */
  requesterId: string;
  requesterName: string;
  /** Where an owner-account approval card lands (the owner's home conversation). */
  homeChatId: string | null;
  /** The apps NOT on the default ('user'); absent = the requester's own connection. */
  modes: Partial<Record<IdentityApp, 'owner' | 'bot'>>;
  /** Slack channel ids the bot may post into (the agent's Slack bindings). */
  botSlackChannels: string[];
}

/** Is the bot for this app set up on the instance? */
export function botConfigured(app: IdentityApp, env: NodeJS.ProcessEnv = process.env): boolean {
  if (app !== 'connector_slack') return false;
  return !!String(env.SLACK_BOT_TOKEN ?? '').trim() && !!String(env.SLACK_SIGNING_SECRET ?? '').trim();
}

export interface IdentityModeOption {
  mode: IdentityMode;
  available: boolean;
  reason?: IdentityUnavailableReason;
}

export interface IdentityAppView {
  app: IdentityApp;
  label: string;
  /** The mode that applies now ('user' when the stored one is not available any more). */
  mode: IdentityMode;
  /** The agent's tools include this app. */
  inTools: boolean;
  modes: IdentityModeOption[];
}

function inAgentTools(app: IdentityApp, agentToolGroups: unknown): boolean {
  const groups = normalizeAssistantToolGroups(agentToolGroups);
  return groups === null || (groups as string[]).includes(app);
}

/** Which modes an app offers for this agent (the Team tab). Pure apart from the env read. */
export function identityModeOptions(app: IdentityApp, agentToolGroups: unknown, env: NodeJS.ProcessEnv = process.env): IdentityModeOption[] {
  const inTools = inAgentTools(app, agentToolGroups);
  const ownerBlocked = OWNER_MODE_UNAVAILABLE[app];
  const bot: IdentityModeOption = !BOT_APPS.includes(app)
    ? { mode: 'bot', available: false, reason: 'no_bot' }
    : botConfigured(app, env) ? { mode: 'bot', available: inTools, ...(inTools ? {} : { reason: 'not_in_tools' as const }) } : { mode: 'bot', available: false, reason: 'bot_not_configured' };
  return [
    { mode: 'user', available: true },
    ownerBlocked ? { mode: 'owner', available: false, reason: ownerBlocked } : { mode: 'owner', available: inTools, ...(inTools ? {} : { reason: 'not_in_tools' as const }) },
    bot,
  ];
}

/** The modes that APPLY: stored choices still available for this agent now. Pure apart from the env read. */
export function effectiveModes(stored: unknown, agentToolGroups: unknown, env: NodeJS.ProcessEnv = process.env): Partial<Record<IdentityApp, 'owner' | 'bot'>> {
  const out: Partial<Record<IdentityApp, 'owner' | 'bot'>> = {};
  for (const [app, mode] of Object.entries(normalizeAppIdentities(stored)) as Array<[IdentityApp, IdentityMode]>) {
    if (mode === 'user') continue;
    const opt = identityModeOptions(app, agentToolGroups, env).find((o) => o.mode === mode);
    if (opt?.available) out[app] = mode;
  }
  return out;
}

/** The Team tab's per-app identity view. */
export function identityView(stored: unknown, agentToolGroups: unknown, env: NodeJS.ProcessEnv = process.env): IdentityAppView[] {
  const eff = effectiveModes(stored, agentToolGroups, env);
  const label = new Map(ASSISTANT_TOOL_GROUPS.map((g) => [g.id, g.label]));
  return IDENTITY_APPS.map((app) => ({
    app,
    label: label.get(app) ?? app,
    mode: eff[app] ?? 'user',
    inTools: inAgentTools(app, agentToolGroups),
    modes: identityModeOptions(app, agentToolGroups, env),
  }));
}

// ── Tool-list time ───────────────────────────────────────────────────────────

/**
 * May a member's run under `policy` SEE this tool? Apps on 'user' and every
 * non-app tool: yes. Bot mode: only the bot's tools. Owner mode: only tools
 * that run through the integration executor (so they can run as the owner).
 */
export function teamIdentityAllowsTool(name: string | null | undefined, policy: TeamIdentityPolicy | null | undefined): boolean {
  if (!policy) return true;
  const n = String(name ?? '');
  const app = assistantGroupForTool(n);
  if (!isIdentityApp(app)) return true;
  const mode = policy.modes[app];
  if (!mode) return true;
  if (mode === 'bot') return (BOT_TOOLS[app] ?? []).includes(n);
  return isIntegrationTool(n);
}

/** Filter an assembled tool-schema list (never adds). Returns the same array when nothing changes. */
export function narrowToolSchemasForTeamIdentity<T extends { function?: { name?: string } }>(tools: readonly T[], policy: TeamIdentityPolicy | null | undefined): T[] {
  if (!policy || !Object.keys(policy.modes).length) return tools as T[];
  return tools.filter((t) => teamIdentityAllowsTool(t?.function?.name, policy));
}

// ── Execution time ───────────────────────────────────────────────────────────

export interface TeamIdentityDeps {
  /** The integration executor, as `userId`. */
  executeAs: (userId: string, tool: string, args: any, ctx: { sessionId: string }) => Promise<string>;
  /** Stage an approval card for `userId` on `chatId` (platform/pending-confirmations). */
  stage: (input: { sessionId: string; userId: string; tool: string; args: any; summary: string; origin: 'user' | 'machine'; triggeredBy?: string }) => Promise<{ confirmationId: string; expiresAt: number }>;
  /** SUP-1: the requester's (and the agent's) rules for a bot post. */
  evaluate: (ctx: { userId: string; sessionId: string; userTurnAt?: Date; machineTriggered?: boolean }, tool: string, args: any) => Promise<{ decision: string; triggeredBy?: string }>;
  /** Post through the Slack bot, signed with the agent's name. Returns the message id, or null. */
  botPost: (input: { channel: string; text: string; threadTs?: string; persona: { name: string; emoji: string | null } }) => Promise<string | null>;
  /** The card summary for a rule-governed call. */
  summarize: (tool: string, args: any) => string;
}

export const defaultTeamIdentityDeps: TeamIdentityDeps = {
  async executeAs(userId, tool, args, ctx) {
    const { executeIntegrationTool } = await import('../../../digby/coding/coding-integrations');
    // No userTurnAt: a read on the owner's account is not the owner's turn (sends would refuse anyway).
    return executeIntegrationTool(userId, tool, args, { sessionId: ctx.sessionId });
  },
  async stage(input) {
    const { registerPendingConfirmation } = await import('../../../digby/platform/pending-confirmations');
    const r = await registerPendingConfirmation(input);
    return { confirmationId: r.confirmationId, expiresAt: r.expiresAt };
  },
  async evaluate(ctx, tool, args) {
    return evaluateActionRules(ctx, tool, args, 'allow');
  },
  async botPost(input) {
    const { slackPostTeammate } = await import('../../channel-agents/slack-teammate');
    const sig = `${input.persona.emoji ? `${input.persona.emoji} ` : ''}${input.persona.name}`.replace(/\s+/g, ' ').trim().slice(0, 60);
    return slackPostTeammate({ channelId: input.channel, threadTs: input.threadTs ?? '' }, input.text, { username: `${sig} (Digby)` });
  },
  summarize: summarizeRuleGovernedCall,
};

const j = (o: unknown) => JSON.stringify(o);

/** The card tool a held bot post is staged as (confirmations.controller posts it through the bot). */
export const TEAM_BOT_POST_TOOL = 'team_agent.bot_post';

function appLabel(app: IdentityApp): string {
  return ASSISTANT_TOOL_GROUPS.find((g) => g.id === app)?.label ?? app;
}

/**
 * Route one call of a member's run by the app's identity. null = the normal
 * path (the requester's own connection, or not an app tool). A string = the
 * tool result (the call was answered here). Never throws.
 */
export async function routeTeamIdentityCall(
  policy: TeamIdentityPolicy | null | undefined,
  name: string,
  args: any,
  ctx: { sessionId: string; userTurnAt?: Date; machineTriggered?: boolean },
  deps: TeamIdentityDeps = defaultTeamIdentityDeps,
): Promise<string | null> {
  if (!policy) return null;
  const app = assistantGroupForTool(name);
  if (!isIdentityApp(app)) return null;
  const mode = policy.modes[app];
  if (!mode) return null;
  try {
    if (mode === 'bot') return await routeBot(policy, app, name, args, ctx, deps);
    return await routeOwner(policy, app, name, args, deps);
  } catch (err: any) {
    return j({ ok: false, tool: name, reason: 'error', message: `${appLabel(app)} could not be reached through this team agent just now (${String(err?.name ?? 'error')}). Nothing was done.` });
  }
}

async function routeOwner(policy: TeamIdentityPolicy, app: IdentityApp, name: string, args: any, deps: TeamIdentityDeps): Promise<string> {
  const owner = policy.ownerName || 'the agent’s owner';
  if (!isIntegrationTool(name)) {
    return j({ ok: false, tool: name, reason: 'team_identity', message: `In this team agent ${appLabel(app)} uses ${owner}'s account, and "${name}" cannot run that way. Answer without it.` });
  }
  if (args && typeof args === 'object' && typeof args.confirmationId === 'string' && args.confirmationId.trim()) {
    return j({ ok: false, tool: name, reason: 'owner_approval_only', message: `Only ${owner} can approve an action on their own ${appLabel(app)} account, from their inbox. It runs when they confirm it there — do not call this tool again for it, and never say it was done.` });
  }
  if (!INTEGRATION_WRITE_TOOL_NAMES.has(name)) {
    // A read on the owner's account (the owner's warned opt-in for this app).
    return deps.executeAs(policy.ownerId, name, args, { sessionId: policy.homeChatId ?? `team-agent:${policy.agentId}` });
  }
  // A WRITE on the owner's account: always the owner's approval card, never auto-allowed.
  if (!policy.homeChatId) {
    return j({ ok: false, tool: name, reason: 'owner_approval_unavailable', message: `This would change ${owner}'s ${appLabel(app)} account, which needs ${owner}'s approval, and their approval inbox for this agent is not available right now. Nothing was done.` });
  }
  const { confirmationId: _drop, ...staged } = args && typeof args === 'object' ? args : ({} as any);
  const who = policy.requesterName || 'a teammate';
  const summary = `[${policy.agentName} · asked by ${who}] ${deps.summarize(name, staged)}`.slice(0, 2_000);
  const card = await deps.stage({
    sessionId: policy.homeChatId,
    userId: policy.ownerId,
    tool: name,
    args: staged,
    summary,
    origin: 'machine',
    triggeredBy: `Team agent “${policy.agentName}”: ${who} asked for this on your ${appLabel(app)} account`,
  });
  return j({
    ok: false,
    needsConfirmation: true,
    ownerApproval: true,
    confirmationId: card.confirmationId,
    summary,
    expiresAt: card.expiresAt,
    instructions: `Nothing has happened yet. This changes ${owner}'s own ${appLabel(app)} account, so it waits for ${owner}'s approval in their inbox. ` +
      `${who} cannot approve it. Tell ${who} it is waiting for ${owner}. Do NOT call this tool again for it, and never say it was done.`,
  });
}

async function routeBot(policy: TeamIdentityPolicy, app: IdentityApp, name: string, args: any, ctx: { sessionId: string; userTurnAt?: Date; machineTriggered?: boolean }, deps: TeamIdentityDeps): Promise<string> {
  if (!(BOT_TOOLS[app] ?? []).includes(name)) {
    return j({ ok: false, tool: name, reason: 'team_identity', message: `In this team agent ${appLabel(app)} works through the Digby bot, which can only post messages in the agent's channels. "${name}" is not available here.` });
  }
  const channel = String(args?.channel ?? '').trim();
  const text = String(args?.text ?? '').trim();
  const threadTs = typeof args?.thread_ts === 'string' && args.thread_ts.trim() ? args.thread_ts.trim() : undefined;
  if (!channel || !text) return j({ ok: false, tool: name, reason: 'invalid_args', message: 'slack_post_message needs a channel id and the text.' });
  if (!policy.botSlackChannels.includes(channel)) {
    return j({ ok: false, tool: name, reason: 'channel_not_bound', message: `The Digby bot only posts in the Slack channels this agent was added to (its Channels tab). ${channel} is not one of them, so nothing was posted.` });
  }
  if (args && typeof args === 'object' && typeof args.confirmationId === 'string' && args.confirmationId.trim()) {
    return j({ ok: false, tool: name, reason: 'confirm_in_inbox', message: 'This post waits for approval in your inbox: confirm it there (its Confirm posts it through the bot). Do not call this tool again for it.' });
  }
  const ev = await deps.evaluate({ userId: policy.requesterId, sessionId: ctx.sessionId, userTurnAt: ctx.userTurnAt, machineTriggered: ctx.machineTriggered }, name, { channel, text, ...(threadTs ? { thread_ts: threadTs } : {}) });
  if (ev.decision === 'deny' || ev.decision === 'handoff') {
    return j({ ok: false, tool: name, reason: ev.decision === 'deny' ? 'refused' : 'handoff', message: `Your approval rules do not let this team agent post this to Slack${ev.triggeredBy ? ` (${ev.triggeredBy})` : ''}. Nothing was posted — share the text for the person to post themselves.` });
  }
  if (ev.decision === 'ask') {
    const staged = { agentId: policy.agentId, channel, text, ...(threadTs ? { thread_ts: threadTs } : {}) };
    const summary = `[${policy.agentName} · Digby bot] ${deps.summarize('slack_post_message', staged)}`.slice(0, 2_000);
    const card = await deps.stage({ sessionId: ctx.sessionId, userId: policy.requesterId, tool: TEAM_BOT_POST_TOOL, args: staged, summary, origin: ctx.userTurnAt && !ctx.machineTriggered ? 'user' : 'machine', ...(ev.triggeredBy ? { triggeredBy: ev.triggeredBy } : {}) });
    return j({ ok: false, needsConfirmation: true, confirmationId: card.confirmationId, summary, expiresAt: card.expiresAt, instructions: 'Nothing has been posted yet. Your approval rules ask first: the post waits as a card in your inbox, and its Confirm posts it through the Digby bot. Do not call this tool again for it.' });
  }
  const id = await deps.botPost({ channel, text, threadTs, persona: { name: policy.agentName, emoji: policy.agentEmoji } });
  if (id === null) return j({ ok: false, tool: name, reason: 'not_posted', message: 'NOT POSTED: the Digby bot could not post there (it may not be in that channel — invite it with /invite @Digby).' });
  return j({ ok: true, tool: name, via: 'bot', channel, ...(id && id !== 'ok' ? { ids: { ts: id } } : {}) });
}

/**
 * Confirm a held bot post (the requester clicked Confirm in their inbox).
 * Re-checks that the requester still has access to the agent, the bot is
 * still the agent's Slack identity and the channel is still bound — then posts
 * exactly the staged text. Throws on refusal (the card records the error).
 */
export async function postTeamBotMessage(userId: string, args: any): Promise<string> {
  const agentId = String(args?.agentId ?? '');
  const channel = String(args?.channel ?? '');
  const text = String(args?.text ?? '');
  if (!agentId || !channel || !text) throw new Error('This card is incomplete; nothing was posted.');
  const { loadTeamIdentityPolicy } = await import('./team-runtime');
  const policy = await loadTeamIdentityPolicy(agentId, userId);
  if (!policy || policy.modes.connector_slack !== 'bot' || !policy.botSlackChannels.includes(channel)) {
    throw new Error('This team agent can no longer post there through the Digby bot; nothing was posted.');
  }
  const id = await defaultTeamIdentityDeps.botPost({ channel, text, threadTs: typeof args?.thread_ts === 'string' ? args.thread_ts : undefined, persona: { name: policy.agentName, emoji: policy.agentEmoji } });
  if (id === null) throw new Error('The Digby bot could not post there (it may not be in that channel).');
  return j({ ok: true, tool: 'slack_post_message', via: 'bot', channel });
}

/** The identity lines a member's run is told (assistant-prompt team block). Pure. */
export function describeTeamIdentity(policy: TeamIdentityPolicy | null | undefined): string {
  if (!policy) return '';
  const owner = policy.ownerName || 'the owner';
  const parts: string[] = [];
  for (const [app, mode] of Object.entries(policy.modes) as Array<[IdentityApp, 'owner' | 'bot']>) {
    if (mode === 'owner') parts.push(`${appLabel(app)} uses ${owner}'s account (reads run directly; every change waits for ${owner}'s approval)`);
    else parts.push(`${appLabel(app)} posts as the Digby bot, only in the agent's channels`);
  }
  return parts.length
    ? `${parts.join('; ')}. Every other connected app uses the requester's own account (if they have not connected it, say so and point them to Account → Integrations).`
    : 'Every connected app uses the requester\'s own account (if they have not connected it, say so and point them to Account → Integrations).';
}

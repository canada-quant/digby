/**
 * SUP-6 — per-app identity, unit level: the modes offered per app, the tool
 * list a member's run sees, and how each call is routed at execution (deps
 * injected, so nothing here talks to a provider or a database).
 *
 * Pins, one mode at a time:
 *  - user  (the default): the tool list is untouched and every call takes the
 *          normal path (null) — the requester's own connection;
 *  - owner a read runs AS THE OWNER; a write is staged as an approval card
 *          for the OWNER on the agent's home conversation and NEVER executes
 *          here; a confirmationId re-call by the member is refused; never
 *          offered for banking, the paired Mac, the owner's MCP servers or
 *          the instance Discord bot; memory / files / coding / computer use
 *          are not apps at all;
 *  - bot   only where a bot exists (Slack, configured): only the bot's tool
 *          is listed; a post goes through the requester's rules and the bot,
 *          only into the agent's own channels; "ask" stages a card for the
 *          REQUESTER; a refusal posts nothing.
 */

jest.mock('../../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../../config/database', () => ({ __esModule: true, default: {} }));

import {
  effectiveModes, identityModeOptions, narrowToolSchemasForTeamIdentity, routeTeamIdentityCall, teamIdentityAllowsTool,
  TEAM_BOT_POST_TOOL, type TeamIdentityDeps, type TeamIdentityPolicy,
} from './team-identity';

const policy = (modes: TeamIdentityPolicy['modes'], over: Partial<TeamIdentityPolicy> = {}): TeamIdentityPolicy => ({
  agentId: 'ag', agentName: 'Ops buddy', agentEmoji: '🛠️', ownerId: 'olivia', ownerName: 'Olivia', requesterId: 'carl', requesterName: 'Carl',
  homeChatId: 'home', modes, botSlackChannels: ['C0TEAM'], ...over,
});

function deps(over: Partial<TeamIdentityDeps> = {}): TeamIdentityDeps & { calls: Record<string, any[]> } {
  const calls: Record<string, any[]> = { executeAs: [], stage: [], evaluate: [], botPost: [] };
  return {
    calls,
    executeAs: async (...a) => { calls.executeAs.push(a); return JSON.stringify({ ok: true, from: a[0] }); },
    stage: async (input) => { calls.stage.push(input); return { confirmationId: 'cf_1', expiresAt: 1 }; },
    evaluate: async (...a) => { calls.evaluate.push(a); return { decision: 'allow' }; },
    botPost: async (input) => { calls.botPost.push(input); return '1700.01'; },
    summarize: (tool, args) => `${tool} ${JSON.stringify(args)}`,
    ...over,
  };
}

const schemas = (names: string[]) => names.map((name) => ({ type: 'function', function: { name } }));
const ctx = { sessionId: 'carl-thread', userTurnAt: new Date() };
const ENV = { ...process.env };
afterEach(() => { process.env = { ...ENV }; });

describe('the modes each app offers', () => {
  it('user always; owner for the integration apps only; bot only for a configured Slack bot', () => {
    delete process.env.SLACK_BOT_TOKEN;
    expect(identityModeOptions('connector_google', null)).toEqual([
      { mode: 'user', available: true }, { mode: 'owner', available: true }, { mode: 'bot', available: false, reason: 'no_bot' },
    ]);
    expect(identityModeOptions('connector_slack', null).find((o) => o.mode === 'bot')).toEqual({ mode: 'bot', available: false, reason: 'bot_not_configured' });
    process.env.SLACK_BOT_TOKEN = 'xoxb';
    process.env.SLACK_SIGNING_SECRET = 's';
    expect(identityModeOptions('connector_slack', null).find((o) => o.mode === 'bot')).toEqual({ mode: 'bot', available: true });
    expect(identityModeOptions('connector_plaid', null).find((o) => o.mode === 'owner')).toEqual({ mode: 'owner', available: false, reason: 'personal_app' });
    expect(identityModeOptions('connector_imessage', null).find((o) => o.mode === 'owner')).toMatchObject({ available: false, reason: 'personal_app' });
    expect(identityModeOptions('connector_mcp', null).find((o) => o.mode === 'owner')).toMatchObject({ available: false, reason: 'own_servers' });
    expect(identityModeOptions('connector_discord', null).find((o) => o.mode === 'owner')).toMatchObject({ available: false, reason: 'instance_bot' });
    // An app outside the agent's tools offers nothing but the default.
    expect(identityModeOptions('connector_github', ['web']).find((o) => o.mode === 'owner')).toMatchObject({ available: false, reason: 'not_in_tools' });
  });

  it('only the stored choices that still apply take effect', () => {
    delete process.env.SLACK_BOT_TOKEN;
    expect(effectiveModes({ connector_google: 'owner', connector_slack: 'bot', connector_plaid: 'owner', memory: 'owner', connector_github: 'owner' }, ['connector_google', 'connector_slack', 'web'])).toEqual({ connector_google: 'owner' });
  });
});

describe('tool-list time', () => {
  const ALL = ['search_engine', 'remember_fact', 'read_document', 'browser_task', 'gmail_search', 'gmail_send_email', 'calendar_create_event', 'slack_search', 'slack_list_channels', 'slack_post_message', 'github_list_issues', 'mcp_acme_lookup'];

  it('user mode (no policy, or nothing chosen) changes nothing', () => {
    const tools = schemas(ALL);
    expect(narrowToolSchemasForTeamIdentity(tools, null)).toBe(tools);
    expect(narrowToolSchemasForTeamIdentity(tools, policy({}))).toBe(tools);
  });

  it('owner mode keeps the app\'s tools that can run as the owner; memory, files and computer use are untouched (the requester\'s own)', () => {
    const names = narrowToolSchemasForTeamIdentity(schemas(ALL), policy({ connector_google: 'owner' })).map((t) => t.function.name);
    expect(names).toEqual(ALL);
    expect(teamIdentityAllowsTool('remember_fact', policy({ connector_google: 'owner' }))).toBe(true);
  });

  it('bot mode keeps only the bot\'s tool for that app', () => {
    const names = narrowToolSchemasForTeamIdentity(schemas(ALL), policy({ connector_slack: 'bot' })).map((t) => t.function.name);
    expect(names).toEqual(ALL.filter((n) => n !== 'slack_search' && n !== 'slack_list_channels'));
  });
});

describe('execution — user mode', () => {
  it('every call takes the normal path (the requester\'s own connection; "not connected" is the executor\'s own answer)', async () => {
    const d = deps();
    for (const tool of ['gmail_search', 'gmail_send_email', 'slack_post_message', 'remember_fact']) {
      expect(await routeTeamIdentityCall(policy({}), tool, {}, ctx, d)).toBeNull();
    }
    expect(await routeTeamIdentityCall(policy({ connector_google: 'owner' }), 'slack_search', {}, ctx, d)).toBeNull();
    expect(await routeTeamIdentityCall(null, 'gmail_search', {}, ctx, d)).toBeNull();
    expect(Object.values(d.calls).flat()).toEqual([]);
  });
});

describe('execution — owner mode', () => {
  it('a read runs as the OWNER', async () => {
    const d = deps();
    const out = JSON.parse((await routeTeamIdentityCall(policy({ connector_google: 'owner' }), 'gmail_search', { query: 'invoice' }, ctx, d))!);
    expect(out).toEqual({ ok: true, from: 'olivia' });
    expect(d.calls.executeAs).toEqual([['olivia', 'gmail_search', { query: 'invoice' }, { sessionId: 'home' }]]);
  });

  it('a write is staged for the OWNER\'s approval on their home conversation and never executes — even when every rule would allow it', async () => {
    const d = deps();
    const out = JSON.parse((await routeTeamIdentityCall(policy({ connector_google: 'owner' }), 'gmail_send_email', { to: 'x@y.test', subject: 'Hi', body: 'Hello' }, ctx, d))!);
    expect(out).toMatchObject({ ok: false, needsConfirmation: true, ownerApproval: true, confirmationId: 'cf_1' });
    expect(out.instructions).toContain('Carl cannot approve it');
    expect(d.calls.executeAs).toEqual([]);
    expect(d.calls.stage).toEqual([expect.objectContaining({
      userId: 'olivia', sessionId: 'home', tool: 'gmail_send_email', args: { to: 'x@y.test', subject: 'Hi', body: 'Hello' }, origin: 'machine',
      triggeredBy: 'Team agent “Ops buddy”: Carl asked for this on your Google Workspace account',
    })]);
    expect(d.calls.stage[0].summary).toContain('[Ops buddy · asked by Carl]');
  });

  it('the member cannot confirm it by re-calling with the confirmation id', async () => {
    const d = deps();
    const out = JSON.parse((await routeTeamIdentityCall(policy({ connector_google: 'owner' }), 'gmail_send_email', { confirmationId: 'cf_1', to: 'x@y.test' }, ctx, d))!);
    expect(out).toMatchObject({ ok: false, reason: 'owner_approval_only' });
    expect(d.calls.executeAs).toEqual([]);
    expect(d.calls.stage).toEqual([]);
  });

  it('no home conversation = no card = nothing done', async () => {
    const d = deps();
    const out = JSON.parse((await routeTeamIdentityCall(policy({ connector_google: 'owner' }, { homeChatId: null }), 'calendar_create_event', { summary: 'x' }, ctx, d))!);
    expect(out).toMatchObject({ ok: false, reason: 'owner_approval_unavailable' });
    expect(d.calls.executeAs).toEqual([]);
  });

  it('a provider failure answers in words and does nothing', async () => {
    const d = deps({ executeAs: async () => { throw new Error('boom'); } });
    expect(JSON.parse((await routeTeamIdentityCall(policy({ connector_google: 'owner' }), 'gmail_search', {}, ctx, d))!)).toMatchObject({ ok: false, reason: 'error' });
  });
});

describe('execution — bot mode', () => {
  it('posts through the bot, signed with the agent, only into the agent\'s channels, after the requester\'s rules', async () => {
    const d = deps();
    const out = JSON.parse((await routeTeamIdentityCall(policy({ connector_slack: 'bot' }), 'slack_post_message', { channel: 'C0TEAM', text: 'Shipped!' }, ctx, d))!);
    expect(out).toMatchObject({ ok: true, via: 'bot', channel: 'C0TEAM' });
    expect(d.calls.evaluate[0][0]).toMatchObject({ userId: 'carl', sessionId: 'carl-thread' });
    expect(d.calls.botPost).toEqual([{ channel: 'C0TEAM', text: 'Shipped!', threadTs: undefined, persona: { name: 'Ops buddy', emoji: '🛠️' } }]);
    expect(d.calls.executeAs).toEqual([]);
  });

  it('refuses a channel the agent is not in, and every other Slack tool', async () => {
    const d = deps();
    expect(JSON.parse((await routeTeamIdentityCall(policy({ connector_slack: 'bot' }), 'slack_post_message', { channel: 'C0ELSE', text: 'x' }, ctx, d))!)).toMatchObject({ ok: false, reason: 'channel_not_bound' });
    expect(JSON.parse((await routeTeamIdentityCall(policy({ connector_slack: 'bot' }), 'slack_get_channel_history', { channel: 'C0TEAM' }, ctx, d))!)).toMatchObject({ ok: false, reason: 'team_identity' });
    expect(d.calls.botPost).toEqual([]);
  });

  it('"ask" stages a card for the REQUESTER (Confirm posts through the bot); a refusal posts nothing', async () => {
    const ask = deps({ evaluate: async () => ({ decision: 'ask', triggeredBy: 'Posting to channels: ask me first' }) });
    const out = JSON.parse((await routeTeamIdentityCall(policy({ connector_slack: 'bot' }), 'slack_post_message', { channel: 'C0TEAM', text: 'Shipped!' }, ctx, ask))!);
    expect(out).toMatchObject({ needsConfirmation: true, confirmationId: 'cf_1' });
    expect(ask.calls.stage).toEqual([expect.objectContaining({ userId: 'carl', sessionId: 'carl-thread', tool: TEAM_BOT_POST_TOOL, args: { agentId: 'ag', channel: 'C0TEAM', text: 'Shipped!' }, origin: 'user' })]);
    expect(ask.calls.botPost).toEqual([]);
    const deny = deps({ evaluate: async () => ({ decision: 'deny' }) });
    expect(JSON.parse((await routeTeamIdentityCall(policy({ connector_slack: 'bot' }), 'slack_post_message', { channel: 'C0TEAM', text: 'x' }, ctx, deny))!)).toMatchObject({ ok: false, reason: 'refused' });
    expect(deny.calls.botPost).toEqual([]);
  });
});

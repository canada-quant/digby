/**
 * SUP-3 — the binding shape (pure): validation per provider, the defensive
 * read of stored JSON, and the CHANNEL-SAFE tool set (web search only by
 * default, widened only by a binding's switches, never wider than the agent,
 * and the always-on base narrowed too).
 */

import {
  CHANNEL_LIMITS,
  channelRunToolGroups,
  describeChannelAccess,
  normalizeChannelBindings,
  normalizeRequester,
  validateChannelBinding,
  type ChannelBinding,
} from './channel-binding';
import { assistantAllowsTool, normalizeAssistantToolGroups, narrowToolSchemasForAssistant } from '../assistants/assistant-tools';
import { agentThreadKey, parseAgentThreadKey } from './channel-thread';

const SLACK = { provider: 'slack', workspaceId: 'T024BE7LF', channelId: 'C024BE91L' };
const TENANT = '72f988bf-86f1-41af-91ab-2d7cd011db47';
const TEAMS_CHANNEL = '19:a1b2c3d4e5f6@thread.tacv2';

describe('validateChannelBinding — shape', () => {
  it('accepts a Slack binding, defaulting to mentions with no access', () => {
    const v = validateChannelBinding({ ...SLACK, channelName: '#eng-help' });
    expect(v).toEqual({
      ok: true,
      value: {
        provider: 'slack', workspaceId: 'T024BE7LF', channelId: 'C024BE91L', channelName: 'eng-help', mode: 'mentions', offerWork: false,
        allowedRequesters: [], access: { connectors: false, ownerMemory: false, coding: false },
      },
    });
  });

  it('accepts a Teams binding (tenant GUID, 19:…@thread.tacv2)', () => {
    const v = validateChannelBinding({ provider: 'teams', workspaceId: TENANT.toUpperCase(), channelId: TEAMS_CHANNEL, mode: 'watch', offerWork: true });
    expect(v.ok && v.value).toMatchObject({ provider: 'teams', workspaceId: TENANT, channelId: TEAMS_CHANNEL, mode: 'watch', offerWork: true });
  });

  it.each([
    [{ provider: 'discord', workspaceId: 'x', channelId: 'y' }, /Slack or Microsoft Teams/],
    [{ ...SLACK, workspaceId: 'acme' }, /Slack workspace id/],
    [{ ...SLACK, workspaceId: 't024be7lf' }, /Slack workspace id/],
    [{ ...SLACK, channelId: 'D024BE91L' }, /channels, not direct messages/],
    [{ ...SLACK, channelId: 'general' }, /Slack channel id/],
    [{ provider: 'teams', workspaceId: 'contoso', channelId: TEAMS_CHANNEL }, /tenant id/],
    [{ provider: 'teams', workspaceId: TENANT, channelId: 'general' }, /Teams channel id/],
    [{ ...SLACK, mode: 'always' }, /when it joins in/],
    [{ ...SLACK, offerWork: true }, /Watch the channel/],
    [{ ...SLACK, offerWork: 'yes' }, /true or false/],
    [{ ...SLACK, channelName: 'a\nb' }, /single line/],
    [{ ...SLACK, channelName: 'x'.repeat(CHANNEL_LIMITS.channelNameMax + 1) }, /at most/],
    [{ ...SLACK, allowedRequesters: ['bob'] }, /Slack member id/],
    [{ provider: 'teams', workspaceId: TENANT, channelId: TEAMS_CHANNEL, allowedRequesters: ['U024BE7LH'] }, /Entra object id/],
    [{ ...SLACK, allowedRequesters: Array.from({ length: CHANNEL_LIMITS.requestersMax + 1 }, (_, i) => `U${String(i).padStart(6, '0')}`) }, /Up to/],
    [{ ...SLACK, access: { connectors: 'yes' } }, /access.connectors must be true or false/],
    [{ ...SLACK, access: { everything: true } }, /Unknown access switch/],
  ])('refuses %j', (input, message) => {
    const v = validateChannelBinding(input as any);
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.error).toMatch(message);
  });

  it('normalises allowed requesters (Slack <@U…> / @U…, de-duplicated; Teams lower-case GUIDs)', () => {
    const v = validateChannelBinding({ ...SLACK, allowedRequesters: ['<@U024BE7LH|ana>', '@u024be7lh', 'W012A3CDE'] });
    expect(v.ok && v.value.allowedRequesters).toEqual(['U024BE7LH', 'W012A3CDE']);
    expect(normalizeRequester('teams', TENANT.toUpperCase())).toBe(TENANT);
  });

  it('an edit keeps provider / workspace / channel and only changes what it names; leaving watch drops offers', () => {
    const base: ChannelBinding = {
      id: 'b1', provider: 'slack', workspaceId: 'T024BE7LF', channelId: 'C024BE91L', channelName: null, mode: 'watch', offerWork: true,
      allowedRequesters: ['U024BE7LH'], access: { connectors: false, ownerMemory: false, coding: false }, ownerExternalId: null, createdAt: '', updatedAt: '',
    };
    const a = validateChannelBinding({ access: { connectors: true } }, base);
    expect(a.ok && a.value).toMatchObject({ mode: 'watch', offerWork: true, access: { connectors: true, ownerMemory: false, coding: false }, allowedRequesters: ['U024BE7LH'] });
    const b = validateChannelBinding({ mode: 'mentions' }, base);
    expect(b.ok && b.value).toMatchObject({ mode: 'mentions', offerWork: false });
  });
});

describe('normalizeChannelBindings — the stored JSON read defensively', () => {
  it('drops malformed rows and duplicate channels; never invents access or offers', () => {
    const out = normalizeChannelBindings([
      { id: 'a', provider: 'slack', workspaceId: 'T1', channelId: 'C1', mode: 'mentions', offerWork: true, access: { connectors: 'yes', coding: true } },
      { id: 'b', provider: 'slack', workspaceId: 'T1', channelId: 'C1', mode: 'watch' },
      { id: 'c', provider: 'irc', workspaceId: 'x', channelId: 'y' },
      { provider: 'slack', workspaceId: 'T1', channelId: 'C2' },
      'nonsense',
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ id: 'a', mode: 'mentions', offerWork: false, access: { connectors: false, ownerMemory: false, coding: true } });
    expect(normalizeChannelBindings({ not: 'an array' })).toEqual([]);
    expect(normalizeChannelBindings(null)).toEqual([]);
  });
});

describe('the channel-safe tool set', () => {
  it('is web search only by default, plus the base-narrowing marker', () => {
    expect(channelRunToolGroups(null, null)).toEqual(['web', 'channel_safe']);
  });

  it('is widened only by the binding switches, and never past the agent’s own groups', () => {
    const wide = channelRunToolGroups(null, { connectors: true, ownerMemory: true, coding: true });
    expect(wide).toEqual(expect.arrayContaining(['web', 'connector_google', 'connector_microsoft', 'browser', 'memory', 'code', 'platform', 'channel_safe', 'channel_safe+files', 'channel_safe+memory', 'channel_safe+coding']));
    expect(wide).not.toContain('images');
    // An agent narrowed to web + Google: connectors adds Google back, not Microsoft.
    expect(channelRunToolGroups(['web', 'connector_google'], { connectors: true, ownerMemory: false, coding: false }).filter((g) => !g.startsWith('channel_safe'))).toEqual(['web', 'connector_google']);
    // An agent without web search: a channel run keeps only the base.
    expect(channelRunToolGroups(['memory'], null)).toEqual(['channel_safe']);
  });

  it('narrows the always-on base: no owner files, no session-memory search, no scheduling — but planning, research helpers and the hand-off stay', () => {
    const groups = channelRunToolGroups(null, null);
    for (const tool of ['search_engine', 'scrape_as_markdown', 'web_pipe', 'update_plan', 'delegate', 'hand_off_to_agent', 'load_tools']) expect(assistantAllowsTool(tool, groups)).toBe(true);
    for (const tool of ['list_files', 'read_document', 'create_document', 'search_memory', 'schedule_self', 'run_python', 'generate_image', 'gmail_send_email', 'outlook_list_messages', 'remember_fact', 'list_chats', 'start_coding_session', 'browser_task', 'mcp_acme_query']) {
      expect({ tool, allowed: assistantAllowsTool(tool, groups) }).toEqual({ tool, allowed: false });
    }
    const widened = channelRunToolGroups(null, { connectors: true, ownerMemory: true, coding: false });
    expect(assistantAllowsTool('read_document', widened)).toBe(true);
    expect(assistantAllowsTool('gmail_send_email', widened)).toBe(true);
    expect(assistantAllowsTool('search_memory', widened)).toBe(true);
    expect(assistantAllowsTool('run_python', widened)).toBe(false);
    const schemas = ['search_engine', 'list_files', 'hand_off_to_agent'].map((name) => ({ function: { name } }));
    expect(narrowToolSchemasForAssistant(schemas, groups).map((t) => t.function.name)).toEqual(['search_engine', 'hand_off_to_agent']);
  });

  it('the markers are run-only: an assistant can never store them', () => {
    expect(normalizeAssistantToolGroups(['web', 'channel_safe', 'channel_safe+files'])).toEqual(['web']);
    // Without the marker the base stays open, exactly as before SUP-3.
    expect(assistantAllowsTool('list_files', ['web'])).toBe(true);
  });

  it('says in words what a channel run may use', () => {
    expect(describeChannelAccess(null)).toBe('web search, its responsibilities, the memory facts the owner marked shareable in channels');
    expect(describeChannelAccess({ connectors: true, ownerMemory: false, coding: false })).toMatch(/connected accounts/);
  });
});

describe('agent thread keys', () => {
  it('round-trip, Teams channel ids with colons included', () => {
    const ref = { agentId: 'a11ce000-0000-4000-8000-000000000001', workspaceId: TENANT, channelId: TEAMS_CHANNEL, threadKey: '1700000000123' };
    expect(parseAgentThreadKey(agentThreadKey(ref))).toEqual(ref);
    const slack = { agentId: 'a11ce000-0000-4000-8000-000000000001', workspaceId: 'T1', channelId: 'C1', threadKey: '1700000000.000200' };
    expect(parseAgentThreadKey(agentThreadKey(slack))).toEqual(slack);
    expect(parseAgentThreadKey('T1:C1:1700000000.000200')).toBeNull();
    expect(parseAgentThreadKey('agent:x')).toBeNull();
  });
});

/**
 * SUP-2 — the Agents screens' pure helpers: the form's validation mirror, the
 * request body (model only from an admin), schedule arithmetic and the
 * display helpers.
 */

import { describe, expect, it } from 'vitest';
import {
  AGENT_COLOR_CLASSES,
  NAMED_AGENT_COLORS,
  activityDayLabel,
  activityNeedsYou,
  describeInterval,
  draftToInput,
  emptyNamedAgentDraft,
  relativeFrom,
  scheduleMinutes,
  validateNamedAgentDraft,
  bindingPlace,
  bindingWidened,
  channelDraftToInput,
  emptyChannelDraft,
  parseRequesterList,
  teamsChannelFromLink,
  validateChannelDraft,
} from './named-agents';

describe('validateNamedAgentDraft', () => {
  const ok = () => ({ ...emptyNamedAgentDraft(), name: 'Inbox triage' });

  it('needs a one-line name and a short one-line description', () => {
    expect(validateNamedAgentDraft({ ...ok(), name: ' ' }).name).toMatch(/name/);
    expect(validateNamedAgentDraft({ ...ok(), name: 'x'.repeat(81) }).name).toMatch(/80/);
    expect(validateNamedAgentDraft({ ...ok(), description: 'x'.repeat(201) }).description).toMatch(/200/);
    expect(validateNamedAgentDraft({ ...ok(), description: 'one\ntwo' }).description).toMatch(/one line/);
    expect(validateNamedAgentDraft(ok())).toEqual({});
  });

  it('checks rules: no empty rule, no duplicate', () => {
    expect(validateNamedAgentDraft({ ...ok(), rules: [{ scope: 'custom', match: ' ', decision: 'ask' }] }).rules).toMatch(/empty rule/);
    expect(validateNamedAgentDraft({ ...ok(), rules: [{ scope: 'category', match: 'email_send', decision: 'ask' }, { scope: 'category', match: 'email_send', decision: 'handoff' }] }).rules).toMatch(/twice/);
  });

  it('checks the first schedule only when it is on (and only on create)', () => {
    const sched = { enabled: true, kind: 'recurring' as const, every: 10, unit: 'minutes' as const, prompt: 'Triage' };
    expect(validateNamedAgentDraft({ ...ok(), schedule: sched }).schedule).toMatch(/15 minutes/);
    expect(validateNamedAgentDraft({ ...ok(), schedule: { ...sched, every: 31, unit: 'days' } }).schedule).toMatch(/30 days/);
    expect(validateNamedAgentDraft({ ...ok(), schedule: { ...sched, every: 1, unit: 'hours', prompt: '' } }).schedule).toMatch(/each time/);
    expect(validateNamedAgentDraft({ ...ok(), schedule: { ...sched, every: 1, unit: 'hours' } })).toEqual({});
    expect(validateNamedAgentDraft({ ...ok(), schedule: sched }, { creating: false })).toEqual({});
  });
});

describe('draftToInput', () => {
  it('trims, keeps rule ids, and sends the model only for an admin', () => {
    const d = { ...emptyNamedAgentDraft(), name: ' A ', description: ' d ', emoji: ' ', model: 'kimi-k3', rules: [{ id: 'r1', scope: 'custom' as const, match: ' ask before posting ', decision: 'ask' as const, note: ' ' }] };
    const asUser = draftToInput(d, { isAdmin: false });
    expect(asUser).toMatchObject({ name: 'A', description: 'd', emoji: null, approvalRules: [{ id: 'r1', scope: 'custom', match: 'ask before posting', decision: 'ask', note: null }] });
    expect('model' in asUser).toBe(false);
    expect(draftToInput(d, { isAdmin: true }).model).toBe('kimi-k3');
    expect(draftToInput({ ...d, model: '' }, { isAdmin: true }).model).toBeNull();
  });
});

describe('display helpers', () => {
  it('schedule arithmetic and wording', () => {
    expect(scheduleMinutes({ every: 2, unit: 'hours' })).toBe(120);
    expect(scheduleMinutes({ every: 1, unit: 'days' })).toBe(1440);
    expect(describeInterval('recurring', 86400)).toBe('Every day');
    expect(describeInterval('recurring', 7200)).toBe('Every 2 hours');
    expect(describeInterval('recurring', 1800)).toBe('Every 30 minutes');
    expect(describeInterval('recurring', 3 * 86400)).toBe('Every 3 days');
    expect(describeInterval('once', 1800)).toBe('Once');
  });

  it('relative times read naturally both ways', () => {
    const now = Date.UTC(2026, 10, 21, 12, 0);
    expect(relativeFrom(new Date(now + 3 * 3600_000).toISOString(), now)).toBe('in 3 h');
    expect(relativeFrom(new Date(now - 5 * 60_000).toISOString(), now)).toBe('5 min ago');
    expect(relativeFrom(new Date(now - 10_000).toISOString(), now)).toBe('just now');
    expect(relativeFrom(null, now)).toBe('');
  });

  it('day labels and what needs you', () => {
    const now = new Date(2026, 10, 21, 12, 0);
    expect(activityDayLabel(new Date(2026, 10, 21, 8, 0).toISOString(), now)).toBe('Today');
    expect(activityDayLabel(new Date(2026, 10, 20, 8, 0).toISOString(), now)).toBe('Yesterday');
    expect(activityNeedsYou({ status: 'waiting' })).toBe(true);
    expect(activityNeedsYou({ status: 'error' })).toBe(true);
    expect(activityNeedsYou({ status: 'ok' })).toBe(false);
  });

  it('every colour maps onto the adaptive speaker tokens (no raw palette utilities)', () => {
    for (const c of NAMED_AGENT_COLORS) {
      expect(Object.values(AGENT_COLOR_CLASSES[c]).every((cls) => /speaker-[1-8]/.test(cls))).toBe(true);
    }
  });
});

describe('SUP-3 channel helpers', () => {
  const slack = () => ({ ...emptyChannelDraft('slack'), workspaceId: 'T024BE7LF', channelId: 'C024BE91L' });

  it('checks ids per provider before a round trip', () => {
    expect(validateChannelDraft(slack())).toEqual({});
    expect(validateChannelDraft({ ...slack(), workspaceId: 'acme' }).workspaceId).toMatch(/starts with T/);
    expect(validateChannelDraft({ ...slack(), channelId: 'D024BE91L' }).channelId).toMatch(/not direct messages/);
    expect(validateChannelDraft({ ...slack(), channelId: 'general' }).channelId).toMatch(/starts with C/);
    expect(validateChannelDraft({ ...slack(), requesters: 'bob' }).requesters).toMatch(/not a Slack member id/);
    expect(validateChannelDraft({ ...slack(), offerWork: true }).offerWork).toMatch(/Watching the channel/);
    const teams = { ...emptyChannelDraft('teams'), workspaceId: '72f988bf-86f1-41af-91ab-2d7cd011db47', channelId: '19:abc@thread.tacv2' };
    expect(validateChannelDraft(teams)).toEqual({});
    expect(validateChannelDraft({ ...teams, workspaceId: 'contoso' }).workspaceId).toMatch(/GUID/);
  });

  it('reads a Teams channel link and a free-text requester list', () => {
    expect(teamsChannelFromLink('https://teams.microsoft.com/l/channel/19%3Aabc%40thread.tacv2/General?groupId=x&tenantId=y')).toBe('19:abc@thread.tacv2');
    expect(teamsChannelFromLink(' 19:abc@thread.tacv2 ')).toBe('19:abc@thread.tacv2');
    expect(parseRequesterList('<@U024BE7LH|ana>, @U024BE7LJ\nW0123ABCD')).toEqual(['U024BE7LH', 'U024BE7LJ', 'W0123ABCD']);
  });

  it('builds the request body (offers only while watching; access as chosen)', () => {
    expect(channelDraftToInput({ ...slack(), channelName: '#eng', mode: 'mentions', offerWork: true, requesters: 'u024be7lh' })).toEqual({
      provider: 'slack', workspaceId: 'T024BE7LF', channelId: 'C024BE91L', channelName: 'eng', mode: 'mentions', offerWork: false,
      allowedRequesters: ['U024BE7LH'], access: { connectors: false, ownerMemory: false, coding: false },
    });
    expect(bindingPlace({ provider: 'teams', channelId: '19:abc@thread.tacv2', channelName: null })).toBe('Microsoft Teams #19:abc@thread.tacv2');
    expect(bindingWidened({ access: { connectors: false, ownerMemory: true, coding: false } })).toBe(true);
    expect(bindingWidened({ access: { connectors: false, ownerMemory: false, coding: false } })).toBe(false);
  });
});

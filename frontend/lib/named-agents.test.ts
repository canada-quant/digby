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

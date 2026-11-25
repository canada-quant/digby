/**
 * F1 chat capabilities — the pure section rules (lib/chat-capabilities.ts).
 */
import { describe, it, expect } from 'vitest';
import { backgroundAction, channelIdFromInput, chatSettingsHref, reachRows, startersFromText, TEMPLATES_HREF, visibleCapabilitySections } from './chat-capabilities';
import type { ChatCapabilities } from './api/chat-capabilities';

const off = (reason: string, details: Record<string, unknown> = {}) => ({ available: false, enabled: false, unavailableReason: reason, details });

function base(): ChatCapabilities {
  return {
    chatId: 'c',
    eligible: true,
    template: { available: true, startedFrom: null, saved: null, limit: 50 },
    reach: {
      slack: off('not_set_up'), teams: off('not_set_up'), meetings: off('not_set_up'),
      email: off('not_set_up'), whatsapp: off('not_set_up'), imessage: off('not_set_up'),
    } as any,
    inboxWatch: { available: false, enabled: false, sources: { mail: { on: false, providers: [] }, calendar: { on: false, providers: [] }, documents: { on: false, providers: [] } }, connected: false, openItems: 0 },
    team: { available: false, published: false, targets: [], everyone: false },
    background: { status: 'active', schedules: [] },
  };
}

describe('visibleCapabilitySections', () => {
  it('nothing for a missing or ineligible chat', () => {
    expect(visibleCapabilitySections(null)).toEqual([]);
    expect(visibleCapabilitySections({ ...base(), eligible: false })).toEqual([]);
  });

  it('always Template (when available) and Background; the rest only when offered or already on', () => {
    expect(visibleCapabilitySections(base())).toEqual(['template', 'background']);
    const c = base();
    c.reach.teams = { available: true, enabled: false, details: { channels: [] } };
    c.inboxWatch = { ...c.inboxWatch, enabled: true };
    c.team = { ...c.team, published: true };
    expect(visibleCapabilitySections(c)).toEqual(['template', 'reach', 'inbox', 'team', 'background']);
  });

  it('an identity keeps the reach section visible (its name can still change)', () => {
    expect(visibleCapabilitySections({ ...base(), identity: { name: 'x' } })).toContain('reach');
  });
});

describe('reachRows', () => {
  it('per-chat rows in order, admin hints only with a "how", account channels when offered', () => {
    const c = base();
    c.reach.meetings = { available: true, enabled: false, details: {} };
    c.reach.slack = { available: false, enabled: true, unavailableReason: 'switched_off', details: {} };
    c.reach.teams = off('not_set_up', { howToSetUp: 'Register a bot' }) as any;
    c.reach.whatsapp = { available: true, enabled: false, details: {} };
    expect(reachRows(c)).toEqual({ perChat: ['slack', 'meetings'], adminHints: ['teams'], account: ['whatsapp'] });
  });
});

describe('backgroundAction', () => {
  it('resume when paused or stopped; pause with an identity or an enabled schedule; else nothing', () => {
    expect(backgroundAction({ ...base(), background: { status: 'paused', schedules: [] } })).toBe('resume');
    expect(backgroundAction({ ...base(), background: { status: 'stopped', schedules: [] } })).toBe('resume');
    expect(backgroundAction({ ...base(), identity: { name: 'x' } })).toBe('pause');
    expect(backgroundAction({ ...base(), background: { status: 'active', schedules: [{ id: 's', prompt: '', kind: 'once', enabled: true, nextRunAt: null }] } })).toBe('pause');
    expect(backgroundAction(base())).toBeNull();
  });
});

describe('small helpers', () => {
  it('a Teams channel link becomes its id; Slack ids pass through', () => {
    expect(channelIdFromInput('teams', 'https://teams.microsoft.com/l/channel/19%3Aabc%40thread.tacv2/General?groupId=1')).toBe('19:abc@thread.tacv2');
    expect(channelIdFromInput('slack', ' C024BE91L ')).toBe('C024BE91L');
  });

  it('starters one per line, at most four', () => {
    expect(startersFromText('a\n\n b \nc\nd\ne')).toEqual(['a', 'b', 'c', 'd']);
  });

  it('the redirect targets', () => {
    expect(chatSettingsHref('abc')).toBe('/?chatId=abc&panel=settings');
    expect(TEMPLATES_HREF).toBe('/?templates=1');
  });
});

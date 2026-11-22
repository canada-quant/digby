/**
 * SUP-8 — mobile push: preferences, quiet hours and the privacy-safe payload.
 *
 * Pins:
 *  - the defaults (every category on, previews OFF, no quiet hours) and that a
 *    malformed stored row reads as the defaults;
 *  - per-agent switches win over the account-wide one; quiet hours (wrapping
 *    midnight, in the user's zone) silence every category;
 *  - the merge prunes agent ids the caller does not own;
 *  - THE PAYLOAD: previews off → fixed title, count, ids — never the agent's
 *    name or the finding title; previews on → name + one bounded line; deep
 *    links per kind; approvals carry the Review category (never Approve);
 *  - notifyMobilePush: a run in an agent's chat is a finished hand-off; a muted
 *    category or quiet hours never reach the transport.
 */

const mockDb: any = {
  mobilePushPrefs: { findUnique: jest.fn(), upsert: jest.fn() },
  namedAgent: { findFirst: jest.fn(), findMany: jest.fn() },
  crossModelChat: { findFirst: jest.fn() },
  userPreferences: { findUnique: jest.fn() },
  pushToken: { findFirst: jest.fn() },
};
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockDb }));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));
const mockDeliver = jest.fn(async (_u: string, _m: unknown) => undefined);
const mockTeamAccess = jest.fn(async (_ref: unknown, _viewer: string): Promise<any> => null);
const mockTeamIds = jest.fn(async (_viewer: string): Promise<any[]> => []);
jest.mock('../named-agents/team/team-access', () => ({
  __esModule: true,
  resolveTeamAccess: (r: unknown, v: string) => mockTeamAccess(r, v),
  teamAgentIdsForViewer: (v: string) => mockTeamIds(v),
}));
jest.mock('./push.service', () => ({ __esModule: true, deliverToUserDevices: (u: string, m: unknown) => mockDeliver(u, m) }));

import {
  buildMobilePushMessage,
  decideMobilePush,
  defaultMobilePushPrefs,
  isMobileQuietTime,
  mergeMobilePushPrefs,
  mobilePushUrl,
  normalizeMobilePushPrefs,
  notifyMobilePush,
  saveMobilePushPrefs,
} from './mobile-push';

const AGENT = 'a9e00000-0000-4000-8000-000000000001';
const OTHER = 'a9e00000-0000-4000-8000-000000000002';
const CHAT = 'c4a70000-0000-4000-8000-000000000001';

beforeEach(() => {
  jest.clearAllMocks();
  mockDb.mobilePushPrefs.findUnique.mockResolvedValue(null);
  mockDb.namedAgent.findFirst.mockResolvedValue(null);
  mockDb.namedAgent.findMany.mockResolvedValue([]);
  mockDb.crossModelChat.findFirst.mockResolvedValue(null);
  mockDb.userPreferences.findUnique.mockResolvedValue(null);
  mockDb.pushToken.findFirst.mockResolvedValue({ id: 'tok-1' });
  mockTeamAccess.mockResolvedValue(null);
  mockTeamIds.mockResolvedValue([]);
});

describe('preferences (pure)', () => {
  it('defaults: every category on, previews off, no quiet hours', () => {
    const d = normalizeMobilePushPrefs(null);
    expect(d).toEqual(defaultMobilePushPrefs());
    expect(d.showPreviews).toBe(false);
    expect(Object.values(d.categories).every(Boolean)).toBe(true);
    expect(d.quietHours).toBeNull();
  });

  it('reads a malformed row as the defaults (no throw)', () => {
    const p = normalizeMobilePushPrefs({ showPreviews: 'yes', categories: [1, 2], agentPrefs: 'x', quietStartHour: 25, quietEndHour: -1, timeZone: 'Not/AZone' });
    expect(p.showPreviews).toBe(false);
    expect(p.categories.findings).toBe(true);
    expect(p.agents).toEqual({});
    expect(p.quietHours).toBeNull();
    expect(p.timeZone).toBe('UTC');
  });

  it('a per-agent switch wins over the account-wide one, both ways', () => {
    const p = normalizeMobilePushPrefs({ categories: { findings: false }, agentPrefs: { [AGENT]: { findings: true }, [OTHER]: { approvals: false } } });
    expect(decideMobilePush(p, { category: 'findings', agentId: AGENT })).toEqual({ send: true });
    expect(decideMobilePush(p, { category: 'findings', agentId: OTHER })).toEqual({ send: false, reason: 'muted' });
    expect(decideMobilePush(p, { category: 'approvals', agentId: OTHER })).toEqual({ send: false, reason: 'muted' });
    expect(decideMobilePush(p, { category: 'approvals', agentId: AGENT })).toEqual({ send: true });
    expect(decideMobilePush(p, { category: 'approvals', agentId: null })).toEqual({ send: true });
  });

  it('quiet hours wrap midnight and are read in the user zone; every category is silenced', () => {
    const p = normalizeMobilePushPrefs({ quietStartHour: 22, quietEndHour: 7, timeZone: 'America/Toronto' });
    // 03:30 UTC = 23:30 in Toronto (EDT, -4) on 2026-07-01.
    const night = new Date('2026-07-01T03:30:00Z');
    const noon = new Date('2026-07-01T16:00:00Z');
    expect(isMobileQuietTime(p, night)).toBe(true);
    expect(isMobileQuietTime(p, noon)).toBe(false);
    for (const category of ['findings', 'decisions', 'approvals', 'handoffs', 'runs'] as const) {
      expect(decideMobilePush(p, { category }, night)).toEqual({ send: false, reason: 'quiet' });
      expect(decideMobilePush(p, { category }, noon)).toEqual({ send: true });
    }
  });

  it('start == end is "off", not "always quiet"', () => {
    expect(normalizeMobilePushPrefs({ quietStartHour: 9, quietEndHour: 9 }).quietHours).toBeNull();
    const merged = mergeMobilePushPrefs(defaultMobilePushPrefs(), { quietHours: { startHour: 4, endHour: 4 } }, new Set());
    expect(merged.quietHours).toBeNull();
  });

  it('the merge keeps only the caller own agents, and null clears an agent', () => {
    const start = normalizeMobilePushPrefs({ agentPrefs: { [AGENT]: { findings: false } } });
    const merged = mergeMobilePushPrefs(start, { agents: { [OTHER]: { findings: false }, 'not-mine': { approvals: false } } }, new Set([AGENT, OTHER]));
    expect(Object.keys(merged.agents).sort()).toEqual([AGENT, OTHER]);
    const cleared = mergeMobilePushPrefs(merged, { agents: { [AGENT]: null } }, new Set([AGENT, OTHER]));
    expect(Object.keys(cleared.agents)).toEqual([OTHER]);
    // An agent the caller no longer has is pruned on the next write.
    expect(mergeMobilePushPrefs(merged, {}, new Set([OTHER])).agents).toEqual({ [OTHER]: { findings: false } });
  });
});

describe('payload (pure) — counts only unless previews are on', () => {
  const agent = { id: AGENT, name: 'Inbox triage', emoji: '📬' };

  it('previews off: a fixed title and a count; no agent name, no finding title', () => {
    const msg = buildMobilePushMessage({ kind: 'finding', agentId: AGENT, chatId: CHAT, count: 3, preview: 'Reply to Sam about the Q3 contract' }, { showPreviews: false, agent });
    expect(msg.title).toBe('New findings');
    expect(msg.body).toBe('An agent found 3 new items — tap to review.');
    const wire = JSON.stringify(msg);
    expect(wire).not.toContain('Inbox triage');
    expect(wire).not.toContain('Q3 contract');
    expect(msg.data).toEqual({ kind: 'finding', url: `digby://agent/${AGENT}?tab=findings`, agentId: AGENT, count: '3', widget: '1' });
    expect(msg.categoryId).toBe('digby.default');
    expect(msg.channelId).toBe('agents');
  });

  it('previews on: the agent name and one bounded line', () => {
    const long = `Prepare for the board meeting ${'x'.repeat(300)}\nsecond line`;
    const msg = buildMobilePushMessage({ kind: 'finding', agentId: AGENT, count: 2, preview: long }, { showPreviews: true, agent });
    expect(msg.title).toBe('📬 Inbox triage · New findings');
    expect(msg.body.length).toBeLessThanOrEqual(130);
    expect(msg.body).not.toContain('\n');
    expect(msg.body.endsWith('(+1)')).toBe(true);
  });

  it('approvals carry the Review category and open the inbox; never message content', () => {
    const msg = buildMobilePushMessage({ kind: 'approval', chatId: CHAT }, { showPreviews: false });
    expect(msg).toMatchObject({ title: 'Approval needed', categoryId: 'digby.approval', channelId: 'approvals', contentAvailable: true });
    expect(msg.data?.url).toBe(`digby://inbox?chat=${CHAT}`);
  });

  it('deep links per kind; anon/chatless sentinels are not openable', () => {
    expect(mobilePushUrl({ kind: 'decision', chatId: CHAT })).toBe(`digby://inbox?chat=${CHAT}`);
    expect(mobilePushUrl({ kind: 'handoff_finished', agentId: AGENT, chatId: CHAT })).toBe(`digby://agent/${AGENT}?tab=activity`);
    expect(mobilePushUrl({ kind: 'run_finished', chatId: CHAT })).toBe(`digby://chat/${CHAT}`);
    expect(mobilePushUrl({ kind: 'run_finished', chatId: 'anon-123' })).toBe('digby://chats');
    expect(mobilePushUrl({ kind: 'finding', agentId: '../etc' })).toBe('digby://agents');
  });

  it('French copy keeps the French typography (no straight apostrophes)', () => {
    const msg = buildMobilePushMessage({ kind: 'decision' }, { showPreviews: false, locale: 'fr-CA' });
    expect(msg.title).toBe('Décision requise');
    expect(msg.body).not.toMatch(/[A-Za-zÀ-ÿ]'[A-Za-zÀ-ÿ]/);
  });
});

describe('notifyMobilePush', () => {
  it('a run that finished in an agent chat is a finished hand-off (deep-links to the agent)', async () => {
    mockDb.crossModelChat.findFirst.mockResolvedValue({ namedAgentId: AGENT });
    mockDb.namedAgent.findFirst.mockResolvedValue({ id: AGENT, name: 'Inbox triage', emoji: '📬' });
    const out = await notifyMobilePush('u1', { kind: 'run_finished', chatId: CHAT });
    expect(out).toEqual({ sent: true });
    expect(mockDeliver).toHaveBeenCalledTimes(1);
    const msg: any = mockDeliver.mock.calls[0][1];
    expect(msg.data.kind).toBe('handoff_finished');
    expect(msg.data.url).toBe(`digby://agent/${AGENT}?tab=activity`);
    expect(JSON.stringify(msg)).not.toContain('Inbox triage'); // previews off by default
    // Ownership is part of the chat read.
    expect(mockDb.crossModelChat.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: CHAT, userId: 'u1' } }));
  });

  it('a muted category never reaches the transport', async () => {
    mockDb.mobilePushPrefs.findUnique.mockResolvedValue({ categories: { approvals: false } });
    expect(await notifyMobilePush('u1', { kind: 'approval', chatId: CHAT })).toEqual({ sent: false, reason: 'muted' });
    expect(mockDeliver).not.toHaveBeenCalled();
  });

  it('quiet hours never reach the transport', async () => {
    mockDb.mobilePushPrefs.findUnique.mockResolvedValue({ quietStartHour: 0, quietEndHour: 23, timeZone: 'UTC' });
    expect(await notifyMobilePush('u1', { kind: 'decision' }, new Date('2026-07-01T12:00:00Z'))).toEqual({ sent: false, reason: 'quiet' });
    expect(mockDeliver).not.toHaveBeenCalled();
  });

  it('a user with no registered phone costs one read and sends nothing', async () => {
    mockDb.pushToken.findFirst.mockResolvedValue(null);
    expect(await notifyMobilePush('u1', { kind: 'approval', chatId: CHAT })).toEqual({ sent: false, reason: 'no_devices' });
    expect(mockDb.mobilePushPrefs.findUnique).not.toHaveBeenCalled();
    expect(mockDeliver).not.toHaveBeenCalled();
  });

  it('a failing preference read falls back to the defaults (sends)', async () => {
    mockDb.mobilePushPrefs.findUnique.mockRejectedValue(new Error('relation does not exist'));
    expect(await notifyMobilePush('u1', { kind: 'approval' })).toEqual({ sent: true });
  });

  it('an agent the user does not own is not attributed (findings by agentId are owner-scoped)', async () => {
    await notifyMobilePush('u1', { kind: 'finding', agentId: AGENT, count: 1 });
    expect(mockDb.namedAgent.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: AGENT, ownerId: 'u1', archivedAt: null } }));
  });
});

describe('SUP-6 team agents', () => {
  const TEAM_AGENT = 'a9e00000-0000-4000-8000-0000000000aa';
  const teamRow = { id: TEAM_AGENT, name: 'Ops buddy', emoji: '🛠️', ownerId: 'olivia', organizationId: 'team-1', archivedAt: null };

  it('a collaborator thread is attributed to the team agent (their per-agent switch applies)', async () => {
    mockDb.crossModelChat.findFirst.mockResolvedValue({ namedAgentId: TEAM_AGENT });
    mockDb.namedAgent.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(teamRow);
    mockTeamAccess.mockResolvedValue({ role: 'collaborator' });
    mockDb.mobilePushPrefs.findUnique.mockResolvedValue({ agentPrefs: { [TEAM_AGENT]: { handoffs: false } } });
    expect(await notifyMobilePush('carl', { kind: 'run_finished', chatId: CHAT })).toEqual({ sent: false, reason: 'muted' });
  });

  it('an org admin see-only view is not a working role: no attribution', async () => {
    mockDb.crossModelChat.findFirst.mockResolvedValue({ namedAgentId: TEAM_AGENT });
    mockDb.namedAgent.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(teamRow);
    mockTeamAccess.mockResolvedValue({ role: null, orgAdmin: true });
    await notifyMobilePush('ada', { kind: 'run_finished', chatId: CHAT });
    expect((mockDeliver.mock.calls[0][1] as any).data.kind).toBe('run_finished');
  });

  it('per-agent settings can name the team agents the caller works with', async () => {
    mockTeamIds.mockResolvedValue([{ id: TEAM_AGENT, access: { role: 'manager' } }, { id: 'admin-only', access: { role: null } }]);
    const saved = await saveMobilePushPrefs('mia', { agents: { [TEAM_AGENT]: { findings: false }, 'admin-only': { findings: false } } });
    expect(Object.keys(saved.agents)).toEqual([TEAM_AGENT]);
  });
});

describe('saveMobilePushPrefs', () => {
  it('upserts the caller row with agent ids pruned to their live agents', async () => {
    mockDb.namedAgent.findMany.mockResolvedValue([{ id: AGENT }]);
    const saved = await saveMobilePushPrefs('u1', { showPreviews: true, agents: { [AGENT]: { findings: false }, [OTHER]: { findings: false } }, quietHours: { startHour: 22, endHour: 7 }, timeZone: 'America/Montreal' });
    expect(saved.agents).toEqual({ [AGENT]: { findings: false } });
    const arg = mockDb.mobilePushPrefs.upsert.mock.calls[0][0];
    expect(arg.where).toEqual({ userId: 'u1' });
    expect(arg.create).toMatchObject({ userId: 'u1', showPreviews: true, quietStartHour: 22, quietEndHour: 7, timeZone: 'America/Montreal' });
    expect(mockDb.namedAgent.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { ownerId: 'u1', archivedAt: null } }));
  });
});

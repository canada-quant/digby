/**
 * Unit tests for Phase 2 Account-Level Ambient Watch (`account-watch.service.ts`):
 *   - auto-ON for connected adult accounts with mail/calendar
 *   - explicit opt-out respected (turning OFF sets optedOut=true and never re-enables)
 *   - Digby Kids accounts refused
 *   - personalContextEnabled toggle persisted cleanly
 *   - hidden account watch anchor uses homeChatId=null + ACCOUNT_WATCH_DESCRIPTION
 */

const mockPrisma: any = {
  user: { findUnique: jest.fn() },
  namedAgent: { findFirst: jest.fn(), create: jest.fn() },
  namedAgentProactive: { findFirst: jest.fn(), upsert: jest.fn() },
  namedAgentFinding: { findMany: jest.fn() },
  googleOAuthToken: { findMany: jest.fn() },
  microsoftOAuthToken: { findMany: jest.fn() },
};

const mockStore = new Map<string, any>();

jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../memory/context-store', () => ({
  __esModule: true,
  storeGet: jest.fn(async (ns: string[], key: string) => mockStore.get(`${ns.join(':')}:${key}`) ?? null),
  storePut: jest.fn(async (ns: string[], key: string, val: any) => {
    mockStore.set(`${ns.join(':')}:${key}`, val);
  }),
}));
jest.mock('../named-agents/proactive/proactive-pass', () => ({
  __esModule: true,
  ownerTimeZone: jest.fn(async () => ({ tz: 'America/Edmonton', known: true })),
  passRunning: jest.fn(() => false),
  takePassLease: jest.fn(async () => true),
  runProactivePass: jest.fn(async () => ({ status: 'ok', created: [] })),
}));
jest.mock('../named-agents/proactive/proactive-sources', () => ({
  __esModule: true,
  sourceAvailability: jest.fn(async () => ({ mail: ['google'], calendar: ['google'], documents: ['google'] })),
}));

import {
  ACCOUNT_WATCH_DESCRIPTION,
  ensureAccountWatchAutoEnabled,
  getAccountWatchStatus,
  isPersonalContextEnabled,
  runAccountWatchNow,
  runAmbientWatchCronOnce,
  updateAccountWatchSettings,
} from './account-watch.service';

const USER = 'user-paul';
const AGENT_ID = 'agent-account-watch-1';

beforeEach(() => {
  jest.clearAllMocks();
  mockStore.clear();
  mockPrisma.user.findUnique.mockResolvedValue({ id: USER, isChild: false, isActive: true, deletedAt: null });
  mockPrisma.namedAgent.findFirst.mockResolvedValue(null);
  mockPrisma.namedAgent.create.mockResolvedValue({ id: AGENT_ID });
  mockPrisma.namedAgentProactive.findFirst.mockResolvedValue(null);
  mockPrisma.namedAgentProactive.upsert.mockResolvedValue({ agentId: AGENT_ID });
  mockPrisma.namedAgentFinding.findMany.mockResolvedValue([{ key: 'k1' }, { key: 'k2' }, { key: 'k3' }]);
});

describe('account-watch.service', () => {
  it('auto-enables account-level ambient watch on first connect with homeChatId=null and personalContextEnabled=true', async () => {
    const res = await ensureAccountWatchAutoEnabled(USER, {
      now: new Date('2026-12-07T18:00:00.000Z'),
    });

    expect(res).toEqual({ enabled: true, justAutoEnabled: true, agentId: AGENT_ID });
    expect(mockPrisma.namedAgent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          ownerId: USER,
          homeChatId: null,
          description: ACCOUNT_WATCH_DESCRIPTION,
        }),
      }),
    );
    expect(mockPrisma.namedAgentProactive.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          agentId: AGENT_ID,
          ownerId: USER,
          enabled: true,
          settings: expect.objectContaining({
            weekdaysOnly: false,
            sources: { mail: true, calendar: true, documents: true },
          }),
        }),
      }),
    );
    expect(await isPersonalContextEnabled(USER)).toBe(true);
  });

  it('respects explicit opt-out: turning OFF sets optedOut=true and future auto-enable stays OFF', async () => {
    mockPrisma.namedAgent.findFirst.mockResolvedValue({ id: AGENT_ID });
    mockPrisma.namedAgentProactive.findFirst
      .mockResolvedValueOnce({ agentId: AGENT_ID, enabled: true, settings: null })
      .mockResolvedValueOnce({ agentId: AGENT_ID, enabled: false, settings: null });

    const updated = await updateAccountWatchSettings(USER, { enabled: false, personalContextEnabled: false });
    expect(updated.enabled).toBe(false);
    expect(updated.optedOut).toBe(true);
    expect(updated.personalContextEnabled).toBe(false);
    expect(await isPersonalContextEnabled(USER)).toBe(false);

    // Reconnecting Google/Microsoft must NEVER silently re-enable after opt-out
    const retry = await ensureAccountWatchAutoEnabled(USER);
    expect(retry).toEqual({ enabled: false, justAutoEnabled: false, agentId: null });
  });

  it('refuses Digby Kids accounts', async () => {
    mockPrisma.user.findUnique.mockResolvedValue({ id: 'kid-1', isChild: true, isActive: true, deletedAt: null });
    const res = await ensureAccountWatchAutoEnabled('kid-1');
    expect(res).toEqual({ enabled: false, justAutoEnabled: false, agentId: null });
    await expect(updateAccountWatchSettings('kid-1', { enabled: true })).rejects.toMatchObject({ statusCode: 403 });
  });

  it('returns complete status with openFindingsCount and connected sources', async () => {
    mockPrisma.namedAgent.findFirst.mockResolvedValue({ id: AGENT_ID });
    mockPrisma.namedAgentProactive.findFirst.mockResolvedValue({
      agentId: AGENT_ID,
      enabled: true,
      settings: { sources: { mail: true, calendar: true, documents: false }, cadenceHours: 4, weekdaysOnly: false },
      lastPassAt: new Date('2026-12-07T16:00:00.000Z'),
      lastPassStatus: 'ok',
      lastPassStats: { new: 2 },
    });

    const status = await getAccountWatchStatus(USER);
    expect(status).toMatchObject({
      enabled: true,
      connected: true,
      personalContextEnabled: true,
      openFindingsCount: 3,
      timezone: 'America/Edmonton',
    });
  });

  it('refuses Ambient Watch auto-enable, manual enable, run-now, and cron scans for platform system mailbox accounts', async () => {
    const prevSmtpUser = process.env.DIGBY_SMTP_USER;
    process.env.DIGBY_SMTP_USER = 'bot-system@example.test';
    try {
      mockPrisma.user.findUnique.mockImplementation(async ({ where }: any) => {
        if (where?.id === 'u-system') {
          return { id: 'u-system', email: 'bot-system@example.test', isChild: false, isActive: true, deletedAt: null };
        }
        return { id: where?.id ?? USER, email: 'paul@example.test', isChild: false, isActive: true, deletedAt: null };
      });

      const autoRes = await ensureAccountWatchAutoEnabled('u-system');
      expect(autoRes).toEqual({ enabled: false, justAutoEnabled: false, agentId: null });
      expect(mockPrisma.namedAgent.create).not.toHaveBeenCalled();

      await expect(updateAccountWatchSettings('u-system', { enabled: true })).rejects.toMatchObject({ statusCode: 403 });

      const status = await getAccountWatchStatus('u-system');
      expect(status.enabled).toBe(false);
      expect(status.connected).toBe(false);
      expect(status.available).toEqual({ mail: [], calendar: [], documents: [] });

      const runNow = await runAccountWatchNow('u-system');
      expect(runNow).toEqual({ started: false, reason: 'system_mailbox' });

      // Cron excludes users whose only connected Google/Microsoft tokens are system mailboxes
      mockPrisma.googleOAuthToken.findMany.mockResolvedValue([
        { userId: 'u-system', email: 'bot-system@example.test' },
      ]);
      mockPrisma.microsoftOAuthToken.findMany.mockResolvedValue([
        { userId: 'u-system-ms', email: 'bot-system@example.test' },
      ]);
      const cronSummary = await runAmbientWatchCronOnce({ now: new Date('2026-12-07T18:00:00Z') });
      expect(cronSummary).toBe('ambient watch: 0 connected accounts');
    } finally {
      if (prevSmtpUser === undefined) delete process.env.DIGBY_SMTP_USER;
      else process.env.DIGBY_SMTP_USER = prevSmtpUser;
    }
  });

  it('rotates the cron scan across every connected user instead of a fixed first 40', async () => {
    const rows = Array.from({ length: 45 }, (_, i) => {
      const id = `u-${String(i + 1).padStart(2, '0')}`;
      return { id, userId: id, email: `user${i + 1}@example.test` };
    });
    mockPrisma.googleOAuthToken.findMany.mockResolvedValue(rows);
    mockPrisma.microsoftOAuthToken.findMany.mockResolvedValue([]);
    mockPrisma.user.findUnique.mockImplementation(async ({ where }: any) => ({
      id: where?.id ?? USER,
      email: 'paul@example.test',
      isChild: false,
      isActive: true,
      deletedAt: null,
    }));
    mockPrisma.namedAgent.findFirst.mockResolvedValue(null);
    mockPrisma.namedAgent.create.mockImplementation(async ({ data }: any) => ({ id: `agent-${data.ownerId}` }));
    mockPrisma.namedAgentProactive.findFirst.mockResolvedValue(null);
    mockPrisma.namedAgentProactive.upsert.mockResolvedValue({});

    // Two consecutive 10-minute ticks must jointly cover all 45 connected users
    // (40 per tick window, rotating): a fixed prefix would repeat users 1..40.
    const tickMs = 600 * 1000;
    const baseTick = Math.floor(new Date('2026-12-07T18:00:00Z').getTime() / tickMs);
    const seen = new Set<string>();
    for (const tick of [baseTick, baseTick + 1]) {
      mockPrisma.user.findUnique.mockClear();
      const summary = await runAmbientWatchCronOnce({ now: new Date(tick * tickMs) });
      expect(summary).toContain('checked=40');
      for (const call of mockPrisma.user.findUnique.mock.calls) {
        const id = call[0]?.where?.id;
        if (typeof id === 'string') seen.add(id);
      }
    }
    expect(seen.size).toBe(45);
  });
});

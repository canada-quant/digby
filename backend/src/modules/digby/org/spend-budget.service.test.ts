const mockStore = new Map<string, any>();

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../memory/context-store', () => ({
  __esModule: true,
  storeGet: jest.fn(async (ns: string[], key: string) => mockStore.get(`${ns.join(':')}::${key}`) ?? null),
  storePut: jest.fn(async (ns: string[], key: string, value: any) => { mockStore.set(`${ns.join(':')}::${key}`, value); }),
}));
jest.mock('./audit-log', () => ({
  __esModule: true,
  recordAuditEvent: jest.fn(async () => undefined),
  auditContextFromRequest: jest.fn(() => ({})),
}));

const mockQueryRawUnsafe = jest.fn();
const mockUserFindUnique = jest.fn();
const mockMembershipFindMany = jest.fn();
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    $queryRawUnsafe: (...a: any[]) => mockQueryRawUnsafe(...a),
    user: { findUnique: (...a: any[]) => mockUserFindUnique(...a) },
    membership: { findMany: (...a: any[]) => mockMembershipFindMany(...a) },
  },
}));

import {
  assertWithinOrgSpendBudgets,
  buildOrgChargebackReport,
  formatChargebackCsv,
  saveOrgSpendBudgetConfig,
  validateOrgSpendBudgetInput,
} from './spend-budget.service';
import { SpendCapReachedError } from './spend-cap.service';

beforeEach(() => {
  jest.clearAllMocks();
  mockStore.clear();
  mockUserFindUnique.mockResolvedValue({ role: 'USER', email: 'alice@company.example' });
  mockMembershipFindMany.mockResolvedValue([
    { userId: 'u-alice', user: { id: 'u-alice', email: 'alice@company.example', name: '=Alice' } },
    { userId: 'u-bob', user: { id: 'u-bob', email: 'bob@company.example', name: 'Bob, Jr.' } },
  ]);
  mockQueryRawUnsafe.mockResolvedValue([]);
});

describe('spend-budget.service — validation & hard enforcement', () => {
  it('validates org/team/member budgets and blocks SSRF webhook URLs', () => {
    const ok = validateOrgSpendBudgetInput({
      orgDailyUsd: 500,
      orgMonthlyUsd: 5000,
      defaultUserMonthlyUsd: 250,
      teamCaps: { eng: { label: 'Engineering', memberIds: ['u-alice'], monthlyUsd: 1000, costCenter: 'CC-ENG' } },
      alertThresholdsPct: [80, 50, 90],
      alertWebhookUrl: 'https://hooks.company.example/billing',
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.config.alertThresholdsPct).toEqual([50, 80, 90]);

    const badWebhook = validateOrgSpendBudgetInput({ alertWebhookUrl: 'http://169.254.169.254/latest/meta-data/' });
    expect(badWebhook.ok).toBe(false);

    const badNegative = validateOrgSpendBudgetInput({ orgMonthlyUsd: -10 });
    expect(badNegative.ok).toBe(false);
  });

  it('throws SpendCapReachedError (402) when org monthly budget or team cap is reached', async () => {
    const validated = validateOrgSpendBudgetInput({
      orgMonthlyUsd: 100,
      teamCaps: { eng: { label: 'Engineering', memberIds: ['u-alice'], monthlyUsd: 40, costCenter: 'CC-ENG' } },
      alertThresholdsPct: [50, 80],
    });
    if (!validated.ok) throw new Error(validated.error);
    await saveOrgSpendBudgetConfig('org-1', validated.config, 'owner-1');

    // Return $45 spent this month for u-alice (exceeds $40 team monthly cap, under $100 org cap)
    mockQueryRawUnsafe
      .mockResolvedValueOnce([{ sid: 'u-alice', usd: 30, runs: 5 }]) // rollups
      .mockResolvedValueOnce([{ sid: 'u-alice', usd: 15, runs: 3 }]); // live today

    await expect(assertWithinOrgSpendBudgets('u-alice', 'org-1', new Date('2026-12-15T12:00:00Z')))
      .rejects.toBeInstanceOf(SpendCapReachedError);
  });

  it('is a zero-overhead no-op when an org has no custom budget configured', async () => {
    await expect(assertWithinOrgSpendBudgets('u-alice', 'org-unconfigured')).resolves.toBeUndefined();
    expect(mockQueryRawUnsafe).not.toHaveBeenCalled();
  });
});

describe('spend-budget.service — chargeback report & CSV formula neutralization', () => {
  it('aggregates spend by member and cost center and neutralizes CSV formula injection', async () => {
    const validated = validateOrgSpendBudgetInput({
      teamCaps: { eng: { label: 'Engineering', memberIds: ['u-alice'], costCenter: 'CC-ENG' } },
      memberCaps: { 'u-bob': { costCenter: 'CC-OPS' } },
    });
    if (!validated.ok) throw new Error(validated.error);
    await saveOrgSpendBudgetConfig('org-1', validated.config);

    mockQueryRawUnsafe
      .mockResolvedValueOnce([{ sid: 'u-alice', usd: 12.5, runs: 4 }, { sid: 'u-bob', usd: 7.25, runs: 2 }])
      .mockResolvedValueOnce([{ sid: 'u-alice', usd: 2.5, runs: 1 }]);

    const report = await buildOrgChargebackReport('org-1', {
      from: new Date('2026-12-01T00:00:00Z'),
      to: new Date('2026-12-21T23:59:59Z'),
      now: new Date('2026-12-21T12:00:00Z'),
    });

    expect(report.totalUsd).toBe(22.25);
    expect(report.totalRuns).toBe(7);
    expect(report.byCostCenter).toEqual([
      { costCenter: 'CC-ENG', spendUsd: 15, runs: 5, members: 1 },
      { costCenter: 'CC-OPS', spendUsd: 7.25, runs: 2, members: 1 },
    ]);

    const csv = formatChargebackCsv(report);
    expect(csv).toContain("'=Alice"); // formula injection neutralized
    expect(csv).toContain('"Bob, Jr."'); // comma-containing cell quoted
    expect(csv).toContain('CC-ENG');
    expect(csv).toContain('15.000000');

    // Verify live SQL arm uses LEFT JOIN so chatless /v1, /a2a, and voice billUserId rows count
    const liveSql = String(mockQueryRawUnsafe.mock.calls[1]?.[0] ?? '');
    expect(liveSql).toContain('LEFT JOIN "crossmodel_chats"');
    expect(liveSql).toContain('(c."id" IS NULL OR c."userId" IS NOT NULL)');
  });
});

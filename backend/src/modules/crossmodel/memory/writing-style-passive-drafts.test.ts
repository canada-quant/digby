/**
 * Wave 1B (B6) — Automatic Passive Writing-Style Calibration on Draft Edits:
 *  - `recordStagedDraftBaseline` persists bounded, secret-scrubbed baselines
 *    under `['writing-style-draft-baselines', 'user', userId]` with per-user cap
 *  - `calibrateStyleFromDraftEditOrSend` compares edited/sent text against the
 *    staged baseline (by exact `draftId` or normalized subject), triggers
 *    `recordDraftEditStyle`, ignores unchanged sends (no spurious drift), and
 *    prevents double-counting after consumption
 *  - `calibrateStyleFromSentMails` matches sent emails in proactive passes
 *    against staged baselines and calibrates once per baseline
 *  - Direct tool seam (`executeIntegrationTool` for `gmail_create_draft` ->
 *    `gmail_manage_draft` / `gmail_send_email` and `outlook_create_draft` ->
 *    `outlook_send_mail`) wires baseline capture and edit calibration end-to-end
 */

interface StoreRow {
  namespacePath: string;
  key: string;
  value: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
  expiresAt: Date | null;
}

let storeRows = new Map<string, StoreRow>();
const mapKey = (ns: string, key: string) => `${ns}::${key}`;

const mockPrisma: any = {
  contextStoreEntry: {
    findUnique: jest.fn(async ({ where }: any) => {
      const row = storeRows.get(mapKey(where.namespacePath_key.namespacePath, where.namespacePath_key.key));
      return row ? { value: row.value, expiresAt: row.expiresAt } : null;
    }),
    findMany: jest.fn(async ({ where, take }: any) => {
      const matching = [...storeRows.values()].filter((r) => !where.namespacePath || r.namespacePath === where.namespacePath);
      matching.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
      return matching.slice(0, take ?? 200).map((r) => ({
        key: r.key,
        value: r.value,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
        expiresAt: r.expiresAt,
      }));
    }),
    upsert: jest.fn(async ({ where, create, update }: any) => {
      const { namespacePath, key } = where.namespacePath_key;
      const k = mapKey(namespacePath, key);
      const existing = storeRows.get(k);
      const now = new Date();
      const row: StoreRow = existing
        ? { ...existing, value: update.value, updatedAt: update.updatedAt ?? now, expiresAt: update.expiresAt ?? existing.expiresAt }
        : { namespacePath, key, value: create.value, createdAt: now, updatedAt: now, expiresAt: create.expiresAt ?? null };
      storeRows.set(k, row);
      return row;
    }),
    deleteMany: jest.fn(async ({ where }: any) => {
      let count = 0;
      for (const [k, row] of [...storeRows.entries()]) {
        if (where.namespacePath && row.namespacePath !== where.namespacePath) continue;
        if (where.key && row.key !== where.key) continue;
        storeRows.delete(k);
        count += 1;
      }
      return { count };
    }),
  },
};

const mockRunGoogleWriteTool = jest.fn();
const mockRunMicrosoftWrite = jest.fn();

jest.mock('../../../config/env', () => ({ __esModule: true, env: { NODE_ENV: 'test' } }));
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: { get: jest.fn(), set: jest.fn(), del: jest.fn() },
  redisSubscriber: { subscribe: jest.fn(), on: jest.fn() },
}));
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../github/github-mcp', () => ({ __esModule: true }));
jest.mock('../slack/slack-mcp', () => ({ __esModule: true }));
jest.mock('../discord/discord-mcp', () => ({ __esModule: true }));
jest.mock('../asana/asana-mcp', () => ({ __esModule: true }));
jest.mock('../x/x-mcp', () => ({ __esModule: true }));
jest.mock('../xero/xero-mcp', () => ({ __esModule: true }));
jest.mock('../plaid/plaid-mcp', () => ({ __esModule: true }));
jest.mock('../imessage/imessage.service', () => ({ __esModule: true, selectAgent: jest.fn(), agentDisplayName: jest.fn() }));
jest.mock('../imessage/agent-link', () => ({ __esModule: true, agentBroker: { dispatch: jest.fn() }, IMESSAGE_READ_DISPATCH_TIMEOUT_MS: 1000 }));
jest.mock('../google/google-mcp', () => ({
  runGoogleWriteTool: (...args: unknown[]) => mockRunGoogleWriteTool(...args),
}));
jest.mock('../microsoft/microsoft-graph', () => ({
  runMicrosoftWrite: (...args: unknown[]) => mockRunMicrosoftWrite(...args),
  runMicrosoftRead: jest.fn(),
}));
jest.mock('../../digby/platform/loop-metrics.service', () => ({
  recordLoopMetric: jest.fn(),
  LOOP_METRIC_KINDS: { GOOGLE_WRITE_TOOL: 'google_write_tool' },
}));

import {
  DRAFT_BASELINE_LIMITS,
  calibrateStyleFromDraftEditOrSend,
  calibrateStyleFromSentMails,
  clearWritingStyleCache,
  draftBaselinesNamespace,
  getUserWritingStyle,
  normalizeDraftSubject,
  recordStagedDraftBaseline,
} from './writing-style-calibration';
import { executeIntegrationTool } from '../../digby/coding/coding-integrations';

const ALICE = 'aaaaaaaa-0000-4000-8000-000000000001';

const FORMAL_DRAFT = [
  'Dear Alex,',
  '',
  'I would like to follow up on our quarterly roadmap discussion from yesterday afternoon. Furthermore, please do not hesitate to let me know if you require any additional materials or supporting documentation before we finalize the schedule for next week. We are pleased to move forward at your earliest convenience.',
  '',
  'Sincerely,',
  'Sam',
].join('\n');

const CASUAL_CONCISE_EDIT = [
  'Hi Alex,',
  '',
  "Quick follow-up on yesterday's roadmap chat — let's lock next week's schedule:",
  '- Finalize Q4 milestones',
  '- Confirm launch owners',
  '',
  'Cheers,',
  'Sam',
].join('\n');

async function flushMicrotasks() {
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setImmediate(r));
  }
}

beforeEach(() => {
  jest.clearAllMocks();
  storeRows = new Map();
  clearWritingStyleCache();
});

describe('Passive writing-style draft baselines & calibration (B6)', () => {
  it('stores secret-scrubbed baselines under [writing-style-draft-baselines, user, userId] and caps entries per user', async () => {
    const fakePat = ['gh', 'p_', 'Q1w2E3'.repeat(6)].join('');
    const saved = await recordStagedDraftBaseline({
      userId: ALICE,
      draftId: 'draft_1',
      subject: `Re: Roadmap ${fakePat}`,
      body: `Please review token ${fakePat} in the draft.`,
      provider: 'google',
    });

    expect(saved).not.toBeNull();
    expect(saved?.draftId).toBe('draft_1');
    expect(saved?.normalizedSubject).toContain('roadmap');
    expect(JSON.stringify(saved)).not.toContain(fakePat);

    const nsKey = draftBaselinesNamespace(ALICE).join(':');
    expect(storeRows.has(mapKey(nsKey, 'draft_1'))).toBe(true);

    // Enforce maxPerUser cap (40)
    for (let i = 0; i < DRAFT_BASELINE_LIMITS.maxPerUser + 5; i++) {
      await recordStagedDraftBaseline({
        userId: ALICE,
        draftId: `draft_cap_${i}`,
        subject: `Subject ${i}`,
        body: `Draft body content number ${i} for cap test.`,
        provider: 'google',
      });
    }
    const aliceRows = [...storeRows.values()].filter((r) => r.namespacePath === nsKey);
    expect(aliceRows.length).toBeLessThanOrEqual(DRAFT_BASELINE_LIMITS.maxPerUser);
  });

  it('calibrates writing style when an edited draft is sent and produces ZERO drift on unchanged sends', async () => {
    // 1. Unchanged send -> zero style drift
    await recordStagedDraftBaseline({
      userId: ALICE,
      draftId: 'draft_unchanged',
      subject: 'Project sync',
      body: FORMAL_DRAFT,
      provider: 'google',
    });
    const noDrift = await calibrateStyleFromDraftEditOrSend({
      userId: ALICE,
      draftId: 'draft_unchanged',
      editedBody: FORMAL_DRAFT,
      consumeBaseline: true,
    });
    expect(noDrift).toEqual([]);
    expect((await getUserWritingStyle(ALICE, { bypassCache: true })).learnedSignals).toEqual([]);

    // 2. Edited send (matches by exact draftId) -> passively records style signals
    await recordStagedDraftBaseline({
      userId: ALICE,
      draftId: 'draft_edited',
      subject: 'Roadmap follow-up',
      body: FORMAL_DRAFT,
      provider: 'google',
    });
    const applied = await calibrateStyleFromDraftEditOrSend({
      userId: ALICE,
      draftId: 'draft_edited',
      editedBody: CASUAL_CONCISE_EDIT,
      consumeBaseline: true,
    });
    expect(applied.map((s) => s.id)).toEqual(
      expect.arrayContaining(['greeting:casual', 'sign_off:cheers', 'structure:bullets']),
    );

    const profile = await getUserWritingStyle(ALICE, { bypassCache: true });
    expect(profile.learnedSignals.some((s) => s.id === 'sign_off:cheers')).toBe(true);

    // 3. Calling send again on the same consumed draftId does NOT double-count
    const secondCall = await calibrateStyleFromDraftEditOrSend({
      userId: ALICE,
      draftId: 'draft_edited',
      editedBody: CASUAL_CONCISE_EDIT,
      consumeBaseline: true,
    });
    expect(secondCall).toEqual([]);
    const afterSecond = await getUserWritingStyle(ALICE, { bypassCache: true });
    expect(afterSecond.learnedSignals.find((s) => s.id === 'sign_off:cheers')?.observedCount).toBe(1);
  });

  it('matches sent mail in proactive passes by normalized subject and calibrates once', async () => {
    const t0 = new Date('2026-12-01T10:00:00Z');
    const t1 = new Date('2026-12-01T11:00:00Z');
    expect(normalizeDraftSubject('Re: Fwd: Follow-up: Q4 Launch')).toBe('follow-up: q4 launch');

    await recordStagedDraftBaseline({
      userId: ALICE,
      draftId: null,
      subject: 'Follow-up: Q4 Launch',
      body: FORMAL_DRAFT,
      provider: 'meeting',
      now: t0,
    });

    // Pass 1: user sent a modified email with matching subject after draft creation
    const pass1 = await calibrateStyleFromSentMails({
      userId: ALICE,
      sentMails: [
        {
          subject: 'Re: Follow-up: Q4 Launch',
          body: CASUAL_CONCISE_EDIT,
          date: t1,
        },
      ],
      now: t1,
    });
    expect(pass1.matched).toBe(1);
    expect(pass1.signalsApplied).toBeGreaterThanOrEqual(2);

    // Pass 2: same sent email seen again -> already calibrated, 0 double-counting
    const pass2 = await calibrateStyleFromSentMails({
      userId: ALICE,
      sentMails: [
        {
          subject: 'Re: Follow-up: Q4 Launch',
          body: CASUAL_CONCISE_EDIT,
          date: t1,
        },
      ],
      now: new Date('2026-12-01T12:00:00Z'),
    });
    expect(pass2.matched).toBe(0);
    expect(pass2.signalsApplied).toBe(0);
  });

  it('wires Gmail and Outlook tool seams end-to-end (create_draft -> update/send)', async () => {
    const prevMsClientId = process.env.MS_GRAPH_CLIENT_ID;
    process.env.MS_GRAPH_CLIENT_ID = 'test-client-id';
    try {
      // Gmail: create_draft -> manage_draft(action=update)
      mockRunGoogleWriteTool.mockResolvedValueOnce({
        ok: true,
        text: 'Draft created — draftId r1234567890 — https://mail.google.com/mail/u/0/#drafts',
      });
      await executeIntegrationTool(
        ALICE,
        'gmail_create_draft',
        { to: 'alex@example.test', subject: 'Q4 Plan', body: FORMAL_DRAFT },
        { userTurnAt: new Date() },
      );
      await flushMicrotasks();

      mockRunGoogleWriteTool.mockResolvedValueOnce({
        ok: true,
        text: 'Email sent — messageId m1234567890',
      });
      await executeIntegrationTool(
        ALICE,
        'gmail_send_email',
        { to: 'alex@example.test', subject: 'Q4 Plan', draftId: 'r1234567890', body: CASUAL_CONCISE_EDIT },
        { userTurnAt: new Date() },
      );
      await flushMicrotasks();

      const afterGmail = await getUserWritingStyle(ALICE, { bypassCache: true });
      expect(afterGmail.learnedSignals.some((s) => s.id === 'sign_off:cheers')).toBe(true);

      // Outlook: outlook_create_draft -> outlook_send_mail (matches by subject)
      mockRunMicrosoftWrite.mockResolvedValueOnce({
        ok: true,
        text: 'Draft saved in Outlook Drafts — draftId ms_draft_99',
        ids: { draftId: 'ms_draft_99' },
      });
      await executeIntegrationTool(
        ALICE,
        'outlook_create_draft',
        { to: 'alex@example.test', subject: 'Board Recap', body: FORMAL_DRAFT },
        { userTurnAt: new Date() },
      );
      await flushMicrotasks();

      mockRunMicrosoftWrite.mockResolvedValueOnce({
        ok: true,
        text: 'Email sent from Outlook',
        ids: {},
      });
      await executeIntegrationTool(
        ALICE,
        'outlook_send_mail',
        { to: 'alex@example.test', subject: 'Board Recap', body: CASUAL_CONCISE_EDIT },
        { userTurnAt: new Date() },
      );
      await flushMicrotasks();

      const afterOutlook = await getUserWritingStyle(ALICE, { bypassCache: true });
      expect(afterOutlook.learnedSignals.find((s) => s.id === 'sign_off:cheers')?.observedCount).toBe(2);
    } finally {
      if (prevMsClientId === undefined) delete process.env.MS_GRAPH_CLIENT_ID;
      else process.env.MS_GRAPH_CLIENT_ID = prevMsClientId;
    }
  });
});

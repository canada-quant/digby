/**
 * Unit tests for user-scoped usage reporting (platform/user-usage-report.service.ts):
 *   - Window normalization & UTC day/hour bounds
 *   - Entity classification across sessions, sub-sessions, supervisors, framework
 *     (admin-only), named agents, assistants, ambient watch, embeddings, and tools
 *   - Strict Zero-Disclosure Minimal View & Framework isolation for non-admins
 *   - Trigger split (interactive vs scheduled vs hook vs autonomous) & series stacking
 *   - Project / folder & Named Agent / Assistant rollups, live schedule counts, shared chats
 *   - Indexed SQL wiring and fail-open behavior on optional tables
 */

const dbMock: Record<string, any> = {
  $queryRawUnsafe: jest.fn(),
  crossModelChat: { findMany: jest.fn() },
  chatSchedule: { findMany: jest.fn() },
  crossModelProject: { findMany: jest.fn() },
  contextStoreEntry: { findMany: jest.fn() },
  namedAgent: { findMany: jest.fn() },
  assistant: { findMany: jest.fn() },
  modelEndpoint: { findMany: jest.fn() },
  user: { findUnique: jest.fn() },
};

jest.mock('../../../config/database', () => ({ __esModule: true, default: dbMock }));

import {
  buildUserUsageReport,
  classifySessionEntity,
  classifyTriggerBucket,
  getUserUsageReport,
  normalizeUsageWindow,
  windowBounds,
  type BuildUsageReportInput,
  type HydratedChatMeta,
  type HydratedProjectMeta,
} from './user-usage-report.service';

const NOW = new Date('2026-12-29T10:30:00.000Z');

function makeChat(overrides: Partial<HydratedChatMeta> & { id: string }): HydratedChatMeta {
  return {
    title: 'Sample chat',
    userId: 'u1',
    projectId: null,
    isSupervisor: false,
    isProjectSupervisor: false,
    parentChatId: null,
    namedAgentId: null,
    assistantId: null,
    ghostMode: false,
    archivedAt: null,
    updatedAt: NOW,
    hasCodingState: false,
    ...overrides,
  };
}

function makeProject(overrides: Partial<HydratedProjectMeta> & { id: string; name: string }): HydratedProjectMeta {
  return {
    repoUrl: null,
    isUserSpace: false,
    archivedAt: null,
    supervisorChatId: null,
    spendCapUsdPerDay: null,
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('normalizeUsageWindow & windowBounds', () => {
  it('normalizes supported aliases and defaults unknown values to 7d', () => {
    expect(normalizeUsageWindow('today')).toBe('today');
    expect(normalizeUsageWindow('1d')).toBe('today');
    expect(normalizeUsageWindow('24h')).toBe('today');
    expect(normalizeUsageWindow('7d')).toBe('7d');
    expect(normalizeUsageWindow('14d')).toBe('14d');
    expect(normalizeUsageWindow('30d')).toBe('30d');
    expect(normalizeUsageWindow('bogus')).toBe('7d');
    expect(normalizeUsageWindow(undefined)).toBe('7d');
  });

  it('computes UTC hour buckets for today and UTC day buckets for multi-day windows', () => {
    const today = windowBounds('today', NOW);
    expect(today.bucketUnit).toBe('hour');
    expect(today.since.toISOString()).toBe('2026-12-29T00:00:00.000Z');
    expect(today.bucketCount).toBe(11); // 00:00..10:00 UTC inclusive

    const d7 = windowBounds('7d', NOW);
    expect(d7.bucketUnit).toBe('day');
    expect(d7.since.toISOString()).toBe('2026-12-23T00:00:00.000Z');
    expect(d7.bucketCount).toBe(7);

    const d30 = windowBounds('30d', NOW);
    expect(d30.bucketUnit).toBe('day');
    expect(d30.bucketCount).toBe(30);
  });
});

describe('classifyTriggerBucket & classifySessionEntity', () => {
  it('maps profiles and triggerKind into interactive / scheduled / hook / autonomous', () => {
    expect(classifyTriggerBucket('user', 'chat')).toBe('interactive');
    expect(classifyTriggerBucket('schedule', 'coding')).toBe('scheduled');
    expect(classifyTriggerBucket('hook', 'chat')).toBe('hook');
    expect(classifyTriggerBucket('machine', 'coding')).toBe('autonomous');
    expect(classifyTriggerBucket('user', 'proactive')).toBe('autonomous');
    expect(classifyTriggerBucket('user', 'decision')).toBe('autonomous');
    expect(classifyTriggerBucket('user', 'reflection_council')).toBe('autonomous');
  });

  it('classifies every entity kind and restricts framework classification strictly to admins', () => {
    const fwProj = makeProject({ id: 'p-fw', name: 'digby-core', repoUrl: 'https://github.com/exampleorg/digby.git' });
    const codingChat = makeChat({ id: 'c1', projectId: 'p-fw', hasCodingState: true });

    expect(classifySessionEntity(codingChat, fwProj, { isAdmin: true, ownRepoSlug: 'exampleorg/digby', sessionId: 'c1', userId: 'u1' })).toBe('framework');
    // Non-admin must NEVER see 'framework' even if a row somehow pointed to the repo
    expect(classifySessionEntity(codingChat, fwProj, { isAdmin: false, ownRepoSlug: 'exampleorg/digby', sessionId: 'c1', userId: 'u1' })).toBe('coding_session');

    expect(classifySessionEntity(undefined, undefined, { isAdmin: false, ownRepoSlug: '', sessionId: 'chatless-ambient-u1', userId: 'u1' })).toBe('ambient_watch');
    expect(classifySessionEntity(makeChat({ id: 'c2', isSupervisor: true }), undefined, { isAdmin: false, ownRepoSlug: '', sessionId: 'c2', userId: 'u1' })).toBe('fleet_supervisor');
    expect(classifySessionEntity(makeChat({ id: 'c3', isProjectSupervisor: true }), undefined, { isAdmin: false, ownRepoSlug: '', sessionId: 'c3', userId: 'u1' })).toBe('project_supervisor');
    expect(classifySessionEntity(makeChat({ id: 'c4', namedAgentId: 'a1' }), undefined, { isAdmin: false, ownRepoSlug: '', sessionId: 'c4', userId: 'u1' })).toBe('named_agent');
    expect(classifySessionEntity(makeChat({ id: 'c5', assistantId: 'as1' }), undefined, { isAdmin: false, ownRepoSlug: '', sessionId: 'c5', userId: 'u1' })).toBe('assistant');
    expect(classifySessionEntity(makeChat({ id: 'c6', hasCodingState: true, parentChatId: 'c3' }), undefined, { isAdmin: false, ownRepoSlug: '', sessionId: 'c6', userId: 'u1' })).toBe('sub_session');
    expect(classifySessionEntity(makeChat({ id: 'c7', hasCodingState: true }), undefined, { isAdmin: false, ownRepoSlug: '', sessionId: 'c7', userId: 'u1' })).toBe('coding_session');
    expect(classifySessionEntity(makeChat({ id: 'c8' }), undefined, { isAdmin: false, ownRepoSlug: '', sessionId: 'c8', userId: 'u1' })).toBe('chat');
  });
});

describe('buildUserUsageReport', () => {
  function baseInput(isAdmin: boolean): BuildUsageReportInput {
    const fwProj = makeProject({ id: 'p-fw', name: 'digby-core', repoUrl: 'https://github.com/exampleorg/digby.git', spendCapUsdPerDay: 50 });
    const appProj = makeProject({ id: 'p-app', name: 'Client App', supervisorChatId: 'c-psup', spendCapUsdPerDay: 25 });

    return {
      userId: 'u1',
      isAdmin,
      ownRepoSlug: 'exampleorg/digby',
      window: '7d',
      now: NOW,
      sessionRows: [
        // Plain interactive chat
        { session_id: 'c-chat', kind: 'run_spend', profile: 'chat', trigger_kind: 'user', cnt: 4, v: 0.8, cached: 0, last_at: '2026-12-29T09:00:00Z' },
        { session_id: 'c-chat', kind: 'run_tokens_in', profile: 'chat', trigger_kind: 'user', cnt: 4, v: 40_000, cached: 10_000, last_at: '2026-12-29T09:00:00Z' },
        { session_id: 'c-chat', kind: 'run_tokens_out', profile: 'chat', trigger_kind: 'user', cnt: 4, v: 5_000, cached: 0, last_at: '2026-12-29T09:00:00Z' },
        // Scheduled coding sub-session in Client App
        { session_id: 'c-sub', kind: 'run_spend', profile: 'coding', trigger_kind: 'schedule', cnt: 10, v: 4.5, cached: 0, last_at: '2026-12-29T10:00:00Z' },
        { session_id: 'c-sub', kind: 'run_tokens_in', profile: 'coding', trigger_kind: 'schedule', cnt: 10, v: 200_000, cached: 120_000, last_at: '2026-12-29T10:00:00Z' },
        { session_id: 'c-sub', kind: 'run_tokens_out', profile: 'coding', trigger_kind: 'schedule', cnt: 10, v: 20_000, cached: 0, last_at: '2026-12-29T10:00:00Z' },
        // Decision gate calls on c-sub
        { session_id: 'c-sub', kind: 'run_spend', profile: 'decision', trigger_kind: 'user', cnt: 12, v: 0.02, cached: 0, last_at: '2026-12-29T10:01:00Z' },
        { session_id: 'c-sub', kind: 'run_tokens_in', profile: 'decision', trigger_kind: 'user', cnt: 12, v: 8_000, cached: 0, last_at: '2026-12-29T10:01:00Z' },
        // Framework lane (only classified as 'framework' for admins)
        { session_id: 'c-fw', kind: 'run_spend', profile: 'coding', trigger_kind: 'machine', cnt: 3, v: 3.0, cached: 0, last_at: '2026-12-28T12:00:00Z' },
        { session_id: 'c-fw', kind: 'run_tokens_in', profile: 'coding', trigger_kind: 'machine', cnt: 3, v: 150_000, cached: 75_000, last_at: '2026-12-28T12:00:00Z' },
        { session_id: 'c-fw', kind: 'run_tokens_out', profile: 'coding', trigger_kind: 'machine', cnt: 3, v: 15_000, cached: 0, last_at: '2026-12-28T12:00:00Z' },
        // Named Agent thread
        { session_id: 'c-agent', kind: 'run_spend', profile: 'chat', trigger_kind: 'hook', cnt: 5, v: 1.2, cached: 0, last_at: '2026-12-29T08:00:00Z' },
        { session_id: 'c-agent', kind: 'run_tokens_in', profile: 'chat', trigger_kind: 'hook', cnt: 5, v: 50_000, cached: 0, last_at: '2026-12-29T08:00:00Z' },
        { session_id: 'c-agent', kind: 'run_tokens_out', profile: 'chat', trigger_kind: 'hook', cnt: 5, v: 6_000, cached: 0, last_at: '2026-12-29T08:00:00Z' },
        // Account-level Ambient Watch synthetic session
        { session_id: 'chatless-ambient-u1', kind: 'run_spend', profile: 'proactive', trigger_kind: 'schedule', cnt: 8, v: 0.05, cached: 0, last_at: '2026-12-29T07:00:00Z' },
        { session_id: 'chatless-ambient-u1', kind: 'run_tokens_in', profile: 'proactive', trigger_kind: 'schedule', cnt: 8, v: 25_000, cached: 0, last_at: '2026-12-29T07:00:00Z' },
        { session_id: 'chatless-ambient-u1', kind: 'run_tokens_out', profile: 'proactive', trigger_kind: 'schedule', cnt: 8, v: 2_000, cached: 0, last_at: '2026-12-29T07:00:00Z' },
      ],
      seriesRows: [
        { bucket: '2026-12-29T00:00:00Z', kind: 'run_spend', trigger_kind: 'user', profile: 'chat', cnt: 4, v: 0.8 },
        { bucket: '2026-12-29T00:00:00Z', kind: 'run_tokens_in', trigger_kind: 'user', profile: 'chat', cnt: 4, v: 40_000 },
        { bucket: '2026-12-29T00:00:00Z', kind: 'run_tokens_out', trigger_kind: 'user', profile: 'chat', cnt: 4, v: 5_000 },
        { bucket: '2026-12-29T00:00:00Z', kind: 'run_spend', trigger_kind: 'schedule', profile: 'coding', cnt: 10, v: 4.5 },
        { bucket: '2026-12-29T00:00:00Z', kind: 'run_tokens_in', trigger_kind: 'schedule', profile: 'coding', cnt: 10, v: 200_000 },
        { bucket: '2026-12-29T00:00:00Z', kind: 'run_tokens_out', trigger_kind: 'schedule', profile: 'coding', cnt: 10, v: 20_000 },
      ],
      surfaceRows: [
        { surface: 'embedding', session_id: null, bucket: '2026-12-29T00:00:00Z', cnt: 40, tokens_in: 100_000, tokens_cached: 0, tokens_out: 0, units: 0, bill_usd: 0.013 },
        { surface: 'web', session_id: null, bucket: '2026-12-29T00:00:00Z', cnt: 15, tokens_in: 0, tokens_cached: 0, tokens_out: 0, units: 15, bill_usd: 0.015 },
      ],
      modelRows: [
        { model: 'glm-5.3', kind: 'run_tokens_in', profile: null, cnt: 13, v: 350_000, cached: 195_000, estimated: false },
        { model: 'glm-5.3', kind: 'run_tokens_out', profile: null, cnt: 13, v: 35_000, cached: 0, estimated: false },
        { model: 'kimi-k3', kind: 'run_tokens_in', profile: null, cnt: 9, v: 90_000, cached: 10_000, estimated: false },
        { model: 'kimi-k3', kind: 'run_tokens_out', profile: null, cnt: 9, v: 11_000, cached: 0, estimated: false },
      ],
      chatsById: new Map([
        ['c-chat', makeChat({ id: 'c-chat', title: 'Quick question', userId: 'u2' })], // shared chat!
        ['c-sub', makeChat({ id: 'c-sub', title: 'Nightly build fix', projectId: 'p-app', hasCodingState: true, parentChatId: 'c-psup' })],
        ['c-fw', makeChat({ id: 'c-fw', title: 'Framework sweep', projectId: 'p-fw', hasCodingState: true })],
        ['c-agent', makeChat({ id: 'c-agent', title: 'Ops Assistant Home', namedAgentId: 'a1' })],
      ]),
      projectsById: new Map([
        ['p-fw', fwProj],
        ['p-app', appProj],
      ]),
      agentsById: new Map([
        ['a1', { id: 'a1', name: 'Ops Bot', emoji: null, status: 'active', proactiveEnabled: true }],
      ]),
      assistantsById: new Map(),
      schedulesByChatId: new Map([
        ['c-sub', { count: 2, shortestIntervalSec: 3600 }],
      ]),
      allowance: {
        kind: 'daily_free',
        limitUsd: 100,
        usedUsd: 9.57,
        remainingUsd: 90.43,
        resetsAt: '2026-12-30T00:00:00.000Z',
        balanceUsd: 25,
        planName: 'Free',
        exempt: false,
        billingEnabled: true,
      },
    };
  }

  it('produces complete entity, trigger, project, agent, session, and series breakdowns for a non-admin with strict Zero-Disclosure', () => {
    const report = buildUserUsageReport(baseInput(false));

    expect(report.window).toBe('7d');
    expect(report.series).toHaveLength(7);
    expect(report.totals.tokensIn).toBe(573_000); // 40k + 200k + 8k + 150k + 50k + 25k + 100k embedding
    expect(report.totals.tokensOut).toBe(48_000); // 5k + 20k + 15k + 6k + 2k
    expect(report.totals.tokensTotal).toBe(621_000);
    expect(report.totals.tokensCached).toBe(205_000);
    expect(report.totals.activeSchedulesCount).toBe(2);

    // Zero-Disclosure: NO models, NO harnessOverhead, NO 'framework' entity kind
    expect(report.byModel).toBeUndefined();
    expect(report.harnessOverhead).toBeUndefined();
    expect(report.byEntityKind.some((e) => e.kind === 'framework')).toBe(false);
    expect(JSON.stringify(report)).not.toMatch(/glm-5\.3|kimi-k3|deepseek|decisionCalls|reflectionRuns/i);

    // Ambient watch, memory_indexing, tools_media, sub_session, named_agent all surfaced!
    const kinds = new Set(report.byEntityKind.map((e) => e.kind));
    expect(kinds).toEqual(new Set(['sub_session', 'coding_session', 'memory_indexing', 'named_agent', 'chat', 'ambient_watch', 'tools_media']));

    // Named Agent rollup
    expect(report.byAgent).toHaveLength(1);
    expect(report.byAgent[0]).toMatchObject({ kind: 'named_agent', id: 'a1', name: 'Ops Bot', proactiveEnabled: true, tokensTotal: 56_000 });

    // Project rollup includes schedule counts & spend cap
    const appProj = report.byProject.find((p) => p.projectId === 'p-app');
    expect(appProj).toMatchObject({ name: 'Client App', activeSchedulesCount: 2, spendCapUsdPerDay: 25, supervisorChatId: 'c-psup' });

    // Shared chat flag + active schedule cadence preserved on session rows
    const subRow = report.sessions.find((s) => s.id === 'c-sub');
    expect(subRow).toMatchObject({ chatId: 'c-sub', entityKind: 'sub_session', activeScheduleCount: 2, scheduleCadenceSec: 3600, scheduledRuns: 10 });
    const chatRow = report.sessions.find((s) => s.id === 'c-chat');
    expect(chatRow).toMatchObject({ shared: true, interactiveRuns: 4 });
    const ambRow = report.sessions.find((s) => s.id === 'ambient_watch');
    expect(ambRow).toMatchObject({ chatId: null, entityKind: 'ambient_watch', tokensTotal: 27_000 });
  });

  it('exposes framework classification, byModel, and harnessOverhead strictly for ADMIN viewers', () => {
    const report = buildUserUsageReport(baseInput(true));

    expect(report.byEntityKind.some((e) => e.kind === 'framework')).toBe(true);
    const fwProj = report.byProject.find((p) => p.projectId === 'p-fw');
    expect(fwProj).toMatchObject({ name: 'Digby Framework', isFramework: true });

    expect(report.byModel).toBeDefined();
    expect(report.byModel!.map((m) => m.model)).toEqual(['glm-5.3', 'kimi-k3']);
    expect(report.byModel![0].tokensTotal).toBe(385_000);
    expect(report.byModel![0].cacheHitPct).toBeCloseTo(55.7, 1);

    expect(report.harnessOverhead).toMatchObject({
      decisionCalls: 12,
      decisionTokens: 8_000,
      decisionUsd: 0.02,
      reflectionRuns: 0,
    });
  });
});

describe('getUserUsageReport DB wiring', () => {
  it('issues user-scoped positional SQL queries and degrades gracefully when optional tables fail', async () => {
    dbMock.$queryRawUnsafe
      .mockResolvedValueOnce([
        { session_id: 'c1', kind: 'run_spend', profile: 'chat', trigger_kind: 'user', cnt: 2, v: 0.5, cached: 0, last_at: NOW },
        { session_id: 'c1', kind: 'run_tokens_in', profile: 'chat', trigger_kind: 'user', cnt: 2, v: 12_000, cached: 3_000, last_at: NOW },
        { session_id: 'c1', kind: 'run_tokens_out', profile: 'chat', trigger_kind: 'user', cnt: 2, v: 1_500, cached: 0, last_at: NOW },
      ])
      .mockResolvedValueOnce([
        { bucket: NOW, kind: 'run_spend', trigger_kind: 'user', profile: 'chat', cnt: 2, v: 0.5 },
        { bucket: NOW, kind: 'run_tokens_in', trigger_kind: 'user', profile: 'chat', cnt: 2, v: 12_000 },
        { bucket: NOW, kind: 'run_tokens_out', trigger_kind: 'user', profile: 'chat', cnt: 2, v: 1_500 },
      ])
      .mockRejectedValueOnce(new Error('usage_events missing')); // fail-open!

    dbMock.crossModelChat.findMany.mockResolvedValueOnce([
      {
        id: 'c1', title: 'Research thread', userId: 'u-regular', projectId: null,
        isSupervisor: false, isProjectSupervisor: false, parentChatId: null,
        namedAgentId: null, assistantId: null, ghostMode: false, archivedAt: null,
        updatedAt: NOW, codingState: null,
      },
    ]);
    dbMock.chatSchedule.findMany.mockResolvedValueOnce([
      { sessionId: 'c1', intervalSec: 3600 },
    ]);
    dbMock.user.findUnique.mockResolvedValueOnce({ usageExempt: false });

    const report = await getUserUsageReport(
      { id: 'u-regular', role: 'USER', email: 'user@example.test' },
      { window: 'today', now: NOW },
    );

    expect(report.window).toBe('today');
    expect(report.bucketUnit).toBe('hour');
    expect(report.totals.tokensTotal).toBe(13_500);
    expect(report.totals.usd).toBe(0.5);
    expect(report.byModel).toBeUndefined();
    expect(report.sessions).toHaveLength(1);
    expect(report.sessions[0]).toMatchObject({ id: 'c1', title: 'Research thread', entityKind: 'chat', activeScheduleCount: 1, scheduleCadenceSec: 3600 });
    expect(dbMock.chatSchedule.findMany).toHaveBeenCalledWith({
      where: { sessionId: { in: ['c1'] }, enabled: true },
      select: { sessionId: true, intervalSec: true },
    });

    // Verify userId was passed positionally ($1), never interpolated into SQL
    const [sql1, p1, , p3] = dbMock.$queryRawUnsafe.mock.calls[0];
    expect(sql1).toContain('c."userId" = $1');
    expect(sql1).not.toContain('u-regular');
    expect(p1).toBe('u-regular');
    expect(p3).toBe('chatless-ambient-u-regular');
  });
});

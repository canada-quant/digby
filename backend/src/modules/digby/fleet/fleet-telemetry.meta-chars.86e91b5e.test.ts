/**
 * REPLAY — ticket 86e91b5e "Fix post-deploy Quick-lane TTFT regression: p50 6,233 ms across 12 turns"
 * (2026-12-26).
 *
 * The ce42d501 pre-token split (leadRequestAtMs / requestToBeatMs — the harness-vs-provider TTFT split
 * on chat_foreground_budget / ux_ttft rows) was stamped on every chunked chat turn but could not be
 * READ: fleet-telemetry cut `latest[].meta` at TELEMETRY_META_CHARS (240), and jsonb sorts keys by
 * (length, name), so the 15-char split keys always sat past the cut (live reads 19:44–20:56Z: 0 of
 * 50 rows carried the substrings). `metaChars` lets a metrics read ask for a longer cut — clamped to
 * [TELEMETRY_META_CHARS, TELEMETRY_MAX_META_CHARS], default unchanged at 240.
 */
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/redis', () => ({ __esModule: true, default: { get: jest.fn(), set: jest.fn() } }));
const mockPrisma: any = {
  loopMetric: { findMany: jest.fn(async () => []) },
  pendingConfirmation: { findMany: jest.fn(async () => []) },
  crossModelChat: { findMany: jest.fn(async () => []) },
  appErrorLog: { count: jest.fn(async () => 0), findMany: jest.fn(async () => []) },
  userFeatureRequest: { count: jest.fn(async () => 0) },
};
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));
const mockQuery: jest.Mock = jest.fn(async () => []);
const mockOutcomes: jest.Mock = jest.fn(async () => ({ flag: null, buckets: [], byUnit: [], window: { total: 0, ok: 0, fail: 0, unlabeled: 0, rate: null } }));
const mockProbe: jest.Mock = jest.fn(async () => ({ status: 'healthy', checkedAt: '2026-12-26T21:00:00.000Z', frontendCode: 200, backendCode: 200, baseUrl: 'https://digby.ai', cached: false }));
jest.mock('./deploy-health', () => ({
  __esModule: true,
  ...jest.requireActual('./deploy-health'),
  probeDeployHealth: (...a: any[]) => mockProbe(...a),
}));
jest.mock('../platform/loop-metrics.service', () => ({
  __esModule: true,
  ...jest.requireActual('../platform/loop-metrics.service'),
  queryLoopMetrics: (...a: any[]) => mockQuery(...a),
  queryLoopMetricOutcomes: (...a: any[]) => mockOutcomes(...a),
  queryLoopMetricPayloadSizes: jest.fn(async () => []),
  queryLoopMetricLegs: jest.fn(async () => []),
  summarizeLoopMetrics: jest.fn(async () => []),
  recordLoopMetric: jest.fn(),
}));

import {
  clampTelemetryArgs,
  fleetTelemetry,
  TELEMETRY_MAX_META_CHARS,
  TELEMETRY_META_CHARS,
} from './fleet-telemetry';

const NOW = new Date('2026-12-26T21:00:00.000Z');

// A real chat_foreground_budget meta. jsonb returns keys in (length, name) order, so the fixture is
// built through that explicit sort: the 15-char split keys then sort past the 240-char cut, which
// is why they were unreadable.
function jsonbOrder(meta: Record<string, unknown>): Record<string, unknown> {
  const keys = Object.keys(meta).sort((a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0));
  return Object.fromEntries(keys.map((k) => [k, meta[k]]));
}

const QUICK_META = jsonbOrder({
  lane: 'quick', mode: 'single_thinking', armed: false, split: false, model: 'api-cql:Digby-Dart-1',
  chatId: '6613c0bb-425b-45eb-9c21-ffb300137db5', ttftMs: 5914, handoff: null, limited: true, modelMs: 0,
  profile: 'chat', verdict: 'done',
  lookupMs: 0, planLane: 'quick', settleMs: 7012,
  leadModel: 'api-cql:Digby-Dart-1', splitAtMs: null, synthetic: false,
  deadlineMs: 20000, fastAnswer: false, lookupsCut: 0, preModelMs: 5914, totalTools: 0,
  toolResults: 0, checkSkipped: false, modelBeatCut: false, researchTurn: false, wholeHandoff: false,
  answerBeatCut: false, followThrough: null, settleInBudget: true,
  firstByteBudget: false, leadRequestAtMs: 2200, requestToBeatMs: 3714,
  firstWordInTarget: false, lookupsHandedOver: 0, toolsBeforeSplit: 0,
});

async function readMetrics(extra: Record<string, unknown>) {
  mockPrisma.loopMetric.findMany.mockResolvedValue([
    { createdAt: new Date('2026-12-26T20:56:51.736Z'), sessionId: '6613c0bb-425b-45eb-9c21-ffb300137db5', runId: 'chat-1c2', value: 7012, unit: 'ms', meta: QUICK_META },
  ]);
  return fleetTelemetry({ view: 'metrics', kind: 'chat_foreground_budget', hours: 24, ...extra }, { userId: 'owner', now: NOW }) as any;
}

describe('86e91b5e · clampTelemetryArgs metaChars', () => {
  it('no metaChars asked ⇒ absent (the 240 default is untouched)', () => {
    const args: any = clampTelemetryArgs({ view: 'metrics', kind: 'chat_foreground_budget' });
    expect(args).toMatchObject({ view: 'metrics', kind: 'chat_foreground_budget' });
    expect(args).not.toHaveProperty('metaChars');
  });

  it('accepts a longer cut on view metrics and clamps to [240, TELEMETRY_MAX_META_CHARS]', () => {
    expect(clampTelemetryArgs({ view: 'metrics', kind: 'x', metaChars: 1200 })).toMatchObject({ metaChars: 1200 });
    expect(clampTelemetryArgs({ view: 'metrics', kind: 'x', metaChars: 5 })).toMatchObject({ metaChars: TELEMETRY_META_CHARS });
    expect(clampTelemetryArgs({ view: 'metrics', kind: 'x', metaChars: 999999 })).toMatchObject({ metaChars: TELEMETRY_MAX_META_CHARS });
    expect(TELEMETRY_MAX_META_CHARS).toBeGreaterThan(TELEMETRY_META_CHARS);
  });

  it('refuses metaChars on any other view and refuses a non-numeric value', () => {
    expect(clampTelemetryArgs({ view: 'boxes', metaChars: 1200 })).toMatchObject({ error: expect.stringContaining("view 'metrics' only") });
    expect(clampTelemetryArgs({ view: 'deploy', metaChars: 1200 })).toMatchObject({ error: expect.stringContaining("view 'metrics' only") });
    expect(clampTelemetryArgs({ view: 'metrics', kind: 'x', metaChars: 'lots' })).toMatchObject({ error: expect.stringContaining('metaChars must be a number') });
  });
});

describe('86e91b5e · the ce42d501 pre-token split is readable with metaChars (default cut unchanged)', () => {
  it('default read: meta cut at 240 hides leadRequestAtMs / requestToBeatMs; latestSample.metaChars says 240', async () => {
    const out = await readMetrics({});
    expect(out.latestSample).toMatchObject({ returned: 1, metaChars: TELEMETRY_META_CHARS });
    const meta: string = out.latest[0].meta;
    expect(meta.length).toBeLessThanOrEqual(TELEMETRY_META_CHARS + 1);
    expect(meta.endsWith('…')).toBe(true);
    expect(meta).not.toContain('leadRequestAtMs');
    expect(meta).not.toContain('requestToBeatMs');
    // ttftMs / modelMs sit inside the cut — that is how preModelMs was derived from platform telemetry.
    expect(meta).toContain('"ttftMs":5914');
    expect(meta).toContain('"modelMs":0');
  });

  it('metaChars=1200 returns the whole meta — the harness-vs-provider split is present and the 240 cut is gone', async () => {
    const out = await readMetrics({ metaChars: 1200 });
    expect(out.latestSample).toMatchObject({ returned: 1, metaChars: 1200 });
    const meta: string = out.latest[0].meta;
    expect(meta.endsWith('…')).toBe(false);
    expect(meta).toContain('"leadRequestAtMs":2200');
    expect(meta).toContain('"requestToBeatMs":3714');
    expect(meta).toContain('"preModelMs":5914');
    // the split sums back to the pre-token half of ttftMs
    expect(2200 + 3714).toBe(5914);
  });

  it('metaChars is clamped on the read path too (999999 ⇒ TELEMETRY_MAX_META_CHARS)', async () => {
    const out = await readMetrics({ metaChars: 999999 });
    expect(out.latestSample).toMatchObject({ metaChars: TELEMETRY_MAX_META_CHARS });
    expect(out.latest[0].meta).toContain('"leadRequestAtMs":2200');
  });
});

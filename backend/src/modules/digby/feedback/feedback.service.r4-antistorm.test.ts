/**
 * Regression pins for `feedback.service.ts`:
 *  1. Cross-type `adjudicatedMatch` returns `suppressed: 'adjudicated_class'`.
 *  2. Anti-storm rolling `regressionFingerprint` escape on `reopen_saturated`:
 *     - Persists bounded `seenRegressionFingerprints` (last 12) on the saturated row.
 *     - Scans ALL matching open+closed tickets for that fingerprint.
 *     - Guarantees <= 1 escape ticket per `(normalizedTitle, regressionFingerprint)`.
 *     - Strips NUL bytes (`\u0000`) cleanly.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

type StoredRow = {
  id: string;
  userId?: string | null;
  type: string;
  title: string;
  description: string;
  priority: number;
  source: string;
  status: string;
  adminNote: string | null;
  context: Record<string, any>;
  createdAt: Date;
  updatedAt: Date;
};

let rows: StoredRow[] = [];
let createSeq = 0;

function matchesWhere(r: StoredRow, where: any): boolean {
  if (!where) return true;
  if (typeof where.id === 'string' && r.id !== where.id) return false;
  if (typeof where.type === 'string' && r.type !== where.type) return false;
  if (typeof where.source === 'string' && r.source !== where.source) return false;
  if (where.source?.in && !where.source.in.includes(r.source)) return false;
  if (typeof where.status === 'string' && r.status !== where.status) return false;
  if (where.status?.in && !where.status.in.includes(r.status)) return false;
  if (where.createdAt?.gte && r.createdAt < where.createdAt.gte) return false;
  if (Array.isArray(where.AND)) {
    for (const clause of where.AND) {
      if (clause?.title?.contains && !r.title.toLowerCase().includes(String(clause.title.contains).toLowerCase())) {
        return false;
      }
      if (clause?.context?.path && clause.context.equals !== undefined) {
        let cur: any = r.context;
        for (const k of clause.context.path) cur = cur?.[k];
        if (cur !== clause.context.equals) return false;
      }
    }
  }
  return true;
}

const mockPrisma: any = {
  userFeatureRequest: {
    findMany: jest.fn(async ({ where, take }: any) =>
      rows
        .filter((r) => matchesWhere(r, where))
        .slice(0, typeof take === 'number' ? take : undefined)
        .map((r) => ({ ...r, context: JSON.parse(JSON.stringify(r.context ?? {})) })),
    ),
    findFirst: jest.fn(async ({ where }: any) => {
      const found = rows.find((r) => matchesWhere(r, where));
      return found ? { ...found, context: JSON.parse(JSON.stringify(found.context ?? {})) } : null;
    }),
    findUnique: jest.fn(async ({ where }: any) => {
      const found = rows.find((r) => r.id === where.id);
      return found ? { ...found, context: JSON.parse(JSON.stringify(found.context ?? {})) } : null;
    }),
    count: jest.fn(async ({ where }: any) => rows.filter((r) => matchesWhere(r, where)).length),
    create: jest.fn(async ({ data }: any) => {
      const created: StoredRow = {
        id: `fresh-${++createSeq}`,
        userId: data.userId ?? null,
        type: data.type,
        title: data.title,
        description: data.description,
        priority: data.priority ?? 2,
        source: data.source ?? 'agent',
        status: data.status ?? 'open',
        adminNote: data.adminNote ?? null,
        context: JSON.parse(JSON.stringify(data.context ?? {})),
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      rows.push(created);
      return { ...created };
    }),
    update: jest.fn(async ({ where, data }: any) => {
      const target = rows.find((r) => r.id === where.id)!;
      if (data.status !== undefined) target.status = data.status;
      if (data.priority !== undefined) target.priority = data.priority;
      if (data.description !== undefined) target.description = data.description;
      if (data.adminNote !== undefined) target.adminNote = data.adminNote;
      if (data.context !== undefined) target.context = JSON.parse(JSON.stringify(data.context));
      target.updatedAt = new Date();
      return { ...target, context: JSON.parse(JSON.stringify(target.context)) };
    }),
    updateMany: jest.fn(async () => ({ count: 0 })),
  },
};

jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('./ticket-dispatch.service', () => ({
  __esModule: true,
  drainOpenTicketsToLane: jest.fn(async () => ({ result: 'sent', batched: 0 })),
  releaseTicketDispatchClaim: jest.fn(async () => undefined),
}));
jest.mock('../../../middleware/error-handler', () => ({
  __esModule: true,
  AppError: class AppError extends Error {},
  asyncHandler: (fn: any) => fn,
  sendError: jest.fn(),
}));
jest.mock('../platform/loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: jest.fn(),
}));
jest.mock('./incident-twin', () => ({
  __esModule: true,
  findIncidentTwin: jest.fn(() => null),
  incidentTwinDedupeDisabled: jest.fn(() => false),
  incidentTwinStrictDisabled: jest.fn(() => false),
}));
jest.mock('./fix-state', () => ({
  __esModule: true,
  resolveTicketFixState: jest.fn(async () => ({ fixLive: false, reason: 'none' })),
}));

import { fileFeedbackTicket, SEEN_REGRESSION_FINGERPRINTS_MAX } from './feedback.service';

const TITLE = '[live-chat audit] answer quality below the bar';

function makeSaturatedClosedRow(over: Partial<StoredRow> = {}): StoredRow {
  return {
    id: 'saturated-old-1',
    userId: null,
    type: 'bug_report',
    title: TITLE,
    description: 'Historical answer quality regression.',
    priority: 2,
    source: 'agent',
    status: 'done',
    adminNote: null,
    context: {
      sessionId: 'live-chat-audit:answer_quality',
      occurrences: 10,
      reopenCount: 3,
      sightings: [],
    },
    createdAt: new Date(Date.now() - 10 * 24 * 3600_000),
    updatedAt: new Date(Date.now() - 3 * 24 * 3600_000),
    ...over,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  rows = [];
  createSeq = 0;
});

describe('feedback.service — cross-type adjudicated suppression & anti-storm fingerprint escape', () => {
  it('cross-type adjudicatedMatch returns suppressed: "adjudicated_class"', async () => {
    rows = [
      {
        id: 'adj-closed-1',
        userId: 'u1',
        type: 'general_feedback',
        title: 'Shared adjudicated incident title',
        description: 'Earlier sighting',
        priority: 1,
        source: 'agent',
        status: 'done',
        adminNote: 'ADJUDICATED + CLOSED: MODEL BEHAVIOR — no deterministic framework defect.',
        context: { adjudicatedClass: true, occurrences: 1, sightings: [] },
        createdAt: new Date(Date.now() - 2 * 24 * 3600_000),
        updatedAt: new Date(Date.now() - 24 * 3600_000),
      },
    ];
    const res = await fileFeedbackTicket({
      userId: 'u1',
      type: 'mishap',
      title: 'Shared adjudicated incident title',
      description: 'New cross-type sighting.',
      priority: 3,
      context: { sessionId: 'sess-1', role: 'agent' },
    });
    expect(res).toMatchObject({
      deduped: true,
      suppressed: 'adjudicated_class',
      ticket: { id: 'adj-closed-1' },
    });
    expect(mockPrisma.userFeatureRequest.create).not.toHaveBeenCalled();
  });

  it('saturated closed ticket + distinct regressionFingerprint mints <= 1 escape ticket across repeated nightly filings', async () => {
    rows = [makeSaturatedClosedRow()];

    const r1 = await fileFeedbackTicket({
      userId: null,
      type: 'bug_report',
      title: TITLE,
      description: 'Severe issues: incomplete 8, ungrounded 5 out of 17.',
      priority: 2,
      context: {
        source: 'live-chat-audit',
        signal: 'answer_quality',
        sessionId: 'live-chat-audit:answer_quality',
        regressionFingerprint: 'answer_quality:incomplete:2026-W52\u0000',
      },
    });
    expect(r1).toMatchObject({ deduped: false, ticket: { id: 'fresh-1' } });
    const satAfter1 = rows.find((r) => r.id === 'saturated-old-1')!;
    expect(satAfter1.context.seenRegressionFingerprints).toEqual(['answer_quality:incomplete:2026-W52']);
    const fresh1 = rows.find((r) => r.id === 'fresh-1')!;
    expect(fresh1.context.regressionFingerprint).toBe('answer_quality:incomplete:2026-W52');
    expect(fresh1.context.escapedFromSaturatedTicketId).toBe('saturated-old-1');

    const r2 = await fileFeedbackTicket({
      userId: null,
      type: 'bug_report',
      title: TITLE,
      description: 'Night 2 same week.',
      priority: 2,
      context: {
        source: 'live-chat-audit',
        signal: 'answer_quality',
        sessionId: 'live-chat-audit:answer_quality',
        regressionFingerprint: 'answer_quality:incomplete:2026-W52',
      },
    });
    expect(r2).toMatchObject({ deduped: true, ticket: { id: 'fresh-1' } });
    expect(rows).toHaveLength(2);

    fresh1.status = 'done';
    fresh1.updatedAt = new Date(Date.now() - 5000);
    satAfter1.updatedAt = new Date();
    rows.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());

    const r3 = await fileFeedbackTicket({
      userId: null,
      type: 'bug_report',
      title: TITLE,
      description: 'Night 3 same fingerprint after escape ticket closed.',
      priority: 2,
      context: {
        source: 'live-chat-audit',
        signal: 'answer_quality',
        sessionId: 'live-chat-audit:answer_quality',
        regressionFingerprint: 'answer_quality:incomplete:2026-W52',
      },
    });
    expect(r3).toMatchObject({ deduped: true, suppressed: 'reopen_saturated', ticket: { id: 'saturated-old-1' } });
    expect(rows).toHaveLength(2);
  });

  it('caps seenRegressionFingerprints at SEEN_REGRESSION_FINGERPRINTS_MAX (12) and blocks escape when another closed row already holds the fingerprint', async () => {
    const existing12 = Array.from({ length: SEEN_REGRESSION_FINGERPRINTS_MAX }, (_, i) => `answer_quality:incomplete:2026-W${String(i + 1).padStart(2, '0')}`);
    rows = [
      makeSaturatedClosedRow({
        id: 'sat-cap',
        context: {
          sessionId: 'live-chat-audit:answer_quality',
          occurrences: 20,
          reopenCount: 3,
          sightings: [],
          seenRegressionFingerprints: existing12,
        },
      }),
      makeSaturatedClosedRow({
        id: 'other-closed-with-fp',
        updatedAt: new Date(Date.now() - 10_000),
        context: {
          sessionId: 'live-chat-audit:answer_quality',
          occurrences: 2,
          reopenCount: 1,
          sightings: [],
          regressionFingerprint: 'answer_quality:ungrounded:2026-W51',
        },
      }),
    ];

    const rBlocked = await fileFeedbackTicket({
      userId: null,
      type: 'bug_report',
      title: TITLE,
      description: 'Duplicate week fingerprint held by sibling closed row.',
      priority: 2,
      context: {
        source: 'live-chat-audit',
        signal: 'answer_quality',
        sessionId: 'live-chat-audit:answer_quality',
        regressionFingerprint: 'answer_quality:ungrounded:2026-W51',
      },
    });
    expect(rBlocked).toMatchObject({ deduped: true, suppressed: 'reopen_saturated', ticket: { id: 'sat-cap' } });
    expect(rows).toHaveLength(2);
    const satRow = rows.find((r) => r.id === 'sat-cap')!;
    expect(satRow.context.seenRegressionFingerprints).toHaveLength(SEEN_REGRESSION_FINGERPRINTS_MAX);
    expect(satRow.context.seenRegressionFingerprints.at(-1)).toBe('answer_quality:ungrounded:2026-W51');
  });

  it('strips NUL bytes and caps length on context.regressionFingerprint on direct non-escape ticket creation (22P05 guard)', async () => {
    rows = [];
    const res = await fileFeedbackTicket({
      userId: null,
      type: 'bug_report',
      title: 'Brand new nightly regression title',
      description: 'Direct fresh creation carrying NUL bytes in regressionFingerprint.',
      priority: 2,
      context: {
        source: 'live-chat-audit',
        signal: 'answer_quality',
        regressionFingerprint: `aq\u0000:direct:${'x'.repeat(150)}`,
        seenRegressionFingerprints: ['fp\u0000:one', '\u0000   '],
      },
    });
    expect(res).toMatchObject({ deduped: false });
    expect(rows).toHaveLength(1);
    const createdFp = String(rows[0].context.regressionFingerprint);
    expect(createdFp).not.toContain('\u0000');
    expect(createdFp.startsWith('aq:direct:')).toBe(true);
    expect(createdFp.length).toBeLessThanOrEqual(120);
    expect(rows[0].context.seenRegressionFingerprints).toEqual(['fp:one']);
  });
});

/**
 * Referenced-ticket-ID dedup tests:
 *   1. `extractReferencedTicketId` catches single-ticket wrapper filings across
 *      parenthetical, prefixed, trailing-dash, and body-only wrapper forms.
 *   2. Never over-collapses multi-ticket summaries, dependency/follow-up
 *      tickets, or commit SHAs / non-ticket IDs.
 *   3. `fileFeedbackTicket` bumps an existing open agent ticket and links
 *      read-only against an existing open user ticket without mutating it.
 */

const mockFindMany: jest.Mock<any, any> = jest.fn(async () => []);
const mockFindFirst: jest.Mock<any, any> = jest.fn(async () => null);
const mockCreate: jest.Mock<any, any> = jest.fn(async (arg: any) => ({ id: 'new-ticket-id', ...arg.data }));
const mockUpdate: jest.Mock<any, any> = jest.fn(async (arg: any) => ({ id: arg.where.id, ...arg.data }));
const mockCount: jest.Mock<any, any> = jest.fn(async () => 0);

jest.mock('../../../config/env', () => ({ __esModule: true, env: { NODE_ENV: 'test' } }));
jest.mock('../../../config/redis', () => ({ __esModule: true, default: {} }));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    userFeatureRequest: {
      findMany: (...a: any[]) => mockFindMany(...a),
      findFirst: (...a: any[]) => mockFindFirst(...a),
      create: (...a: any[]) => mockCreate(...a),
      update: (...a: any[]) => mockUpdate(...a),
      count: (...a: any[]) => mockCount(...a),
    },
  },
}));
jest.mock('../../digby/platform/loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: jest.fn(),
  LOOP_METRIC_KINDS: {},
}));
jest.mock('./ticket-dispatch.service', () => ({
  __esModule: true,
  kickTicketDrain: jest.fn(),
  ticketOwnerScopeAllowed: jest.fn(() => true),
}));

import { extractReferencedTicketId } from './ticket-ref-dedup';
import { fileFeedbackTicket } from './feedback.service';

describe('extractReferencedTicketId', () => {
  it('extracts parenthetical, prefixed, and trailing single-ticket wrappers', () => {
    expect(extractReferencedTicketId('Fix email read direction (ticket a1b2c3d4)')).toBe('a1b2c3d4');
    expect(extractReferencedTicketId('ticket b2c3d4e5: add display name setting')).toBe('b2c3d4e5');
    expect(extractReferencedTicketId('Action-verifier narration gap — ticket c3d4e5f6')).toBe('c3d4e5f6');
    expect(extractReferencedTicketId(
      'Follow up on open bug',
      'Escalating for ticket d4e5f6a7-1111-4000-8000-000000000001 which is still open.',
    )).toBe('d4e5f6a7-1111-4000-8000-000000000001');
  });

  it('prefers full UUID over its 8-hex prefix when both appear', () => {
    expect(extractReferencedTicketId(
      'Fix bug (ticket a1b2c3d4)',
      'Refers to ticket a1b2c3d4-2222-4000-8000-000000000001.',
    )).toBe('a1b2c3d4-2222-4000-8000-000000000001');
  });

  it('returns null for multi-ticket summaries, dependency/follow-up frames, and non-ticket IDs', () => {
    expect(extractReferencedTicketId('Rollup of ticket a1b2c3d4 and ticket b2c3d4e5')).toBeNull();
    expect(extractReferencedTicketId('Follow-up to ticket a1b2c3d4')).toBeNull();
    expect(extractReferencedTicketId('Blocked on ticket a1b2c3d4')).toBeNull();
    expect(extractReferencedTicketId('Depends on ticket a1b2c3d4')).toBeNull();
    expect(extractReferencedTicketId('Fix commit a1b2c3d4 in chat b2c3d4e5')).toBeNull();
  });
});

describe('fileFeedbackTicket referenced-ticket-ID dedup', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockFindMany.mockResolvedValue([]);
    mockFindFirst.mockResolvedValue(null);
    mockCount.mockResolvedValue(0);
  });

  it('bumps an existing open agent ticket instead of creating a duplicate', async () => {
    const existingAgent = {
      id: 'a1b2c3d4-0000-4000-8000-000000000001',
      source: 'agent',
      userId: 'u-admin',
      priority: 2,
      title: 'Original bug report',
      description: 'Original details',
      context: { occurrences: 1 },
      status: 'open',
    };
    mockFindMany
      .mockResolvedValueOnce([]) // exact pass
      .mockResolvedValueOnce([existingAgent]); // referenced-ticket pass
    mockUpdate.mockResolvedValueOnce({ ...existingAgent, priority: 3 });

    const res = await fileFeedbackTicket({
      userId: 'u-admin',
      type: 'enhancement',
      title: 'Dispatch work for original bug (ticket a1b2c3d4)',
      description: 'Wrapping ticket a1b2c3d4 for dispatch',
      priority: 2,
      context: { sessionId: 'sup-1', surface: 'chat' },
    });

    expect('deduped' in res && res.deduped).toBe(true);
    if ('ticket' in res) expect(res.ticket.id).toBe(existingAgent.id);
    expect(mockCreate).not.toHaveBeenCalled();
    expect(mockUpdate).toHaveBeenCalledTimes(1);
  });

  it('links read-only against an existing open USER ticket without mutating the user row', async () => {
    const existingUser = {
      id: 'b2c3d4e5-0000-4000-8000-000000000002',
      source: 'user',
      userId: 'u-owner',
      priority: 2,
      title: 'User submitted bug',
      description: 'User details',
      context: {},
      status: 'open',
    };
    mockFindMany
      .mockResolvedValueOnce([]) // exact pass
      .mockResolvedValueOnce([existingUser]); // referenced-ticket pass

    const res = await fileFeedbackTicket({
      userId: 'u-owner',
      type: 'enhancement',
      title: 'Handle user bug (ticket b2c3d4e5)',
      description: 'Escalating ticket b2c3d4e5',
      context: { sessionId: 'sup-1', surface: 'chat' },
    });

    expect('deduped' in res && res.deduped).toBe(true);
    if ('duplicateOf' in res) expect(res.duplicateOf).toBe(existingUser.id);
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        status: 'done',
        context: expect.objectContaining({ duplicateOf: existingUser.id, autoDispatch: false }),
      }),
    }));
  });

  it('never bumps another tenant agent ticket (cross-tenant isolation)', async () => {
    const otherTenantAgent = {
      id: 'c3d4e5f6-0000-4000-8000-000000000003',
      source: 'agent',
      userId: 'u-other-tenant',
      priority: 2,
      title: 'Other tenant ticket',
      description: 'Private details',
      context: { occurrences: 1 },
      status: 'open',
    };
    mockFindMany
      .mockResolvedValueOnce([]) // exact pass
      .mockResolvedValueOnce([otherTenantAgent]); // even if a mock returned a foreign row

    const res = await fileFeedbackTicket({
      userId: 'u-attacker',
      type: 'enhancement',
      title: 'Wrap foreign ticket (ticket c3d4e5f6)',
      description: 'Attempting to reference ticket c3d4e5f6',
      priority: 3,
      context: { sessionId: 'sup-attacker', surface: 'chat' },
    });

    // Query itself scopes to caller's userId or null, AND handler refuses foreign owner.
    const refQueryWhere = mockFindMany.mock.calls[1][0].where;
    expect(refQueryWhere.OR).toEqual([{ userId: 'u-attacker' }, { userId: null }]);
    expect(mockUpdate).not.toHaveBeenCalled();
    expect('deduped' in res && res.deduped).toBe(false);
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });
});

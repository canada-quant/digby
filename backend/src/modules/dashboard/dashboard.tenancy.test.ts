/**
 * Dashboard tenancy (audit 2026-11-10, P0): `GET /api/dashboard/activities`
 * used to return the GLOBAL activity table — every user's name and e-mail — to
 * any signed-in account, and `/stats` counted every tenant's rows.
 *
 * Pins the fixed posture:
 *  - the default feed is the CALLER's rows only (two users: A never sees B);
 *  - an ADMIN may ask for the global feed with `?scope=all`;
 *  - a non-admin asking for `scope=all` is refused before any query;
 *  - `/stats` scopes the tenant-owned counts the same way.
 *
 * Prisma is mocked with a tiny in-memory filter so the assertions are about
 * the returned rows, not merely the `where` argument: the old (global) service
 * fails the first test because the mock would hand it B's row too.
 */

jest.mock('../../config/database', () => {
  const activities: any[] = [
    { id: 'act-a', userId: 'u-a', action: 'created', user: { id: 'u-a', name: 'A', email: 'a@example.com' } },
    { id: 'act-b', userId: 'u-b', action: 'created', user: { id: 'u-b', name: 'B', email: 'b@example.com' } },
  ];
  // Each tenant-owned table has its own rows so /stats assertions are real.
  const ownedRows: Record<string, any[]> = {
    aIChat: [{ userId: 'u-a' }, { userId: 'u-a' }, { userId: 'u-b' }],
    content: [{ userId: 'u-a', status: 'PUBLISHED' }, { userId: 'u-b', status: 'DRAFT' }],
    cRMContact: [{ userId: 'u-b' }],
    kanbanBoard: [{ userId: 'u-a' }],
  };
  const countOwned = (table: string) => jest.fn(async ({ where }: any) =>
    ownedRows[table].filter((r) => (!where?.userId || r.userId === where.userId)
      && (!where?.status || r.status === where.status)).length);

  const db: any = {
    activity: {
      findMany: jest.fn(async (args: any) => {
        const rows = args?.where?.userId
          ? activities.filter((a) => a.userId === args.where.userId)
          : activities;
        return rows.slice(0, args?.take ?? rows.length);
      }),
    },
    user: { count: jest.fn(async () => 2) },
    aIChat: { count: countOwned('aIChat') },
    content: { count: countOwned('content') },
    cRMContact: { count: countOwned('cRMContact') },
    kanbanBoard: { count: countOwned('kanbanBoard') },
  };
  return { __esModule: true, default: db };
});

jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import prisma from '../../config/database';
import { getStats, getRecentActivities } from './dashboard.controller';
import dashboardService from './dashboard.service';

const mockDb = prisma as any;

const mkReq = (user: any, query: Record<string, string> = {}): any => ({ user, query });
const mkRes = (): any => {
  const res: any = {
    statusCode: 200,
    body: undefined as any,
    status: jest.fn((c: number) => { res.statusCode = c; return res; }),
    json: jest.fn((b: any) => { res.body = b; return res; }),
  };
  return res;
};

const USER_A = { id: 'u-a', role: 'USER', email: 'a@example.com' };
const USER_B = { id: 'u-b', role: 'USER', email: 'b@example.com' };
const ADMIN = { id: 'u-admin', role: 'ADMIN', email: 'admin@example.com' };

beforeEach(() => {
  jest.clearAllMocks();
});

describe('GET /api/dashboard/activities tenancy', () => {
  it('defaults to the caller own feed — user A never sees user B', async () => {
    const res = mkRes();
    await getRecentActivities(mkReq(USER_A), res, jest.fn());

    expect(res.statusCode).toBe(200);
    expect(res.body.data.map((a: any) => a.id)).toEqual(['act-a']);
    expect(JSON.stringify(res.body)).not.toContain('b@example.com');
    expect(mockDb.activity.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { userId: 'u-a' } }));
  });

  it('an ADMIN with ?scope=all sees both users (and the query carries no userId filter)', async () => {
    const res = mkRes();
    await getRecentActivities(mkReq(ADMIN, { scope: 'all' }), res, jest.fn());

    expect(res.statusCode).toBe(200);
    expect(res.body.data.map((a: any) => a.id)).toEqual(['act-a', 'act-b']);
    expect(mockDb.activity.findMany.mock.calls[0][0].where).toBeUndefined();
  });

  it('a non-admin asking for ?scope=all is refused before any query', async () => {
    const res = mkRes();
    await getRecentActivities(mkReq(USER_A, { scope: 'all' }), res, jest.fn());

    expect(res.statusCode).toBe(403);
    expect(res.body).toEqual({ error: 'Forbidden: admin access required' });
    expect(mockDb.activity.findMany).not.toHaveBeenCalled();
  });

  it('user B sees only B (the mirror of the first test)', async () => {
    const res = mkRes();
    await getRecentActivities(mkReq(USER_B), res, jest.fn());
    expect(res.body.data.map((a: any) => a.id)).toEqual(['act-b']);
  });
});

describe('GET /api/dashboard/stats tenancy', () => {
  it('counts only the caller-owned rows by default', async () => {
    const res = mkRes();
    await getStats(mkReq(USER_A), res, jest.fn());

    expect(res.statusCode).toBe(200);
    expect(res.body.data.chats.total).toBe(2);      // A's two chats, not B's
    expect(res.body.data.content.total).toBe(1);
    expect(res.body.data.content.published).toBe(1);
    expect(res.body.data.crm.contacts).toBe(0);    // the only contact is B's
    expect(res.body.data.kanban.boards).toBe(1);
    // The user counts stay instance-wide by design (a number, no tenant rows).
    expect(res.body.data.users.total).toBe(2);
  });

  it('an ADMIN with ?scope=all sees the instance-wide counts', async () => {
    const res = mkRes();
    await getStats(mkReq(ADMIN, { scope: 'all' }), res, jest.fn());

    expect(res.body.data.chats.total).toBe(3);
    expect(res.body.data.content.total).toBe(2);
    expect(res.body.data.crm.contacts).toBe(1);
  });

  it('a non-admin asking for ?scope=all is refused', async () => {
    const res = mkRes();
    await getStats(mkReq(USER_A, { scope: 'all' }), res, jest.fn());
    expect(res.statusCode).toBe(403);
    expect(mockDb.aIChat.count).not.toHaveBeenCalled();
  });
});

/**
 * FAIL-CLOSED scope (independent review 2026-11-11, PR #15 F3).
 *
 * The tenancy fix depended on `where: { userId }` actually narrowing the read.
 * It does NOT when the id is missing: Prisma DROPS an `undefined` value from a
 * `where`, so `{ userId: undefined }` is the SAME query as `{}` — every row,
 * i.e. the instance-wide leak this suite exists to prevent, restored by an
 * absent caller. Both handlers must therefore refuse before any query runs, and
 * the service must throw rather than fall back to the broad read.
 *
 * These cases were missing when the fix landed, so the next refactor that
 * dropped an auth guard would have reopened the leak silently.
 */
describe('missing caller id is refused, never widened to the instance feed', () => {
  it('activities: no req.user ⇒ 401 and NO query is made', async () => {
    const res = mkRes();
    await getRecentActivities(mkReq(undefined), res, jest.fn());

    expect(res.statusCode).toBe(401);
    expect(res.body).toEqual({ error: 'Unauthorized' });
    expect(mockDb.activity.findMany).not.toHaveBeenCalled();
  });

  it('activities: an empty-string id is treated as missing (not as a user)', async () => {
    const res = mkRes();
    await getRecentActivities(mkReq({ id: '   ', role: 'USER' }), res, jest.fn());

    expect(res.statusCode).toBe(401);
    expect(mockDb.activity.findMany).not.toHaveBeenCalled();
  });

  it('stats: no req.user ⇒ 401 and NO query is made', async () => {
    const res = mkRes();
    await getStats(mkReq(undefined), res, jest.fn());

    expect(res.statusCode).toBe(401);
    expect(res.body).toEqual({ error: 'Unauthorized' });
    expect(mockDb.aIChat.count).not.toHaveBeenCalled();
    expect(mockDb.activity.findMany).not.toHaveBeenCalled();
  });

  it('stats: an empty-string id is treated as missing too', async () => {
    const res = mkRes();
    await getStats(mkReq({ id: '', role: 'USER' }), res, jest.fn());
    expect(res.statusCode).toBe(401);
    expect(mockDb.aIChat.count).not.toHaveBeenCalled();
  });

  /**
   * The service half of the same guarantee. Reaching the service directly (a
   * future caller that forgets the controller) must THROW, not degrade to an
   * unscoped read — the throw is what makes the failure loud.
   */
  it('the service itself throws on a missing/blank userId instead of reading every row', async () => {
    for (const bad of ['', '   ', undefined as any]) {
      await expect(dashboardService.getStats(bad, false)).rejects.toThrow(/userId is required/i);
      await expect(dashboardService.getRecentActivities(bad, 10, false)).rejects.toThrow(/userId is required/i);
    }
    // …and no scoped read happened on the way to those throws.
    expect(mockDb.aIChat.count).not.toHaveBeenCalled();
    expect(mockDb.activity.findMany).not.toHaveBeenCalled();
  });

  it('scope=all still works with no id (the admin view is instance-wide by definition)', async () => {
    const res = mkRes();
    await getStats(mkReq(ADMIN, { scope: 'all' }), res, jest.fn());
    expect(res.statusCode).toBe(200);
    expect(res.body.data.chats.total).toBe(3);
  });
});

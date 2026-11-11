import prisma from '../../config/database';

/**
 * Dashboard statistics and activity feed.
 *
 * TENANCY (audit 2026-11-10, P0): both reads used to be instance-wide. The
 * activity feed included every user's name + e-mail and the counts covered
 * every tenant's rows, so any signed-in account could read the whole instance's
 * activity. Both now default to the CALLER's rows; an admin may ask for the
 * instance-wide view with `scope=all` (the route/controller gates that on
 * `isAdminViewer`).
 */
export class DashboardService {
  /**
   * Assert the caller's scope is real before any query runs.
   *
   * WHY (review 2026-11-11, PR #15): `{ userId }` with `userId === undefined` is
   * DROPPED by Prisma's where-builder — it does not match "no user", it matches
   * EVERY row. So a missing caller id silently turns the tenant-scoped read back
   * into the instance-wide one this PR exists to close. Failing closed here means
   * an absent id is an ERROR, never a broader read.
   */
  private assertScope(userId: string | null | undefined, scopeAll: boolean): string {
    if (scopeAll) return String(userId ?? '');
    if (typeof userId !== 'string' || userId.trim() === '') {
      throw new Error('dashboard: a userId is required for the caller-scoped view (refusing to fall back to the instance-wide feed)');
    }
    return userId;
  }

  /**
   * Get dashboard statistics. `scopeAll` is the admin-only instance-wide view;
   * the default is the caller's own rows.
   */
  async getStats(userId: string, scopeAll = false) {
    const scopedUserId = this.assertScope(userId, scopeAll);
    // Users are an INSTANCE fact, not a per-user resource: "how many accounts
    // exist" has no owner-scoped meaning, so the user counts stay global (they
    // carry no PII — a number). Every tenant-owned resource below is scoped.
    const ownedBy = scopeAll ? {} : { userId: scopedUserId };

    const [
      totalUsers,
      activeUsers,
      totalChats,
      totalContent,
      publishedContent,
      totalContacts,
      totalBoards,
    ] = await Promise.all([
      // Total users (not deleted)
      prisma.user.count({
        where: { deletedAt: null },
      }),

      // Active users (created in last 30 days)
      prisma.user.count({
        where: {
          deletedAt: null,
          createdAt: {
            gte: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
          },
        },
      }),

      // Total AI chats
      prisma.aIChat.count({ where: ownedBy }),

      // Total content
      prisma.content.count({ where: ownedBy }),

      // Published content
      prisma.content.count({
        where: { ...ownedBy, status: 'PUBLISHED' },
      }),

      // Total CRM contacts
      prisma.cRMContact.count({ where: ownedBy }),

      // Total Kanban boards
      prisma.kanbanBoard.count({ where: ownedBy }),
    ]);

    return {
      users: {
        total: totalUsers,
        active: activeUsers,
      },
      chats: {
        total: totalChats,
      },
      content: {
        total: totalContent,
        published: publishedContent,
      },
      crm: {
        contacts: totalContacts,
      },
      kanban: {
        boards: totalBoards,
      },
    };
  }

  /**
   * Get recent activities. Defaults to the caller's own feed; `scopeAll` is
   * the admin-only instance-wide feed.
   */
  async getRecentActivities(userId: string, limit: number = 10, scopeAll = false) {
    const scopedUserId = this.assertScope(userId, scopeAll);
    const activities = await prisma.activity.findMany({
      ...(scopeAll ? {} : { where: { userId: scopedUserId } }),
      take: limit,
      orderBy: { createdAt: 'desc' },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            email: true,
          },
        },
      },
    });

    return activities;
  }
}

export default new DashboardService();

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
   * Get dashboard statistics. `scopeAll` is the admin-only instance-wide view;
   * the default is the caller's own rows.
   */
  async getStats(userId: string, scopeAll = false) {
    // Users are an INSTANCE fact, not a per-user resource: "how many accounts
    // exist" has no owner-scoped meaning, so the user counts stay global (they
    // carry no PII — a number). Every tenant-owned resource below is scoped.
    const ownedBy = scopeAll ? {} : { userId };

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
    const activities = await prisma.activity.findMany({
      ...(scopeAll ? {} : { where: { userId } }),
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

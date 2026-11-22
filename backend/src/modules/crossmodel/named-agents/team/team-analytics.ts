/**
 * SUP-6 team agents — USAGE ANALYTICS, derived from records the platform
 * already keeps (nothing new is logged to build them), over the last 7 or 30
 * days:
 *
 *   runs, tokens, cost   loop_metrics run_spend (one row per finished turn; its
 *                        value is the turn's USD) and run_tokens_in / _out,
 *                        read over the agent's chats — the owner's
 *                        conversations and every member's own thread. A row is
 *                        attributed to meta.billUserId (CHAT-14 / SUP-6), else
 *                        to the chat's owner.
 *   hand-offs            the agent.handoff audit rows (activities) of the
 *                        people involved.
 *   approvals            pending_confirmations staged in the agent's chats:
 *                        asked, and approved (consumed). Owner-account cards
 *                        (a member's request on an app the owner lent) are on
 *                        the owner's home conversation and counted apart.
 *   findings handled     SUP-5 findings marked done or dismissed (team view).
 *   learnings            proposed by a member's run, and approved.
 *
 * SCOPE: managers and the owner see the whole team, per member; a
 * collaborator sees only their own numbers (scope 'self' — every query is cut
 * to their own thread and their own rows). COUNTS ONLY: no message, mail or
 * document content is read or returned.
 */

import prisma from '../../../../config/database';
import { displayNames } from './team-learnings';
import { normalizeDefaultRole, TEAM_LIMITS, type TeamRole } from './team-limits';

export interface AnalyticsTotals {
  runs: number;
  activeMembers: number;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  /** At least one run carried a non-zero cost (self-hosted models often have no price). */
  costKnown: boolean;
  handoffs: number;
  approvalsAsked: number;
  approvalsApproved: number;
  /** Team view only: owner-account approval cards (asked / approved). */
  ownerAccountApprovals?: { asked: number; approved: number };
  /** Team view only: SUP-5 findings marked done or dismissed. */
  findingsHandled?: number;
  learningsProposed: number;
  learningsApproved: number;
}

export interface AnalyticsMemberRow {
  userId: string;
  name: string;
  /** Their role now; 'former' = no longer on the agent. */
  role: TeamRole | 'former';
  runs: number;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  handoffs: number;
  approvalsAsked: number;
  approvalsApproved: number;
  learningsProposed: number;
  learningsApproved: number;
}

export interface AgentAnalytics {
  agentId: string;
  days: number;
  since: Date;
  scope: 'team' | 'self';
  totals: AnalyticsTotals;
  members: AnalyticsMemberRow[];
}

const emptyRow = (userId: string, name: string, role: AnalyticsMemberRow['role']): AnalyticsMemberRow => ({
  userId, name, role, runs: 0, tokensIn: 0, tokensOut: 0, costUsd: 0, handoffs: 0, approvalsAsked: 0, approvalsApproved: 0, learningsProposed: 0, learningsApproved: 0,
});

const OWNER_CARD = /^Team agent /;

export function normalizeWindow(days: unknown): number {
  const n = Number(days);
  return (TEAM_LIMITS.analyticsWindows as readonly number[]).includes(n) ? n : 7;
}

/**
 * The analytics of one agent. `viewer` is the caller; `team` = they may see
 * the whole team (owner / manager), else only their own numbers.
 */
export async function agentAnalytics(
  agent: { id: string; ownerId: string },
  viewer: { id: string; team: boolean },
  daysRaw: unknown,
  now: Date = new Date(),
): Promise<AgentAnalytics> {
  const days = normalizeWindow(daysRaw);
  const since = new Date(now.getTime() - days * 86_400_000);
  const self = !viewer.team;
  const chats = await prisma.crossModelChat.findMany({
    where: { namedAgentId: agent.id, ...(self ? { userId: viewer.id } : {}) },
    select: { id: true, userId: true },
    take: 1_000,
  }) as Array<{ id: string; userId: string }>;
  const chatOwner = new Map(chats.map((c) => [c.id, c.userId]));
  const chatIds = [...chatOwner.keys()];

  const [grants, team] = await Promise.all([
    prisma.namedAgentMember.findMany({ where: { agentId: agent.id }, select: { userId: true, role: true }, take: TEAM_LIMITS.membersMax }) as Promise<Array<{ userId: string; role: string }>>,
    prisma.namedAgentTeam.findUnique({ where: { agentId: agent.id }, select: { defaultRole: true } }) as Promise<{ defaultRole: string } | null>,
  ]);
  const grantRole = new Map(grants.map((g) => [g.userId, g.role]));
  const roleOf = (userId: string): AnalyticsMemberRow['role'] => {
    if (userId === agent.ownerId) return 'owner';
    const g = grantRole.get(userId);
    if (g === 'manager' || g === 'collaborator') return g;
    return normalizeDefaultRole(team?.defaultRole) === 'collaborator' ? 'collaborator' : 'former';
  };

  const rows = new Map<string, AnalyticsMemberRow>();
  const row = (userId: string) => {
    let r = rows.get(userId);
    if (!r) { r = emptyRow(userId, '', roleOf(userId)); rows.set(userId, r); }
    return r;
  };
  if (self) row(viewer.id);
  else {
    row(agent.ownerId);
    for (const g of grants) row(g.userId);
  }

  // Runs, tokens and cost — attributed to whom each turn billed.
  let costKnown = false;
  if (chatIds.length) {
    const metrics = await prisma.loopMetric.findMany({
      where: { sessionId: { in: chatIds }, kind: { in: ['run_spend', 'run_tokens_in', 'run_tokens_out'] }, createdAt: { gte: since } },
      select: { sessionId: true, kind: true, value: true, meta: true },
      take: 50_000,
    }) as Array<{ sessionId: string | null; kind: string; value: number | null; meta: unknown }>;
    for (const m of metrics) {
      const billed = m.meta && typeof m.meta === 'object' ? (m.meta as Record<string, unknown>).billUserId : null;
      const who = typeof billed === 'string' && billed ? billed : chatOwner.get(String(m.sessionId));
      if (!who || (self && who !== viewer.id)) continue;
      const r = row(who);
      const v = Number(m.value) || 0;
      if (m.kind === 'run_spend') {
        r.runs += 1;
        r.costUsd += v;
        if (v > 0) costKnown = true;
      } else if (m.kind === 'run_tokens_in') r.tokensIn += v;
      else r.tokensOut += v;
    }
  }

  // Hand-offs (the audit rows of the people involved).
  const people = self ? [viewer.id] : [...new Set([agent.ownerId, ...grants.map((g) => g.userId), ...chats.map((c) => c.userId)])];
  const handoffs = await prisma.activity.findMany({
    where: { userId: { in: people }, action: 'agent.handoff', createdAt: { gte: since }, metadata: { path: ['agentId'], equals: agent.id } },
    select: { userId: true },
    take: 10_000,
  }) as Array<{ userId: string }>;
  for (const h of handoffs) row(h.userId).handoffs += 1;

  // Approvals staged in the agent's chats.
  const ownerAccount = { asked: 0, approved: 0 };
  if (chatIds.length) {
    const cards = await prisma.pendingConfirmation.findMany({
      where: { chatId: { in: chatIds }, createdAt: { gte: since }, ...(self ? { userId: viewer.id } : {}) },
      select: { chatId: true, userId: true, status: true, triggeredBy: true },
      take: 10_000,
    }) as Array<{ chatId: string; userId: string; status: string; triggeredBy: string | null }>;
    for (const c of cards) {
      if (!self && c.userId === agent.ownerId && OWNER_CARD.test(String(c.triggeredBy ?? ''))) {
        ownerAccount.asked += 1;
        if (c.status === 'consumed') ownerAccount.approved += 1;
        continue;
      }
      const r = row(chatOwner.get(c.chatId) ?? c.userId);
      r.approvalsAsked += 1;
      if (c.status === 'consumed') r.approvalsApproved += 1;
    }
  }

  // Learnings: proposed by a member's run (chatId set), and approved.
  const learnings = await prisma.namedAgentLearning.findMany({
    where: {
      agentId: agent.id,
      ...(self ? { proposedById: viewer.id } : {}),
      OR: [{ createdAt: { gte: since } }, { reviewedAt: { gte: since } }],
    },
    select: { proposedById: true, chatId: true, status: true, createdAt: true, reviewedAt: true },
    take: 5_000,
  }) as Array<{ proposedById: string | null; chatId: string | null; status: string; createdAt: Date; reviewedAt: Date | null }>;
  let learningsProposed = 0;
  let learningsApproved = 0;
  for (const l of learnings) {
    const proposedInWindow = !!l.chatId && new Date(l.createdAt).getTime() >= since.getTime();
    const approvedInWindow = (l.status === 'approved' || l.status === 'superseded') && !!l.reviewedAt && new Date(l.reviewedAt).getTime() >= since.getTime();
    if (proposedInWindow) learningsProposed += 1;
    if (approvedInWindow) learningsApproved += 1;
    if (l.proposedById) {
      const r = row(l.proposedById);
      if (proposedInWindow) r.learningsProposed += 1;
      if (approvedInWindow) r.learningsApproved += 1;
    }
  }

  const findingsHandled = self ? undefined : await prisma.namedAgentFinding.count({ where: { agentId: agent.id, status: { in: ['done', 'dismissed'] }, resolvedAt: { gte: since } } });

  const names = await displayNames([...rows.keys()]);
  const members = [...rows.values()]
    .map((r) => ({ ...r, name: names.get(r.userId) ?? 'Someone', costUsd: Math.round(r.costUsd * 10_000) / 10_000 }))
    .sort((a, b) => b.runs - a.runs || a.name.localeCompare(b.name));
  const sum = (k: keyof AnalyticsMemberRow) => members.reduce((s, r) => s + (Number(r[k]) || 0), 0);
  const totals: AnalyticsTotals = {
    runs: sum('runs'),
    activeMembers: members.filter((r) => r.runs > 0).length,
    tokensIn: sum('tokensIn'),
    tokensOut: sum('tokensOut'),
    costUsd: Math.round(sum('costUsd') * 10_000) / 10_000,
    costKnown,
    handoffs: sum('handoffs'),
    approvalsAsked: sum('approvalsAsked') + ownerAccount.asked,
    approvalsApproved: sum('approvalsApproved') + ownerAccount.approved,
    ...(self ? {} : { ownerAccountApprovals: ownerAccount, findingsHandled }),
    learningsProposed: self ? sum('learningsProposed') : learningsProposed,
    learningsApproved: self ? sum('learningsApproved') : learningsApproved,
  };
  return { agentId: agent.id, days, since, scope: self ? 'self' : 'team', totals, members: self ? members.filter((m) => m.userId === viewer.id) : members };
}

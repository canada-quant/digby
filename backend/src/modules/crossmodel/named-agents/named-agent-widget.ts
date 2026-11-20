/**
 * SUP-8 — the compact summary behind the mobile home-screen widgets (one
 * widget per agent: its emoji and name, active / paused, open findings,
 * pending approvals, last activity) and the app's Shortcuts entities.
 *
 * COUNTS ONLY. No message text, finding title, approval summary or question
 * ever appears here: the app copies this payload into storage the widget
 * extension reads (iOS App Group UserDefaults, Android SharedPreferences),
 * which is outside the Keychain and visible on the home screen. The agent's
 * name and emoji are labels the owner chose.
 *
 * TENANCY — owner- and role-scoped, built on listNamedAgents / feedScope
 * (named-agents.service.ts), which scope by the caller inside the query and
 * refuse a child account:
 *   - the caller's OWN agents: findings, approvals and questions in the
 *     agent's chats (the home conversation and its threads);
 *   - SUP-6 TEAM agents the caller holds a role on (owner / manager /
 *     collaborator — an org admin's see-only view is left out): ONLY the
 *     caller's own threads with the agent count (their approvals, their
 *     questions). The owner's proactive findings come from the owner's private
 *     mail, calendar and documents, so a member always sees 0 findings.
 *
 * CACHEABLE: the handler answers `Cache-Control: private, no-cache` (always
 * revalidate: a count just changed by an approval must show) with Express's
 * ETag, so a refresh that finds nothing new is a 304 with no body.
 */

import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import { feedScope, listNamedAgents, type NamedAgentSummaryDto, type NamedAgentViewer } from './named-agents.service';
import type { NamedAgentColor, NamedAgentStatus } from './named-agent-limits';

export interface WidgetAgentSummary {
  id: string;
  name: string;
  emoji: string | null;
  color: NamedAgentColor | null;
  status: NamedAgentStatus;
  /** The caller's relation to the agent: their own, or their SUP-6 team role. */
  role: 'owner' | 'manager' | 'collaborator';
  /** A run is in progress on one of the caller's chats with it. */
  running: boolean;
  /** Proactive findings still open (a snooze whose time came counts as open). Owner only; 0 for a team member. */
  openFindings: number;
  /** Staged actions waiting for the caller's go-ahead in their chats with the agent. */
  pendingApprovals: number;
  /** Questions / decisions waiting on the caller in their chats with the agent. */
  openQuestions: number;
  /** The latest of: the caller's conversation with it, its last hand-off, its last status change. */
  lastActivityAt: string | null;
}

export interface WidgetSummary {
  /** Bump when the shape changes: the widget extensions check it. */
  v: 1;
  generatedAt: string;
  agents: WidgetAgentSummary[];
  totals: { openFindings: number; pendingApprovals: number; openQuestions: number };
}

const latest = (...dates: Array<Date | string | null | undefined>): string | null => {
  let best: number | null = null;
  for (const d of dates) {
    if (!d) continue;
    const t = new Date(d).getTime();
    if (Number.isFinite(t) && (best === null || t > best)) best = t;
  }
  return best === null ? null : new Date(best).toISOString();
};

type Listed = NamedAgentSummaryDto & { role: WidgetAgentSummary['role'] };

/** GET /named-agents/widget-summary — the caller's live agents (and team agents they work with), counts only. */
export async function buildWidgetSummary(viewer: NamedAgentViewer, now: Date = new Date()): Promise<WidgetSummary> {
  const [list, scope] = await Promise.all([listNamedAgents(viewer), feedScope(viewer)]);
  const callerId = scope.ownerId;
  const owned: Listed[] = list.agents.map((a) => ({ ...a, role: 'owner' as const }));
  const team: Listed[] = ((list as { teamAgents?: NamedAgentSummaryDto[] }).teamAgents ?? [])
    .filter((a) => a.team?.role === 'manager' || a.team?.role === 'collaborator')
    .map((a) => ({ ...a, role: a.team!.role as 'manager' | 'collaborator' }));
  const agents = [...owned, ...team];

  const chatToAgent = new Map(scope.chatToAgent);
  const per = new Map<string, { openFindings: number; pendingApprovals: number; openQuestions: number; chatActivity: Date | null }>();
  for (const a of agents) per.set(a.id, { openFindings: 0, pendingApprovals: 0, openQuestions: 0, chatActivity: null });

  try {
    // SUP-6: a member's threads with a team agent are chats THEY own carrying its id.
    if (team.length) {
      const threads = await prisma.crossModelChat.findMany({
        where: { userId: callerId, namedAgentId: { in: team.map((a) => a.id) } },
        select: { id: true, namedAgentId: true },
        take: 500,
      }) as Array<{ id: string; namedAgentId: string | null }>;
      for (const t of threads) if (t.namedAgentId) chatToAgent.set(t.id, t.namedAgentId);
    }
    const chatIds = [...chatToAgent.keys()];
    const [findingCounts, confirmations, questions, chats] = await Promise.all([
      // Findings: the owner's own agents only (they come from the owner's private sources).
      Promise.all(owned.map((a) => prisma.namedAgentFinding.count({
        where: { agentId: a.id, ownerId: callerId, OR: [{ status: 'open' }, { status: 'snoozed', snoozedUntil: { lte: now } }] },
      }))),
      chatIds.length
        ? prisma.pendingConfirmation.findMany({ where: { userId: callerId, chatId: { in: chatIds }, status: 'pending', expiresAt: { gt: now } }, select: { chatId: true }, take: 500 })
        : Promise.resolve([]),
      chatIds.length
        ? prisma.ownerQuestion.findMany({ where: { userId: callerId, chatId: { in: chatIds }, status: 'open' }, select: { chatId: true }, take: 500 })
        : Promise.resolve([]),
      chatIds.length
        ? prisma.crossModelChat.findMany({ where: { id: { in: chatIds }, userId: callerId }, select: { id: true, updatedAt: true }, take: 500 })
        : Promise.resolve([]),
    ]);
    owned.forEach((a, i) => { per.get(a.id)!.openFindings = findingCounts[i] ?? 0; });
    for (const c of confirmations as Array<{ chatId: string }>) {
      const p = per.get(chatToAgent.get(c.chatId) ?? '');
      if (p) p.pendingApprovals += 1;
    }
    for (const q of questions as Array<{ chatId: string }>) {
      const p = per.get(chatToAgent.get(q.chatId) ?? '');
      if (p) p.openQuestions += 1;
    }
    for (const c of chats as Array<{ id: string; updatedAt: Date }>) {
      const p = per.get(chatToAgent.get(c.id) ?? '');
      if (p && (!p.chatActivity || c.updatedAt > p.chatActivity)) p.chatActivity = c.updatedAt;
    }
  } catch (err: any) {
    // The counts are best-effort (the widget shows the last good snapshot); the agent list itself is authoritative.
    logger.warn(`named-agents: widget counts unavailable: ${err?.name ?? 'error'}`);
  }

  const rows: WidgetAgentSummary[] = agents.map((a) => {
    const p = per.get(a.id)!;
    return {
      id: a.id,
      name: a.name,
      emoji: a.emoji,
      color: a.color,
      status: a.status,
      role: a.role,
      running: a.running,
      openFindings: p.openFindings,
      pendingApprovals: p.pendingApprovals,
      openQuestions: p.openQuestions,
      lastActivityAt: latest(p.chatActivity, a.lastHandoffAt, a.statusChangedAt),
    };
  });
  return {
    v: 1,
    generatedAt: now.toISOString(),
    agents: rows,
    totals: rows.reduce(
      (t, r) => ({ openFindings: t.openFindings + r.openFindings, pendingApprovals: t.pendingApprovals + r.pendingApprovals, openQuestions: t.openQuestions + r.openQuestions }),
      { openFindings: 0, pendingApprovals: 0, openQuestions: 0 },
    ),
  };
}

/**
 * SUP-8 — the compact summary behind the mobile home-screen widgets (one
 * widget per agent: its emoji and name, active / paused, open findings,
 * pending approvals, last activity) and the app's Shortcuts entities.
 *
 * COUNTS ONLY. No message text, finding title, approval summary or question
 * ever appears here: the app copies this payload into storage the widget
 * extension reads (iOS App Group UserDefaults, Android SharedPreferences),
 * which is outside the Keychain and visible on the home screen. The agent's
 * name and emoji are the user's own labels.
 *
 * TENANCY: owner-only, exactly like every other named-agents read — built on
 * listNamedAgents / feedScope (named-agents.service.ts), which scope by
 * ownerId inside the query and refuse a child account. SUP-6 team agents are
 * not on main yet; when they land, the agents a member may SEE come in through
 * those same two functions and this summary follows without a change here.
 *
 * CACHEABLE: the handler answers `Cache-Control: private, no-cache` (always
 * revalidate: a count just changed by an approval must show) with Express's
 * ETag, so a refresh that finds nothing new is a 304 with no body.
 */

import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import { feedScope, listNamedAgents, type NamedAgentViewer } from './named-agents.service';
import type { NamedAgentColor, NamedAgentStatus } from './named-agent-limits';

export interface WidgetAgentSummary {
  id: string;
  name: string;
  emoji: string | null;
  color: NamedAgentColor | null;
  status: NamedAgentStatus;
  /** A run is in progress on one of its chats. */
  running: boolean;
  /** Proactive findings still open (a snooze whose time came counts as open). */
  openFindings: number;
  /** Staged actions waiting for the owner's go-ahead in the agent's chats. */
  pendingApprovals: number;
  /** Questions / decisions waiting on the owner in the agent's chats. */
  openQuestions: number;
  /** The latest of: its conversation's last activity, its last hand-off, its last status change. */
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

/** GET /named-agents/widget-summary — the caller's live agents, counts only. */
export async function buildWidgetSummary(viewer: NamedAgentViewer, now: Date = new Date()): Promise<WidgetSummary> {
  const [{ agents }, scope] = await Promise.all([listNamedAgents(viewer), feedScope(viewer)]);
  const ownerId = scope.ownerId;
  const chatIds = [...scope.chatToAgent.keys()];
  const per = new Map<string, { openFindings: number; pendingApprovals: number; openQuestions: number; chatActivity: Date | null }>();
  for (const a of agents) per.set(a.id, { openFindings: 0, pendingApprovals: 0, openQuestions: 0, chatActivity: null });

  try {
    const [findingCounts, confirmations, questions, chats] = await Promise.all([
      Promise.all(agents.map((a) => prisma.namedAgentFinding.count({
        where: { agentId: a.id, ownerId, OR: [{ status: 'open' }, { status: 'snoozed', snoozedUntil: { lte: now } }] },
      }))),
      chatIds.length
        ? prisma.pendingConfirmation.findMany({ where: { userId: ownerId, chatId: { in: chatIds }, status: 'pending', expiresAt: { gt: now } }, select: { chatId: true }, take: 500 })
        : Promise.resolve([]),
      chatIds.length
        ? prisma.ownerQuestion.findMany({ where: { userId: ownerId, chatId: { in: chatIds }, status: 'open' }, select: { chatId: true }, take: 500 })
        : Promise.resolve([]),
      chatIds.length
        ? prisma.crossModelChat.findMany({ where: { id: { in: chatIds }, userId: ownerId }, select: { id: true, updatedAt: true }, take: 500 })
        : Promise.resolve([]),
    ]);
    agents.forEach((a, i) => { per.get(a.id)!.openFindings = findingCounts[i] ?? 0; });
    for (const c of confirmations as Array<{ chatId: string }>) {
      const p = per.get(scope.chatToAgent.get(c.chatId) ?? '');
      if (p) p.pendingApprovals += 1;
    }
    for (const q of questions as Array<{ chatId: string }>) {
      const p = per.get(scope.chatToAgent.get(q.chatId) ?? '');
      if (p) p.openQuestions += 1;
    }
    for (const c of chats as Array<{ id: string; updatedAt: Date }>) {
      const p = per.get(scope.chatToAgent.get(c.id) ?? '');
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

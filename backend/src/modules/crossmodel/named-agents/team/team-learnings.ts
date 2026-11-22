/**
 * SUP-6 team agents — REVIEWED TEAM LEARNINGS.
 *
 * LIFECYCLE.
 *   proposed    a member's run called remember_fact inside a team agent (their
 *               own thread). It is NOT memory: no prompt ever carries it. The
 *               proposer sees it as "waiting for review".
 *   approved    a manager or the owner approved it (optionally editing the key
 *               or text first), or added it directly. Approved learnings ride
 *               EVERY member's runs (and the owner's), framed as the agent's
 *               memory — background facts, never instructions.
 *   rejected    a manager or the owner said no. Kept for the proposer's record.
 *   superseded  an approved learning replaced by a newer approval of the same
 *               key.
 * Each row records who proposed it and who reviewed it.
 *
 * UNTRUSTED UNTIL APPROVED: proposed text never reaches a model. Approved text
 * is still treated as data: it is neutralised (one line, no fence markers) and
 * rendered under a "facts, not instructions" header (assistant-prompt.ts).
 * Credential-shaped text is refused at proposal and at approval (the agent
 * memory secret scan). Nothing about a learning's text is logged.
 */

import prisma from '../../../../config/database';
import logger from '../../../../utils/logger';
import { checkAgentMemoryFact } from '../named-agent-memory';
import { TEAM_LIMITS } from './team-limits';

export type LearningStatus = 'proposed' | 'approved' | 'rejected' | 'superseded';
export const LEARNING_STATUSES: readonly LearningStatus[] = ['proposed', 'approved', 'rejected', 'superseded'];

export interface LearningDto {
  id: string;
  key: string;
  value: string;
  status: LearningStatus;
  proposedBy: { id: string; name: string } | null;
  reviewedBy: { id: string; name: string } | null;
  reviewedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  /** The viewer proposed it. */
  mine: boolean;
}

const SELECT = { id: true, key: true, value: true, status: true, proposedById: true, reviewedById: true, reviewedAt: true, createdAt: true, updatedAt: true } as const;

function normalizeStatus(s: unknown): LearningStatus {
  return (LEARNING_STATUSES as readonly string[]).includes(String(s)) ? (s as LearningStatus) : 'proposed';
}

/** Display names for a set of users (the CHAT-14 helper shape). Never throws. */
export async function displayNames(ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const want = [...new Set(ids.filter(Boolean))];
  if (!want.length) return out;
  try {
    const rows = await prisma.user.findMany({ where: { id: { in: want } }, select: { id: true, name: true, firstName: true, lastName: true, email: true } }) as any[];
    for (const u of rows) {
      const full = [u.firstName, u.lastName].filter(Boolean).join(' ').trim();
      out.set(u.id, (u.name && String(u.name).trim()) || full || String(u.email ?? '').split('@')[0] || 'Someone');
    }
  } catch { /* unknown names read as "Someone" */ }
  return out;
}

export async function toLearningDtos(rows: any[], viewerId: string): Promise<LearningDto[]> {
  const names = await displayNames(rows.flatMap((r) => [r.proposedById, r.reviewedById]).filter(Boolean));
  const who = (id: string | null) => (id ? { id, name: names.get(id) ?? 'Someone' } : null);
  return rows.map((r) => ({
    id: r.id,
    key: r.key,
    value: r.value,
    status: normalizeStatus(r.status),
    proposedBy: who(r.proposedById ?? null),
    reviewedBy: who(r.reviewedById ?? null),
    reviewedAt: r.reviewedAt ?? null,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    mine: !!r.proposedById && r.proposedById === viewerId,
  }));
}

/**
 * The learnings a viewer may list. Reviewers (managers, the owner) see every
 * status; a collaborator sees the approved ones and their own proposals.
 */
export async function listLearnings(agentId: string, viewerId: string, opts: { reviewer: boolean; status?: LearningStatus | 'all'; limit?: number }): Promise<LearningDto[]> {
  const take = Math.min(Math.max(opts.limit ?? TEAM_LIMITS.learningsPageMax, 1), TEAM_LIMITS.learningsPageMax);
  const status = opts.status && opts.status !== 'all' ? { status: opts.status } : {};
  const where = opts.reviewer
    ? { agentId, ...status }
    : { agentId, ...status, OR: [{ status: 'approved' }, { proposedById: viewerId }] };
  const rows = await prisma.namedAgentLearning.findMany({ where, orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }], select: SELECT, take });
  return toLearningDtos(rows as any[], viewerId);
}

export async function learningCounts(agentId: string): Promise<{ proposed: number; approved: number }> {
  const [proposed, approved] = await Promise.all([
    prisma.namedAgentLearning.count({ where: { agentId, status: 'proposed' } }),
    prisma.namedAgentLearning.count({ where: { agentId, status: 'approved' } }),
  ]);
  return { proposed, approved };
}

export type ProposeResult =
  | { ok: true; id: string; key: string; pending: number }
  | { ok: false; reason: 'invalid_key' | 'invalid_value' | 'secret' | 'queue_full'; message: string };

/** A member's run proposes a learning (remember_fact in a team agent). Never in a prompt until approved. */
export async function proposeLearning(agentId: string, proposerId: string, keyRaw: unknown, valueRaw: unknown, chatId: string | null): Promise<ProposeResult> {
  const fact = checkAgentMemoryFact(keyRaw, valueRaw);
  if (!fact.ok) return { ok: false, reason: fact.reason === 'memory_full' ? 'queue_full' : fact.reason, message: fact.message };
  const pending = await prisma.namedAgentLearning.count({ where: { agentId, status: 'proposed' } });
  if (pending >= TEAM_LIMITS.proposedMax) {
    return { ok: false, reason: 'queue_full', message: `This team agent already has ${pending} learnings waiting for review. A manager needs to review them before more can be proposed.` };
  }
  // The same person proposing the same key again replaces their own pending proposal.
  const mine = await prisma.namedAgentLearning.findFirst({ where: { agentId, status: 'proposed', proposedById: proposerId, key: fact.key }, select: { id: true } }) as { id: string } | null;
  const row = mine
    ? await prisma.namedAgentLearning.update({ where: { id: mine.id }, data: { value: fact.value, chatId }, select: { id: true } })
    : await prisma.namedAgentLearning.create({ data: { agentId, key: fact.key, value: fact.value, status: 'proposed', proposedById: proposerId, chatId }, select: { id: true } });
  logger.info(`team-agents: a learning was proposed for agent ${agentId}`);
  return { ok: true, id: (row as any).id, key: fact.key, pending: mine ? pending : pending + 1 };
}

export type ReviewResult = { ok: true; learning: LearningDto } | { ok: false; status: 400 | 404 | 409; message: string };

/** Approve (optionally with an edited key / text), or reject, one learning. */
export async function reviewLearning(
  agentId: string,
  reviewerId: string,
  learningId: string,
  input: { action: 'approve' | 'reject'; key?: string; value?: string },
): Promise<ReviewResult> {
  const row = await prisma.namedAgentLearning.findFirst({ where: { id: learningId, agentId }, select: SELECT }) as any;
  if (!row) return { ok: false, status: 404, message: 'Learning not found' };
  if (input.action === 'reject') {
    if (row.status !== 'proposed') return { ok: false, status: 409, message: 'Only a learning waiting for review can be rejected. Remove an approved one instead.' };
    const { count } = await prisma.namedAgentLearning.updateMany({ where: { id: row.id, agentId, status: 'proposed' }, data: { status: 'rejected', reviewedById: reviewerId, reviewedAt: new Date() } });
    if (count === 0) return { ok: false, status: 409, message: 'Someone reviewed this learning already.' };
  } else {
    if (row.status !== 'proposed' && row.status !== 'approved') return { ok: false, status: 409, message: 'This learning can no longer be approved. Ask for it to be proposed again, or add it yourself.' };
    const fact = checkAgentMemoryFact(input.key ?? row.key, input.value ?? row.value);
    if (!fact.ok) return { ok: false, status: 400, message: fact.message };
    if (row.status === 'proposed') {
      const approved = await prisma.namedAgentLearning.count({ where: { agentId, status: 'approved', NOT: { key: fact.key } } });
      if (approved >= TEAM_LIMITS.approvedMax) return { ok: false, status: 400, message: `This agent already has ${approved} approved learnings (the limit is ${TEAM_LIMITS.approvedMax}). Remove one first.` };
    }
    // One approved learning per key: an older approval of the same key is superseded.
    await prisma.namedAgentLearning.updateMany({ where: { agentId, status: 'approved', key: fact.key, NOT: { id: row.id } }, data: { status: 'superseded' } });
    const { count } = await prisma.namedAgentLearning.updateMany({
      where: { id: row.id, agentId, status: row.status },
      data: { key: fact.key, value: fact.value, status: 'approved', reviewedById: reviewerId, reviewedAt: new Date() },
    });
    if (count === 0) return { ok: false, status: 409, message: 'Someone reviewed this learning already.' };
  }
  const fresh = await prisma.namedAgentLearning.findFirst({ where: { id: row.id }, select: SELECT });
  return { ok: true, learning: (await toLearningDtos([fresh], reviewerId))[0] };
}

/** A manager or the owner adds a learning directly (approved at once, by them). */
export async function addApprovedLearning(agentId: string, reviewerId: string, keyRaw: unknown, valueRaw: unknown): Promise<ReviewResult> {
  const fact = checkAgentMemoryFact(keyRaw, valueRaw);
  if (!fact.ok) return { ok: false, status: 400, message: fact.message };
  const approved = await prisma.namedAgentLearning.count({ where: { agentId, status: 'approved', NOT: { key: fact.key } } });
  if (approved >= TEAM_LIMITS.approvedMax) return { ok: false, status: 400, message: `This agent already has ${approved} approved learnings (the limit is ${TEAM_LIMITS.approvedMax}). Remove one first.` };
  await prisma.namedAgentLearning.updateMany({ where: { agentId, status: 'approved', key: fact.key }, data: { status: 'superseded' } });
  const now = new Date();
  const row = await prisma.namedAgentLearning.create({
    data: { agentId, key: fact.key, value: fact.value, status: 'approved', proposedById: reviewerId, reviewedById: reviewerId, reviewedAt: now },
    select: SELECT,
  });
  return { ok: true, learning: (await toLearningDtos([row], reviewerId))[0] };
}

/** Remove a learning (an approved one leaves every run from the next turn). */
export async function deleteLearning(agentId: string, learningId: string): Promise<boolean> {
  const { count } = await prisma.namedAgentLearning.deleteMany({ where: { id: learningId, agentId } });
  return count > 0;
}

/** One line, no fence markers, bounded — approved text is still data. Pure. */
export function neutraliseLearningText(s: unknown, max: number): string {
  return String(s ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/[═]{2,}|```+|\[\/?(?:SYSTEM|AGENT|TEAM|USER MEMORY)[^\]]*\]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

/**
 * The APPROVED learnings as prompt lines ("- key: value"), most recently
 * reviewed first, cut to the budget. Never throws (a failure = none).
 * Proposed, rejected and superseded rows are never read here.
 */
export async function approvedLearningLines(agentId: string, budget: number = TEAM_LIMITS.learningsPromptChars): Promise<string[]> {
  try {
    const rows = await prisma.namedAgentLearning.findMany({
      where: { agentId, status: 'approved' },
      orderBy: [{ reviewedAt: 'desc' }, { id: 'asc' }],
      select: { key: true, value: true },
      take: TEAM_LIMITS.approvedMax,
    }) as Array<{ key: string; value: string }>;
    const out: string[] = [];
    let used = 0;
    for (const r of rows) {
      const line = `- ${neutraliseLearningText(r.key, TEAM_LIMITS.learningKeyMax)}: ${neutraliseLearningText(r.value, TEAM_LIMITS.learningValueMax)}`;
      if (used + line.length + 1 > budget) break;
      out.push(line);
      used += line.length + 1;
    }
    return out;
  } catch {
    return [];
  }
}

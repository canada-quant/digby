/**
 * ENG-20 — skills Digby PROPOSES from its own runs (propose_skill), and the
 * owner's review of them (Account → Skills → Suggested).
 *
 * A PROPOSAL IS NEVER LIVE. It lands here as a pending draft with the chat it
 * came from (a link), the named agent that proposed it (if any) and its scan
 * result. Only `acceptSuggestion` turns it into a user skill — through
 * createUserSkill, so the save-time scan, the 50-skill cap and the name rules
 * apply exactly as to a skill the owner typed — and only then does it join the
 * agent's index. Reject keeps the row (status rejected) so the same proposal
 * is not made again silently.
 *
 * WHO CAN PROPOSE (enforced by the caller, skills/run-skills.ts, before this
 * runs): an attended run of an adult account — never an unattended run
 * (schedule, hook, agent wake, owner dispatch), a ghost chat, a Digby Kids
 * account, a worker or a shared-chat participant's turn.
 *
 * TENANCY: every query is keyed on the caller (`where: { id, userId }`), so
 * another user's suggestion is a 404.
 *
 * Ported from the public repo (canada-quant/digby 3a57e9c, PR #132 — ENG-20).
 */

import prisma from '../../../config/database';
import { AppError } from '../../../middleware/app-error';
import { foldLine, SKILL_LIMITS, SKILL_NAME_RE } from './skill-md';
import { scanSkill } from './skill-scan';
import { SCAN_SELECT, SkillScanError, blockedMessage, scanResultDto, scanRowData, scanRowDto, type ScanSummaryDto } from './skill-scan-records';
import { createUserSkill, type UserSkillDto } from './user-skills.service';

export const SUGGESTION_LIMITS = Object.freeze({
  /** Pending suggestions per user (a proposal past it is refused). */
  pendingPerUser: 20,
  /** Decided (accepted / rejected) suggestions shown under "Recently reviewed". */
  recentShown: 20,
  /** Characters in the reason Digby gives. */
  rationaleMax: 500,
  /** Characters in the agent name kept on the row. */
  agentNameMax: 80,
});

export type SuggestionTrigger = 'user_request' | 'reusable';
export type SuggestionStatus = 'pending' | 'accepted' | 'rejected';

export interface SuggestionSummaryDto {
  id: string;
  name: string;
  description: string;
  rationale: string;
  trigger: SuggestionTrigger;
  status: SuggestionStatus;
  sourceChatId: string | null;
  agent: { id: string | null; name: string } | null;
  acceptedSkillId: string | null;
  createdAt: string;
  decidedAt: string | null;
  scan: Pick<ScanSummaryDto, 'verdict' | 'counts'> | null;
}

export interface SuggestionDto extends Omit<SuggestionSummaryDto, 'scan'> {
  body: string;
  scan: ScanSummaryDto | null;
}

const SUMMARY_SELECT = {
  id: true, name: true, description: true, rationale: true, trigger: true, status: true, sourceChatId: true,
  namedAgentId: true, agentName: true, acceptedSkillId: true, createdAt: true, decidedAt: true,
  scan: { select: SCAN_SELECT },
} as const;
const FULL_SELECT = { ...SUMMARY_SELECT, body: true } as const;

type Row = {
  id: string; name: string; description: string; rationale: string; trigger: string; status: string;
  sourceChatId: string | null; namedAgentId: string | null; agentName: string | null; acceptedSkillId: string | null;
  createdAt: Date; decidedAt: Date | null; body?: string; scan?: Parameters<typeof scanRowDto>[0];
};

const notFound = () => new AppError(404, 'Suggestion not found');
const asTrigger = (t: string): SuggestionTrigger => (t === 'user_request' ? 'user_request' : 'reusable');
const asStatus = (s: string): SuggestionStatus => (s === 'accepted' || s === 'rejected' ? s : 'pending');

function summaryDto(r: Row): SuggestionSummaryDto {
  const scan = scanRowDto(r.scan ?? null);
  return {
    id: r.id, name: r.name, description: r.description, rationale: r.rationale, trigger: asTrigger(r.trigger),
    status: asStatus(r.status), sourceChatId: r.sourceChatId,
    agent: r.agentName ? { id: r.namedAgentId, name: r.agentName } : null,
    acceptedSkillId: r.acceptedSkillId, createdAt: r.createdAt.toISOString(), decidedAt: r.decidedAt ? r.decidedAt.toISOString() : null,
    scan: scan ? { verdict: scan.verdict, counts: scan.counts } : null,
  };
}

function fullDto(r: Row): SuggestionDto {
  return { ...summaryDto(r), body: r.body ?? '', scan: scanRowDto(r.scan ?? null) };
}

/** Pending suggestions (newest first) and the most recently reviewed ones. */
export async function listSuggestions(userId: string): Promise<{ pending: SuggestionSummaryDto[]; recent: SuggestionSummaryDto[]; limit: number }> {
  const [pending, recent] = await Promise.all([
    prisma.skillSuggestion.findMany({ where: { userId, status: 'pending' }, orderBy: [{ createdAt: 'desc' }], take: SUGGESTION_LIMITS.pendingPerUser, select: SUMMARY_SELECT }),
    prisma.skillSuggestion.findMany({ where: { userId, status: { in: ['accepted', 'rejected'] } }, orderBy: [{ decidedAt: 'desc' }], take: SUGGESTION_LIMITS.recentShown, select: SUMMARY_SELECT }),
  ]);
  return { pending: (pending as Row[]).map(summaryDto), recent: (recent as Row[]).map(summaryDto), limit: SUGGESTION_LIMITS.pendingPerUser };
}

/** How many pending suggestions the user has (the Account → Skills badge). */
export async function countPendingSuggestions(userId: string): Promise<number> {
  return prisma.skillSuggestion.count({ where: { userId, status: 'pending' } });
}

/** One suggestion with its instructions and full scan. */
export async function getSuggestion(userId: string, id: string): Promise<SuggestionDto> {
  const row = await prisma.skillSuggestion.findFirst({ where: { id, userId }, select: FULL_SELECT });
  if (!row) throw notFound();
  return fullDto(row as Row);
}

async function pendingRow(userId: string, id: string): Promise<Row & { body: string }> {
  const row = await prisma.skillSuggestion.findFirst({ where: { id, userId }, select: FULL_SELECT });
  if (!row) throw notFound();
  if (row.status !== 'pending') throw new AppError(409, `This suggestion was already ${row.status}.`);
  return row as Row & { body: string };
}

export interface SuggestionEdit { name?: string; description?: string; body?: string }

/**
 * Edit a pending suggestion (the owner's review). Re-scans; a blocking finding
 * refuses the edit (422) so a credential is never stored in the draft.
 */
export async function updateSuggestion(userId: string, id: string, patch: SuggestionEdit): Promise<SuggestionDto> {
  const row = await pendingRow(userId, id);
  const next = { name: patch.name ?? row.name, description: patch.description ?? row.description, body: patch.body ?? row.body };
  const result = scanSkill(next);
  if (result.verdict === 'block') throw new SkillScanError(scanResultDto(result), blockedMessage(result, 'This edit'));
  const { count } = await prisma.skillSuggestion.updateMany({ where: { id, userId, status: 'pending' }, data: next });
  if (count === 0) throw new AppError(409, 'This suggestion was already reviewed.');
  await prisma.skillScan.upsert({
    where: { suggestionId: id },
    create: { subjectType: 'suggestion', suggestionId: id, ...scanRowData(result) },
    update: scanRowData(result),
  });
  return getSuggestion(userId, id);
}

/**
 * Accept: (optionally edited) the suggestion becomes one of the owner's skills
 * — createUserSkill applies the scan, the cap and the name rules — and only now
 * joins the agent's index.
 */
export async function acceptSuggestion(userId: string, id: string, patch: SuggestionEdit = {}): Promise<{ suggestion: SuggestionDto; skill: UserSkillDto & { scan: ScanSummaryDto | null } }> {
  const row = await pendingRow(userId, id);
  const input = { name: patch.name ?? row.name, description: patch.description ?? row.description, body: patch.body ?? row.body };
  const skill = await createUserSkill(userId, input);
  const { count } = await prisma.skillSuggestion.updateMany({
    where: { id, userId, status: 'pending' },
    data: { ...input, status: 'accepted', acceptedSkillId: skill.id, decidedAt: new Date() },
  });
  if (count === 0) throw new AppError(409, 'This suggestion was already reviewed.');
  return { suggestion: await getSuggestion(userId, id), skill };
}

/** Reject a pending suggestion (kept, marked rejected). */
export async function rejectSuggestion(userId: string, id: string): Promise<SuggestionDto> {
  await pendingRow(userId, id);
  const { count } = await prisma.skillSuggestion.updateMany({ where: { id, userId, status: 'pending' }, data: { status: 'rejected', decidedAt: new Date() } });
  if (count === 0) throw new AppError(409, 'This suggestion was already reviewed.');
  return getSuggestion(userId, id);
}

/** Delete a suggestion (any status) — the owner clearing "Recently reviewed". */
export async function deleteSuggestion(userId: string, id: string): Promise<void> {
  const { count } = await prisma.skillSuggestion.deleteMany({ where: { id, userId } });
  if (count === 0) throw notFound();
}

// ── From a run (propose_skill) ──────────────────────────────────────────────

export interface ProposalInput {
  name: string;
  description: string;
  body: string;
  rationale: string;
  trigger: SuggestionTrigger;
}

export interface ProposalContext {
  userId: string;
  sourceChatId: string | null;
  agent: { id: string; name: string } | null;
}

export type ProposalOutcome =
  | { ok: true; suggestionId: string; duplicate: boolean; scan: ScanSummaryDto }
  | { ok: false; reason: 'invalid' | 'name_taken' | 'pending_cap' | 'blocked'; message: string; scan?: ScanSummaryDto };

/** Normalise and bound what the model sent. Pure. */
export function normaliseProposal(args: unknown): { ok: true; input: Omit<ProposalInput, 'trigger'> } | { ok: false; message: string } {
  const a = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
  const name = String(a.name ?? '').trim().toLowerCase().replace(/\s+/g, '-');
  const description = foldLine(String(a.description ?? ''));
  const body = String(a.instructions ?? a.body ?? '').replace(/\r\n?/g, '\n').replace(/^\n+/, '').replace(/\s+$/, '');
  const rationale = foldLine(String(a.reason ?? a.rationale ?? '')).slice(0, SUGGESTION_LIMITS.rationaleMax);
  if (!SKILL_NAME_RE.test(name)) return { ok: false, message: 'name must be 1–64 lowercase letters, digits and hyphens, starting with a letter or digit (e.g. "weekly-report").' };
  if (!description) return { ok: false, message: 'description is required: one line saying what the skill does and when to use it.' };
  if (description.length > SKILL_LIMITS.descriptionMax) return { ok: false, message: `description must be at most ${SKILL_LIMITS.descriptionMax} characters.` };
  if (!body.trim()) return { ok: false, message: 'instructions are required: the steps, as Markdown.' };
  if (Buffer.byteLength(body, 'utf8') > SKILL_LIMITS.fileMaxBytes) return { ok: false, message: 'instructions must be at most 64 KB.' };
  if (body.includes('\u0000') || description.includes('\u0000')) return { ok: false, message: 'the text contains an invalid character.' };
  return { ok: true, input: { name, description, body, rationale } };
}

/**
 * Store a proposal as a pending suggestion. A blocking scan is refused (the
 * draft would store a credential); a pending suggestion with the same name is
 * a duplicate (nothing new is written); the owner's existing skill name is
 * refused; the pending cap is enforced.
 */
export async function createSuggestionFromRun(ctx: ProposalContext, input: ProposalInput): Promise<ProposalOutcome> {
  const result = scanSkill(input);
  const scan = scanResultDto(result);
  if (result.verdict === 'block') return { ok: false, reason: 'blocked', message: blockedMessage(result, 'The proposed skill'), scan };
  const [taken, duplicate, pending] = await Promise.all([
    prisma.userSkill.findFirst({ where: { userId: ctx.userId, name: input.name }, select: { id: true } }),
    prisma.skillSuggestion.findFirst({ where: { userId: ctx.userId, name: input.name, status: 'pending' }, select: { id: true } }),
    prisma.skillSuggestion.count({ where: { userId: ctx.userId, status: 'pending' } }),
  ]);
  if (taken) return { ok: false, reason: 'name_taken', message: `The owner already has a skill named ${input.name}. Propose a different name, or tell the owner what you would change in theirs.` };
  if (duplicate) return { ok: true, suggestionId: duplicate.id, duplicate: true, scan };
  if (pending >= SUGGESTION_LIMITS.pendingPerUser) {
    return { ok: false, reason: 'pending_cap', message: `The owner already has ${pending} suggestions waiting for review. Do not propose more until they review those.` };
  }
  const row = await prisma.skillSuggestion.create({
    data: {
      userId: ctx.userId, name: input.name, description: input.description, body: input.body, rationale: input.rationale,
      trigger: input.trigger, sourceChatId: ctx.sourceChatId, namedAgentId: ctx.agent?.id ?? null,
      agentName: ctx.agent ? ctx.agent.name.slice(0, SUGGESTION_LIMITS.agentNameMax) : null,
    },
    select: { id: true },
  });
  await prisma.skillScan.create({ data: { subjectType: 'suggestion', suggestionId: row.id, ...scanRowData(result) } });
  return { ok: true, suggestionId: row.id, duplicate: false, scan };
}

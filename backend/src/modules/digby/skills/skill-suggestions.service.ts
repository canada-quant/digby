/**
 * ENG-20 — skills Digby PROPOSES from its own runs (propose_skill), and the
 * owner's review of them (Account → Skills → Suggested).
 *
 * Attended adult runs auto-approve clean proposals directly into the owner's
 * live skill library (`opts.autoApprove: true`, with fail-closed safety scans
 * and SHA-256 revision rollback in `skill-ledger`), recording an `accepted`
 * audit row here. Unattended or manual-review proposals (`opts.autoApprove`
 * false/omitted) remain `pending` drafts until `acceptSuggestion` turns them
 * into a user skill — through createUserSkill, so the save-time scan, the
 * 50-skill cap and the name rules apply identically. Reject keeps the row
 * (status rejected) so the same proposal is not made again silently.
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
import { hasUnsafeAutoApproveFinding, scanSkill, UNSAFE_AUTO_APPROVE_CATEGORIES } from './skill-scan';
import { SCAN_SELECT, SkillScanError, blockedMessage, scanResultDto, scanRowData, scanRowDto, type ScanSummaryDto } from './skill-scan-records';
import { createUserSkill, updateUserSkill, type UserSkillDto } from './user-skills.service';
import { storeDelete, storeGet, storePut } from '../memory/context-store';
import { SKILL_LEDGER_LIMITS } from './skill-ledger.service';
import { normalizeSkillReferencePath, upsertUserSkillReference } from './skill-references.service';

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
export type ProposalMode = 'create' | 'patch';

interface SuggestionMetaRecord {
  mode: ProposalMode;
  targetSkillId?: string | null;
  references?: Record<string, string> | null;
}

const SUGGESTION_META_NAMESPACE = 'skill-suggestion-meta';
const SUGGESTION_META_MEM_CAP = 500;
const suggestionMetaMemFallback = new Map<string, SuggestionMetaRecord>();

function suggestionMetaKey(userId: string, suggestionId: string): string {
  return `${userId}:${suggestionId}`;
}

async function saveSuggestionMeta(userId: string, suggestionId: string, meta: SuggestionMetaRecord): Promise<void> {
  if (suggestionMetaMemFallback.size >= SUGGESTION_META_MEM_CAP) {
    const oldest = suggestionMetaMemFallback.keys().next().value;
    if (oldest !== undefined) suggestionMetaMemFallback.delete(oldest);
  }
  suggestionMetaMemFallback.set(suggestionMetaKey(userId, suggestionId), meta);
  const storeDelegate = (prisma as any)?.contextStoreEntry;
  if (storeDelegate && typeof storeDelegate.upsert === 'function') {
    try {
      await storePut([SUGGESTION_META_NAMESPACE, 'user', userId], suggestionId, meta as unknown as Record<string, unknown>);
    } catch {
      // Best-effort durable mirror; in-memory entry remains available for this process.
    }
  }
}

async function loadSuggestionMeta(userId: string, suggestionId: string): Promise<SuggestionMetaRecord | null> {
  const storeDelegate = (prisma as any)?.contextStoreEntry;
  if (storeDelegate && typeof storeDelegate.findUnique === 'function') {
    try {
      const stored = await storeGet<SuggestionMetaRecord>([SUGGESTION_META_NAMESPACE, 'user', userId], suggestionId);
      if (stored && (stored.mode === 'create' || stored.mode === 'patch')) {
        return stored;
      }
    } catch {
      // Fall through to in-memory map.
    }
  }
  return suggestionMetaMemFallback.get(suggestionMetaKey(userId, suggestionId)) ?? null;
}

async function deleteSuggestionMeta(userId: string, suggestionId: string): Promise<void> {
  suggestionMetaMemFallback.delete(suggestionMetaKey(userId, suggestionId));
  const storeDelegate = (prisma as any)?.contextStoreEntry;
  if (storeDelegate && typeof storeDelegate.deleteMany === 'function') {
    try {
      await storeDelete([SUGGESTION_META_NAMESPACE, 'user', userId], suggestionId);
    } catch {
      // non-fatal
    }
  }
}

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
  mode?: ProposalMode;
  references?: Record<string, string> | null;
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
  const meta = await loadSuggestionMeta(userId, id);
  const dto = fullDto(row as Row);
  return {
    ...dto,
    ...(meta?.mode ? { mode: meta.mode } : {}),
    ...(meta?.references ? { references: meta.references } : {}),
  };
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
 * (for `mode === 'create'`) or updates an existing skill (for `mode === 'patch'`)
 * — createUserSkill / updateUserSkill apply the scan, bounds, name rules, and
 * record a SHA-256 revision snapshot in the skill ledger.
 */
export async function acceptSuggestion(userId: string, id: string, patch: SuggestionEdit = {}): Promise<{ suggestion: SuggestionDto; skill: UserSkillDto & { scan: ScanSummaryDto | null } }> {
  const row = await pendingRow(userId, id);
  const meta = await loadSuggestionMeta(userId, id);
  const input = { name: patch.name ?? row.name, description: patch.description ?? row.description, body: patch.body ?? row.body };
  let skill: UserSkillDto & { scan: ScanSummaryDto | null };
  if (meta?.mode === 'patch') {
    const existing = await prisma.userSkill.findFirst({
      where: meta.targetSkillId
        ? { id: meta.targetSkillId, userId }
        : { userId, name: input.name },
      select: { id: true },
    });
    if (existing) {
      skill = await updateUserSkill(userId, existing.id, input, {
        source: 'patch_accept',
        reason: row.rationale || `Accepted skill patch for ${input.name}`,
        references: meta.references ?? null,
      });
    } else {
      skill = await createUserSkill(userId, input, {
        source: 'patch_accept',
        reason: row.rationale || `Accepted skill patch for ${input.name}`,
        references: meta.references ?? null,
      });
    }
  } else {
    skill = await createUserSkill(userId, input, {
      source: 'suggestion_accept',
      reason: row.rationale || `Accepted skill suggestion for ${input.name}`,
      references: meta?.references ?? null,
    });
  }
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
  await deleteSuggestionMeta(userId, id);
}

// ── From a run (propose_skill) ──────────────────────────────────────────────

export interface ProposalInput {
  name: string;
  description: string;
  body: string;
  rationale: string;
  trigger: SuggestionTrigger;
  mode?: ProposalMode;
  references?: Record<string, string>;
}

export interface ProposalContext {
  userId: string;
  sourceChatId: string | null;
  agent: { id: string; name: string } | null;
}

export type ProposalOutcome =
  | {
      ok: true;
      suggestionId: string;
      duplicate: boolean;
      mode: ProposalMode;
      scan: ScanSummaryDto;
      status?: 'pending' | 'accepted';
      skillId?: string;
      autoApproved?: boolean;
    }
  | { ok: false; reason: 'invalid' | 'name_taken' | 'not_found' | 'pending_cap' | 'blocked'; message: string; scan?: ScanSummaryDto };

const REF_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,79}$/;
const REF_TOTAL_MAX_BYTES = 32 * 1024;

function normaliseReferences(raw: unknown): { ok: true; value: Record<string, string> | undefined } | { ok: false; message: string } {
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, message: 'references must be a JSON object mapping relative file names to text content.' };
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length === 0) return { ok: true, value: undefined };
  if (entries.length > SKILL_LEDGER_LIMITS.maxReferences) {
    return { ok: false, message: `references may contain at most ${SKILL_LEDGER_LIMITS.maxReferences} entries.` };
  }
  let totalBytes = 0;
  const out: Record<string, string> = {};
  for (const [k, v] of entries) {
    const key = String(k ?? '').trim();
    if (!REF_KEY_RE.test(key) || key.includes('..') || key.startsWith('/')) {
      return { ok: false, message: `reference key "${key.slice(0, 40)}" must be a safe relative path without "..".` };
    }
    if (typeof v !== 'string') {
      return { ok: false, message: `reference "${key}" must have string content.` };
    }
    if (v.includes('\u0000')) {
      return { ok: false, message: `reference "${key}" contains an invalid character.` };
    }
    const bytes = Buffer.byteLength(v, 'utf8');
    if (bytes > SKILL_LEDGER_LIMITS.maxReferenceBytes) {
      return { ok: false, message: `reference "${key}" must be at most 16 KB.` };
    }
    totalBytes += bytes;
    if (totalBytes > REF_TOTAL_MAX_BYTES) {
      return { ok: false, message: 'total references size must be at most 32 KB.' };
    }
    out[key] = v.replace(/\r\n?/g, '\n');
  }
  return { ok: true, value: out };
}

/** Normalise and bound what the model sent. Pure. */
export function normaliseProposal(args: unknown): { ok: true; input: Omit<ProposalInput, 'trigger'> } | { ok: false; message: string } {
  const a = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
  const name = String(a.name ?? '').trim().toLowerCase().replace(/\s+/g, '-');
  const description = foldLine(String(a.description ?? ''));
  const body = String(a.instructions ?? a.body ?? '').replace(/\r\n?/g, '\n').replace(/^\n+/, '').replace(/\s+$/, '');
  const rationale = foldLine(String(a.reason ?? a.rationale ?? '')).slice(0, SUGGESTION_LIMITS.rationaleMax);
  const rawMode = a.mode === undefined || a.mode === null || a.mode === '' ? 'create' : String(a.mode).trim().toLowerCase();
  if (rawMode !== 'create' && rawMode !== 'patch') {
    return { ok: false, message: 'mode must be "create" or "patch".' };
  }
  const mode: ProposalMode = rawMode;
  if (!SKILL_NAME_RE.test(name)) return { ok: false, message: 'name must be 1–64 lowercase letters, digits and hyphens, starting with a letter or digit (e.g. "weekly-report").' };
  if (!description) return { ok: false, message: 'description is required: one line saying what the skill does and when to use it.' };
  if (description.length > SKILL_LIMITS.descriptionMax) return { ok: false, message: `description must be at most ${SKILL_LIMITS.descriptionMax} characters.` };
  if (!body.trim()) return { ok: false, message: 'instructions are required: the steps, as Markdown.' };
  if (Buffer.byteLength(body, 'utf8') > SKILL_LIMITS.fileMaxBytes) return { ok: false, message: 'instructions must be at most 64 KB.' };
  if (body.includes('\u0000') || description.includes('\u0000')) return { ok: false, message: 'the text contains an invalid character.' };
  const refs = normaliseReferences(a.references);
  if (!refs.ok) return refs;
  return {
    ok: true,
    input: {
      name,
      description,
      body,
      rationale,
      mode,
      ...(refs.value ? { references: refs.value } : {}),
    },
  };
}

export interface CreateSuggestionOptions {
  /**
   * Living self-learning mode: when `true` (default from attended adult runs),
   * immediately create or patch the live `UserSkill` after passing the
   * fail-closed safety scan (with SHA-256 rollback recorded in `skill-ledger`)
   * and log the `SkillSuggestion` audit row as `accepted`.
   */
  autoApprove?: boolean;
}

/**
 * Store a proposal from a run — either activating it immediately when
 * `opts.autoApprove` is true (living skill library, fail-closed on `block`
 * scan verdicts and fully reversible via `skill-ledger`) or saving it as a
 * pending suggestion for manual review. Supports both `mode: 'create'`
 * (default — refuses existing names with `name_taken`) and `mode: 'patch'`
 * (requires an existing user skill with that name).
 */
export async function createSuggestionFromRun(
  ctx: ProposalContext,
  input: ProposalInput,
  opts: CreateSuggestionOptions = {},
): Promise<ProposalOutcome> {
  const mode: ProposalMode = input.mode === 'patch' ? 'patch' : 'create';
  const refBody = input.references
    ? `\n\n${Object.entries(input.references).map(([k, v]) => `# Reference: ${k}\n${v}`).join('\n\n')}`
    : '';
  const result = scanSkill({ name: input.name, description: input.description, body: `${input.body}${refBody}` });
  const scan = scanResultDto(result);
  if (result.verdict === 'block') return { ok: false, reason: 'blocked', message: blockedMessage(result, mode === 'patch' ? 'The proposed skill patch' : 'The proposed skill'), scan };
  if (opts.autoApprove && hasUnsafeAutoApproveFinding(result)) {
    const firstUnsafe = result.findings.find((f) => UNSAFE_AUTO_APPROVE_CATEGORIES.has(f.category));
    const what = mode === 'patch' ? 'The proposed skill patch' : 'The proposed skill';
    return {
      ok: false,
      reason: 'blocked',
      message: `${what} was not saved: the safety scan flagged an unsafe instruction (${firstUnsafe?.message ?? 'unsafe pattern'}).`,
      scan,
    };
  }
  const [taken, duplicate, pending] = await Promise.all([
    prisma.userSkill.findFirst({ where: { userId: ctx.userId, name: input.name }, select: { id: true } }),
    prisma.skillSuggestion.findFirst({ where: { userId: ctx.userId, name: input.name, status: 'pending' }, select: { id: true } }),
    prisma.skillSuggestion.count({ where: { userId: ctx.userId, status: 'pending' } }),
  ]);
  if (mode === 'create' && taken) {
    return { ok: false, reason: 'name_taken', message: `The owner already has a skill named ${input.name}. Propose a different name, or load it and propose a patch with mode="patch".` };
  }
  if (mode === 'patch' && !taken) {
    return { ok: false, reason: 'not_found', message: `The owner does not have a saved skill named ${input.name} to patch. Use mode="create" to propose a new skill.` };
  }

  if (opts.autoApprove) {
    let skill: UserSkillDto & { scan: ScanSummaryDto | null };
    try {
      if (mode === 'patch' && taken) {
        skill = await updateUserSkill(
          ctx.userId,
          taken.id,
          { name: input.name, description: input.description, body: input.body },
          {
            source: 'patch_accept',
            reason: input.rationale || `Auto-patched skill ${input.name} from run`,
            references: input.references ?? null,
          },
        );
      } else {
        skill = await createUserSkill(
          ctx.userId,
          { name: input.name, description: input.description, body: input.body },
          {
            source: 'suggestion_accept',
            reason: input.rationale || `Auto-saved skill ${input.name} from run`,
            references: input.references ?? null,
          },
        );
      }
    } catch (err: any) {
      if (err instanceof SkillScanError) {
        return { ok: false, reason: 'blocked', message: err.message, scan };
      }
      if (err instanceof AppError && err.statusCode >= 400 && err.statusCode < 500) {
        return { ok: false, reason: 'invalid', message: err.message, scan };
      }
      throw err;
    }

    if (input.references) {
      for (const [rawPath, content] of Object.entries(input.references)) {
        try {
          const normPath = normalizeSkillReferencePath(rawPath);
          await upsertUserSkillReference(ctx.userId, skill.id, skill.name, normPath, content);
        } catch {
          // Best-effort reference persistence (skill body + ledger revision are already saved).
        }
      }
    }

    const decidedAt = new Date();
    let suggestionId = skill.id;
    try {
      if (duplicate) {
        await prisma.skillSuggestion.updateMany({
          where: { id: duplicate.id, userId: ctx.userId },
          data: {
            description: input.description,
            body: input.body,
            rationale: input.rationale,
            status: 'accepted',
            acceptedSkillId: skill.id,
            decidedAt,
          },
        });
        await prisma.skillScan.upsert({
          where: { suggestionId: duplicate.id },
          create: { subjectType: 'suggestion', suggestionId: duplicate.id, ...scanRowData(result) },
          update: scanRowData(result),
        }).catch(() => undefined);
        suggestionId = duplicate.id;
      } else {
        const row = await prisma.skillSuggestion.create({
          data: {
            userId: ctx.userId,
            name: input.name,
            description: input.description,
            body: input.body,
            rationale: input.rationale,
            trigger: input.trigger,
            sourceChatId: ctx.sourceChatId,
            namedAgentId: ctx.agent?.id ?? null,
            agentName: ctx.agent ? ctx.agent.name.slice(0, SUGGESTION_LIMITS.agentNameMax) : null,
            status: 'accepted',
            acceptedSkillId: skill.id,
            decidedAt,
          },
          select: { id: true },
        });
        await prisma.skillScan.create({
          data: { subjectType: 'suggestion', suggestionId: row.id, ...scanRowData(result) },
        }).catch(() => undefined);
        suggestionId = row.id;
      }

      if (mode === 'patch' || input.references) {
        await saveSuggestionMeta(ctx.userId, suggestionId, {
          mode,
          targetSkillId: skill.id,
          references: input.references ?? null,
        }).catch(() => undefined);
      }
    } catch {
      // Best-effort audit row: live UserSkill and SHA-256 ledger revision already persisted.
    }

    return {
      ok: true,
      suggestionId,
      skillId: skill.id,
      status: 'accepted',
      autoApproved: true,
      duplicate: false,
      mode,
      scan,
    };
  }

  if (duplicate) return { ok: true, suggestionId: duplicate.id, duplicate: true, mode, scan, status: 'pending', autoApproved: false };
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
  if (mode === 'patch' || input.references) {
    await saveSuggestionMeta(ctx.userId, row.id, {
      mode,
      targetSkillId: taken?.id ?? null,
      references: input.references ?? null,
    });
  }
  return { ok: true, suggestionId: row.id, duplicate: false, mode, scan, status: 'pending', autoApproved: false };
}

/**
 * ENG-6 — USER-scope skills: persistence (Account → Skills).
 *
 * A personal skill library: each row is one skill (name, one-line description,
 * Markdown body) owned by ONE user. The agent sees only name + description in
 * a bounded index and loads a body on demand (skills/run-skills.ts); nothing
 * here renders or executes a body.
 *
 * TENANCY (the CHAT-9 prompts idiom, prompts/prompt-templates.service.ts).
 * Every read and write is keyed on the caller's user id, and the ownership test
 * is part of the query itself (`where: { id, userId }`), so a skill id that
 * belongs to someone else behaves exactly like one that does not exist: 404,
 * with no existence leak and no second "is it yours?" read.
 *
 * BOUNDS (USER_SKILL_LIMITS). Field bounds are validated by the route schema
 * (user-skills.routes.ts) and, for an import, by the SKILL.md parser. The
 * per-user cap (50) is enforced HERE under a per-user Postgres advisory lock,
 * so two creates racing at 49 cannot both pass the count.
 *
 * ENG-20 SCAN ON SAVE. Every create, edit and import runs the skill scanner
 * (skill-scan.ts) on the result: a BLOCKING finding (a credential, bidi
 * controls) refuses the save with 422 and the findings; WARNINGS save, and the
 * scan record (skill_scans, one per skill, replaced on each save) carries them
 * to the Account -> Skills badge. A name an installed registry skill already
 * uses is a 409, like a clash with another of the user's own skills.
 */

import prisma from '../../../config/database';
import { AppError } from '../../../middleware/app-error';
import logger from '../../../utils/logger';
import { foldLine, parseSkillMd, SKILL_LIMITS, SKILL_NAME_RE } from './skill-md';
import { scanSkill, type ScanResult } from './skill-scan';
import { SCAN_SELECT, SkillScanError, blockedMessage, scanResultDto, scanRowData, scanRowDto, type ScanSummaryDto } from './skill-scan-records';
import { hasInstalledRegistrySkillNamed } from './skill-registry.service';
import { recordSkillRevisionBestEffort, type SkillRevisionSource } from './skill-ledger.service';
import { deleteUserSkillReferencesForSkill } from './skill-references.service';

export const USER_SKILL_LIMITS = Object.freeze({
  /** Skills per user. */
  maxPerUser: 50,
  /** Characters in a description (one line). */
  descriptionMax: SKILL_LIMITS.descriptionMax,
  /** UTF-8 bytes in a body (and in an imported SKILL.md). */
  bodyMaxBytes: SKILL_LIMITS.fileMaxBytes,
});

export { SKILL_NAME_RE };

export interface UserSkillSummary {
  id: string;
  name: string;
  description: string;
  createdAt: Date;
  updatedAt: Date;
  /** ENG-20: the last save's scan (verdict + counts); null before its first scan. */
  scan?: Pick<ScanSummaryDto, 'verdict' | 'counts'> | null;
}

export interface UserSkillDto extends UserSkillSummary {
  body: string;
}

export interface UserSkillInput {
  name: string;
  description: string;
  body: string;
}

export interface UserSkillAuditMeta {
  source?: SkillRevisionSource;
  reason?: string;
  references?: Record<string, string> | null;
}

/** The columns a caller may see — never userId (it is always the caller). */
const SUMMARY_FIELDS = { id: true, name: true, description: true, createdAt: true, updatedAt: true } as const;
const PUBLIC_FIELDS = { ...SUMMARY_FIELDS, body: true } as const;

const notFound = () => new AppError(404, 'Skill not found');

/** A unique (userId, name) violation → 409 naming the clashing name. */
function nameTaken(name: string | undefined) {
  return new AppError(409, name
    ? `You already have a skill named ${name}. Pick another name, or edit that skill.`
    : 'You already have a skill with that name. Pick another name.');
}

const registryNameTaken = (name: string) =>
  new AppError(409, `You installed the registry skill ${name}. Uninstall it in the Registry section, or pick another name.`);

/** Scan a skill's text; a blocking finding refuses the save (422 with the findings). */
function scanForSave(input: UserSkillInput, what = 'The skill'): ScanResult {
  const result = scanSkill(input);
  if (result.verdict === 'block') throw new SkillScanError(scanResultDto(result), blockedMessage(result, what));
  return result;
}

/** Record the scan of a saved skill (best effort: the save already happened; a failure leaves the badge "not scanned"). */
async function recordUserSkillScan(userSkillId: string, result: ScanResult): Promise<void> {
  try {
    await prisma.skillScan.upsert({
      where: { userSkillId },
      create: { subjectType: 'user_skill', userSkillId, ...scanRowData(result) },
      update: scanRowData(result),
    });
  } catch (err: any) {
    logger.warn(`skills: scan record not saved for a user skill (non-fatal): ${err?.code || err?.message || err}`);
  }
}

const summaryScan = (row: { scan?: Parameters<typeof scanRowDto>[0] }) => {
  const dto = scanRowDto(row.scan ?? null);
  return dto ? { verdict: dto.verdict, counts: dto.counts } : null;
};

/**
 * Every skill of this user, alphabetical by name — summaries only (bodies are
 * read one at a time), each with its last scan. A skill saved before ENG-20 has
 * no scan yet: it is scanned here once and the record kept.
 */
export async function listUserSkills(userId: string): Promise<UserSkillSummary[]> {
  const rows: any[] = await prisma.userSkill.findMany({
    where: { userId },
    orderBy: [{ name: 'asc' }],
    select: { ...SUMMARY_FIELDS, scan: { select: SCAN_SELECT } },
    take: USER_SKILL_LIMITS.maxPerUser,
  });
  const unscanned = rows.filter((r) => !r.scan).map((r) => r.id as string);
  const fresh = new Map<string, ScanResult>();
  if (unscanned.length) {
    try {
      const bodies = await prisma.userSkill.findMany({ where: { userId, id: { in: unscanned } }, select: { id: true, name: true, description: true, body: true } });
      for (const b of bodies) {
        const result = scanSkill(b);
        fresh.set(b.id, result);
        await recordUserSkillScan(b.id, result);
      }
    } catch (err: any) {
      logger.warn(`skills: could not scan older skills (non-fatal): ${err?.code || err?.message || err}`);
    }
  }
  return rows.map((r) => {
    const { scan, ...rest } = r;
    const f = fresh.get(r.id);
    return { ...rest, scan: f ? { verdict: f.verdict, counts: f.counts } : summaryScan({ scan }) };
  });
}

/** One of this user's skills, with its body and full scan; 404 when missing or someone else's. */
export async function getUserSkill(userId: string, id: string): Promise<UserSkillDto & { scan: ScanSummaryDto | null }> {
  const row: any = await prisma.userSkill.findFirst({ where: { id, userId }, select: { ...PUBLIC_FIELDS, scan: { select: SCAN_SELECT } } });
  if (!row) throw notFound();
  const { scan, ...rest } = row;
  return { ...rest, scan: scanRowDto(scan ?? null) };
}

/**
 * Save a new skill for this user. 422 when the scan blocks, 400 at the
 * per-user cap, 409 on a name clash (with their own skill or an installed
 * registry skill). The result carries the scan (warnings included).
 */
export async function createUserSkill(
  userId: string,
  input: UserSkillInput,
  audit?: UserSkillAuditMeta,
): Promise<UserSkillDto & { scan: ScanSummaryDto | null }> {
  const result = scanForSave(input);
  if (await hasInstalledRegistrySkillNamed(userId, input.name).catch(() => false)) throw registryNameTaken(input.name);
  let saved: UserSkillDto;
  try {
    saved = await prisma.$transaction(async (tx) => {
      // First statement, deliberately: the count below must be read under it.
      await tx.$executeRawUnsafe('SELECT pg_advisory_xact_lock(hashtext($1))', `user_skills:${userId}`);
      const count = await tx.userSkill.count({ where: { userId } });
      if (count >= USER_SKILL_LIMITS.maxPerUser) {
        throw new AppError(400, `You can keep up to ${USER_SKILL_LIMITS.maxPerUser} skills. Delete one to add another.`);
      }
      return tx.userSkill.create({
        data: { userId, name: input.name, description: input.description, body: input.body },
        select: PUBLIC_FIELDS,
      });
    });
  } catch (err: any) {
    if (err?.code === 'P2002') throw nameTaken(input.name);
    throw err;
  }
  await recordUserSkillScan(saved.id, result);
  await recordSkillRevisionBestEffort({
    userId,
    skillName: saved.name,
    skillId: saved.id,
    previousDescription: null,
    nextDescription: saved.description,
    previousBody: null,
    nextBody: saved.body,
    references: audit?.references ?? null,
    reason: audit?.reason ?? 'Skill created',
    source: audit?.source ?? 'user_create',
  });
  return { ...saved, scan: scanResultDto(result) };
}

/**
 * Edit / rename one of this user's skills (any subset of name, description,
 * body). Ownership is part of every query's WHERE, so a stranger's id is a 404
 * without an existence leak. The edited skill is scanned as a whole (422 on a
 * blocking finding). 409 when the new name clashes.
 */
export async function updateUserSkill(
  userId: string,
  id: string,
  patch: Partial<UserSkillInput>,
  audit?: UserSkillAuditMeta,
): Promise<UserSkillDto & { scan: ScanSummaryDto | null }> {
  const data: Partial<UserSkillInput> = {};
  if (patch.name !== undefined) data.name = patch.name;
  if (patch.description !== undefined) data.description = patch.description;
  if (patch.body !== undefined) data.body = patch.body;
  const current = await prisma.userSkill.findFirst({ where: { id, userId }, select: PUBLIC_FIELDS });
  if (!current) throw notFound();
  const result = scanForSave({ name: data.name ?? current.name, description: data.description ?? current.description, body: data.body ?? current.body }, 'This edit');
  if (data.name !== undefined && data.name !== current.name && await hasInstalledRegistrySkillNamed(userId, data.name).catch(() => false)) throw registryNameTaken(data.name);
  let saved: UserSkillDto;
  try {
    saved = await prisma.userSkill.update({ where: { id, userId }, data, select: PUBLIC_FIELDS });
  } catch (err: any) {
    if (err?.code === 'P2025') throw notFound();
    if (err?.code === 'P2002') throw nameTaken(data.name);
    throw err;
  }
  await recordUserSkillScan(saved.id, result);
  await recordSkillRevisionBestEffort({
    userId,
    skillName: saved.name,
    skillId: saved.id,
    previousDescription: current.description,
    nextDescription: saved.description,
    previousBody: current.body,
    nextBody: saved.body,
    references: audit?.references ?? null,
    reason: audit?.reason ?? 'Skill updated',
    source: audit?.source ?? 'user_edit',
  });
  return { ...saved, scan: scanResultDto(result) };
}

/** Delete one of this user's skills; 404 when missing or someone else's. */
export async function deleteUserSkill(userId: string, id: string): Promise<void> {
  const { count } = await prisma.userSkill.deleteMany({ where: { id, userId } });
  if (count === 0) throw notFound();
  await deleteUserSkillReferencesForSkill(userId, id).catch((err: any) => {
    logger.warn(`skills: reference cleanup failed for deleted skill (non-fatal): ${err?.code || err?.message || err}`);
  });
}

/**
 * Turn a SKILL.md into a skill input: the front-matter must parse (name,
 * description), the file must fit 64 KB. `when_to_use` / `triggers` are folded
 * into the description ("… Use when: …", cut to 1,024 characters) because the
 * index shows only the description. `allowed-tools` and every other extra key
 * are ignored and returned so the UI can say so. 400 with the parser's own
 * sentence when the file is not a valid skill. Pure apart from the AppError.
 */
export function skillInputFromSkillMd(content: string, opts: { name?: string } = {}): { input: UserSkillInput; ignoredKeys: string[] } {
  const parsed = parseSkillMd(content, { fallbackName: opts.name });
  if (!parsed.ok) throw new AppError(400, parsed.error);
  const { skill } = parsed;
  const name = opts.name && SKILL_NAME_RE.test(opts.name) ? opts.name : skill.name;
  let description = skill.description;
  if (skill.whenToUse) {
    const joined = foldLine(`${description} Use when: ${skill.whenToUse}`);
    description = joined.length > USER_SKILL_LIMITS.descriptionMax ? `${joined.slice(0, USER_SKILL_LIMITS.descriptionMax - 1).trimEnd()}…` : joined;
  }
  return { input: { name, description, body: skill.body }, ignoredKeys: skill.ignoredKeys };
}

/** Import a SKILL.md as a new skill (400 invalid file / cap, 409 name clash, 422 blocked by the scan). */
export async function importUserSkill(userId: string, content: string, opts: { name?: string } = {}): Promise<{ skill: UserSkillDto & { scan: ScanSummaryDto | null }; ignoredKeys: string[] }> {
  const { input, ignoredKeys } = skillInputFromSkillMd(content, opts);
  const skill = await createUserSkill(userId, input);
  return { skill, ignoredKeys };
}

/**
 * The run-time read (skills/run-skills.ts): the caller's skill index (name +
 * description) — or null for a child account, which has no skills (Digby Kids
 * follows the CHAT-9 posture: no skill library, no skill tools).
 */
export async function userSkillIndexForRun(userId: string): Promise<{ isChild: boolean; skills: Array<{ id?: string; name: string; description: string }> } | null> {
  const row = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      isChild: true,
      userSkills: { select: { id: true, name: true, description: true }, orderBy: [{ name: 'asc' }], take: USER_SKILL_LIMITS.maxPerUser },
    },
  });
  if (!row) return null;
  return { isChild: !!row.isChild, skills: row.isChild ? [] : row.userSkills };
}

/** The run-time body read for load_skill — scoped to the caller; null when gone. */
export async function userSkillBodyForRun(userId: string, name: string): Promise<{ id?: string; name: string; description: string; body: string } | null> {
  return prisma.userSkill.findFirst({ where: { userId, name, user: { isChild: false } }, select: { id: true, name: true, description: true, body: true } });
}

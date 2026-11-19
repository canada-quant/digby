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
 */

import prisma from '../../../config/database';
import { AppError } from '../../../middleware/app-error';
import { foldLine, parseSkillMd, SKILL_LIMITS, SKILL_NAME_RE } from './skill-md';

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
}

export interface UserSkillDto extends UserSkillSummary {
  body: string;
}

export interface UserSkillInput {
  name: string;
  description: string;
  body: string;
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

/** Every skill of this user, alphabetical by name — summaries only (bodies are read one at a time). */
export async function listUserSkills(userId: string): Promise<UserSkillSummary[]> {
  return prisma.userSkill.findMany({
    where: { userId },
    orderBy: [{ name: 'asc' }],
    select: SUMMARY_FIELDS,
    take: USER_SKILL_LIMITS.maxPerUser,
  });
}

/** One of this user's skills, with its body; 404 when missing or someone else's. */
export async function getUserSkill(userId: string, id: string): Promise<UserSkillDto> {
  const row = await prisma.userSkill.findFirst({ where: { id, userId }, select: PUBLIC_FIELDS });
  if (!row) throw notFound();
  return row;
}

/** Save a new skill for this user. 400 at the per-user cap, 409 on a name clash. */
export async function createUserSkill(userId: string, input: UserSkillInput): Promise<UserSkillDto> {
  try {
    return await prisma.$transaction(async (tx) => {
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
}

/**
 * Edit / rename one of this user's skills (any subset of name, description,
 * body). Ownership is part of the update's own WHERE, so a stranger's id is a
 * 404 (P2025) without a separate read. 409 when the new name clashes.
 */
export async function updateUserSkill(userId: string, id: string, patch: Partial<UserSkillInput>): Promise<UserSkillDto> {
  const data: Partial<UserSkillInput> = {};
  if (patch.name !== undefined) data.name = patch.name;
  if (patch.description !== undefined) data.description = patch.description;
  if (patch.body !== undefined) data.body = patch.body;
  try {
    return await prisma.userSkill.update({ where: { id, userId }, data, select: PUBLIC_FIELDS });
  } catch (err: any) {
    if (err?.code === 'P2025') throw notFound();
    if (err?.code === 'P2002') throw nameTaken(data.name);
    throw err;
  }
}

/** Delete one of this user's skills; 404 when missing or someone else's. */
export async function deleteUserSkill(userId: string, id: string): Promise<void> {
  const { count } = await prisma.userSkill.deleteMany({ where: { id, userId } });
  if (count === 0) throw notFound();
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

/** Import a SKILL.md as a new skill (400 invalid file / cap, 409 name clash). */
export async function importUserSkill(userId: string, content: string, opts: { name?: string } = {}): Promise<{ skill: UserSkillDto; ignoredKeys: string[] }> {
  const { input, ignoredKeys } = skillInputFromSkillMd(content, opts);
  const skill = await createUserSkill(userId, input);
  return { skill, ignoredKeys };
}

/**
 * The run-time read (skills/run-skills.ts): the caller's skill index (name +
 * description) — or null for a child account, which has no skills (Digby Kids
 * follows the CHAT-9 posture: no skill library, no skill tools).
 */
export async function userSkillIndexForRun(userId: string): Promise<{ isChild: boolean; skills: Array<{ name: string; description: string }> } | null> {
  const row = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      isChild: true,
      userSkills: { select: { name: true, description: true }, orderBy: [{ name: 'asc' }], take: USER_SKILL_LIMITS.maxPerUser },
    },
  });
  if (!row) return null;
  return { isChild: !!row.isChild, skills: row.isChild ? [] : row.userSkills };
}

/** The run-time body read for load_skill — scoped to the caller; null when gone. */
export async function userSkillBodyForRun(userId: string, name: string): Promise<{ name: string; description: string; body: string } | null> {
  return prisma.userSkill.findFirst({ where: { userId, name, user: { isChild: false } }, select: { name: true, description: true, body: true } });
}

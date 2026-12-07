/**
 * The BUILT-IN SKILL LIBRARY, per user (Account → Skills → Built-in library):
 * browse it, read one skill, hide / show one. The library itself is code
 * (skills/skill-library.ts); the only per-user state is the hide list
 * (skill_library_hides, one row per hidden skill).
 *
 * TENANCY: every query is keyed on the caller (`where: { userId }`). A name
 * that is not a library skill is a 404 (nothing to hide).
 *
 * "Customized": the user has a skill of their own with the same name — it
 * replaces the library one in every run (repo > user > registry > library), so
 * the page says so instead of offering a hide that would change nothing.
 */

import prisma from '../../../config/database';
import { AppError } from '../../../middleware/app-error';
import { LIBRARY_CATEGORIES } from './skill-index';
import { librarySkillByName, libraryVersion, skillLibrary, type LibrarySurface } from './skill-library';
import { skillLibraryDisabled } from './skill-tool-names';

export interface LibrarySkillSummaryDto {
  name: string;
  description: string;
  category: string;
  surface: LibrarySurface;
  /** The first 12 hex of the shipped file's sha256 (changes with every edit that deploys). */
  version: string;
  /** This user hid it: it is not in their runs. */
  hidden: boolean;
  /** This user has a skill of their own with this name, which replaces it. */
  customized: boolean;
}

export interface LibrarySkillDto extends LibrarySkillSummaryDto {
  body: string;
}

export interface LibraryListDto {
  /** false when SKILLS_LIBRARY_DISABLED=1 (or SKILLS_DISABLED=1): runs do not list the library. */
  enabled: boolean;
  categories: string[];
  skills: LibrarySkillSummaryDto[];
}

const notFound = () => new AppError(404, 'There is no built-in skill with that name');

async function userState(userId: string): Promise<{ hidden: Set<string>; own: Set<string> }> {
  const [hides, own] = await Promise.all([
    prisma.skillLibraryHide.findMany({ where: { userId }, select: { name: true } }),
    prisma.userSkill.findMany({ where: { userId }, select: { name: true } }),
  ]);
  return { hidden: new Set(hides.map((h: { name: string }) => h.name)), own: new Set(own.map((s: { name: string }) => s.name)) };
}

function enabled(): boolean {
  return process.env.SKILLS_DISABLED !== '1' && !skillLibraryDisabled();
}

/** The library as one user sees it: every skill, with their hidden / customized flags. */
export async function listLibraryForUser(userId: string): Promise<LibraryListDto> {
  const { hidden, own } = await userState(userId);
  return {
    enabled: enabled(),
    categories: [...LIBRARY_CATEGORIES],
    skills: skillLibrary().skills.map((s) => ({
      name: s.name, description: s.description, category: s.category, surface: s.surface, version: libraryVersion(s),
      hidden: hidden.has(s.name), customized: own.has(s.name),
    })),
  };
}

/** One library skill with its instructions. 404 when no such library skill. */
export async function getLibrarySkillForUser(userId: string, name: string): Promise<LibrarySkillDto> {
  const s = librarySkillByName(name);
  if (!s) throw notFound();
  const { hidden, own } = await userState(userId);
  return {
    name: s.name, description: s.description, category: s.category, surface: s.surface, version: libraryVersion(s),
    hidden: hidden.has(s.name), customized: own.has(s.name), body: s.body,
  };
}

/** Hide (or show again) one library skill for this user. Idempotent. 404 when no such library skill. */
export async function setLibrarySkillHidden(userId: string, name: string, hide: boolean): Promise<LibrarySkillSummaryDto> {
  const s = librarySkillByName(name);
  if (!s) throw notFound();
  if (hide) {
    await prisma.skillLibraryHide.upsert({
      where: { userId_name: { userId, name } },
      create: { userId, name },
      update: {},
    });
  } else {
    await prisma.skillLibraryHide.deleteMany({ where: { userId, name } });
  }
  const own = await prisma.userSkill.findFirst({ where: { userId, name }, select: { id: true } });
  return {
    name: s.name, description: s.description, category: s.category, surface: s.surface, version: libraryVersion(s),
    hidden: hide, customized: !!own,
  };
}

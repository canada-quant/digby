/**
 * The BUILT-IN SKILL LIBRARY — ~30 SKILL.md skills every adult account has out
 * of the box (private addition, shipped with the ENG-20 port of public
 * 3a57e9c / PR #132).
 *
 * WHERE THEY LIVE. `backend/skills-library/<name>/SKILL.md`, in the repository
 * and in the image (backend/Dockerfile copies the folder next to dist/). They
 * are CODE: written and reviewed like any other change, versioned by the
 * deploy. Front-matter: `name`, `description` (the one line load_skill's
 * catalog shows), `category` (one of LIBRARY_CATEGORIES — the compact index
 * groups by it) and optional `surface: coding` (only offered on a run that has
 * a workspace — the skill needs run_command / apply_patch and friends).
 *
 * WHY A READ-ONLY SCOPE AND NOT THE SIGNED REGISTRY (the ENG-20 design choice).
 * The registry exists to carry skills whose bytes the image does NOT vouch
 * for — admin-published or imported text living in the database — so it signs
 * them and re-verifies on every load. Library skills already ARE the image:
 * signing them at boot with the instance key would attest to nothing the
 * deploy does not, would make the library depend on a signing key every
 * instance must provision (production ships with none configured — the
 * registry stays inert until an admin sets one), and installing ~30 rows per
 * user (plus a backfill) would turn "every adult has them" into a data
 * migration. So the library is its own scope: the lowest precedence (repo >
 * user > registry > library — any skill of the same name replaces a library
 * one, which is how an owner customises it: "Make it mine" copies it into
 * their own skills), read-only, and HIDEABLE per user (skill_library_hides).
 *
 * INTEGRITY + SAFETY. Each file passes the same gates as every other skill —
 * the one SKILL.md parser (skill-md.ts) and the ENG-20 scanner (skill-scan.ts):
 * a file that does not parse, is not `clean`, names an unknown category or
 * duplicates a name is LEFT OUT (one warn line, never a crash), and
 * skill-library.test.ts fails CI on any of those — plus that every tool a skill
 * names exists on the surface it is offered to. Bodies load once per process
 * and are served from memory with their sha256.
 *
 * WHO GETS THEM. Every adult account, in chats and coding sessions (the
 * orchestrator / chat lead only). Never Digby Kids (loadRunSkills returns null
 * for a child; the routes rejectChild), never an anonymous run, never a
 * supervisor (its job is dispatch, not the user's deliverables), never a
 * worker. Kill switch SKILLS_LIBRARY_DISABLED=1 (and SKILLS_DISABLED=1).
 */

import { createHash } from 'crypto';
import { readFileSync, readdirSync, statSync } from 'fs';
import * as path from 'path';
import logger from '../../../utils/logger';
import { foldLine, parseFrontMatter, parseSkillMd, SKILL_LIMITS, SKILL_NAME_RE } from './skill-md';
import { scanSkill } from './skill-scan';
import { LIBRARY_CATEGORIES, type LibraryCategory, type SkillIndexEntry } from './skill-index';

export type LibrarySurface = 'any' | 'coding';

export interface LibrarySkill {
  name: string;
  description: string;
  body: string;
  category: LibraryCategory;
  surface: LibrarySurface;
  /** sha256 (hex) of the SKILL.md file as shipped. */
  sha256: string;
  bytes: number;
}

export interface LibraryProblem {
  folder: string;
  reason: string;
}

export interface LibraryLoad {
  dir: string;
  skills: LibrarySkill[];
  problems: LibraryProblem[];
}

export const LIBRARY_LIMITS = Object.freeze({
  /** Folders read (a guard; the shipped library is ~30). */
  maxSkills: 60,
});

/** The library folder: backend/skills-library (src/ and dist/ both sit four levels below backend/). */
export function defaultLibraryDir(): string {
  return path.resolve(__dirname, '..', '..', '..', '..', 'skills-library');
}

function readFrontMatterExtras(text: string): { category?: string; surface?: string } {
  const lines = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n').split('\n');
  let close = -1;
  for (let k = 1; k < lines.length; k++) if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[k])) { close = k; break; }
  if (close < 0) return {};
  const fm = parseFrontMatter(lines.slice(1, close), 2);
  const text1 = (v: unknown) => (typeof v === 'string' ? foldLine(v) : undefined);
  return { category: text1(fm.category), surface: text1(fm.surface) };
}

/**
 * Read and validate one library folder. Pure apart from the file read; never
 * throws (every refusal is a LibraryProblem).
 */
export function loadSkillLibrary(dir: string = defaultLibraryDir()): LibraryLoad {
  const out: LibraryLoad = { dir, skills: [], problems: [] };
  let folders: string[];
  try {
    folders = readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
  } catch (err: any) {
    out.problems.push({ folder: '.', reason: `the library folder could not be read (${err?.code || 'error'})` });
    return out;
  }
  const seen = new Set<string>();
  for (const folder of folders.slice(0, LIBRARY_LIMITS.maxSkills)) {
    const file = path.join(dir, folder, 'SKILL.md');
    try {
      const st = statSync(file);
      if (!st.isFile()) { out.problems.push({ folder, reason: 'SKILL.md is not a file' }); continue; }
      if (st.size > SKILL_LIMITS.fileMaxBytes) { out.problems.push({ folder, reason: `SKILL.md is larger than ${SKILL_LIMITS.fileMaxBytes} bytes` }); continue; }
      const text = readFileSync(file, 'utf8');
      const parsed = parseSkillMd(text, { fallbackName: folder });
      if (!parsed.ok) { out.problems.push({ folder, reason: parsed.error }); continue; }
      const { skill } = parsed;
      if (skill.name !== folder) { out.problems.push({ folder, reason: `its name "${skill.name}" does not match its folder` }); continue; }
      if (!SKILL_NAME_RE.test(skill.name) || seen.has(skill.name)) { out.problems.push({ folder, reason: 'duplicate or invalid name' }); continue; }
      const extras = readFrontMatterExtras(text);
      const category = (LIBRARY_CATEGORIES as readonly string[]).includes(extras.category ?? '') ? (extras.category as LibraryCategory) : null;
      if (!category) { out.problems.push({ folder, reason: `category must be one of: ${LIBRARY_CATEGORIES.join(', ')}` }); continue; }
      const surface: LibrarySurface | null = !extras.surface || extras.surface === 'any' ? 'any' : extras.surface === 'coding' ? 'coding' : null;
      if (!surface) { out.problems.push({ folder, reason: 'surface must be "any" or "coding"' }); continue; }
      const scan = scanSkill({ name: skill.name, description: skill.description, body: skill.body });
      if (scan.verdict !== 'clean') {
        const first = scan.findings[0];
        out.problems.push({ folder, reason: `the skill scan is not clean (${scan.verdict}: ${first ? `${first.rule} line ${first.line}` : 'unknown'})` });
        continue;
      }
      seen.add(skill.name);
      out.skills.push({
        name: skill.name, description: skill.description, body: skill.body, category, surface,
        sha256: createHash('sha256').update(text, 'utf8').digest('hex'), bytes: Buffer.byteLength(text, 'utf8'),
      });
    } catch (err: any) {
      out.problems.push({ folder, reason: `could not be read (${err?.code || err?.message || 'error'})` });
    }
  }
  if (folders.length > LIBRARY_LIMITS.maxSkills) out.problems.push({ folder: '.', reason: `more than ${LIBRARY_LIMITS.maxSkills} folders; the rest were not read` });
  return out;
}

let cache: LibraryLoad | null = null;

/** The library for this process (read once, then served from memory). Problems are logged once. */
export function skillLibrary(): LibraryLoad {
  if (cache) return cache;
  cache = loadSkillLibrary();
  for (const p of cache.problems) logger.warn(`skills: built-in library skill left out — ${p.folder}: ${p.reason}`);
  return cache;
}

/** Tests only: forget the cached library. */
export function __resetSkillLibraryForTests(): void {
  cache = null;
}

/** One library skill by name, or null. */
export function librarySkillByName(name: string): LibrarySkill | null {
  return skillLibrary().skills.find((s) => s.name === name) ?? null;
}

/**
 * The library entries ONE run lists: everything the run's surface can use
 * (`coding` skills only where the run has a workspace), minus the skills this
 * user hid. Pure apart from the cached read.
 */
export function libraryIndexForRun(opts: { coding: boolean; hidden?: Iterable<string> }): SkillIndexEntry[] {
  const hidden = new Set(opts.hidden ?? []);
  return skillLibrary().skills
    .filter((s) => !hidden.has(s.name) && (s.surface === 'any' || opts.coding))
    .map((s) => ({ name: s.name, description: s.description, scope: 'library' as const, category: s.category }));
}

/** Short content version shown in the UI and the load_skill header: the first 12 hex of the sha256. */
export function libraryVersion(s: Pick<LibrarySkill, 'sha256'>): string {
  return s.sha256.slice(0, 12);
}

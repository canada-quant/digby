/**
 * Deterministic Skill Library Hygiene Analyzer (zero LLM cost).
 *
 * Complements `skill-roi.service.ts` (90-day outcome ROI curator) by inspecting
 * the caller's actual saved skill library for structural bloat and conflicts:
 *   - Near-duplicate skill pairs (Jaccard token similarity >= 0.55)
 *   - Trigger/description overlap (skills competing on the same cue words)
 *   - Oversized instructions (> 16 KB UTF-8) that waste agent context budget
 *   - Stale untouched skills (> 90 days since last edit)
 *
 * Read-only, owner-scoped, deterministic, and non-destructive.
 */

import prisma from '../../../config/database';
import { utf8Bytes } from './skill-md';

export interface SkillHygieneSourceItem {
  id: string;
  name: string;
  description: string;
  body: string;
  updatedAt: Date;
}

export interface DuplicateSkillPair {
  a: { id: string; name: string };
  b: { id: string; name: string };
  similarity: number;
  reason: 'near_duplicate_body' | 'overlapping_description';
  recommendation: string;
}

export interface OversizedSkillWarning {
  id: string;
  name: string;
  bodyBytes: number;
  recommendation: string;
}

export interface StaleSkillWarning {
  id: string;
  name: string;
  daysSinceUpdate: number;
  recommendation: string;
}

export interface SkillHygieneReport {
  analyzedSkills: number;
  totalBodyBytes: number;
  duplicates: DuplicateSkillPair[];
  oversized: OversizedSkillWarning[];
  stale: StaleSkillWarning[];
  generatedAt: string;
}

export const SKILL_HYGIENE_DEFAULTS = Object.freeze({
  duplicateBodyThreshold: 0.55,
  duplicateDescThreshold: 0.65,
  oversizedBytes: 16 * 1024,
  staleDays: 90,
});

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'when', 'use',
  'your', 'you', 'are', 'can', 'will', 'not', 'all', 'any', 'but', 'how',
  'run', 'make', 'always', 'never', 'only', 'then', 'than', 'have', 'has',
]);

/** Tokenize text into normalized content tokens (>= 3 chars, stop-words removed). Pure. */
export function tokenizeSkillText(text: string): Set<string> {
  const tokens = String(text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w));
  return new Set(tokens);
}

/** Jaccard similarity between two token sets in [0, 1]. Pure. */
export function jaccardSimilarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const tok of small) {
    if (large.has(tok)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : Number((intersection / union).toFixed(3));
}

/** Pure analyzer over a list of user skills. */
export function analyzeSkillLibraryHygiene(
  skills: readonly SkillHygieneSourceItem[],
  opts: {
    now?: Date;
    duplicateBodyThreshold?: number;
    duplicateDescThreshold?: number;
    oversizedBytes?: number;
    staleDays?: number;
  } = {},
): SkillHygieneReport {
  const now = opts.now ?? new Date();
  const bodyThresh = opts.duplicateBodyThreshold ?? SKILL_HYGIENE_DEFAULTS.duplicateBodyThreshold;
  const descThresh = opts.duplicateDescThreshold ?? SKILL_HYGIENE_DEFAULTS.duplicateDescThreshold;
  const oversizedBytes = opts.oversizedBytes ?? SKILL_HYGIENE_DEFAULTS.oversizedBytes;
  const staleDays = opts.staleDays ?? SKILL_HYGIENE_DEFAULTS.staleDays;

  let totalBodyBytes = 0;
  const bodyTokens: Array<Set<string>> = [];
  const descTokens: Array<Set<string>> = [];
  const oversized: OversizedSkillWarning[] = [];
  const stale: StaleSkillWarning[] = [];

  for (const s of skills) {
    const bytes = utf8Bytes(s.body);
    totalBodyBytes += bytes;
    bodyTokens.push(tokenizeSkillText(`${s.name} ${s.description} ${s.body}`));
    descTokens.push(tokenizeSkillText(`${s.name} ${s.description}`));

    if (bytes > oversizedBytes) {
      oversized.push({
        id: s.id,
        name: s.name,
        bodyBytes: bytes,
        recommendation: `Move reference tables/examples out of "${s.name}" into attached references so on-demand loading stays concise.`,
      });
    }

    const days = Math.floor((now.getTime() - s.updatedAt.getTime()) / (24 * 3600 * 1000));
    if (days > staleDays) {
      stale.push({
        id: s.id,
        name: s.name,
        daysSinceUpdate: days,
        recommendation: `Review "${s.name}" (untouched for ${days} days) and archive or refresh outdated instructions.`,
      });
    }
  }

  const duplicates: DuplicateSkillPair[] = [];
  for (let i = 0; i < skills.length; i++) {
    for (let j = i + 1; j < skills.length; j++) {
      const bodySim = jaccardSimilarity(bodyTokens[i], bodyTokens[j]);
      const descSim = jaccardSimilarity(descTokens[i], descTokens[j]);
      if (bodySim >= bodyThresh) {
        duplicates.push({
          a: { id: skills[i].id, name: skills[i].name },
          b: { id: skills[j].id, name: skills[j].name },
          similarity: bodySim,
          reason: 'near_duplicate_body',
          recommendation: `Merge "${skills[i].name}" and "${skills[j].name}" (${Math.round(bodySim * 100)}% overlap) into one canonical skill.`,
        });
      } else if (descSim >= descThresh) {
        duplicates.push({
          a: { id: skills[i].id, name: skills[i].name },
          b: { id: skills[j].id, name: skills[j].name },
          similarity: descSim,
          reason: 'overlapping_description',
          recommendation: `Clarify distinct trigger descriptions for "${skills[i].name}" vs "${skills[j].name}" so the agent picks deterministically.`,
        });
      }
    }
  }

  duplicates.sort((x, y) => y.similarity - x.similarity);
  oversized.sort((x, y) => y.bodyBytes - x.bodyBytes);
  stale.sort((x, y) => y.daysSinceUpdate - x.daysSinceUpdate);

  return {
    analyzedSkills: skills.length,
    totalBodyBytes,
    duplicates,
    oversized,
    stale,
    generatedAt: now.toISOString(),
  };
}

/** Load the caller's saved skills and produce a hygiene report. */
export async function buildUserSkillHygieneReport(userId: string): Promise<SkillHygieneReport> {
  const rows = await prisma.userSkill.findMany({
    where: { userId },
    orderBy: { name: 'asc' },
    take: 100,
    select: { id: true, name: true, description: true, body: true, updatedAt: true },
  });
  return analyzeSkillLibraryHygiene(rows);
}

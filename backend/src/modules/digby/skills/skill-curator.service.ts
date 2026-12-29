/**
 * Automatic User-Skill Curator — overlap/duplicate detection, pin protection,
 * fail-closed safe merge with SHA-256 revision rollback, and scheduled daily
 * curation sweep (zero Prisma migration: pin/dismissal/sweep state lives in
 * `context-store.ts`).
 *
 * Safety invariants:
 *   - Background scheduled sweeps NEVER delete or mutate user skills — they
 *     only compute & cache non-destructive curation summaries.
 *   - Pinned skills are immune from retirement proposals and can never be
 *     absorbed/removed as the secondary skill in a merge (409).
 *   - Every merge scrubs credentials (`redactInboundSecrets`), enforces
 *     `scanSkill` (`verdict === 'block'` → 422 `SkillScanError` before any DB
 *     write), and records SHA-256 rollback snapshots of BOTH skills via
 *     `skill-ledger.service.ts` before updating primary and deleting secondary.
 */

import * as crypto from 'node:crypto';
import { AppError } from '../../../middleware/app-error';
import { redactInboundSecrets } from '../platform/secret-scan';
import { scanSkill } from './skill-scan';
import { SkillScanError, blockedMessage, scanResultDto, type ScanSummaryDto } from './skill-scan-records';
import type { SkillCurationReport } from './skill-roi.service';
import type { UserSkillDto } from './user-skills.service';

const CURATOR_DESCRIPTION_MAX = 1024;
const CURATOR_BODY_MAX_BYTES = 64 * 1024;

async function getLogger() {
  return (await import('../../../utils/logger')).default;
}

async function getPrisma() {
  return (await import('../../../config/database')).default;
}

async function getContextStore() {
  return import('../memory/context-store');
}

async function getUserSkillsMod() {
  return import('./user-skills.service');
}

async function getSkillLedgerMod() {
  return import('./skill-ledger.service');
}

async function getSkillReferencesMod() {
  return import('./skill-references.service');
}

export const SKILL_CURATOR_OVERLAP_THRESHOLD = 0.4;
export const SKILL_CURATOR_MAX_MERGE_PROPOSALS = 10;
export const SKILL_CURATOR_SWEEP_MAX_USERS = 200;

export function skillPinNamespace(userId: string): string[] {
  return ['skill-curator-pins', 'user', userId];
}

export function skillDismissedOverlapNamespace(userId: string): string[] {
  return ['skill-curator-dismissed', 'user', userId];
}

export function skillCuratorSummaryNamespace(userId: string): string[] {
  return ['skill-curator-summary', 'user', userId];
}

export interface CuratorSkillCandidate {
  id: string;
  name: string;
  description: string;
  body: string;
  updatedAt?: Date | string;
}

export interface SkillOverlapProposal {
  pairKey: string;
  primaryId: string;
  primaryName: string;
  primaryDescription: string;
  secondaryId: string;
  secondaryName: string;
  secondaryDescription: string;
  /** Similarity score in [0, 1], rounded to 2 decimals. */
  similarity: number;
  sharedTopics: string[];
  reason: string;
}

export interface EnrichedSkillCurationReport extends SkillCurationReport {
  proposeMerge: SkillOverlapProposal[];
  pinnedNames: string[];
  lastSweptAt: string | null;
}

export interface MergeOverlappingSkillsResult {
  mergedSkill: UserSkillDto;
  removedSkillId: string;
  removedSkillName: string;
  secretsRedacted: boolean;
  scan: ScanSummaryDto;
}

export interface SkillCuratorSweepResult {
  usersExamined: number;
  usersWithOverlaps: number;
  overlapPairsFound: number;
}

const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'before', 'by', 'can', 'do', 'for', 'from',
  'have', 'how', 'if', 'in', 'into', 'is', 'it', 'its', 'may', 'must', 'not', 'of', 'on',
  'only', 'or', 'our', 'out', 'should', 'so', 'that', 'the', 'their', 'them', 'then',
  'these', 'this', 'to', 'use', 'using', 'when', 'with', 'you', 'your', 'skill', 'digby',
]);

function normalizeTokens(text: string): Set<string> {
  const tokens = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, ' ')
    .split(/\s+/)
    .flatMap((w) => (w.includes('-') ? [w, ...w.split('-')] : [w]))
    .filter((w) => w.length >= 3 && !STOPWORDS.has(w));
  return new Set(tokens);
}

function charTrigrams(text: string): Set<string> {
  const norm = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 4000);
  const out = new Set<string>();
  for (let i = 0; i <= norm.length - 3; i++) {
    out.add(norm.slice(i, i + 3));
  }
  return out;
}

function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  for (const x of small) {
    if (big.has(x)) inter += 1;
  }
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}

export function overlapPairKey(nameA: string, nameB: string): string {
  return [nameA.toLowerCase(), nameB.toLowerCase()].sort().join('::');
}

export function overlapContentHash(a: Pick<CuratorSkillCandidate, 'description' | 'body'>, b: Pick<CuratorSkillCandidate, 'description' | 'body'>): string {
  const parts = [
    `${a.description}\n${a.body}`,
    `${b.description}\n${b.body}`,
  ].sort();
  return crypto.createHash('sha256').update(parts.join('\n---\n')).digest('hex').slice(0, 24);
}

/**
 * Pure similarity scorer between two user skills.
 * Blends title/description token Jaccard, body token Jaccard, and trigram Jaccard.
 */
export function computeSkillOverlapScore(
  a: CuratorSkillCandidate,
  b: CuratorSkillCandidate,
): { similarity: number; sharedTopics: string[] } {
  const metaA = normalizeTokens(`${a.name} ${a.description}`);
  const metaB = normalizeTokens(`${b.name} ${b.description}`);
  const bodyA = normalizeTokens(a.body);
  const bodyB = normalizeTokens(b.body);
  const triA = charTrigrams(`${a.name} ${a.description} ${a.body}`);
  const triB = charTrigrams(`${b.name} ${b.description} ${b.body}`);

  const metaSim = jaccard(metaA, metaB);
  const bodySim = jaccard(bodyA, bodyB);
  const triSim = jaccard(triA, triB);
  const weighted = metaSim * 0.45 + bodySim * 0.35 + triSim * 0.2;

  const sharedTopics: string[] = [];
  for (const tok of metaA) {
    if (metaB.has(tok) && !sharedTopics.includes(tok)) sharedTopics.push(tok);
  }
  for (const tok of bodyA) {
    if (sharedTopics.length >= 5) break;
    if (bodyB.has(tok) && !sharedTopics.includes(tok)) sharedTopics.push(tok);
  }

  return {
    similarity: Math.round(Math.min(1, Math.max(0, weighted)) * 100) / 100,
    sharedTopics: sharedTopics.slice(0, 5),
  };
}

/**
 * Detect overlapping / near-duplicate user skills (pure).
 * Pinned skills are never nominated as the `secondary` skill to remove; pairs
 * where both skills are pinned (or explicitly dismissed at current content)
 * are skipped.
 */
export function detectSkillOverlaps(
  skills: ReadonlyArray<CuratorSkillCandidate>,
  opts: {
    pinnedNames?: ReadonlySet<string>;
    dismissedHashes?: ReadonlyMap<string, string>;
    threshold?: number;
    maxPairs?: number;
  } = {},
): SkillOverlapProposal[] {
  if (skills.length < 2) return [];
  const pinned = opts.pinnedNames ?? new Set<string>();
  const dismissed = opts.dismissedHashes ?? new Map<string, string>();
  const threshold = opts.threshold ?? SKILL_CURATOR_OVERLAP_THRESHOLD;
  const maxPairs = opts.maxPairs ?? SKILL_CURATOR_MAX_MERGE_PROPOSALS;

  const proposals: SkillOverlapProposal[] = [];

  for (let i = 0; i < skills.length; i++) {
    for (let j = i + 1; j < skills.length; j++) {
      const a = skills[i];
      const b = skills[j];
      const aPinned = pinned.has(a.name);
      const bPinned = pinned.has(b.name);
      if (aPinned && bPinned) continue;

      const pairKey = overlapPairKey(a.name, b.name);
      const contentHash = overlapContentHash(a, b);
      if (dismissed.get(pairKey) === contentHash) continue;

      const { similarity, sharedTopics } = computeSkillOverlapScore(a, b);
      if (similarity < threshold) continue;

      // Choose primary: pinned always wins; otherwise longer body (richer instructions), then newer updatedAt.
      let primary = a;
      let secondary = b;
      if (bPinned && !aPinned) {
        primary = b;
        secondary = a;
      } else if (!aPinned && !bPinned) {
        const aLen = a.body.length;
        const bLen = b.body.length;
        const aTime = a.updatedAt ? Date.parse(String(a.updatedAt)) : 0;
        const bTime = b.updatedAt ? Date.parse(String(b.updatedAt)) : 0;
        if (bLen > aLen || (bLen === aLen && bTime > aTime)) {
          primary = b;
          secondary = a;
        }
      }

      const pct = Math.round(similarity * 100);
      const topicHint = sharedTopics.length ? ` (shared focus: ${sharedTopics.slice(0, 3).join(', ')})` : '';
      proposals.push({
        pairKey,
        primaryId: primary.id,
        primaryName: primary.name,
        primaryDescription: primary.description,
        secondaryId: secondary.id,
        secondaryName: secondary.name,
        secondaryDescription: secondary.description,
        similarity,
        sharedTopics,
        reason: `${pct}% content overlap${topicHint}. Merging keeps "${primary.name}" with combined unique instructions and saves SHA-256 backups of both skills.`,
      });
    }
  }

  proposals.sort((x, y) => y.similarity - x.similarity || x.pairKey.localeCompare(y.pairKey));
  return proposals.slice(0, maxPairs);
}

/**
 * Pure deterministic structured merge of two overlapping skills.
 * Keeps `primary.name`, merges non-redundant description clauses, and appends
 * only genuinely non-duplicate sections/lines from `secondary.body` within the
 * 64 KB `USER_SKILL_LIMITS.bodyMaxBytes` cap.
 */
export function buildDeterministicMergedSkill(
  primary: Pick<CuratorSkillCandidate, 'name' | 'description' | 'body'>,
  secondary: Pick<CuratorSkillCandidate, 'name' | 'description' | 'body'>,
): { name: string; description: string; body: string } {
  const cleanPrimaryDesc = primary.description.replace(/[\r\n]+/g, ' ').trim();
  const cleanSecondaryDesc = secondary.description.replace(/[\r\n]+/g, ' ').trim();

  let mergedDesc = cleanPrimaryDesc;
  const pDescTokens = normalizeTokens(cleanPrimaryDesc);
  const sDescTokens = normalizeTokens(cleanSecondaryDesc);
  const novelDescWords = [...sDescTokens].filter((w) => !pDescTokens.has(w));
  if (novelDescWords.length >= 2 && cleanSecondaryDesc && cleanPrimaryDesc.toLowerCase() !== cleanSecondaryDesc.toLowerCase()) {
    const candidate = `${cleanPrimaryDesc.replace(/[.\s]+$/, '')}; ${cleanSecondaryDesc}`;
    if (candidate.length <= CURATOR_DESCRIPTION_MAX) {
      mergedDesc = candidate;
    }
  }

  const splitBlocks = (md: string): string[] =>
    md
      .split(/\n{2,}/)
      .map((blk) => blk.trim())
      .filter(Boolean);

  const primaryBlocks = splitBlocks(primary.body);
  const primaryBlockTokens = primaryBlocks.map((blk) => normalizeTokens(blk));
  const secondaryBlocks = splitBlocks(secondary.body);

  const extraBlocks: string[] = [];
  for (const blk of secondaryBlocks) {
    // Skip duplicate top-level H1 heading from secondary.
    if (/^#\s+/.test(blk) && !blk.includes('\n')) continue;
    const tok = normalizeTokens(blk);
    const isDuplicate = primaryBlockTokens.some((pt) => {
      if (tok.size === 0 || pt.size === 0) return blk.toLowerCase() === primaryBlocks[0]?.toLowerCase();
      return jaccard(tok, pt) >= 0.6;
    });
    if (!isDuplicate) extraBlocks.push(blk);
  }

  let mergedBody = primary.body.trim();
  if (extraBlocks.length > 0) {
    const addendum = `\n\n## Additional instructions (merged from ${secondary.name})\n\n${extraBlocks.join('\n\n')}`;
    if (Buffer.byteLength(mergedBody + addendum, 'utf8') <= CURATOR_BODY_MAX_BYTES) {
      mergedBody += addendum;
    } else {
      // Fit as many extra blocks as stay within the 64 KB byte cap.
      let acc = `${mergedBody}\n\n## Additional instructions (merged from ${secondary.name})`;
      for (const blk of extraBlocks) {
        const next = `${acc}\n\n${blk}`;
        if (Buffer.byteLength(next, 'utf8') > CURATOR_BODY_MAX_BYTES) break;
        acc = next;
      }
      mergedBody = acc;
    }
  }

  return {
    name: primary.name,
    description: mergedDesc,
    body: mergedBody,
  };
}

// ── Persistence helpers (context-store, user-scoped) ─────────────────────────

export async function listPinnedSkillNames(userId: string): Promise<Set<string>> {
  const { storeListNamespace } = await getContextStore();
  const rows = await storeListNamespace<{ name?: string; pinned?: boolean }>(skillPinNamespace(userId), { limit: 100 }).catch(() => []);
  const out = new Set<string>();
  for (const row of rows) {
    if (row.value?.pinned && typeof row.value.name === 'string') {
      out.add(row.value.name);
    }
  }
  return out;
}

export async function setSkillPinned(
  userId: string,
  skillId: string,
  pinned: boolean,
): Promise<{ skillId: string; skillName: string; pinned: boolean }> {
  const [{ getUserSkill }, { storePut, storeDelete }] = await Promise.all([getUserSkillsMod(), getContextStore()]);
  const skill = await getUserSkill(userId, skillId);
  const ns = skillPinNamespace(userId);
  if (pinned) {
    await storePut(ns, skill.name, {
      skillId: skill.id,
      name: skill.name,
      pinned: true,
      pinnedAt: new Date().toISOString(),
    });
  } else {
    await storeDelete(ns, skill.name);
  }
  return { skillId: skill.id, skillName: skill.name, pinned };
}

async function listDismissedOverlapHashes(userId: string): Promise<Map<string, string>> {
  const { storeListNamespace } = await getContextStore();
  const rows = await storeListNamespace<{ contentHash?: string }>(skillDismissedOverlapNamespace(userId), { limit: 200 }).catch(() => []);
  const map = new Map<string, string>();
  for (const row of rows) {
    if (typeof row.value?.contentHash === 'string') {
      map.set(row.key, row.value.contentHash);
    }
  }
  return map;
}

export async function dismissSkillOverlap(
  userId: string,
  primaryId: string,
  secondaryId: string,
): Promise<{ pairKey: string; dismissed: true }> {
  if (primaryId === secondaryId) {
    throw new AppError(400, 'Select two distinct skills.');
  }
  const [{ getUserSkill }, { storePut }] = await Promise.all([getUserSkillsMod(), getContextStore()]);
  const [primary, secondary] = await Promise.all([
    getUserSkill(userId, primaryId),
    getUserSkill(userId, secondaryId),
  ]);
  const pairKey = overlapPairKey(primary.name, secondary.name);
  const contentHash = overlapContentHash(primary, secondary);
  await storePut(skillDismissedOverlapNamespace(userId), pairKey, {
    pairKey,
    contentHash,
    dismissedAt: new Date().toISOString(),
  });
  return { pairKey, dismissed: true };
}

/**
 * Safely merge `secondaryId` into `primaryId` with fail-closed secret scrubbing,
 * `scanSkill`, pin enforcement, and SHA-256 revision backups of both skills.
 */
export async function mergeOverlappingSkills(
  userId: string,
  primaryId: string,
  secondaryId: string,
): Promise<MergeOverlappingSkillsResult> {
  if (primaryId === secondaryId) {
    throw new AppError(400, 'Cannot merge a skill into itself.');
  }
  const [
    { getUserSkill, updateUserSkill, deleteUserSkill },
    { recordSkillRevision },
    { listUserSkillReferences, toReferenceMap },
    { storeDelete },
  ] = await Promise.all([
    getUserSkillsMod(),
    getSkillLedgerMod(),
    getSkillReferencesMod(),
    getContextStore(),
  ]);
  const [primary, secondary, pinnedNames] = await Promise.all([
    getUserSkill(userId, primaryId),
    getUserSkill(userId, secondaryId),
    listPinnedSkillNames(userId),
  ]);

  if (pinnedNames.has(secondary.name)) {
    throw new AppError(409, `Skill "${secondary.name}" is pinned — unpin it first or merge into it instead.`);
  }

  const rawMerged = buildDeterministicMergedSkill(primary, secondary);
  const cleanDescription = redactInboundSecrets(rawMerged.description);
  const cleanBody = redactInboundSecrets(rawMerged.body);
  const secretsRedacted = cleanDescription !== rawMerged.description || cleanBody !== rawMerged.body;

  const scan = scanSkill({
    name: primary.name,
    description: cleanDescription,
    body: cleanBody,
  });
  if (scan.verdict === 'block') {
    throw new SkillScanError(scanResultDto(scan), blockedMessage(scan, 'The merged skill'));
  }

  const secondaryRefRows = await listUserSkillReferences(userId, secondary.id);
  const secondaryRefs = secondaryRefRows.length > 0 ? toReferenceMap(secondaryRefRows) : null;

  // Fail-closed: persist SHA-256 snapshots of BOTH skills (including any attached
  // references on the secondary skill) BEFORE mutating the database so a ledger
  // failure aborts cleanly without touching either skill, and either skill can be
  // restored in one click from History.
  await recordSkillRevision({
    userId,
    skillName: secondary.name,
    skillId: secondary.id,
    previousDescription: secondary.description,
    nextDescription: secondary.description,
    previousBody: secondary.body,
    nextBody: secondary.body,
    references: secondaryRefs,
    previousReferences: secondaryRefs,
    reason: `Safety backup before merging into "${primary.name}" via Skill Curator`,
    source: 'pre_rollback',
  });

  await recordSkillRevision({
    userId,
    skillName: primary.name,
    skillId: primary.id,
    previousDescription: primary.description,
    nextDescription: cleanDescription,
    previousBody: primary.body,
    nextBody: cleanBody,
    reason: `Merged overlapping skill "${secondary.name}" into "${primary.name}" via Skill Curator`,
    source: 'user_edit',
  });

  const mergedSkill = await updateUserSkill(userId, primary.id, {
    description: cleanDescription,
    body: cleanBody,
  });
  await deleteUserSkill(userId, secondary.id);

  // Clear any stale dismissal entry for this pair.
  await storeDelete(skillDismissedOverlapNamespace(userId), overlapPairKey(primary.name, secondary.name)).catch(() => undefined);

  return {
    mergedSkill,
    removedSkillId: secondary.id,
    removedSkillName: secondary.name,
    secretsRedacted,
    scan: scanResultDto(scan),
  };
}

/**
 * Augment the 90-day ROI curator report with overlap merge proposals,
 * pinned skill protection, and the latest scheduled sweep timestamp.
 */
export async function enrichCuratorReportWithOverlaps(
  userId: string,
  baseReport: SkillCurationReport,
): Promise<EnrichedSkillCurationReport> {
  const [prisma, { storeGet }] = await Promise.all([getPrisma(), getContextStore()]);
  const [userSkills, pinnedNames, dismissedHashes, summary] = await Promise.all([
    typeof (prisma as any)?.userSkill?.findMany === 'function'
      ? prisma.userSkill.findMany({
          where: { userId },
          select: { id: true, name: true, description: true, body: true, updatedAt: true },
          orderBy: { name: 'asc' },
        })
      : Promise.resolve([]),
    listPinnedSkillNames(userId),
    listDismissedOverlapHashes(userId),
    storeGet<{ sweptAt?: string }>(skillCuratorSummaryNamespace(userId), 'latest').catch(() => null),
  ]);

  const proposeMerge = detectSkillOverlaps(userSkills, { pinnedNames, dismissedHashes });
  // Pinned skills are protected from retirement recommendations.
  const filteredRetire = baseReport.proposeRetire.filter(
    (item) => !pinnedNames.has(item.skillKey) && !pinnedNames.has(item.title),
  );

  return {
    ...baseReport,
    proposeRetire: filteredRetire,
    proposeMerge,
    pinnedNames: [...pinnedNames].sort(),
    lastSweptAt: typeof summary?.sweptAt === 'string' ? summary.sweptAt : null,
  };
}

/**
 * Daily durable cron handler (`worker.ts` job `skill-curator`):
 * computes non-destructive overlap summaries for users with >= 2 user skills
 * and records the sweep timestamp in `context-store.ts`. Never deletes or
 * alters user skills automatically.
 */
export async function runSkillCuratorSweepOnce(
  opts: { maxUsers?: number; now?: () => Date } = {},
): Promise<SkillCuratorSweepResult> {
  const maxUsers = Math.max(1, Math.min(500, opts.maxUsers ?? SKILL_CURATOR_SWEEP_MAX_USERS));
  const now = (opts.now ?? (() => new Date()))();
  const [prisma, { storePut }] = await Promise.all([getPrisma(), getContextStore()]);

  if (typeof (prisma as any)?.userSkill?.groupBy !== 'function') {
    return { usersExamined: 0, usersWithOverlaps: 0, overlapPairsFound: 0 };
  }

  let grouped: Array<{ userId: string; _count: { id: number } }> = [];
  try {
    grouped = (await prisma.userSkill.groupBy({
      by: ['userId'],
      _count: { id: true },
      having: { id: { _count: { gte: 2 } } },
      orderBy: { userId: 'asc' },
      take: maxUsers,
    })) as unknown as Array<{ userId: string; _count: { id: number } }>;
  } catch (err: any) {
    const logger = await getLogger().catch(() => null);
    logger?.warn(`[skill-curator] sweep groupBy failed: ${err?.message || err}`);
    return { usersExamined: 0, usersWithOverlaps: 0, overlapPairsFound: 0 };
  }

  let usersWithOverlaps = 0;
  let overlapPairsFound = 0;

  for (const row of grouped) {
    try {
      const [skills, pinnedNames, dismissedHashes] = await Promise.all([
        prisma.userSkill.findMany({
          where: { userId: row.userId },
          select: { id: true, name: true, description: true, body: true, updatedAt: true },
          orderBy: { name: 'asc' },
        }),
        listPinnedSkillNames(row.userId),
        listDismissedOverlapHashes(row.userId),
      ]);
      const overlaps = detectSkillOverlaps(skills, { pinnedNames, dismissedHashes });
      if (overlaps.length > 0) {
        usersWithOverlaps += 1;
        overlapPairsFound += overlaps.length;
      }
      await storePut(skillCuratorSummaryNamespace(row.userId), 'latest', {
        sweptAt: now.toISOString(),
        skillCount: skills.length,
        overlapCount: overlaps.length,
        topPairKeys: overlaps.slice(0, 5).map((o) => o.pairKey),
      });
    } catch (err: any) {
      const logger = await getLogger().catch(() => null);
      logger?.warn(`[skill-curator] sweep failed for user: ${err?.message || err}`);
    }
  }

  return {
    usersExamined: grouped.length,
    usersWithOverlaps,
    overlapPairsFound,
  };
}

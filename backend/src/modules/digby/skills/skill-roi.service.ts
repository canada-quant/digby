/**
 * ROI-Measured Closed-Loop Skills, `/learn` Quick-Capture, & 90-Day Curator (Phase 4C · G19).
 *
 * Tracks durable per-user, per-skill execution outcomes in `context-store.ts`
 * (`['skill-roi', 'user', userId]`, one row per normalized `skillKey` — zero
 * Prisma schema changes, no shared-blob write races), scores each skill
 * deterministically (`0..100` + tier `'high' | 'neutral' | 'needs_review' | 'stale'`),
 * generates a strictly non-destructive 90-day curation report (`keep[]`,
 * `proposeEdit[]`, `proposeRetire[]`), and powers `/learn` quick-capture with
 * inbound secret redaction (`redactInboundSecrets`).
 *
 * INVARIANTS:
 *  - NON-DESTRUCTIVE CURATION: `curateSkillsReport` NEVER deletes or mutates a
 *    user's skill or learning; it only surfaces actionable review/retire proposals.
 *  - SECRET HYGIENE: every `/learn` input (title, instruction, triggerHint) and
 *    every outcome `note` is passed through `redactInboundSecrets` BEFORE key
 *    derivation or storage.
 *  - TENANCY: every read and write is strictly scoped to `userId`; DTOs never
 *    echo `userId`.
 */

import prisma from '../../../config/database';
import { AppError } from '../../../middleware/app-error';
import { storeGet, storeListNamespace, storePut } from '../memory/context-store';
import {
  PROCEDURAL_LIMITS,
  normalizeLearningKey,
  sanitizeLearningText,
  setProceduralLearningStatus,
  upsertProceduralLearning,
} from '../memory/procedural-learnings.service';
import { redactInboundSecrets } from '../platform/secret-scan';
import { foldLine, SKILL_LIMITS, SKILL_NAME_RE } from './skill-md';
import {
  hasUnsafeAutoApproveFinding,
  scanSkill,
  UNSAFE_AUTO_APPROVE_CATEGORIES,
  type ScanVerdict,
} from './skill-scan';
import { SkillScanError, blockedMessage, scanResultDto } from './skill-scan-records';
import { createSuggestionFromRun } from './skill-suggestions.service';
import { deleteUserSkill } from './user-skills.service';

export const SKILL_ROI_NAMESPACE_PREFIX = 'skill-roi' as const;
export const SKILL_ROI_STALE_DAYS = 90;
export const SKILL_ROI_NEEDS_REVIEW_MIN_NEGATIVES = 3;
export const SKILL_ROI_NEEDS_REVIEW_MAX_VERIFIED_RATE = 0.5;
export const SKILL_ROI_HIGH_MIN_SCORE = 75;
export const SKILL_ROI_HIGH_MIN_VERIFIED = 2;

export const SKILL_ROI_LIMITS = Object.freeze({
  maxTrackedPerUser: 200,
  keyMaxChars: 64,
  titleMaxChars: 120,
  noteMaxChars: 280,
  recentNotesMax: 5,
  instructionMaxChars: 2_000,
  triggerHintMaxChars: PROCEDURAL_LIMITS.triggerMaxChars,
  maxLatencyMs: 86_400_000,
});

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const PRIOR_WEIGHT = 2;
const PRIOR_QUALITY = 0.5;
const STALE_SCORE_PENALTY = 25;

export const SKILL_ROI_OUTCOMES = [
  'verified_completion',
  'owner_edit',
  'rejection',
  'error',
] as const;

export type SkillRoiOutcome = (typeof SKILL_ROI_OUTCOMES)[number];
export type SkillRoiTier = 'high' | 'neutral' | 'needs_review' | 'stale';
export type SkillCurationAction = 'keep' | 'propose_edit' | 'propose_retire';
export type SkillRoiSource = 'user_skill' | 'procedural_learning' | 'tracked';

export interface SkillRoiStats {
  skillKey: string;
  verifiedCompletions: number;
  ownerEdits: number;
  rejections: number;
  errors: number;
  avgLatencyMs: number | null;
  firstUsedAt: string | null;
  lastUsedAt: string | null;
  lastNote: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface SkillRoiRecord extends SkillRoiStats {
  title?: string | null;
  source?: SkillRoiSource;
  skillId?: string | null;
  learningId?: string | null;
  latencySamples: number;
  recentNotes?: string[];
  keptAt?: string | null;
  archivedAt?: string | null;
  lastOutcomeAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SkillRoiScoreInput {
  verifiedCompletions?: number;
  ownerEdits?: number;
  rejections?: number;
  errors?: number;
  avgLatencyMs?: number | null;
  firstUsedAt?: string | Date | null;
  lastUsedAt?: string | Date | null;
  createdAt?: string | Date | null;
}

export interface SkillRoiScore {
  score: number;
  tier: SkillRoiTier;
  totalOutcomes: number;
  verifiedCompletionRate: number | null;
  negativeRate: number | null;
  daysSinceLastUse: number | null;
  reason: string;
}

export interface RecordSkillOutcomeInput {
  userId: string;
  skillKey: string;
  outcome: SkillRoiOutcome;
  latencyMs?: number;
  note?: string;
  now?: Date;
}

export interface RecordSkillOutcomeResult {
  skillKey: string;
  stats: SkillRoiStats;
  roi: SkillRoiScore;
}

export interface CuratedSkillItem {
  skillKey: string;
  title: string;
  source: SkillRoiSource;
  skillId: string | null;
  learningId: string | null;
  stats: SkillRoiStats;
  roi: SkillRoiScore;
  action: SkillCurationAction;
  recommendation: string;
}

export interface SkillCurationReport {
  generatedAt: string;
  windowDays: number;
  nonDestructive: true;
  summary: {
    totalTracked: number;
    keepCount: number;
    proposeEditCount: number;
    proposeRetireCount: number;
    highRoiCount: number;
  };
  skills: CuratedSkillItem[];
  keep: CuratedSkillItem[];
  proposeEdit: CuratedSkillItem[];
  proposeRetire: CuratedSkillItem[];
}

export interface CaptureLearningInput {
  userId: string;
  title: string;
  instruction: string;
  triggerHint?: string;
  sourceChatId?: string | null;
  now?: Date;
}

export interface CaptureLearningResult {
  id: string;
  key: string;
  title: string;
  instruction: string;
  triggerHint: string;
  status: 'approved' | 'proposed';
  secretsRedacted: boolean;
  deduplicated?: boolean;
  suggestionId?: string;
  skillId?: string;
  scan?: { verdict: ScanVerdict; warnings: number };
  roi: SkillRoiScore;
}

export const SKILL_CURATOR_ACTIONS = ['keep', 'archive'] as const;
export type SkillCuratorActionKind = (typeof SKILL_CURATOR_ACTIONS)[number];

export interface ApplySkillCuratorActionInput {
  userId: string;
  skillKey: string;
  action: SkillCuratorActionKind;
  now?: Date;
}

export interface ApplySkillCuratorActionResult {
  skillKey: string;
  action: SkillCuratorActionKind;
  archived: boolean;
  deletedSkillId: string | null;
  stats: SkillRoiStats;
  roi: SkillRoiScore;
}

/** Context-store namespace for a user's durable per-skill ROI records. */
export function skillRoiNamespace(userId: string): string[] {
  return [SKILL_ROI_NAMESPACE_PREFIX, 'user', userId];
}

/**
 * Normalize a skill key while preserving both hyphenated user-skill names
 * (`release-notes`) and underscored procedural-learning keys (`use_cad`).
 * Pure.
 */
export function normalizeSkillRoiKey(raw: string): string {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, SKILL_ROI_LIMITS.keyMaxChars);
}

function parseTimestampMs(value: string | Date | null | undefined): number | null {
  if (!value) return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function sanitizeNote(raw: string | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const redacted = redactInboundSecrets(raw);
  const cleaned = sanitizeLearningText(redacted, SKILL_ROI_LIMITS.noteMaxChars);
  return cleaned.length > 0 ? cleaned : null;
}

function toPublicStats(rec: SkillRoiRecord): SkillRoiStats {
  return {
    skillKey: rec.skillKey,
    verifiedCompletions: Math.max(0, Math.floor(Number(rec.verifiedCompletions) || 0)),
    ownerEdits: Math.max(0, Math.floor(Number(rec.ownerEdits) || 0)),
    rejections: Math.max(0, Math.floor(Number(rec.rejections) || 0)),
    errors: Math.max(0, Math.floor(Number(rec.errors) || 0)),
    avgLatencyMs:
      typeof rec.avgLatencyMs === 'number' && Number.isFinite(rec.avgLatencyMs)
        ? Math.max(0, Math.round(rec.avgLatencyMs))
        : null,
    firstUsedAt: rec.firstUsedAt ?? null,
    lastUsedAt: rec.lastUsedAt ?? null,
    lastNote: rec.lastNote ?? null,
    createdAt: rec.createdAt ?? null,
    updatedAt: rec.updatedAt ?? null,
  };
}

/**
 * Pure deterministic ROI score (`0..100`) and curation tier:
 *  - `'stale'`        : unused >= 90 days (anchored on `lastUsedAt`, else `firstUsedAt`, else `createdAt`)
 *  - `'needs_review'` : `rejections + errors >= 3` AND verified completion rate `< 50%`
 *  - `'high'`         : score >= 75 AND at least 2 verified completions
 *  - `'neutral'`      : baseline / early tracking / mixed performance
 */
export function computeSkillRoiScore(
  stats: SkillRoiScoreInput,
  now: Date = new Date(),
): SkillRoiScore {
  const verifiedCompletions = Math.max(0, Math.floor(Number(stats.verifiedCompletions) || 0));
  const ownerEdits = Math.max(0, Math.floor(Number(stats.ownerEdits) || 0));
  const rejections = Math.max(0, Math.floor(Number(stats.rejections) || 0));
  const errors = Math.max(0, Math.floor(Number(stats.errors) || 0));

  const totalOutcomes = verifiedCompletions + ownerEdits + rejections + errors;
  const negatives = rejections + errors;
  const verifiedCompletionRate = totalOutcomes > 0 ? verifiedCompletions / totalOutcomes : null;
  const negativeRate = totalOutcomes > 0 ? negatives / totalOutcomes : null;

  const anchorMs =
    parseTimestampMs(stats.lastUsedAt)
    ?? parseTimestampMs(stats.firstUsedAt)
    ?? parseTimestampMs(stats.createdAt);
  const exactDaysSinceLastUse =
    anchorMs !== null ? Math.max(0, (now.getTime() - anchorMs) / MS_PER_DAY) : null;
  const daysSinceLastUse =
    exactDaysSinceLastUse !== null ? Math.floor(exactDaysSinceLastUse) : null;

  const weightedPositive =
    verifiedCompletions * 1.0 +
    ownerEdits * 0.55 +
    rejections * 0.1 +
    errors * 0.0;
  const smoothed =
    (weightedPositive + PRIOR_WEIGHT * PRIOR_QUALITY) / (totalOutcomes + PRIOR_WEIGHT);
  let rawScore = smoothed * 100;

  const isStale =
    exactDaysSinceLastUse !== null && exactDaysSinceLastUse >= SKILL_ROI_STALE_DAYS;
  const isNeedsReview =
    negatives >= SKILL_ROI_NEEDS_REVIEW_MIN_NEGATIVES &&
    verifiedCompletionRate !== null &&
    verifiedCompletionRate < SKILL_ROI_NEEDS_REVIEW_MAX_VERIFIED_RATE;

  if (isStale) {
    rawScore -= STALE_SCORE_PENALTY;
  }

  const score = Math.max(0, Math.min(100, Math.round(rawScore)));

  let tier: SkillRoiTier;
  let reason: string;
  if (isStale) {
    tier = 'stale';
    reason = isNeedsReview
      ? `Unused for ${daysSinceLastUse} days and recorded ${negatives} rejections/errors (${Math.round((verifiedCompletionRate ?? 0) * 100)}% verified).`
      : `Unused for ${daysSinceLastUse} days (90-day inactivity threshold reached).`;
  } else if (isNeedsReview) {
    tier = 'needs_review';
    reason = `${negatives} rejections/errors with ${Math.round((verifiedCompletionRate ?? 0) * 100)}% verified completion rate (< 50%).`;
  } else if (
    score >= SKILL_ROI_HIGH_MIN_SCORE &&
    verifiedCompletions >= SKILL_ROI_HIGH_MIN_VERIFIED
  ) {
    tier = 'high';
    reason = `High ROI: ${verifiedCompletions}/${totalOutcomes} verified completions (${Math.round((verifiedCompletionRate ?? 0) * 100)}%).`;
  } else {
    tier = 'neutral';
    reason =
      totalOutcomes === 0
        ? 'No recorded executions yet — baseline initialized.'
        : `${verifiedCompletions}/${totalOutcomes} verified completions — monitoring performance.`;
  }

  return {
    score,
    tier,
    totalOutcomes,
    verifiedCompletionRate:
      verifiedCompletionRate !== null ? Number(verifiedCompletionRate.toFixed(4)) : null,
    negativeRate: negativeRate !== null ? Number(negativeRate.toFixed(4)) : null,
    daysSinceLastUse,
    reason,
  };
}

/**
 * Record an explicit execution outcome for a user's skill and persist updated
 * ROI counters in `context-store.ts` (`['skill-roi', 'user', userId]`).
 */
export async function recordSkillOutcome(
  input: RecordSkillOutcomeInput,
): Promise<RecordSkillOutcomeResult> {
  if (!input.userId || !String(input.userId).trim()) {
    throw new AppError(400, 'userId is required');
  }
  const skillKey = normalizeSkillRoiKey(input.skillKey);
  if (!skillKey) {
    throw new AppError(400, 'skillKey must contain letters or digits');
  }
  if (!SKILL_ROI_OUTCOMES.includes(input.outcome)) {
    throw new AppError(400, `Unsupported skill outcome: ${String(input.outcome)}`);
  }

  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const namespace = skillRoiNamespace(input.userId);
  const existing = await storeGet<SkillRoiRecord>(namespace, skillKey);

  const prevVerified = Math.max(0, Math.floor(Number(existing?.verifiedCompletions) || 0));
  const prevOwnerEdits = Math.max(0, Math.floor(Number(existing?.ownerEdits) || 0));
  const prevRejections = Math.max(0, Math.floor(Number(existing?.rejections) || 0));
  const prevErrors = Math.max(0, Math.floor(Number(existing?.errors) || 0));

  const verifiedCompletions = prevVerified + (input.outcome === 'verified_completion' ? 1 : 0);
  const ownerEdits = prevOwnerEdits + (input.outcome === 'owner_edit' ? 1 : 0);
  const rejections = prevRejections + (input.outcome === 'rejection' ? 1 : 0);
  const errors = prevErrors + (input.outcome === 'error' ? 1 : 0);

  let avgLatencyMs =
    typeof existing?.avgLatencyMs === 'number' && Number.isFinite(existing.avgLatencyMs)
      ? existing.avgLatencyMs
      : null;
  let latencySamples = Math.max(
    0,
    Math.floor(
      Number(existing?.latencySamples) ||
        (avgLatencyMs !== null ? prevVerified + prevOwnerEdits + prevRejections + prevErrors : 0),
    ),
  );

  if (typeof input.latencyMs === 'number' && Number.isFinite(input.latencyMs) && input.latencyMs >= 0) {
    const bounded = Math.min(Math.round(input.latencyMs), SKILL_ROI_LIMITS.maxLatencyMs);
    const prevSum = (avgLatencyMs ?? 0) * latencySamples;
    latencySamples += 1;
    avgLatencyMs = Math.round((prevSum + bounded) / latencySamples);
  }

  const cleanedNote = sanitizeNote(input.note);
  const priorNotes = Array.isArray(existing?.recentNotes)
    ? existing.recentNotes.filter((n): n is string => typeof n === 'string' && n.length > 0)
    : [];
  const recentNotes = cleanedNote
    ? [cleanedNote, ...priorNotes].slice(0, SKILL_ROI_LIMITS.recentNotesMax)
    : priorNotes;

  const nextRecord: SkillRoiRecord = {
    skillKey,
    title: existing?.title ?? null,
    source: existing?.source ?? 'tracked',
    skillId: existing?.skillId ?? null,
    learningId: existing?.learningId ?? null,
    verifiedCompletions,
    ownerEdits,
    rejections,
    errors,
    avgLatencyMs,
    latencySamples,
    firstUsedAt: existing?.firstUsedAt ?? nowIso,
    lastUsedAt: nowIso,
    lastNote: cleanedNote ?? existing?.lastNote ?? null,
    recentNotes,
    keptAt: existing?.keptAt ?? null,
    archivedAt: null,
    lastOutcomeAt: nowIso,
    createdAt: existing?.createdAt ?? nowIso,
    updatedAt: nowIso,
  };

  await storePut(namespace, skillKey, nextRecord as unknown as Record<string, unknown>);
  const stats = toPublicStats(nextRecord);
  const roi = computeSkillRoiScore(nextRecord, now);
  return { skillKey, stats, roi };
}

function buildRecommendation(item: {
  skillKey: string;
  roi: SkillRoiScore;
  stats: SkillRoiStats;
}): { action: SkillCurationAction; recommendation: string } {
  const { roi, stats } = item;
  if (roi.tier === 'stale') {
    const days = roi.daysSinceLastUse ?? SKILL_ROI_STALE_DAYS;
    return {
      action: 'propose_retire',
      recommendation: `Unused for ${days} days. Review whether to retire or refresh "${item.skillKey}" — nothing has been deleted automatically.`,
    };
  }
  if (roi.tier === 'needs_review') {
    const negs = stats.rejections + stats.errors;
    const pct = roi.verifiedCompletionRate !== null ? Math.round(roi.verifiedCompletionRate * 100) : 0;
    const noteHint = stats.lastNote ? ` Latest note: "${stats.lastNote}".` : '';
    return {
      action: 'propose_edit',
      recommendation: `Recorded ${negs} rejections/errors with ${pct}% verified completions. Tighten its trigger or instructions before relying on it.${noteHint}`,
    };
  }
  if (roi.tier === 'high') {
    return {
      action: 'keep',
      recommendation: `High verified ROI (score ${roi.score}/100 across ${roi.totalOutcomes} runs). Keep active.`,
    };
  }
  return {
    action: 'keep',
    recommendation:
      roi.totalOutcomes === 0
        ? 'Awaiting initial execution outcomes to measure ROI.'
        : `Healthy baseline (score ${roi.score}/100 across ${roi.totalOutcomes} runs). Keep monitoring.`,
  };
}

/**
 * Produce a strictly non-destructive 90-day curation report (`keep[]`,
 * `proposeEdit[]`, `proposeRetire[]`) across the user's tracked skill ROI
 * records and saved user skills. NEVER deletes or modifies any skill.
 */
export async function curateSkillsReport(
  userId: string,
  now: Date = new Date(),
): Promise<SkillCurationReport> {
  if (!userId || !String(userId).trim()) {
    throw new AppError(400, 'userId is required');
  }

  const [roiRows, savedSkills] = await Promise.all([
    storeListNamespace<SkillRoiRecord>(skillRoiNamespace(userId), {
      limit: SKILL_ROI_LIMITS.maxTrackedPerUser,
    }),
    typeof prisma?.userSkill?.findMany === 'function'
      ? prisma.userSkill
          .findMany({
            where: { userId },
            select: { id: true, name: true, description: true, createdAt: true, updatedAt: true },
            take: 50,
          })
          .catch(() => [] as Array<{ id: string; name: string; description: string; createdAt: Date; updatedAt: Date }>)
      : Promise.resolve([] as Array<{ id: string; name: string; description: string; createdAt: Date; updatedAt: Date }>),
  ]);

  const byKey = new Map<string, SkillRoiRecord>();
  for (const row of roiRows) {
    const val = row.value;
    if (!val || typeof val !== 'object') continue;
    const key = normalizeSkillRoiKey(val.skillKey || row.key);
    if (!key) continue;
    const createdIso =
      val.createdAt || (row.createdAt ? row.createdAt.toISOString() : now.toISOString());
    const updatedIso =
      val.updatedAt || (row.updatedAt ? row.updatedAt.toISOString() : createdIso);
    byKey.set(key, {
      ...val,
      skillKey: key,
      latencySamples: Math.max(0, Math.floor(Number(val.latencySamples) || 0)),
      createdAt: createdIso,
      updatedAt: updatedIso,
    });
  }

  for (const skill of savedSkills) {
    const key = normalizeSkillRoiKey(skill.name);
    if (!key) continue;
    const existing = byKey.get(key);
    if (existing) {
      const archivedMs = parseTimestampMs(existing.archivedAt);
      const skillUpdatedMs = parseTimestampMs(skill.updatedAt);
      const reactivated = archivedMs !== null && skillUpdatedMs !== null && skillUpdatedMs > archivedMs;
      byKey.set(key, {
        ...existing,
        title: existing.title || skill.name,
        source: 'user_skill',
        skillId: skill.id,
        ...(reactivated ? { archivedAt: null } : {}),
      });
    } else {
      const createdIso = skill.createdAt instanceof Date ? skill.createdAt.toISOString() : now.toISOString();
      const updatedIso = skill.updatedAt instanceof Date ? skill.updatedAt.toISOString() : createdIso;
      byKey.set(key, {
        skillKey: key,
        title: skill.name,
        source: 'user_skill',
        skillId: skill.id,
        learningId: null,
        verifiedCompletions: 0,
        ownerEdits: 0,
        rejections: 0,
        errors: 0,
        avgLatencyMs: null,
        latencySamples: 0,
        firstUsedAt: null,
        lastUsedAt: null,
        lastNote: null,
        recentNotes: [],
        keptAt: null,
        archivedAt: null,
        lastOutcomeAt: null,
        createdAt: createdIso,
        updatedAt: updatedIso,
      });
    }
  }

  const skills: CuratedSkillItem[] = [];
  const keep: CuratedSkillItem[] = [];
  const proposeEdit: CuratedSkillItem[] = [];
  const proposeRetire: CuratedSkillItem[] = [];

  for (const rec of byKey.values()) {
    if (rec.archivedAt) continue;
    const stats = toPublicStats(rec);
    const roi = computeSkillRoiScore(rec, now);
    const keptMs = parseTimestampMs(rec.keptAt);
    const lastOutcomeMs = parseTimestampMs(rec.lastOutcomeAt ?? rec.lastUsedAt);
    const keptAfterLatestOutcome = keptMs !== null && (lastOutcomeMs === null || keptMs >= lastOutcomeMs);
    const recResult =
      keptAfterLatestOutcome && roi.tier === 'needs_review'
        ? {
            action: 'keep' as SkillCurationAction,
            recommendation: `Kept after review (score ${roi.score}/100 across ${roi.totalOutcomes} runs). Monitoring future runs.`,
          }
        : buildRecommendation({ skillKey: rec.skillKey, roi, stats });
    const { action, recommendation } = recResult;
    const item: CuratedSkillItem = {
      skillKey: rec.skillKey,
      title: rec.title || rec.skillKey,
      source: rec.source ?? 'tracked',
      skillId: rec.skillId ?? null,
      learningId: rec.learningId ?? null,
      stats,
      roi,
      action,
      recommendation,
    };
    skills.push(item);
    if (action === 'propose_retire') {
      proposeRetire.push(item);
    } else if (action === 'propose_edit') {
      proposeEdit.push(item);
    } else {
      keep.push(item);
    }
  }

  skills.sort((a, b) => a.skillKey.localeCompare(b.skillKey));
  keep.sort((a, b) => b.roi.score - a.roi.score || a.skillKey.localeCompare(b.skillKey));
  proposeEdit.sort((a, b) => a.roi.score - b.roi.score || a.skillKey.localeCompare(b.skillKey));
  proposeRetire.sort(
    (a, b) =>
      (b.roi.daysSinceLastUse ?? 0) - (a.roi.daysSinceLastUse ?? 0) ||
      a.skillKey.localeCompare(b.skillKey),
  );

  return {
    generatedAt: now.toISOString(),
    windowDays: SKILL_ROI_STALE_DAYS,
    nonDestructive: true,
    summary: {
      totalTracked: skills.length,
      keepCount: keep.length,
      proposeEditCount: proposeEdit.length,
      proposeRetireCount: proposeRetire.length,
      highRoiCount: skills.filter((s) => s.roi.tier === 'high').length,
    },
    skills,
    keep,
    proposeEdit,
    proposeRetire,
  };
}

/**
 * Apply an explicit owner curation action (`keep` or `archive`) from the
 * 90-day Skill Curator UI:
 *  - `keep`    : refreshes `lastUsedAt` and stamps `keptAt` so stale/reviewed
 *                skills move back to active monitoring.
 *  - `archive` : marks `archivedAt` on the ROI record, supersedes any linked
 *                procedural learning, and deletes an owned `UserSkill` row if
 *                linked so it leaves the active library.
 * Strictly owner-scoped (`userId`).
 */
export async function applySkillCuratorAction(
  input: ApplySkillCuratorActionInput,
): Promise<ApplySkillCuratorActionResult> {
  if (!input.userId || !String(input.userId).trim()) {
    throw new AppError(400, 'userId is required');
  }
  const skillKey = normalizeSkillRoiKey(input.skillKey);
  if (!skillKey) {
    throw new AppError(400, 'skillKey must contain letters or digits');
  }
  if (!SKILL_CURATOR_ACTIONS.includes(input.action)) {
    throw new AppError(400, `Unsupported curator action: ${String(input.action)}`);
  }

  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const namespace = skillRoiNamespace(input.userId);
  const existing = await storeGet<SkillRoiRecord>(namespace, skillKey);

  let ownedSkill: { id: string; name: string; description?: string; body?: string; createdAt: Date; updatedAt: Date } | null = null;
  if (typeof prisma?.userSkill?.findFirst === 'function') {
    if (existing?.skillId) {
      ownedSkill = await prisma.userSkill
        .findFirst({
          where: { id: existing.skillId, userId: input.userId },
          select: { id: true, name: true, description: true, body: true, createdAt: true, updatedAt: true },
        })
        .catch(() => null);
    } else if (!existing || existing.source !== 'procedural_learning') {
      // Only fall back to name lookup (including hyphenated slug) when no unlinked
      // procedural_learning ROI row exists — avoids touching an unrelated hand-written
      // UserSkill whose name collided with a /learn mirror.
      const hyphenKey = skillKey.replace(/_/g, '-');
      const nameMatch = hyphenKey !== skillKey ? { in: [skillKey, hyphenKey] } : skillKey;
      ownedSkill = await prisma.userSkill
        .findFirst({
          where: { userId: input.userId, name: nameMatch },
          select: { id: true, name: true, description: true, body: true, createdAt: true, updatedAt: true },
        })
        .catch(() => null);
    }
  }

  const resolvedSkillId = existing?.skillId ?? ownedSkill?.id ?? null;
  const resolvedLearningId = existing?.learningId ?? null;

  if (!existing && !ownedSkill) {
    throw new AppError(404, 'Skill not found');
  }

  const baseRecord: SkillRoiRecord = existing
    ? {
        ...existing,
        skillKey,
        title: existing.title || ownedSkill?.name || skillKey,
        source: ownedSkill ? 'user_skill' : (existing.source ?? 'tracked'),
        skillId: resolvedSkillId,
        learningId: resolvedLearningId,
        latencySamples: Math.max(0, Math.floor(Number(existing.latencySamples) || 0)),
        createdAt: existing.createdAt ?? nowIso,
        updatedAt: nowIso,
      }
    : {
        skillKey,
        title: ownedSkill?.name ?? skillKey,
        source: 'user_skill',
        skillId: resolvedSkillId,
        learningId: null,
        verifiedCompletions: 0,
        ownerEdits: 0,
        rejections: 0,
        errors: 0,
        avgLatencyMs: null,
        latencySamples: 0,
        firstUsedAt: null,
        lastUsedAt: null,
        lastNote: null,
        recentNotes: [],
        keptAt: null,
        archivedAt: null,
        lastOutcomeAt: null,
        createdAt: ownedSkill?.createdAt instanceof Date ? ownedSkill.createdAt.toISOString() : nowIso,
        updatedAt: nowIso,
      };

  let deletedSkillId: string | null = null;

  if (input.action === 'keep') {
    const nextRecord: SkillRoiRecord = {
      ...baseRecord,
      firstUsedAt: baseRecord.firstUsedAt ?? nowIso,
      lastUsedAt: nowIso,
      keptAt: nowIso,
      archivedAt: null,
      updatedAt: nowIso,
    };
    await storePut(namespace, skillKey, nextRecord as unknown as Record<string, unknown>);
    return {
      skillKey,
      action: 'keep',
      archived: false,
      deletedSkillId: null,
      stats: toPublicStats(nextRecord),
      roi: computeSkillRoiScore(nextRecord, now),
    };
  }

  // Archive: mark archived in context-store, reject linked procedural learning, remove active UserSkill if owned.
  if (resolvedLearningId) {
    await setProceduralLearningStatus('user', input.userId, resolvedLearningId, 'rejected').catch(() => undefined);
  }
  if (resolvedSkillId) {
    // Fail-closed SHA-256 safety backup (including attached references) BEFORE removing an owned skill.
    const toBackup = ownedSkill?.body !== undefined
      ? ownedSkill
      : (typeof prisma?.userSkill?.findFirst === 'function'
          ? await prisma.userSkill.findFirst({
              where: { id: resolvedSkillId, userId: input.userId },
              select: { id: true, name: true, description: true, body: true, createdAt: true, updatedAt: true },
            }).catch(() => null)
          : null);
    if (toBackup && typeof toBackup.body === 'string') {
      const [{ recordSkillRevision }, { listUserSkillReferences, toReferenceMap }] = await Promise.all([
        import('./skill-ledger.service'),
        import('./skill-references.service'),
      ]);
      const refRows = await listUserSkillReferences(input.userId, toBackup.id).catch(() => []);
      const refMap = refRows.length > 0 ? toReferenceMap(refRows) : null;
      await recordSkillRevision({
        userId: input.userId,
        skillName: toBackup.name,
        skillId: toBackup.id,
        previousDescription: toBackup.description ?? '',
        nextDescription: toBackup.description ?? '',
        previousBody: toBackup.body,
        nextBody: toBackup.body,
        references: refMap,
        previousReferences: refMap,
        reason: 'Safety backup before archiving via Skill Curator',
        source: 'pre_rollback',
      });
    }
    try {
      await deleteUserSkill(input.userId, resolvedSkillId);
      deletedSkillId = resolvedSkillId;
    } catch (err: any) {
      if (!(err instanceof AppError && err.statusCode === 404)) {
        // Non-fatal fallback if prisma mock does not support deleteMany; ROI record is still marked archived.
      }
    }
  }

  const archivedRecord: SkillRoiRecord = {
    ...baseRecord,
    skillId: deletedSkillId ? null : baseRecord.skillId,
    archivedAt: nowIso,
    updatedAt: nowIso,
  };
  await storePut(namespace, skillKey, archivedRecord as unknown as Record<string, unknown>);

  return {
    skillKey,
    action: 'archive',
    archived: true,
    deletedSkillId,
    stats: toPublicStats(archivedRecord),
    roi: computeSkillRoiScore(archivedRecord, now),
  };
}

/**
 * `/learn` quick-capture helper:
 *  1. Redacts inbound credentials/secrets (`redactInboundSecrets`) across title,
 *     instruction, and triggerHint BEFORE deriving keys or storing anything.
 *  2. Runs fail-closed `skill-scan.ts` safety checks (refusing blocking findings
 *     and unsafe prompt-injection/safety-bypass/exfiltration/hidden-unicode
 *     categories with 422).
 *  3. Saves and auto-approves the user-scope procedural learning and mirrors it
 *     to a live `UserSkill` (with SHA-256 revision rollback) so it activates right away.
 *  4. Initializes (or links, preserving counters) a durable ROI baseline entry
 *     in `context-store.ts` (`['skill-roi', 'user', userId]`).
 */
export async function captureLearningFromChat(
  input: CaptureLearningInput,
): Promise<CaptureLearningResult> {
  if (!input.userId || !String(input.userId).trim()) {
    throw new AppError(400, 'userId is required');
  }

  const rawTitle = String(input.title ?? '');
  const rawInstruction = String(input.instruction ?? '');
  const rawTrigger = String(input.triggerHint ?? '');

  // Always redact secrets BEFORE deriving keys or persisting text.
  const redactedTitle = redactInboundSecrets(rawTitle);
  const redactedInstruction = redactInboundSecrets(rawInstruction);
  const redactedTrigger = redactInboundSecrets(rawTrigger);
  const secretsRedacted =
    redactedTitle !== rawTitle ||
    redactedInstruction !== rawInstruction ||
    redactedTrigger !== rawTrigger;

  const cleanTitle = sanitizeLearningText(redactedTitle, SKILL_ROI_LIMITS.titleMaxChars);
  const cleanInstruction = sanitizeLearningText(
    redactedInstruction,
    PROCEDURAL_LIMITS.ruleMaxChars,
  );
  const cleanTrigger = sanitizeLearningText(
    redactedTrigger || cleanTitle,
    SKILL_ROI_LIMITS.triggerHintMaxChars,
  );

  if (!cleanTitle) {
    throw new AppError(400, 'Title is required to capture a learning.');
  }
  if (cleanInstruction.length < 8) {
    throw new AppError(400, 'Instruction must be at least 8 characters.');
  }

  const derivedKey = normalizeLearningKey(cleanTitle);

  // Safety scan via skill-scan.ts on redacted raw text before sanitization (blocks hidden bidi unicode,
  // surviving credentials, prompt injection, safety bypass, and exfiltration patterns).
  const scan = scanSkill({
    name: derivedKey || cleanTitle,
    description: redactedTrigger || redactedTitle,
    body: redactedInstruction,
  });
  if (scan.verdict === 'block' || hasUnsafeAutoApproveFinding(scan)) {
    const firstUnsafe = scan.findings.find((f) => UNSAFE_AUTO_APPROVE_CATEGORIES.has(f.category));
    const msg =
      scan.verdict === 'block'
        ? blockedMessage(scan, 'The captured skill')
        : `The captured skill was not saved: the safety scan flagged an unsafe instruction (${firstUnsafe?.message ?? 'unsafe pattern'}).`;
    throw new SkillScanError(scanResultDto(scan), msg);
  }

  const saved = await upsertProceduralLearning({
    scopeType: 'user',
    scopeId: input.userId,
    key: derivedKey || undefined,
    trigger: cleanTrigger,
    rule: cleanInstruction,
    source: 'user',
    sourceChatId: input.sourceChatId ?? null,
    autoApprove: true,
  });

  if (!saved.ok) {
    throw new AppError(400, saved.message);
  }

  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const roiKey = normalizeSkillRoiKey(saved.learning.key) || saved.learning.key;
  const namespace = skillRoiNamespace(input.userId);
  const existingRoi = await storeGet<SkillRoiRecord>(namespace, roiKey);

  const roiRecord: SkillRoiRecord = existingRoi
    ? {
        ...existingRoi,
        skillKey: roiKey,
        title: cleanTitle,
        source: existingRoi.source === 'user_skill' ? 'user_skill' : 'procedural_learning',
        learningId: saved.learning.id,
        archivedAt: null,
        updatedAt: nowIso,
      }
    : {
        skillKey: roiKey,
        title: cleanTitle,
        source: 'procedural_learning',
        skillId: null,
        learningId: saved.learning.id,
        verifiedCompletions: 0,
        ownerEdits: 0,
        rejections: 0,
        errors: 0,
        avgLatencyMs: null,
        latencySamples: 0,
        firstUsedAt: null,
        lastUsedAt: null,
        lastNote: null,
        recentNotes: [],
        keptAt: null,
        archivedAt: null,
        lastOutcomeAt: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      };

  await storePut(namespace, roiKey, roiRecord as unknown as Record<string, unknown>);

  // Best-effort mirror to a live UserSkill + accepted skill_suggestions audit row
  // so /learn activates immediately with SHA-256 rollback anytime in Account → Skills.
  let suggestionId: string | undefined;
  let skillId: string | undefined;
  const suggestionName = (roiKey || cleanTitle)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  const suggestionDelegate = (prisma as any)?.skillSuggestion;
  const userSkillDelegate = (prisma as any)?.userSkill;
  const scanDelegate = (prisma as any)?.skillScan;
  if (
    SKILL_NAME_RE.test(suggestionName) &&
    typeof suggestionDelegate?.create === 'function' &&
    typeof suggestionDelegate?.findFirst === 'function' &&
    typeof suggestionDelegate?.count === 'function' &&
    typeof scanDelegate?.create === 'function'
  ) {
    try {
      const description = foldLine(cleanTrigger || cleanTitle).slice(0, SKILL_LIMITS.descriptionMax);
      if (description) {
        const canAutoApproveSkill = typeof userSkillDelegate?.create === 'function';
        const outcome = await createSuggestionFromRun(
          {
            userId: input.userId,
            sourceChatId: input.sourceChatId ?? null,
            agent: null,
          },
          {
            name: suggestionName,
            description,
            body: saved.learning.rule,
            rationale: input.sourceChatId
              ? 'Captured from chat via /learn.'
              : 'Captured via Account → Skills → Teach.',
            trigger: 'user_request',
          },
          { autoApprove: canAutoApproveSkill },
        );
        if (outcome.ok) {
          suggestionId = outcome.suggestionId;
          if (outcome.skillId) {
            skillId = outcome.skillId;
            await storePut(namespace, roiKey, {
              ...roiRecord,
              source: 'user_skill',
              skillId: outcome.skillId,
              updatedAt: nowIso,
            } as unknown as Record<string, unknown>).catch(() => undefined);
          }
        }
      }
    } catch {
      // Best-effort mirror: approved procedural learning + ROI baseline are already persisted.
    }
  }

  return {
    id: saved.learning.id,
    key: roiKey,
    title: cleanTitle,
    instruction: saved.learning.rule,
    triggerHint: saved.learning.trigger,
    status: saved.learning.status === 'approved' ? 'approved' : 'proposed',
    secretsRedacted,
    ...(saved.deduplicated ? { deduplicated: true } : {}),
    ...(suggestionId ? { suggestionId } : {}),
    ...(skillId ? { skillId } : {}),
    scan: { verdict: scan.verdict, warnings: scan.counts.warn },
    roi: computeSkillRoiScore(roiRecord, now),
  };
}

/** Alias matching the `/learn` chat slash command naming. */
export const captureLearnSkill = captureLearningFromChat;

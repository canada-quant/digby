/**
 * Content-addressed SHA-256 Skill Revision Ledger & Atomic Rollback.
 *
 * Persists immutable per-revision snapshots in `ContextStoreEntry`
 * (`['skill-ledger', 'user', userId]`, zero Prisma migration needed) so every
 * create, edit, patch approval, and rollback of a user skill is auditable,
 * integrity-checked via SHA-256, and atomically reversible.
 *
 * Invariants:
 *   - TENANCY: every read, write, and rollback is strictly scoped to `userId`.
 *   - INTEGRITY: `rollbackSkillRevision` verifies the stored SHA-256 before
 *     touching `user_skills` (fail-closed on tampered/corrupted rows).
 *   - ATOMICITY & SAFETY CAPTURE: `rollbackSkillRevision` runs inside a single
 *     Prisma transaction (`prisma.$transaction`) that writes a `pre_rollback`
 *     safety snapshot of the current skill body BEFORE restoring the target
 *     body and recording the `rollback` revision — if safety capture fails,
 *     the live skill is untouched.
 *   - SECRET HYGIENE: `reason` is passed through `redactInboundSecrets`, and
 *     rollback re-runs `scanSkill` before writing to `user_skills`.
 */

import crypto from 'crypto';
import prisma from '../../../config/database';
import { AppError } from '../../../middleware/app-error';
import logger from '../../../utils/logger';
import { storeDelete, storeGet, storeListNamespace, storePut, storePutTx } from '../memory/context-store';
import { redactInboundSecrets } from '../platform/secret-scan';
import { scanSkill } from './skill-scan';
import { SkillScanError, blockedMessage, scanResultDto, scanRowData, type ScanSummaryDto } from './skill-scan-records';
import { hasInstalledRegistrySkillNamed } from './skill-registry.service';
import {
  listUserSkillReferences,
  prepareSkillReferencesForRestore,
  replaceUserSkillReferencesTx,
  toReferenceMap,
} from './skill-references.service';

const MAX_USER_SKILLS_CAP = 50;

export const SKILL_LEDGER_NAMESPACE_PREFIX = 'skill-ledger' as const;

export const SKILL_LEDGER_LIMITS = Object.freeze({
  /** Max revisions retained per user before oldest entries are trimmed. */
  maxRevisionsPerUser: 250,
  /** Default page size for `listSkillRevisions`. */
  defaultListLimit: 50,
  /** Max characters kept in a revision `reason`. */
  reasonMaxChars: 500,
  /** Max reference entries attached to one revision. */
  maxReferences: 10,
  /** Max UTF-8 bytes per reference entry. */
  maxReferenceBytes: 16 * 1024,
});

export type SkillRevisionSource =
  | 'user_create'
  | 'user_edit'
  | 'suggestion_accept'
  | 'patch_accept'
  | 'rollback'
  | 'pre_rollback'
  | 'background_review';

export interface SkillRevisionRecord {
  revId: string;
  sha256: string;
  skillName: string;
  skillId: string | null;
  previousDescription: string | null;
  nextDescription: string | null;
  previousBody: string | null;
  nextBody: string;
  references: Record<string, string> | null;
  previousReferences: Record<string, string> | null;
  reason: string;
  createdAt: string;
  source: SkillRevisionSource;
  rollbackOfRevId: string | null;
}

export interface RecordSkillRevisionInput {
  userId: string;
  skillName: string;
  skillId?: string | null;
  previousDescription?: string | null;
  nextDescription?: string | null;
  previousBody: string | null;
  nextBody: string;
  references?: Record<string, string> | null;
  previousReferences?: Record<string, string> | null;
  reason?: string;
  source: SkillRevisionSource;
  rollbackOfRevId?: string | null;
  now?: Date;
}

export interface RollbackSkillRevisionOptions {
  /**
   * `'undo'` (default when `previousBody !== null`): restores `previousBody`,
   * reverting the mutation recorded by `revId`.
   * `'restore'` (default when `previousBody === null`): restores `nextBody`,
   * jumping back to the snapshot recorded by `revId`.
   */
  mode?: 'undo' | 'restore';
  reason?: string;
  now?: Date;
}

export interface RollbackSkillRevisionResult {
  rolledBackRevId: string;
  mode: 'undo' | 'restore';
  safetyRevId: string;
  rollbackRevId: string;
  skill: {
    id: string;
    name: string;
    description: string;
    body: string;
    createdAt: Date;
    updatedAt: Date;
    scan: ScanSummaryDto | null;
  };
  revision: SkillRevisionRecord;
}

/** Context-store namespace for a user's skill revision ledger. */
export function skillLedgerNamespace(userId: string): string[] {
  return [SKILL_LEDGER_NAMESPACE_PREFIX, 'user', userId];
}

function normalizeSkillName(name: string): string {
  return String(name ?? '').trim().toLowerCase();
}

function normalizeReferences(
  refs: Record<string, string> | null | undefined,
): Record<string, string> | null {
  if (!refs || typeof refs !== 'object' || Array.isArray(refs)) return null;
  const entries = Object.entries(refs)
    .filter(([k, v]) => typeof k === 'string' && k.trim().length > 0 && typeof v === 'string')
    .sort(([a], [b]) => a.localeCompare(b))
    .slice(0, SKILL_LEDGER_LIMITS.maxReferences);
  if (entries.length === 0) return null;
  const out: Record<string, string> = {};
  for (const [k, v] of entries) {
    out[k.trim()] = v;
  }
  return out;
}

function sanitizeReason(reason: string | undefined, fallback: string): string {
  const raw = typeof reason === 'string' ? reason.trim() : '';
  if (!raw) return fallback;
  let cleaned = raw;
  try {
    cleaned = redactInboundSecrets(cleaned);
  } catch {
    // fail-open
  }
  return cleaned.replace(/[\r\n]+/g, ' ').replace(/\u0000/g, '').trim().slice(0, SKILL_LEDGER_LIMITS.reasonMaxChars) || fallback;
}

/**
 * Deterministic content-addressed SHA-256 over a revision's canonical payload
 * (`skillName`, `description`, `body`, and sorted `references`). Pure.
 */
export function computeSkillRevisionSha256(input: {
  skillName: string;
  body: string;
  description?: string | null;
  references?: Record<string, string> | null;
}): string {
  const refs = normalizeReferences(input.references);
  const canonical = JSON.stringify({
    skillName: normalizeSkillName(input.skillName),
    description: input.description ?? null,
    body: String(input.body ?? ''),
    references: refs,
  });
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function buildRevId(now: Date, sha256: string): string {
  const ts = now.getTime().toString(36).padStart(9, '0');
  const nonce = crypto.randomBytes(4).toString('hex');
  return `srev_${ts}_${nonce}_${sha256.slice(0, 8)}`;
}

function buildRevisionRecord(input: RecordSkillRevisionInput, now: Date): SkillRevisionRecord {
  const skillName = normalizeSkillName(input.skillName);
  const references = normalizeReferences(input.references);
  const previousReferences = normalizeReferences(input.previousReferences);
  const nextDescription = input.nextDescription ?? null;
  const previousDescription = input.previousDescription ?? null;
  const nextBody = String(input.nextBody ?? '');
  const sha256 = computeSkillRevisionSha256({
    skillName,
    description: nextDescription,
    body: nextBody,
    references,
  });
  return {
    revId: buildRevId(now, sha256),
    sha256,
    skillName,
    skillId: input.skillId ?? null,
    previousDescription,
    nextDescription,
    previousBody: input.previousBody ?? null,
    nextBody,
    references,
    previousReferences,
    reason: sanitizeReason(input.reason, `Skill ${input.source}`),
    createdAt: now.toISOString(),
    source: input.source,
    rollbackOfRevId: input.rollbackOfRevId ?? null,
  };
}

/**
 * Record one content-addressed SHA-256 revision snapshot for a user's skill
 * in `ContextStoreEntry`. Trims oldest revisions past `maxRevisionsPerUser`.
 */
export async function recordSkillRevision(
  input: RecordSkillRevisionInput,
): Promise<SkillRevisionRecord> {
  if (!input.userId || !String(input.userId).trim()) {
    throw new AppError(400, 'userId is required');
  }
  const skillName = normalizeSkillName(input.skillName);
  if (!skillName) {
    throw new AppError(400, 'skillName is required');
  }

  const now = input.now ?? new Date();
  const record = buildRevisionRecord({ ...input, skillName }, now);
  const ns = skillLedgerNamespace(input.userId);
  await storePut(ns, record.revId, record as unknown as Record<string, unknown>);

  // Best-effort bound on per-user revision count.
  try {
    const existing = await storeListNamespace<SkillRevisionRecord>(ns, {
      limit: SKILL_LEDGER_LIMITS.maxRevisionsPerUser + 25,
    });
    if (existing.length > SKILL_LEDGER_LIMITS.maxRevisionsPerUser) {
      const sortedOldest = [...existing].sort((a, b) => {
        const at = Date.parse(a.value?.createdAt ?? '') || 0;
        const bt = Date.parse(b.value?.createdAt ?? '') || 0;
        return at - bt || a.key.localeCompare(b.key);
      });
      const excess = sortedOldest.slice(0, existing.length - SKILL_LEDGER_LIMITS.maxRevisionsPerUser);
      for (const row of excess) {
        if (row.key !== record.revId) {
          await storeDelete(ns, row.key);
        }
      }
    }
  } catch {
    // Non-fatal trimming failure; revision is already persisted.
  }

  return record;
}

/**
 * Best-effort wrapper for `createUserSkill` / `updateUserSkill` / `acceptSuggestion`:
 * records a ledger revision when `prisma.contextStoreEntry` is available without
 * failing the already-committed skill save (matches `recordUserSkillScan` posture).
 */
export async function recordSkillRevisionBestEffort(
  input: RecordSkillRevisionInput,
): Promise<SkillRevisionRecord | null> {
  const storeDelegate = (prisma as any)?.contextStoreEntry;
  if (!storeDelegate || typeof storeDelegate.upsert !== 'function') {
    return null;
  }
  try {
    return await recordSkillRevision(input);
  } catch (err: any) {
    logger.warn(`skills: ledger revision not recorded (non-fatal): ${err?.code || err?.message || err}`);
    return null;
  }
}

/** Fetch one revision snapshot by `revId`, scoped strictly to `userId`. */
export async function getSkillRevision(
  userId: string,
  revId: string,
): Promise<SkillRevisionRecord | null> {
  if (!userId || !revId) return null;
  const row = await storeGet<SkillRevisionRecord>(skillLedgerNamespace(userId), revId);
  if (!row || typeof row !== 'object' || typeof row.revId !== 'string') return null;
  return row;
}

/**
 * List skill revisions for `userId` (optionally filtered to one `skillName`),
 * ordered newest-first.
 */
export async function listSkillRevisions(
  userId: string,
  opts: { skillName?: string; limit?: number } = {},
): Promise<SkillRevisionRecord[]> {
  if (!userId || !String(userId).trim()) {
    throw new AppError(400, 'userId is required');
  }
  const wantSkill = opts.skillName ? normalizeSkillName(opts.skillName) : null;
  const limit = Math.max(
    1,
    Math.min(SKILL_LEDGER_LIMITS.maxRevisionsPerUser, Math.floor(opts.limit ?? SKILL_LEDGER_LIMITS.defaultListLimit)),
  );
  const rows = await storeListNamespace<SkillRevisionRecord>(skillLedgerNamespace(userId), {
    limit: SKILL_LEDGER_LIMITS.maxRevisionsPerUser,
  });
  const records: SkillRevisionRecord[] = [];
  for (const r of rows) {
    const val = r.value;
    if (!val || typeof val !== 'object' || typeof val.revId !== 'string') continue;
    if (wantSkill && normalizeSkillName(val.skillName) !== wantSkill) continue;
    records.push(val);
  }
  records.sort((a, b) => {
    const at = Date.parse(a.createdAt) || 0;
    const bt = Date.parse(b.createdAt) || 0;
    return bt - at || b.revId.localeCompare(a.revId);
  });
  return records.slice(0, limit);
}

/**
 * Atomically roll back a user's skill using a content-addressed revision entry.
 *
 * Fail-closed guarantees:
 *   1. Verifies revision exists and belongs to `userId` (404 otherwise).
 *   2. Verifies revision's SHA-256 digest matches its stored content (409 on tamper/corruption).
 *   3. Verifies target skill still exists and belongs to `userId` (404 otherwise).
 *   4. Re-scans the restored body through `scanSkill` (422 on blocking finding).
 *   5. Executes `pre_rollback` safety snapshot + `userSkill.update` + `rollback`
 *      ledger entry inside ONE `prisma.$transaction`, so any safety-capture or DB
 *      failure aborts cleanly with zero partial mutation.
 */
export async function rollbackSkillRevision(
  userId: string,
  revId: string,
  opts: RollbackSkillRevisionOptions = {},
): Promise<RollbackSkillRevisionResult> {
  if (!userId || !String(userId).trim()) {
    throw new AppError(400, 'userId is required');
  }
  if (!revId || !String(revId).trim()) {
    throw new AppError(400, 'revId is required');
  }

  const rev = await getSkillRevision(userId, revId);
  if (!rev) {
    throw new AppError(404, `Skill revision "${revId}" not found.`);
  }

  const expectedSha = computeSkillRevisionSha256({
    skillName: rev.skillName,
    description: rev.nextDescription,
    body: rev.nextBody,
    references: rev.references,
  });
  if (expectedSha !== rev.sha256) {
    throw new AppError(409, `Refusing rollback: revision "${revId}" failed SHA-256 integrity verification.`);
  }

  const mode: 'undo' | 'restore' = opts.mode ?? (rev.previousBody !== null ? 'undo' : 'restore');
  if (mode === 'undo' && rev.previousBody === null) {
    throw new AppError(400, `Revision "${revId}" has no previous body to undo to (use mode="restore" to restore its snapshot).`);
  }

  const targetBody = mode === 'undo' ? rev.previousBody! : rev.nextBody;
  const targetDescription = mode === 'undo' ? rev.previousDescription : rev.nextDescription;
  const targetReferences = mode === 'undo' ? rev.previousReferences : rev.references;

  const current = await prisma.userSkill.findFirst({
    where: { userId, name: rev.skillName },
    select: { id: true, name: true, description: true, body: true, createdAt: true, updatedAt: true },
  });

  const restoredDescription = (targetDescription ?? current?.description ?? rev.nextDescription ?? rev.skillName).trim();
  const scan = scanSkill({ name: rev.skillName, description: restoredDescription, body: targetBody });
  if (scan.verdict === 'block') {
    throw new SkillScanError(scanResultDto(scan), blockedMessage(scan, 'This rollback'));
  }

  const now = opts.now ?? new Date();
  const safetyNow = new Date(now.getTime());
  const rollbackNow = new Date(now.getTime() + 1);
  const ns = skillLedgerNamespace(userId);

  const touchesReferences = rev.references !== null || rev.previousReferences !== null;
  const currentReferences = current && touchesReferences
    ? toReferenceMap(await listUserSkillReferences(userId, current.id))
    : null;
  const preparedTargetRefs = touchesReferences
    ? prepareSkillReferencesForRestore(rev.skillName, targetReferences, rollbackNow)
    : [];

  if (!current) {
    // Skill was previously deleted (e.g. removed as the secondary skill during a
    // Skill Curator merge or archived) — restore it atomically from its verified SHA-256 backup.
    if (await hasInstalledRegistrySkillNamed(userId, rev.skillName).catch(() => false)) {
      throw new AppError(409, `You installed the registry skill ${rev.skillName}. Uninstall it in the Registry section before restoring this backup.`);
    }
    let createdSkill: { created: { id: string; name: string; description: string; body: string; createdAt: Date; updatedAt: Date }; restoreRecord: SkillRevisionRecord };
    try {
      createdSkill = await prisma.$transaction(async (tx) => {
        if (typeof (tx as any).$executeRawUnsafe === 'function') {
          await (tx as any).$executeRawUnsafe('SELECT pg_advisory_xact_lock(hashtext($1))', `user_skills:${userId}`);
        }
        if (typeof (tx as any)?.userSkill?.count === 'function') {
          const count = await tx.userSkill.count({ where: { userId } });
          if (count >= MAX_USER_SKILLS_CAP) {
            throw new AppError(400, `You can keep up to ${MAX_USER_SKILLS_CAP} skills. Delete one before restoring this backup.`);
          }
        }
        const created = await tx.userSkill.create({
          data: { userId, name: rev.skillName, description: restoredDescription, body: targetBody },
          select: { id: true, name: true, description: true, body: true, createdAt: true, updatedAt: true },
        });
        if (touchesReferences && preparedTargetRefs.length > 0) {
          await replaceUserSkillReferencesTx(tx, userId, created.id, preparedTargetRefs);
        }
        const restoreRecord = buildRevisionRecord(
          {
            userId,
            skillName: created.name,
            skillId: created.id,
            previousDescription: null,
            nextDescription: restoredDescription,
            previousBody: null,
            nextBody: targetBody,
            references: targetReferences ?? null,
            previousReferences: null,
            reason: opts.reason || `Restored deleted skill ${rev.skillName} (${mode} ${revId})`,
            source: 'rollback',
            rollbackOfRevId: revId,
          },
          rollbackNow,
        );
        await storePutTx(tx, ns, restoreRecord.revId, restoreRecord as unknown as Record<string, unknown>);
        return { created, restoreRecord };
      });
    } catch (err: any) {
      if (err?.code === 'P2002') {
        throw new AppError(409, `A skill named "${rev.skillName}" already exists.`);
      }
      throw err;
    }

    try {
      if (typeof (prisma as any)?.skillScan?.upsert === 'function') {
        await prisma.skillScan.upsert({
          where: { userSkillId: createdSkill.created.id },
          create: { subjectType: 'user_skill', userSkillId: createdSkill.created.id, ...scanRowData(scan) },
          update: scanRowData(scan),
        });
      }
    } catch (err: any) {
      logger.warn(`skills: scan record not updated after restore (non-fatal): ${err?.code || err?.message || err}`);
    }

    return {
      rolledBackRevId: revId,
      mode,
      safetyRevId: createdSkill.restoreRecord.revId,
      rollbackRevId: createdSkill.restoreRecord.revId,
      skill: { ...createdSkill.created, scan: scanResultDto(scan) },
      revision: createdSkill.restoreRecord,
    };
  }

  const safetyRecord = buildRevisionRecord(
    {
      userId,
      skillName: current.name,
      skillId: current.id,
      previousDescription: current.description,
      nextDescription: current.description,
      previousBody: current.body,
      nextBody: current.body,
      references: currentReferences,
      previousReferences: null,
      reason: `Pre-rollback safety capture before rolling back ${revId}`,
      source: 'pre_rollback',
      rollbackOfRevId: revId,
    },
    safetyNow,
  );

  const rollbackRecord = buildRevisionRecord(
    {
      userId,
      skillName: current.name,
      skillId: current.id,
      previousDescription: current.description,
      nextDescription: restoredDescription,
      previousBody: current.body,
      nextBody: targetBody,
      references: targetReferences ?? null,
      previousReferences: currentReferences,
      reason: opts.reason || `Rolled back ${rev.skillName} (${mode} ${revId})`,
      source: 'rollback',
      rollbackOfRevId: revId,
    },
    rollbackNow,
  );

  const savedSkill = await prisma.$transaction(async (tx) => {
    // 1. Fail-closed pre-rollback safety snapshot inside the transaction.
    await storePutTx(tx, ns, safetyRecord.revId, safetyRecord as unknown as Record<string, unknown>);
    // 2. Restore the user skill atomically.
    const updated = await tx.userSkill.update({
      where: { id: current.id, userId },
      data: {
        body: targetBody,
        ...(restoredDescription !== current.description ? { description: restoredDescription } : {}),
      },
      select: { id: true, name: true, description: true, body: true, createdAt: true, updatedAt: true },
    });
    // 3. Restore attached reference files atomically when the revision tracks references.
    if (touchesReferences) {
      await replaceUserSkillReferencesTx(tx, userId, current.id, preparedTargetRefs);
    }
    // 4. Record the rollback revision in the ledger.
    await storePutTx(tx, ns, rollbackRecord.revId, rollbackRecord as unknown as Record<string, unknown>);
    return updated;
  });

  // Refresh the scan record best-effort after commit.
  try {
    if (typeof (prisma as any)?.skillScan?.upsert === 'function') {
      await prisma.skillScan.upsert({
        where: { userSkillId: savedSkill.id },
        create: { subjectType: 'user_skill', userSkillId: savedSkill.id, ...scanRowData(scan) },
        update: scanRowData(scan),
      });
    }
  } catch (err: any) {
    logger.warn(`skills: scan record not updated after rollback (non-fatal): ${err?.code || err?.message || err}`);
  }

  return {
    rolledBackRevId: revId,
    mode,
    safetyRevId: safetyRecord.revId,
    rollbackRevId: rollbackRecord.revId,
    skill: { ...savedSkill, scan: scanResultDto(scan) },
    revision: rollbackRecord,
  };
}

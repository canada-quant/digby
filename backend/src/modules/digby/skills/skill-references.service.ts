/**
 * Multi-File User Skill References Service.
 *
 * Stores topical supporting Markdown reference files for a user's personal
 * skills in `ContextStoreEntry` (`['skill-refs', 'user', userId, skillId]`,
 * zero Prisma migration needed).
 *
 * Security & Tenancy Invariants:
 *   - Every read, write, and delete is strictly scoped to `(userId, skillId)`.
 *   - Strict relative path validation (`normalizeSkillReferencePath`): lowercase
 *     safe relative `.md` paths only — rejects `..`, leading `/`, backslashes,
 *     NUL bytes, control characters, and non-Markdown extensions.
 *   - Bounded per skill: max 10 references/skill and max 16 KB UTF-8 per file.
 *   - Fail-closed scanning: every save runs `scanSkill` before persistence and
 *     throws `SkillScanError` (422) on `verdict === 'block'`.
 */

import crypto from 'crypto';
import type { Prisma } from '@prisma/client';
import prisma from '../../../config/database';
import { AppError } from '../../../middleware/app-error';
import {
  storeDeleteNamespaces,
  storeGet,
  storeListNamespace,
  storePut,
  storePutTx,
} from '../memory/context-store';
import { scanSkill } from './skill-scan';
import { SkillScanError, blockedMessage, scanResultDto } from './skill-scan-records';

export const SKILL_REFERENCES_NAMESPACE_PREFIX = 'skill-refs' as const;

export const SKILL_REFERENCE_LIMITS = Object.freeze({
  /** Maximum attached reference files per user skill. */
  maxPerSkill: 10,
  /** Maximum UTF-8 bytes per reference file. */
  maxBytesPerFile: 16 * 1024,
  /** Maximum normalized path length in characters. */
  maxPathChars: 120,
});

/**
 * Safe relative Markdown reference path pattern (e.g. `references/pitfalls.md`
 * or `templates/report.md`). Each path segment must start with `[a-z0-9]`.
 */
export const SKILL_REFERENCE_PATH_RE = /^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*\.md$/;

export interface SkillReferenceRecord {
  path: string;
  content: string;
  bytes: number;
  sha256: string;
  updatedAt: string;
}

/** Context-store namespace for one owned skill's reference files. */
export function skillReferencesNamespace(userId: string, skillId: string): string[] {
  return [SKILL_REFERENCES_NAMESPACE_PREFIX, 'user', userId, skillId];
}

/**
 * Normalize and strictly validate a relative skill reference path.
 * Throws `AppError(400)` if the path is invalid, absolute, contains `..`,
 * backslashes, NUL/control characters, or does not end with `.md`.
 */
export function normalizeSkillReferencePath(rawPath: string): string {
  if (typeof rawPath !== 'string') {
    throw new AppError(400, 'Reference path must be a string.');
  }
  if (rawPath.includes('\u0000') || /[\r\n]/.test(rawPath)) {
    throw new AppError(400, 'Reference path contains an invalid character.');
  }
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new AppError(400, 'Reference path is required.');
  }
  if (trimmed.startsWith('/') || trimmed.includes('\\') || trimmed.includes('..')) {
    throw new AppError(400, 'Reference path must be a relative path without ".." or leading "/".');
  }
  const normalized = trimmed.toLowerCase();
  if (normalized.length > SKILL_REFERENCE_LIMITS.maxPathChars) {
    throw new AppError(400, `Reference path must be at most ${SKILL_REFERENCE_LIMITS.maxPathChars} characters.`);
  }
  if (!SKILL_REFERENCE_PATH_RE.test(normalized)) {
    throw new AppError(
      400,
      'Reference path must match a relative lowercase Markdown path like "references/guide.md".',
    );
  }
  return normalized;
}

function normalizeAndValidateContent(refPath: string, content: string): { text: string; bytes: number } {
  if (typeof content !== 'string') {
    throw new AppError(400, `Reference "${refPath}" content must be a string.`);
  }
  if (content.includes('\u0000')) {
    throw new AppError(400, `Reference "${refPath}" contains an invalid character.`);
  }
  const normalized = content.replace(/\r\n?/g, '\n');
  if (!normalized.trim()) {
    throw new AppError(400, `Reference "${refPath}" content cannot be empty.`);
  }
  const bytes = Buffer.byteLength(normalized, 'utf8');
  if (bytes > SKILL_REFERENCE_LIMITS.maxBytesPerFile) {
    throw new AppError(
      400,
      `Reference "${refPath}" exceeds the ${Math.round(SKILL_REFERENCE_LIMITS.maxBytesPerFile / 1024)} KB limit.`,
    );
  }
  return { text: normalized, bytes };
}

function scanReferenceOrThrow(skillName: string, refPath: string, content: string): void {
  const result = scanSkill({ name: skillName, description: refPath, body: content });
  if (result.verdict === 'block') {
    throw new SkillScanError(
      scanResultDto(result),
      blockedMessage(result, `Skill reference "${refPath}"`),
    );
  }
}

function buildReferenceRecord(refPath: string, content: string, bytes: number, now = new Date()): SkillReferenceRecord {
  const sha256 = crypto.createHash('sha256').update(content, 'utf8').digest('hex');
  return {
    path: refPath,
    content,
    bytes,
    sha256,
    updatedAt: now.toISOString(),
  };
}

function hasStoreDelegate(method: 'findUnique' | 'findMany' | 'upsert' | 'deleteMany' | 'findFirst'): boolean {
  const delegate = (prisma as any)?.contextStoreEntry;
  return !!delegate && typeof delegate[method] === 'function';
}

/**
 * List all reference files attached to one owned user skill, sorted by path.
 * Returns `[]` cleanly when the store delegate is unavailable (e.g. partial mocks).
 */
export async function listUserSkillReferences(
  userId: string,
  skillId: string,
): Promise<SkillReferenceRecord[]> {
  if (!userId || !skillId || !hasStoreDelegate('findMany')) return [];
  const rows = await storeListNamespace<SkillReferenceRecord>(
    skillReferencesNamespace(userId, skillId),
    { limit: SKILL_REFERENCE_LIMITS.maxPerSkill + 10 },
  );
  const out: SkillReferenceRecord[] = [];
  for (const r of rows) {
    const val = r.value;
    if (!val || typeof val !== 'object' || typeof val.path !== 'string' || typeof val.content !== 'string') {
      continue;
    }
    out.push({
      path: val.path,
      content: val.content,
      bytes: Number.isFinite(Number(val.bytes)) ? Number(val.bytes) : Buffer.byteLength(val.content, 'utf8'),
      sha256: typeof val.sha256 === 'string' && val.sha256
        ? val.sha256
        : crypto.createHash('sha256').update(val.content, 'utf8').digest('hex'),
      updatedAt: typeof val.updatedAt === 'string' && val.updatedAt
        ? val.updatedAt
        : (r.updatedAt ?? r.createdAt ?? new Date()).toISOString(),
    });
  }
  out.sort((a, b) => a.path.localeCompare(b.path));
  return out.slice(0, SKILL_REFERENCE_LIMITS.maxPerSkill);
}

/**
 * Fast existence probe used at run start to decide whether `read_skill_file`
 * needs to be offered for a user's skills when no repository skills are present.
 */
export async function hasAnyUserSkillReferences(
  userId: string,
  skillIds: ReadonlyArray<string>,
): Promise<boolean> {
  if (!userId || !skillIds.length || !hasStoreDelegate('findFirst')) return false;
  const namespaces = [...new Set(skillIds.filter(Boolean))].map((sid) =>
    skillReferencesNamespace(userId, sid).join(':'),
  );
  if (!namespaces.length) return false;
  const now = new Date();
  const hit = await prisma.contextStoreEntry.findFirst({
    where: {
      namespacePath: { in: namespaces },
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
    },
    select: { key: true },
  });
  return !!hit;
}

/**
 * Fetch one reference file by relative path, scoped strictly to `(userId, skillId)`.
 * Returns `null` when missing or when `refPath` fails validation.
 */
export async function getUserSkillReference(
  userId: string,
  skillId: string,
  refPath: string,
): Promise<SkillReferenceRecord | null> {
  if (!userId || !skillId || !hasStoreDelegate('findUnique')) return null;
  let normalized: string;
  try {
    normalized = normalizeSkillReferencePath(refPath);
  } catch {
    return null;
  }
  const row = await storeGet<SkillReferenceRecord>(
    skillReferencesNamespace(userId, skillId),
    normalized,
  );
  if (!row || typeof row !== 'object' || typeof row.content !== 'string') return null;
  return {
    path: typeof row.path === 'string' && row.path ? row.path : normalized,
    content: row.content,
    bytes: Number.isFinite(Number(row.bytes)) ? Number(row.bytes) : Buffer.byteLength(row.content, 'utf8'),
    sha256: typeof row.sha256 === 'string' && row.sha256
      ? row.sha256
      : crypto.createHash('sha256').update(row.content, 'utf8').digest('hex'),
    updatedAt: typeof row.updatedAt === 'string' ? row.updatedAt : new Date().toISOString(),
  };
}

/**
 * Create or update one reference file for an owned user skill.
 * Enforces strict path normalization, 16 KB byte limit, 10-reference cap, and
 * fail-closed `scanSkill` check before saving.
 */
export async function upsertUserSkillReference(
  userId: string,
  skillId: string,
  skillName: string,
  refPath: string,
  content: string,
): Promise<SkillReferenceRecord> {
  if (!userId || !String(userId).trim()) {
    throw new AppError(400, 'userId is required.');
  }
  if (!skillId || !String(skillId).trim()) {
    throw new AppError(400, 'skillId is required.');
  }
  const normalizedName = String(skillName ?? '').trim().toLowerCase();
  if (!normalizedName) {
    throw new AppError(400, 'skillName is required.');
  }

  const normalizedPath = normalizeSkillReferencePath(refPath);
  const { text, bytes } = normalizeAndValidateContent(normalizedPath, content);
  scanReferenceOrThrow(normalizedName, normalizedPath, text);

  const existing = await listUserSkillReferences(userId, skillId);
  const alreadyPresent = existing.some((r) => r.path === normalizedPath);
  if (!alreadyPresent && existing.length >= SKILL_REFERENCE_LIMITS.maxPerSkill) {
    throw new AppError(
      400,
      `A skill can have at most ${SKILL_REFERENCE_LIMITS.maxPerSkill} reference files.`,
    );
  }

  const record = buildReferenceRecord(normalizedPath, text, bytes);
  await storePut(
    skillReferencesNamespace(userId, skillId),
    normalizedPath,
    record as unknown as Record<string, unknown>,
  );
  return record;
}

/**
 * Delete all attached reference files for one owned user skill.
 * Safe when the store delegate is absent (partial mocks).
 */
export async function deleteUserSkillReferencesForSkill(
  userId: string,
  skillId: string,
): Promise<number> {
  if (!userId || !skillId) return 0;
  return storeDeleteNamespaces([skillReferencesNamespace(userId, skillId)]);
}

/**
 * Convert an array of reference records into a sorted `path -> content` map
 * (or `null` when empty) for SHA-256 revision ledger snapshots. Pure.
 */
export function toReferenceMap(
  refs: ReadonlyArray<Pick<SkillReferenceRecord, 'path' | 'content'>> | null | undefined,
): Record<string, string> | null {
  if (!refs || refs.length === 0) return null;
  const sorted = [...refs]
    .filter((r) => r && typeof r.path === 'string' && r.path.trim() && typeof r.content === 'string')
    .sort((a, b) => a.path.localeCompare(b.path))
    .slice(0, SKILL_REFERENCE_LIMITS.maxPerSkill);
  if (sorted.length === 0) return null;
  const out: Record<string, string> = {};
  for (const r of sorted) {
    out[r.path] = r.content;
  }
  return out;
}

/**
 * Validate and scan a target `path -> content` reference map BEFORE performing
 * any destructive write (used by atomic rollback). Returns normalized records
 * ready to persist, or throws `AppError(400)` / `SkillScanError(422)`.
 */
export function prepareSkillReferencesForRestore(
  skillName: string,
  refs: Record<string, string> | null | undefined,
  now = new Date(),
): SkillReferenceRecord[] {
  if (!refs || typeof refs !== 'object' || Array.isArray(refs)) return [];
  const entries = Object.entries(refs);
  if (entries.length > SKILL_REFERENCE_LIMITS.maxPerSkill) {
    throw new AppError(
      400,
      `A skill can have at most ${SKILL_REFERENCE_LIMITS.maxPerSkill} reference files.`,
    );
  }
  const seen = new Set<string>();
  const prepared: SkillReferenceRecord[] = [];
  const normalizedName = String(skillName ?? '').trim().toLowerCase() || 'skill';
  for (const [rawPath, rawContent] of entries) {
    const normalizedPath = normalizeSkillReferencePath(rawPath);
    if (seen.has(normalizedPath)) continue;
    seen.add(normalizedPath);
    const { text, bytes } = normalizeAndValidateContent(normalizedPath, rawContent);
    scanReferenceOrThrow(normalizedName, normalizedPath, text);
    prepared.push(buildReferenceRecord(normalizedPath, text, bytes, now));
  }
  prepared.sort((a, b) => a.path.localeCompare(b.path));
  return prepared;
}

/**
 * Transaction-scoped replacement of a skill's reference files during atomic
 * rollback. Call `prepareSkillReferencesForRestore` before starting `tx` so
 * validation/scanning fail closed before any write.
 */
export async function replaceUserSkillReferencesTx(
  tx: Prisma.TransactionClient,
  userId: string,
  skillId: string,
  prepared: ReadonlyArray<SkillReferenceRecord>,
): Promise<void> {
  const ns = skillReferencesNamespace(userId, skillId);
  const namespacePath = ns.join(':');
  if (typeof (tx as any)?.contextStoreEntry?.deleteMany === 'function') {
    await tx.contextStoreEntry.deleteMany({ where: { namespacePath } });
  }
  for (const rec of prepared) {
    await storePutTx(tx, ns, rec.path, rec as unknown as Record<string, unknown>);
  }
}

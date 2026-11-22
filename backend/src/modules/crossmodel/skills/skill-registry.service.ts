/**
 * ENG-20 — the SIGNED SKILL REGISTRY: instance skills admins publish (or
 * import from a signed bundle) and users install into their library, pinned to
 * a version.
 *
 * INTEGRITY. Each version is immutable and signed (registry-signing.ts) with
 * the registry key from env or a mounted secret (registry-keys.ts — never the
 * database). A version is checked:
 *   - on PUBLISH and IMPORT (the signature must verify against a trusted key,
 *     the scan must not block, warnings need an admin override with a reason);
 *   - on INSTALL and UPDATE (only a verified, unrevoked, unblocked version can
 *     be pinned);
 *   - on LOAD (the agent's index and load_skill re-verify the pinned version
 *     every run): a row edited in the database is refused ("tampered"), as is
 *     one signed by a key no longer trusted, or a revoked one — and Account →
 *     Skills shows that state on the install.
 *
 * AIR-GAP. Nothing here fetches anything: a bundle is JSON the admin uploads,
 * verified against the configured public keys. Export writes the same format.
 *
 * TENANCY. Installs are scoped to the caller (`where: { userId }` in every
 * query). The registry itself is instance-wide; its write routes are admin-only.
 *
 * PRIVACY. Bodies are never logged; scan findings carry masked excerpts.
 */

import { z } from 'zod';
import prisma from '../../../config/database';
import { AppError } from '../../../middleware/app-error';
import { foldLine, SKILL_LIMITS, SKILL_NAME_RE } from './skill-md';
import { scanSkill, type ScanResult } from './skill-scan';
import {
  SCAN_SELECT, SkillScanError, blockedMessage, scanResultDto, scanRowData, scanRowDto, type ScanSummaryDto,
} from './skill-scan-records';
import { publishDisabledReason, registryKeys, type RegistryKeys, type TrustedKeyInfo } from './registry-keys';
import {
  SKILL_VERSION_RE, compareSkillVersions, publicKeyBase64, signSkillFields, verifySkillFields,
  type SignatureStatus, type SignedSkillFields,
} from './registry-signing';

export const REGISTRY_LIMITS = Object.freeze({
  /** Registry skills one user can install. */
  installsPerUser: 50,
  /** Entries in one imported bundle. */
  bundleMaxSkills: 100,
  /** Characters in the signed author. */
  authorMax: 200,
  /** Characters in an override / revoke reason. */
  reasonMax: 500,
  /** Characters in a bundle's issuer label. */
  issuerMax: 200,
  /** Registry skills listed. */
  maxSkills: 500,
});

export const BUNDLE_FORMAT = 'digby-skill-bundle';
export const BUNDLE_FORMAT_VERSION = 1;

/** Why a version cannot be installed or loaded (ok = it can). */
export type VersionState = 'ok' | 'tampered' | 'untrusted_key' | 'malformed' | 'revoked' | 'blocked';

const VERSION_FIELDS = {
  id: true, registrySkillId: true, name: true, version: true, description: true, body: true, author: true,
  createdAt: true, signature: true, keyId: true, source: true, importedFrom: true, revokedAt: true,
  revokedReason: true, insertedAt: true,
} as const;

interface VersionRow {
  id: string;
  registrySkillId: string;
  name: string;
  version: string;
  description: string;
  body: string;
  author: string;
  createdAt: Date;
  signature: string;
  keyId: string;
  source: string;
  importedFrom: string | null;
  revokedAt: Date | null;
  revokedReason: string | null;
  insertedAt: Date;
  scan?: Parameters<typeof scanRowDto>[0];
  _count?: { installs: number };
}

const iso = (d: Date | null | undefined) => (d instanceof Date ? d.toISOString() : null);

/** The six signed fields of a stored row. Pure. */
export function signedFieldsOf(v: Pick<VersionRow, 'name' | 'version' | 'description' | 'body' | 'author' | 'createdAt'>): SignedSkillFields {
  return { name: v.name, version: v.version, description: v.description, body: v.body, author: v.author, createdAt: v.createdAt instanceof Date ? v.createdAt.toISOString() : String(v.createdAt) };
}

/** Signature status of a stored row against the trusted keys. Pure apart from the key read. */
export function versionSignature(v: VersionRow, keys: RegistryKeys = registryKeys()): SignatureStatus {
  return verifySkillFields(signedFieldsOf(v), v.signature, v.keyId, keys.trusted);
}

/** What a version's state is for install / load: the signature first, then revocation, then the scan. Pure. */
export function versionState(v: VersionRow, keys: RegistryKeys = registryKeys()): VersionState {
  const sig = versionSignature(v, keys);
  if (sig !== 'verified') return sig;
  if (v.revokedAt) return 'revoked';
  if (v.scan && v.scan.verdict === 'block') return 'blocked';
  return 'ok';
}

/** The sentence for a state (UI and the agent's status lines). Pure. */
export function versionStateMessage(state: VersionState, keyId?: string): string {
  switch (state) {
    case 'tampered': return 'Its content no longer matches its signature — it was changed after it was signed, so Digby refuses to load it.';
    case 'untrusted_key': return `It is signed by a key this Digby does not trust${keyId ? ` (${keyId})` : ''}, so Digby refuses to load it.`;
    case 'malformed': return 'Its signature is unreadable, so Digby refuses to load it.';
    case 'revoked': return 'An admin revoked this version, so Digby no longer loads it.';
    case 'blocked': return 'Its scan found a blocking problem, so Digby refuses to load it.';
    default: return 'Signature verified.';
  }
}

// ── DTOs ────────────────────────────────────────────────────────────────────

export interface RegistryVersionDto {
  id: string;
  version: string;
  description: string;
  author: string;
  createdAt: string | null;
  keyId: string;
  source: string;
  importedFrom: string | null;
  signature: SignatureStatus;
  state: VersionState;
  revoked: { at: string | null; reason: string | null } | null;
  scan: ScanSummaryDto | null;
  installs?: number;
}

function versionDto(v: VersionRow, keys: RegistryKeys): RegistryVersionDto {
  return {
    id: v.id, version: v.version, description: v.description, author: v.author, createdAt: iso(v.createdAt),
    keyId: v.keyId, source: v.source, importedFrom: v.importedFrom,
    signature: versionSignature(v, keys), state: versionState(v, keys),
    revoked: v.revokedAt ? { at: iso(v.revokedAt), reason: v.revokedReason } : null,
    scan: scanRowDto(v.scan ?? null),
    ...(v._count ? { installs: v._count.installs } : {}),
  };
}

const byVersionDesc = (a: { version: string }, b: { version: string }) => compareSkillVersions(b.version, a.version);

/** The highest-versioned row in an `ok` state, or null. Pure. */
function latestInstallable(versions: VersionRow[], keys: RegistryKeys): VersionRow | null {
  for (const v of [...versions].sort(byVersionDesc)) if (versionState(v, keys) === 'ok') return v;
  return null;
}

/** MAJOR.MINOR.PATCH + 1 patch. Pure. */
export function nextPatchVersion(v: string | null | undefined): string {
  const m = v ? SKILL_VERSION_RE.exec(v) : null;
  return m ? `${m[1]}.${m[2]}.${Number(m[3]) + 1}` : '1.0.0';
}

// ── Admin ───────────────────────────────────────────────────────────────────

export interface RegistryAdminView {
  publishing: { enabled: boolean; reason: string | null };
  keys: { signingKeyId: string | null; trusted: TrustedKeyInfo[]; problems: string[]; importsEnabled: boolean };
  skills: Array<{ id: string; name: string; latestVersion: string | null; versions: RegistryVersionDto[] }>;
}

export async function getRegistryAdminView(): Promise<RegistryAdminView> {
  const keys = registryKeys();
  const rows = await prisma.registrySkill.findMany({
    orderBy: [{ name: 'asc' }],
    take: REGISTRY_LIMITS.maxSkills,
    select: {
      id: true, name: true,
      versions: { select: { ...VERSION_FIELDS, scan: { select: SCAN_SELECT }, _count: { select: { installs: true } } } },
    },
  });
  const reason = publishDisabledReason(keys);
  return {
    publishing: { enabled: !reason, reason },
    keys: { signingKeyId: keys.signingKeyId, trusted: keys.trustedInfo, problems: keys.problems, importsEnabled: keys.trusted.size > 0 },
    skills: rows.map((s) => {
      const versions = (s.versions as VersionRow[]).sort(byVersionDesc);
      return { id: s.id, name: s.name, latestVersion: versions[0]?.version ?? null, versions: versions.map((v) => versionDto(v, keys)) };
    }),
  };
}

/** One version with its body (admin review). 404 when missing. */
export async function getRegistryVersionForAdmin(versionId: string): Promise<RegistryVersionDto & { name: string; body: string }> {
  const keys = registryKeys();
  const v = await prisma.registrySkillVersion.findUnique({ where: { id: versionId }, select: { ...VERSION_FIELDS, scan: { select: SCAN_SELECT } } });
  if (!v) throw new AppError(404, 'Version not found');
  return { ...versionDto(v as VersionRow, keys), name: v.name, body: v.body };
}

export interface SkillTextInput { name: string; description: string; body: string }

/** Scan without saving (the admin's "Check" before publishing). */
export function previewScan(input: SkillTextInput): ScanSummaryDto {
  return scanResultDto(scanSkill(input));
}

type Override = { reason: string } | null | undefined;

/** Apply the scan outcome rules for an admin write: block refuses; warnings need an override reason. */
function enforceAdminScan(result: ScanResult, override: Override, what: string): { byId: null; reason: string } | null {
  if (result.verdict === 'block') throw new SkillScanError(scanResultDto(result), blockedMessage(result, what));
  if (result.verdict === 'warn') {
    const reason = foldLine(override?.reason ?? '').slice(0, REGISTRY_LIMITS.reasonMax);
    if (!reason) {
      throw new SkillScanError(scanResultDto(result), `The scan found ${result.counts.warn === 1 ? 'a warning' : `${result.counts.warn} warnings`}. Review ${result.counts.warn === 1 ? 'it' : 'them'}, then publish with an override reason — or edit the skill.`, true);
    }
    return { byId: null, reason };
  }
  return null;
}

export interface PublishInput extends SkillTextInput {
  /** MAJOR.MINOR.PATCH; omitted ⇒ 1.0.0 for a new skill, else the latest + 1 patch. */
  version?: string;
  override?: { reason: string } | null;
}

/**
 * Publish a new signed version (admin). 409 when publishing is disabled (no
 * signing key) or the version is not above the latest; 422 when the scan
 * blocks, or warns without an override reason.
 */
export async function publishRegistryVersion(admin: { id: string; name?: string | null; email?: string | null }, input: PublishInput): Promise<RegistryVersionDto & { name: string }> {
  const keys = registryKeys();
  const disabled = publishDisabledReason(keys);
  if (disabled || !keys.signingKey) throw new AppError(409, disabled ?? 'Publishing is disabled.');
  const result = scanSkill(input);
  const override = enforceAdminScan(result, input.override, 'This version');
  const existing = await prisma.registrySkill.findUnique({ where: { name: input.name }, select: { id: true, versions: { select: { version: true } } } });
  const latest = existing?.versions.map((v) => v.version).sort((a, b) => compareSkillVersions(b, a))[0] ?? null;
  const version = input.version ?? nextPatchVersion(latest);
  if (!SKILL_VERSION_RE.test(version)) throw new AppError(400, 'Version must be MAJOR.MINOR.PATCH, e.g. 1.2.0');
  if (latest && compareSkillVersions(version, latest) <= 0) {
    throw new AppError(409, `Version ${version} must be higher than the latest version of ${input.name} (${latest}). Published versions never change.`);
  }
  const author = foldLine(admin.name || admin.email || 'Admin').slice(0, REGISTRY_LIMITS.authorMax) || 'Admin';
  const fields: SignedSkillFields = { name: input.name, version, description: input.description, body: input.body, author, createdAt: new Date().toISOString() };
  const { signature, keyId } = signSkillFields(fields, keys.signingKey);
  try {
    const created = await prisma.$transaction(async (tx) => {
      const skill = await tx.registrySkill.upsert({
        where: { name: input.name },
        create: { name: input.name, createdById: admin.id },
        update: {},
        select: { id: true },
      });
      const v = await tx.registrySkillVersion.create({
        data: {
          registrySkillId: skill.id, ...fields, createdAt: new Date(fields.createdAt), signature, keyId,
          source: 'published', publishedById: admin.id,
        },
        select: VERSION_FIELDS,
      });
      const scan = await tx.skillScan.create({
        data: { subjectType: 'registry_version', registryVersionId: v.id, ...scanRowData(result, override ? { byId: admin.id, reason: override.reason } : null) },
        select: SCAN_SELECT,
      });
      return { ...v, scan } as VersionRow;
    });
    return { ...versionDto(created, keys), name: created.name };
  } catch (err: any) {
    if (err?.code === 'P2002') throw new AppError(409, `${input.name} ${version} already exists. Published versions never change — publish a higher version.`);
    throw err;
  }
}

/** Revoke one version (admin): it can no longer be installed, and installs pinned to it stop loading. */
export async function revokeRegistryVersion(adminId: string, versionId: string, reason: string): Promise<RegistryVersionDto> {
  const keys = registryKeys();
  const text = foldLine(reason).slice(0, REGISTRY_LIMITS.reasonMax) || 'Revoked by an admin';
  const { count } = await prisma.registrySkillVersion.updateMany({
    where: { id: versionId, revokedAt: null },
    data: { revokedAt: new Date(), revokedReason: text, revokedById: adminId },
  });
  const v = await prisma.registrySkillVersion.findUnique({ where: { id: versionId }, select: { ...VERSION_FIELDS, scan: { select: SCAN_SELECT } } });
  if (!v) throw new AppError(404, 'Version not found');
  if (count === 0 && !v.revokedAt) throw new AppError(409, 'That version could not be revoked. Reload and try again.');
  return versionDto(v as VersionRow, keys);
}

// ── Bundles (air-gapped exchange) ───────────────────────────────────────────

const ISO_MS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

const bundleEntrySchema = z.object({
  name: z.string().regex(SKILL_NAME_RE, 'name must be 1–64 lowercase letters, digits and hyphens'),
  version: z.string().regex(SKILL_VERSION_RE, 'version must be MAJOR.MINOR.PATCH'),
  description: z.string().min(1).max(SKILL_LIMITS.descriptionMax).refine((s) => !/[\r\n]/.test(s) && s.trim() === s, 'description must be one trimmed line'),
  body: z.string().refine((s) => s.trim().length > 0, 'body is empty')
    .refine((s) => Buffer.byteLength(s, 'utf8') <= SKILL_LIMITS.fileMaxBytes, 'body is larger than 64 KB')
    .refine((s) => !s.includes('\u0000'), 'body contains a NUL character'),
  author: z.string().min(1).max(REGISTRY_LIMITS.authorMax),
  createdAt: z.string().regex(ISO_MS_RE, 'createdAt must be an ISO-8601 UTC timestamp with milliseconds')
    .refine((s) => !Number.isNaN(Date.parse(s)) && new Date(s).toISOString() === s, 'createdAt is not a valid timestamp'),
  keyId: z.string().regex(/^ed25519:[0-9a-f]{16}$/, 'keyId must be ed25519:<16 hex>'),
  signature: z.string().max(200),
}).passthrough();

export const bundleSchema = z.object({
  format: z.literal(BUNDLE_FORMAT),
  formatVersion: z.literal(BUNDLE_FORMAT_VERSION),
  issuer: z.string().max(REGISTRY_LIMITS.issuerMax).optional(),
  exportedAt: z.string().max(40).optional(),
  /** Informational only — a bundle's own keys are NEVER trusted automatically. */
  keys: z.array(z.object({ keyId: z.string().max(40), publicKey: z.string().max(200) }).passthrough()).max(16).optional(),
  skills: z.array(z.unknown()).min(1, 'the bundle has no skills').max(REGISTRY_LIMITS.bundleMaxSkills, `a bundle can hold at most ${REGISTRY_LIMITS.bundleMaxSkills} skills`),
}).passthrough();

export type SkillBundle = z.infer<typeof bundleSchema>;

export interface ImportEntryResult {
  index: number;
  name: string | null;
  version: string | null;
  keyId: string | null;
  /** imported (written) | ready (a dry run would write it) | present (already here, identical) | refused */
  status: 'imported' | 'ready' | 'present' | 'refused';
  reason: string | null;
  signature: SignatureStatus | null;
  scan: ScanSummaryDto | null;
  /** The scan only warned: an override reason would let it in. */
  needsOverride: boolean;
}

export interface ImportResult {
  dryRun: boolean;
  issuer: string | null;
  results: ImportEntryResult[];
  counts: { imported: number; ready: number; present: number; refused: number };
}

/** Parse the uploaded bundle (an object or JSON text). 400 with the reason when it is not a bundle. Pure. */
export function parseBundle(raw: unknown): SkillBundle {
  let value = raw;
  if (typeof raw === 'string') {
    try { value = JSON.parse(raw); } catch { throw new AppError(400, 'That file is not JSON. A skill bundle is the JSON file another Digby exports from its skill registry.'); }
  }
  const parsed = bundleSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new AppError(400, `That is not a Digby skill bundle: ${issue ? `${issue.path.join('.') || 'bundle'} — ${issue.message}` : 'unrecognised format'}.`);
  }
  return parsed.data;
}

/**
 * Import a signed bundle (admin). Every entry is checked on its own: shape,
 * signature against the TRUSTED keys, the scan (block refuses; warnings need
 * `override.reason`), and the name+version (identical ⇒ present; different ⇒
 * refused — a published version never changes). `dryRun` reports without
 * writing. 409 when no key is trusted at all. Never fetches anything.
 */
export async function importRegistryBundle(adminId: string, raw: unknown, opts: { override?: Override; dryRun?: boolean } = {}): Promise<ImportResult> {
  const keys = registryKeys();
  if (keys.trusted.size === 0) {
    throw new AppError(409, 'Imports are refused: no trusted keys are configured, so no signature can be verified. Set DIGBY_SKILL_REGISTRY_TRUSTED_KEYS (or _FILE) to the publisher\'s public key — see the Skill registry section of docs/SELF_HOST.md.');
  }
  const bundle = parseBundle(raw);
  const issuer = bundle.issuer ? foldLine(bundle.issuer).slice(0, REGISTRY_LIMITS.issuerMax) : null;
  const dryRun = opts.dryRun === true;
  const overrideReason = foldLine(opts.override?.reason ?? '').slice(0, REGISTRY_LIMITS.reasonMax);
  const results: ImportEntryResult[] = [];
  const seen = new Set<string>();

  for (let index = 0; index < bundle.skills.length; index++) {
    const rawEntry = bundle.skills[index] as Record<string, unknown>;
    const base: ImportEntryResult = {
      index,
      name: typeof rawEntry?.name === 'string' ? rawEntry.name.slice(0, 64) : null,
      version: typeof rawEntry?.version === 'string' ? rawEntry.version.slice(0, 24) : null,
      keyId: typeof rawEntry?.keyId === 'string' ? rawEntry.keyId.slice(0, 40) : null,
      status: 'refused', reason: null, signature: null, scan: null, needsOverride: false,
    };
    const parsed = bundleEntrySchema.safeParse(rawEntry);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      results.push({ ...base, reason: `Not a valid entry: ${issue ? `${issue.path.join('.')} — ${issue.message}` : 'unrecognised'}` });
      continue;
    }
    const e = parsed.data;
    const key = `${e.name}@${e.version}`;
    if (seen.has(key)) { results.push({ ...base, reason: 'The bundle lists this name and version twice.' }); continue; }
    seen.add(key);
    const fields: SignedSkillFields = { name: e.name, version: e.version, description: e.description, body: e.body, author: e.author, createdAt: e.createdAt };
    const signature = verifySkillFields(fields, e.signature, e.keyId, keys.trusted);
    if (signature !== 'verified') {
      results.push({ ...base, signature, reason: versionStateMessage(signature, e.keyId) });
      continue;
    }
    const result = scanSkill(fields);
    const scan = scanResultDto(result);
    if (result.verdict === 'block') { results.push({ ...base, signature, scan, reason: blockedMessage(result, 'This skill') }); continue; }
    if (result.verdict === 'warn' && !overrideReason) {
      results.push({ ...base, signature, scan, needsOverride: true, reason: `The scan found ${result.counts.warn === 1 ? 'a warning' : `${result.counts.warn} warnings`} — import with an override reason to accept ${result.counts.warn === 1 ? 'it' : 'them'}.` });
      continue;
    }
    const existing = await prisma.registrySkillVersion.findFirst({ where: { name: e.name, version: e.version }, select: { signature: true } });
    if (existing) {
      results.push(existing.signature === e.signature
        ? { ...base, signature, scan, status: 'present', reason: 'Already in this registry.' }
        : { ...base, signature, scan, reason: `${e.name} ${e.version} already exists here with different content. Published versions never change — the publisher must release a new version.` });
      continue;
    }
    if (dryRun) { results.push({ ...base, signature, scan, status: 'ready' }); continue; }
    const override = result.verdict === 'warn' ? { byId: adminId, reason: overrideReason } : null;
    try {
      await prisma.$transaction(async (tx) => {
        const skill = await tx.registrySkill.upsert({ where: { name: e.name }, create: { name: e.name, createdById: adminId }, update: {}, select: { id: true } });
        const v = await tx.registrySkillVersion.create({
          data: {
            registrySkillId: skill.id, ...fields, createdAt: new Date(fields.createdAt), signature: e.signature, keyId: e.keyId,
            source: 'imported', importedFrom: issuer, publishedById: adminId,
          },
          select: { id: true },
        });
        await tx.skillScan.create({ data: { subjectType: 'registry_version', registryVersionId: v.id, ...scanRowData(result, override) } });
      });
      results.push({ ...base, signature, scan: override ? scanResultDto(result, override) : scan, status: 'imported' });
    } catch (err: any) {
      if (err?.code === 'P2002') { results.push({ ...base, signature, scan, reason: `${e.name} ${e.version} was added by someone else while importing.` }); continue; }
      throw err;
    }
  }
  const count = (s: ImportEntryResult['status']) => results.filter((r) => r.status === s).length;
  return { dryRun, issuer, results, counts: { imported: count('imported'), ready: count('ready'), present: count('present'), refused: count('refused') } };
}

/**
 * Export a bundle: every unrevoked version whose signature verifies. Its
 * `keys` list names the signing keys so the receiving admin can compare them
 * with the publisher out of band — the receiver trusts only keys it configured.
 */
export async function exportRegistryBundle(): Promise<SkillBundle & { skills: Array<SignedSkillFields & { keyId: string; signature: string }> }> {
  const keys = registryKeys();
  const rows = await prisma.registrySkillVersion.findMany({
    where: { revokedAt: null },
    orderBy: [{ name: 'asc' }, { insertedAt: 'asc' }],
    take: REGISTRY_LIMITS.maxSkills,
    select: VERSION_FIELDS,
  });
  const skills = (rows as VersionRow[])
    .filter((v) => versionSignature(v, keys) === 'verified')
    .slice(0, REGISTRY_LIMITS.bundleMaxSkills)
    .map((v) => ({ ...signedFieldsOf(v), keyId: v.keyId, signature: v.signature }));
  const used = new Set(skills.map((s) => s.keyId));
  const keyList = [...keys.trusted.entries()].filter(([id]) => used.has(id)).map(([keyId, k]) => ({ keyId, publicKey: publicKeyBase64(k) }));
  return {
    format: BUNDLE_FORMAT,
    formatVersion: BUNDLE_FORMAT_VERSION,
    issuer: keys.signingKeyId ? `Digby (${keys.signingKeyId})` : 'Digby',
    exportedAt: new Date().toISOString(),
    keys: keyList,
    skills,
  };
}

// ── Users: browse, install, update ──────────────────────────────────────────

export interface RegistryInstallDto {
  versionId: string;
  version: string;
  state: VersionState;
  stateMessage: string;
  installedAt: string | null;
  updateAvailable: { versionId: string; version: string } | null;
}

export interface RegistryListItemDto {
  id: string;
  name: string;
  description: string;
  latest: (Pick<RegistryVersionDto, 'id' | 'version' | 'author' | 'createdAt' | 'source' | 'importedFrom' | 'signature' | 'state' | 'keyId'> & { scan: Pick<ScanSummaryDto, 'verdict' | 'counts'> | null }) | null;
  installed: RegistryInstallDto | null;
}

function installDto(install: { versionId: string; installedAt: Date }, versions: VersionRow[], keys: RegistryKeys): RegistryInstallDto | null {
  const pinned = versions.find((v) => v.id === install.versionId);
  if (!pinned) return null;
  const state = versionState(pinned, keys);
  const latest = latestInstallable(versions, keys);
  return {
    versionId: pinned.id, version: pinned.version, state, stateMessage: versionStateMessage(state, pinned.keyId),
    installedAt: iso(install.installedAt),
    updateAvailable: latest && compareSkillVersions(latest.version, pinned.version) > 0 ? { versionId: latest.id, version: latest.version } : null,
  };
}

async function registryRowsForUser(userId: string, where: Record<string, unknown> = {}) {
  return prisma.registrySkill.findMany({
    where,
    orderBy: [{ name: 'asc' }],
    take: REGISTRY_LIMITS.maxSkills,
    select: {
      id: true, name: true,
      versions: { select: { ...VERSION_FIELDS, scan: { select: SCAN_SELECT } } },
      installs: { where: { userId }, select: { versionId: true, installedAt: true }, take: 1 },
    },
  });
}

function listItem(s: { id: string; name: string; versions: unknown; installs: Array<{ versionId: string; installedAt: Date }> }, keys: RegistryKeys): RegistryListItemDto | null {
  const versions = s.versions as VersionRow[];
  const latest = latestInstallable(versions, keys);
  const installed = s.installs[0] ? installDto(s.installs[0], versions, keys) : null;
  if (!latest && !installed) return null; // nothing a user could install or has installed
  const shown = latest ?? versions.find((v) => v.id === installed?.versionId) ?? null;
  const shownScan = shown ? scanRowDto(shown.scan ?? null) : null;
  return {
    id: s.id,
    name: s.name,
    description: shown?.description ?? '',
    latest: latest ? {
      id: latest.id, version: latest.version, author: latest.author, createdAt: iso(latest.createdAt), source: latest.source,
      importedFrom: latest.importedFrom, signature: 'verified', state: 'ok', keyId: latest.keyId,
      scan: shownScan ? { verdict: shownScan.verdict, counts: shownScan.counts } : null,
    } : null,
    installed,
  };
}

/** The registry as one user sees it: installable skills and their own installs (with state and update notices). */
export async function listRegistryForUser(userId: string): Promise<{ skills: RegistryListItemDto[]; installed: number; limit: number }> {
  const keys = registryKeys();
  const rows = await registryRowsForUser(userId);
  const skills = rows.map((s) => listItem(s as any, keys)).filter((x): x is RegistryListItemDto => !!x);
  return { skills, installed: skills.filter((s) => s.installed).length, limit: REGISTRY_LIMITS.installsPerUser };
}

/** One registry skill for a user: the list item, every version's state, and the body of the version shown (latest installable, else the pinned one). */
export async function getRegistrySkillForUser(userId: string, registrySkillId: string): Promise<RegistryListItemDto & { body: string; versions: RegistryVersionDto[]; scan: ScanSummaryDto | null }> {
  const keys = registryKeys();
  const rows = await registryRowsForUser(userId, { id: registrySkillId });
  const s = rows[0];
  const item = s ? listItem(s as any, keys) : null;
  if (!s || !item) throw new AppError(404, 'Registry skill not found');
  const versions = (s.versions as VersionRow[]).sort(byVersionDesc);
  const shown = versions.find((v) => v.id === (item.latest?.id ?? item.installed?.versionId));
  return {
    ...item,
    body: shown && versionSignature(shown, keys) === 'verified' ? shown.body : '',
    scan: shown ? scanRowDto(shown.scan ?? null) : null,
    versions: versions.filter((v) => !v.revokedAt || v.id === item.installed?.versionId).map((v) => versionDto(v, keys)),
  };
}

async function loadSkillForInstall(registrySkillId: string) {
  const s = await prisma.registrySkill.findUnique({
    where: { id: registrySkillId },
    select: { id: true, name: true, versions: { select: { ...VERSION_FIELDS, scan: { select: SCAN_SELECT } } } },
  });
  if (!s) throw new AppError(404, 'Registry skill not found');
  return s as { id: string; name: string; versions: VersionRow[] };
}

function pickTarget(s: { name: string; versions: VersionRow[] }, versionId: string | undefined, keys: RegistryKeys): VersionRow {
  const target = versionId ? s.versions.find((v) => v.id === versionId) : latestInstallable(s.versions, keys);
  if (!target) throw new AppError(versionId ? 404 : 409, versionId ? 'Version not found' : `${s.name} has no version that can be installed right now.`);
  // Verify on install: the signature, revocation and scan, from the row as stored now.
  const state = versionState(target, keys);
  if (state !== 'ok') throw new AppError(409, `${s.name} ${target.version} cannot be installed. ${versionStateMessage(state, target.keyId)}`);
  return target;
}

/**
 * Install a registry skill (the latest verified version, or `versionId`).
 * 409 when the version does not verify / is revoked, or the user has a
 * personal skill with that name; 400 at the install cap. Re-installing moves
 * the pin.
 */
export async function installRegistrySkill(userId: string, registrySkillId: string, versionId?: string): Promise<RegistryListItemDto> {
  const keys = registryKeys();
  const s = await loadSkillForInstall(registrySkillId);
  const target = pickTarget(s, versionId, keys);
  const clash = await prisma.userSkill.findFirst({ where: { userId, name: s.name }, select: { id: true } });
  if (clash) throw new AppError(409, `You already have a skill named ${s.name}. Rename or delete yours to install this one.`);
  await prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe('SELECT pg_advisory_xact_lock(hashtext($1))', `user_skills:${userId}`);
    const existing = await tx.registrySkillInstall.findFirst({ where: { userId, registrySkillId: s.id }, select: { id: true } });
    if (!existing) {
      const count = await tx.registrySkillInstall.count({ where: { userId } });
      if (count >= REGISTRY_LIMITS.installsPerUser) throw new AppError(400, `You can install up to ${REGISTRY_LIMITS.installsPerUser} registry skills. Uninstall one to add another.`);
      await tx.registrySkillInstall.create({ data: { userId, registrySkillId: s.id, versionId: target.id } });
    } else {
      await tx.registrySkillInstall.updateMany({ where: { id: existing.id, userId }, data: { versionId: target.id } });
    }
  });
  const rows = await registryRowsForUser(userId, { id: s.id });
  const item = rows[0] ? listItem(rows[0] as any, keys) : null;
  if (!item) throw new AppError(404, 'Registry skill not found');
  return item;
}

/** Move an existing install's pin (default: the latest verified version). 404 when not installed. */
export async function updateRegistryInstall(userId: string, registrySkillId: string, versionId?: string): Promise<RegistryListItemDto> {
  const install = await prisma.registrySkillInstall.findFirst({ where: { userId, registrySkillId }, select: { id: true } });
  if (!install) throw new AppError(404, 'You have not installed that skill');
  return installRegistrySkill(userId, registrySkillId, versionId);
}

/** Uninstall; 404 when not installed. */
export async function uninstallRegistrySkill(userId: string, registrySkillId: string): Promise<void> {
  const { count } = await prisma.registrySkillInstall.deleteMany({ where: { userId, registrySkillId } });
  if (count === 0) throw new AppError(404, 'You have not installed that skill');
}

/** Does this user have an install whose skill is named `name`? (the personal-skill name clash, the other way). */
export async function hasInstalledRegistrySkillNamed(userId: string, name: string): Promise<boolean> {
  const row = await prisma.registrySkillInstall.findFirst({ where: { userId, skill: { name } }, select: { id: true } });
  return !!row;
}

// ── Run time (verify on load) ───────────────────────────────────────────────

export interface RegistryRunIndex {
  entries: Array<{ name: string; description: string; version: string }>;
  /** Installs refused at load (tampered / untrusted / revoked / blocked) — one status line each. */
  refused: Array<{ name: string; version: string; state: VersionState; message: string }>;
}

/** The caller's installed registry skills for one run, each re-verified. Child accounts get none. */
export async function registrySkillIndexForRun(userId: string): Promise<RegistryRunIndex> {
  const keys = registryKeys();
  const rows = await prisma.registrySkillInstall.findMany({
    where: { userId, user: { isChild: false } },
    take: REGISTRY_LIMITS.installsPerUser,
    select: { version: { select: { ...VERSION_FIELDS, scan: { select: { verdict: true, findings: true, scannerVersion: true, createdAt: true } } } } },
  });
  const out: RegistryRunIndex = { entries: [], refused: [] };
  for (const r of rows) {
    const v = r.version as VersionRow;
    const state = versionState(v, keys);
    if (state === 'ok') out.entries.push({ name: v.name, description: v.description, version: v.version });
    else out.refused.push({ name: v.name, version: v.version, state, message: versionStateMessage(state, v.keyId) });
  }
  return out;
}

/** The pinned version's body for load_skill, verified NOW; a refusal names the state. */
export async function registrySkillBodyForRun(userId: string, name: string): Promise<
  | { ok: true; name: string; description: string; version: string; author: string; body: string }
  | { ok: false; name: string; version: string | null; state: VersionState | 'missing'; message: string }
> {
  const keys = registryKeys();
  const row = await prisma.registrySkillInstall.findFirst({
    where: { userId, user: { isChild: false }, skill: { name } },
    select: { version: { select: { ...VERSION_FIELDS, scan: { select: { verdict: true, findings: true, scannerVersion: true, createdAt: true } } } } },
  });
  if (!row) return { ok: false, name, version: null, state: 'missing', message: 'It is no longer installed.' };
  const v = row.version as VersionRow;
  const state = versionState(v, keys);
  if (state !== 'ok') return { ok: false, name: v.name, version: v.version, state, message: versionStateMessage(state, v.keyId) };
  return { ok: true, name: v.name, description: v.description, version: v.version, author: v.author, body: v.body };
}

/**
 * Opt-in Bidirectional Obsidian Vault Sync Service.
 *
 * Bridges Digby Notes + Memory Studio with a local or Docker-mounted Obsidian
 * Markdown vault without replacing Digby's Postgres bi-temporal Knowledge Graph
 * + PageIndex + halfvec runtime engine:
 *
 *   - Export (Digby → Obsidian): writes Digby Notes to `<vault>/Digby/Notes/...`
 *     and Memory Facts to `<vault>/Digby/Memory/Digby Memory.md` using clean
 *     YAML frontmatter (`digby_id`, `digby_hash`, `tags`, `folder`, `pinned`)
 *     while preserving user-authored custom YAML properties.
 *   - Import (Obsidian → Digby): imports `.md` files (with YAML frontmatter,
 *     `#tags`, and counted `[[wikilinks]]`) into Digby Notes with 3-way hash
 *     conflict detection, `relPath`-based idempotency for `import_only` mode,
 *     and deletion tombstones (forgotten/archived notes never silently
 *     resurrect from an older vault file).
 *   - Security: admin-only HTTP surface + owner-scoped (`userId`), disabled by
 *     default, fail-closed path validation (`fs.realpathSync` symlink
 *     containment, blocks roots/system dirs/`.obsidian`/`.git`/`.ssh`/`.env*`/
 *     private keys), per-user sync lock, 256 KB/file and 500-file sync caps.
 *     Zero Prisma schema changes (config & 3-way sync state live in
 *     `context-store.ts`).
 */

import * as fs from 'fs';
import * as path from 'path';
import prisma from '../../../config/database';
import { AppError } from '../../../middleware/app-error';
import logger from '../../../utils/logger';
import { storeGet, storePut } from '../memory/context-store';
import { NOTE_LIMITS } from '../notes/note-limits';
import { normalizeFolder, normalizeTags } from '../notes/notes.service';
import { scanTextForSecrets } from '../platform/secret-scan';
import {
  computeObsidianContentHash,
  parseObsidianMarkdown,
  renderObsidianNote,
  slugifyObsidianFilename,
  stampDigbyFrontmatter,
  stripNul,
  updateObsidianNotePreservingFrontmatter,
} from './obsidian-markdown';

export type ObsidianSyncDirection = 'bidirectional' | 'export_only' | 'import_only';

export interface ObsidianVaultConfig {
  enabled: boolean;
  vaultPath: string;
  direction: ObsidianSyncDirection;
  includeMemory: boolean;
  /** Subfolder inside the vault where Digby exports its managed files (default 'Digby'). */
  exportSubdir: string;
  updatedAt: string;
}

export interface ObsidianSyncEntryState {
  noteId: string;
  relPath: string;
  baseHash: string;
  /** True once a note was deleted/archived in Digby so stale vault files never silently resurrect it. */
  tombstoned?: boolean;
  syncedAt: string;
}

export interface ObsidianSyncState {
  entries: Record<string, ObsidianSyncEntryState>;
  lastSyncAt: string | null;
  lastSummary: ObsidianSyncSummary | null;
}

export interface ObsidianConflictRecord {
  noteId: string;
  relPath: string;
  title: string;
  reason: 'both_modified';
  conflictFilePath?: string;
}

export interface ObsidianSyncSummary {
  dryRun: boolean;
  direction: ObsidianSyncDirection;
  exportedNotes: number;
  exportedMemoryFacts: number;
  importedNotes: number;
  updatedNotes: number;
  skippedUnchanged: number;
  skippedTombstoned: number;
  /** Files skipped to prevent silent data loss/clobbering (walk/size caps, oversize body, duplicate digby_id, unowned existing target, or note cap). */
  skippedFiles: number;
  /** True when the vault walk hit file/depth/size bounds or Digby live notes exceeded the per-sync export window. */
  truncated: boolean;
  conflicts: ObsidianConflictRecord[];
  wikilinksIndexed: number;
  syncedAt: string;
}

export const OBSIDIAN_LIMITS = Object.freeze({
  maxFilesPerSync: 500,
  maxFileBytes: 256 * 1024,
  maxSubdirDepth: 8,
  maxVaultPathChars: 512,
});

const FORBIDDEN_TOP_DIRS = new Set([
  'etc', 'system', 'usr', 'var', 'private', 'bin', 'sbin', 'lib', 'lib64',
  'boot', 'dev', 'proc', 'sys', 'root', 'windows', 'program files', 'program files (x86)',
]);

const IGNORED_VAULT_DIRS = new Set([
  '.obsidian', '.git', '.trash', '.smart-env', '.stfolder', 'node_modules',
  '.ssh', '.aws', '.gnupg', '.kube', '.docker',
]);

const SENSITIVE_FILE_RE = /^(?:\.env(?:\..+)?|id_rsa|id_ed25519|authorized_keys|known_hosts)$|\.(?:pem|key|p12|pfx|kdbx)$/i;

const SECRET_KEY_RE =
  /(?:password|passwd|pwd|secret|token|(?:^|[_-])key$|(?:^|[_-])key[_-]|[_-]key(?:$|[_-])|github[_-]?pat|\bpat\b|credential|oauth|bearer|session[_-]?id|cookie)/i;

const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/,
  /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{12,}\b/,
  /\bgh[pous]_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{20,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9._\-]{16,}\b/i,
];

/** Filter out secret memory keys and credential-shaped values before exporting to Markdown. Pure. */
export function isSensitiveMemoryFact(key: string, value: unknown): boolean {
  if (SECRET_KEY_RE.test(String(key ?? ''))) return true;
  const serialized = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  if (SECRET_VALUE_PATTERNS.some((re) => re.test(serialized))) return true;
  return scanTextForSecrets(serialized).length > 0;
}

const activeSyncs = new Set<string>();

export function obsidianConfigNamespace(userId: string): string[] {
  return ['obsidian-vault-plugin', 'user', userId];
}

/** Fail-closed vault directory validator (lexical). Pure. */
export function validateVaultPathLexical(rawPath: unknown): { ok: true; normalizedPath: string } | { ok: false; error: string } {
  if (typeof rawPath !== 'string') return { ok: false, error: 'vaultPath must be a string.' };
  const trimmed = rawPath.trim();
  if (!trimmed) return { ok: false, error: 'vaultPath cannot be empty.' };
  if (trimmed.length > OBSIDIAN_LIMITS.maxVaultPathChars) {
    return { ok: false, error: 'vaultPath is too long.' };
  }
  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    return { ok: false, error: 'vaultPath contains invalid control characters.' };
  }
  if (!path.isAbsolute(trimmed)) {
    return { ok: false, error: 'vaultPath must be an absolute directory path.' };
  }
  const normalized = path.resolve(trimmed);
  const parts = normalized.split(path.sep).filter(Boolean);
  if (parts.length === 0) {
    return { ok: false, error: 'Filesystem root cannot be used as an Obsidian vault.' };
  }
  const first = parts[0].toLowerCase();
  if (FORBIDDEN_TOP_DIRS.has(first)) {
    return { ok: false, error: `System directory "${normalized}" cannot be used as an Obsidian vault.` };
  }
  if ((first === 'users' || first === 'home') && parts.length <= 2) {
    return { ok: false, error: 'Bare home directory cannot be used as an Obsidian vault — choose a dedicated vault folder.' };
  }
  for (const seg of parts) {
    if (IGNORED_VAULT_DIRS.has(seg.toLowerCase())) {
      return { ok: false, error: `Sensitive or internal directory "${seg}" cannot be used as a vault path.` };
    }
  }
  return { ok: true, normalizedPath: normalized };
}

function sanitizeExportSubdir(raw: unknown): string {
  const s = stripNul(raw ?? 'Digby').trim().replace(/[<>:"\\|?*\x00-\x1f]/g, '').replace(/^\/+|\/+$/g, '');
  if (!s || s === '.' || s === '..' || s.includes('..')) return 'Digby';
  return s.slice(0, 64);
}

/** Verify a path resolves strictly inside `vaultRealRoot` (blocks symlink escapes). */
function resolveContainedPath(vaultRealRoot: string, targetPath: string): string | null {
  const abs = path.resolve(targetPath);
  const rootPrefix = vaultRealRoot.endsWith(path.sep) ? vaultRealRoot : `${vaultRealRoot}${path.sep}`;
  if (abs !== vaultRealRoot && !abs.startsWith(rootPrefix)) return null;

  // Walk up to the nearest existing ancestor and realpath-check it
  let probe = abs;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) return null;
    probe = parent;
  }
  try {
    const realProbe = fs.realpathSync(probe);
    if (realProbe !== vaultRealRoot && !realProbe.startsWith(rootPrefix)) return null;
    if (fs.existsSync(abs)) {
      const stat = fs.lstatSync(abs);
      if (stat.isSymbolicLink()) {
        const realAbs = fs.realpathSync(abs);
        if (realAbs !== vaultRealRoot && !realAbs.startsWith(rootPrefix)) return null;
      }
    }
    return abs;
  } catch {
    return null;
  }
}

/** True if any filesystem entry (including a dangling symlink) exists at `absPath`. */
function pathExistsSync(absPath: string): boolean {
  try {
    fs.lstatSync(absPath);
    return true;
  } catch {
    return false;
  }
}

/** Recursively enumerate bounded `.md` files strictly inside `vaultRealRoot`. */
function walkVaultMarkdownFiles(vaultRealRoot: string): {
  files: string[];
  truncated: boolean;
  skippedWalkFiles: number;
} {
  const files: string[] = [];
  let truncated = false;
  let skippedWalkFiles = 0;
  const visit = (dir: string, depth: number) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      const lower = ent.name.toLowerCase();
      if (IGNORED_VAULT_DIRS.has(lower) || lower.startsWith('.')) continue;
      if (SENSITIVE_FILE_RE.test(ent.name)) continue;
      if (ent.name.endsWith('.digby-conflict.md')) continue;
      const full = path.join(dir, ent.name);
      const contained = resolveContainedPath(vaultRealRoot, full);
      if (!contained) continue;
      let realStat: fs.Stats;
      try {
        realStat = fs.statSync(contained);
      } catch {
        continue;
      }
      if (realStat.isDirectory()) {
        if (files.length >= OBSIDIAN_LIMITS.maxFilesPerSync) {
          truncated = true;
          return;
        }
        if (depth >= OBSIDIAN_LIMITS.maxSubdirDepth) {
          truncated = true;
          continue;
        }
        visit(contained, depth + 1);
      } else if (realStat.isFile() && lower.endsWith('.md')) {
        if (files.length >= OBSIDIAN_LIMITS.maxFilesPerSync) {
          truncated = true;
          return;
        }
        if (realStat.size > OBSIDIAN_LIMITS.maxFileBytes) {
          truncated = true;
          skippedWalkFiles += 1;
          continue;
        }
        files.push(contained);
      }
    }
  };
  visit(vaultRealRoot, 0);
  return { files, truncated, skippedWalkFiles };
}

export async function getObsidianVaultConfig(userId: string): Promise<ObsidianVaultConfig | null> {
  const raw = await storeGet<ObsidianVaultConfig>(obsidianConfigNamespace(userId), 'config');
  if (!raw || typeof raw !== 'object' || typeof raw.vaultPath !== 'string') return null;
  return {
    enabled: raw.enabled === true,
    vaultPath: raw.vaultPath,
    direction:
      raw.direction === 'export_only' || raw.direction === 'import_only' ? raw.direction : 'bidirectional',
    includeMemory: raw.includeMemory !== false,
    exportSubdir: sanitizeExportSubdir(raw.exportSubdir),
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
  };
}

export async function getObsidianSyncState(userId: string): Promise<ObsidianSyncState> {
  const raw = await storeGet<ObsidianSyncState>(obsidianConfigNamespace(userId), 'sync-state');
  if (!raw || typeof raw !== 'object') {
    return { entries: {}, lastSyncAt: null, lastSummary: null };
  }
  return {
    entries: raw.entries && typeof raw.entries === 'object' ? raw.entries : {},
    lastSyncAt: typeof raw.lastSyncAt === 'string' ? raw.lastSyncAt : null,
    lastSummary: raw.lastSummary ?? null,
  };
}

export async function getObsidianVaultStatus(userId: string): Promise<{
  config: ObsidianVaultConfig | null;
  vaultAccessible: boolean;
  lastSyncAt: string | null;
  lastSummary: ObsidianSyncSummary | null;
}> {
  const [config, state] = await Promise.all([
    getObsidianVaultConfig(userId),
    getObsidianSyncState(userId),
  ]);
  let vaultAccessible = false;
  if (config?.vaultPath) {
    try {
      vaultAccessible = fs.existsSync(config.vaultPath) && fs.statSync(config.vaultPath).isDirectory();
    } catch {
      vaultAccessible = false;
    }
  }
  return {
    config,
    vaultAccessible,
    lastSyncAt: state.lastSyncAt,
    lastSummary: state.lastSummary,
  };
}

export async function saveObsidianVaultConfig(
  userId: string,
  input: {
    enabled: boolean;
    vaultPath: string;
    direction?: ObsidianSyncDirection;
    includeMemory?: boolean;
    exportSubdir?: string;
  },
): Promise<ObsidianVaultConfig> {
  const checked = validateVaultPathLexical(input.vaultPath);
  if (!checked.ok) throw new AppError(400, checked.error);

  const cfg: ObsidianVaultConfig = {
    enabled: input.enabled === true,
    vaultPath: checked.normalizedPath,
    direction:
      input.direction === 'export_only' || input.direction === 'import_only' ? input.direction : 'bidirectional',
    includeMemory: input.includeMemory !== false,
    exportSubdir: sanitizeExportSubdir(input.exportSubdir),
    updatedAt: new Date().toISOString(),
  };
  await storePut(obsidianConfigNamespace(userId), 'config', cfg as unknown as Record<string, unknown>);
  return cfg;
}

/** Run one bounded, 3-way hash-verified sync between Digby and the configured Obsidian vault. */
export async function syncObsidianVault(
  userId: string,
  opts: { dryRun?: boolean } = {},
): Promise<ObsidianSyncSummary> {
  if (activeSyncs.has(userId)) {
    throw new AppError(409, 'An Obsidian vault sync is already running for this account.');
  }
  activeSyncs.add(userId);
  const dryRun = opts.dryRun === true;
  const nowIso = new Date().toISOString();
  let syncState: ObsidianSyncState | null = null;
  let nextEntries: Record<string, ObsidianSyncEntryState> = {};
  let stateDirty = false;
  let completedSummary: ObsidianSyncSummary | null = null;

  try {
    const cfg = await getObsidianVaultConfig(userId);
    if (!cfg || !cfg.enabled) {
      throw new AppError(400, 'Obsidian vault sync is not enabled. Configure a vault directory first.');
    }
    const checked = validateVaultPathLexical(cfg.vaultPath);
    if (!checked.ok) throw new AppError(400, checked.error);

    if (!fs.existsSync(checked.normalizedPath) || !fs.statSync(checked.normalizedPath).isDirectory()) {
      throw new AppError(400, `Obsidian vault directory does not exist or is not accessible: "${checked.normalizedPath}".`);
    }
    const vaultRealRoot = fs.realpathSync(checked.normalizedPath);

    syncState = await getObsidianSyncState(userId);
    nextEntries = { ...syncState.entries };

    const summary: ObsidianSyncSummary = {
      dryRun,
      direction: cfg.direction,
      exportedNotes: 0,
      exportedMemoryFacts: 0,
      importedNotes: 0,
      updatedNotes: 0,
      skippedUnchanged: 0,
      skippedTombstoned: 0,
      skippedFiles: 0,
      truncated: false,
      conflicts: [],
      wikilinksIndexed: 0,
      syncedAt: nowIso,
    };

    // Load caller's live notes (fetch +1 to detect export-window truncation exactly)
    const fetchedLiveNotes: Array<{
      id: string;
      title: string;
      body: string;
      folder: string | null;
      tags: string[];
      pinned: boolean;
      version?: number;
      updatedAt: Date;
    }> = (prisma as any).note?.findMany
      ? await (prisma as any).note.findMany({
          where: { userId, archivedAt: null },
          orderBy: { updatedAt: 'desc' },
          take: OBSIDIAN_LIMITS.maxFilesPerSync + 1,
          select: { id: true, title: true, body: true, folder: true, tags: true, pinned: true, version: true, updatedAt: true },
        })
      : [];
    const notesExportTruncated = fetchedLiveNotes.length > OBSIDIAN_LIMITS.maxFilesPerSync;
    const liveNotes = notesExportTruncated
      ? fetchedLiveNotes.slice(0, OBSIDIAN_LIMITS.maxFilesPerSync)
      : fetchedLiveNotes;

    const liveNoteById = new Map(liveNotes.map((n) => [n.id, n]));
    let totalUserNotes: number = typeof (prisma as any).note?.count === 'function'
      ? await (prisma as any).note.count({ where: { userId } })
      : liveNotes.length;

    // Determine liveness for previously synced notes from an UNBOUNDED id-only
    // lookup (accounts may hold up to 2,000 notes while exports cap at 500 per
    // sync). Also clear stale tombstones when a previously archived note is
    // restored in Digby.
    const trackedIds = Object.keys(nextEntries);
    const trackedLiveRows: Array<{
      id: string;
      title: string;
      body: string;
      folder: string | null;
      tags: string[];
      pinned: boolean;
      version?: number;
      updatedAt: Date;
    }> = trackedIds.length > 0 && (prisma as any).note?.findMany
      ? await (prisma as any).note.findMany({
          where: { userId, id: { in: trackedIds }, archivedAt: null },
          select: { id: true, title: true, body: true, folder: true, tags: true, pinned: true, version: true, updatedAt: true },
        })
      : [];
    const liveByIdForReconcile = new Map(liveNoteById);
    for (const row of trackedLiveRows) {
      if (!liveByIdForReconcile.has(row.id)) liveByIdForReconcile.set(row.id, row);
    }

    for (const [id, entry] of Object.entries(nextEntries)) {
      const isLive = liveByIdForReconcile.has(id);
      if (!entry.tombstoned && !isLive) {
        nextEntries[id] = { ...entry, tombstoned: true, syncedAt: nowIso };
        stateDirty = true;
      } else if (entry.tombstoned && isLive) {
        const { tombstoned: _cleared, ...rest } = entry;
        nextEntries[id] = { ...rest, syncedAt: nowIso };
        stateDirty = true;
      }
    }

    // Prune tombstones once their vault file has actually been deleted from disk
    // so sync-state never grows unboundedly or permanently blocks reusing the path.
    for (const [id, entry] of Object.entries(nextEntries)) {
      if (!entry.tombstoned) continue;
      const absEntry = entry.relPath
        ? resolveContainedPath(vaultRealRoot, path.join(vaultRealRoot, entry.relPath))
        : null;
      if (!absEntry || !pathExistsSync(absEntry)) {
        delete nextEntries[id];
        stateDirty = true;
      }
    }

    // Index prior entries by relPath so import_only (which does not stamp digby_id onto disk)
    // remains idempotent across runs and honors deletion tombstones cleanly.
    const prevByRelPath = new Map<string, ObsidianSyncEntryState>();
    for (const entry of Object.values(nextEntries)) {
      if (entry.relPath) prevByRelPath.set(entry.relPath, entry);
    }

    // Build map of existing vault files (keep raw markdown for lossless frontmatter stamping)
    const walkResult = walkVaultMarkdownFiles(vaultRealRoot);
    summary.skippedFiles += walkResult.skippedWalkFiles;
    summary.truncated = walkResult.truncated || notesExportTruncated;
    const rawVaultByRel = new Map<string, string>();
    const parsedVaultByRel = new Map<string, ReturnType<typeof parseObsidianMarkdown>>();
    const relsByDigbyId = new Map<string, string[]>();
    for (const abs of walkResult.files) {
      const rel = path.relative(vaultRealRoot, abs).split(path.sep).join('/');
      try {
        const raw = fs.readFileSync(abs, 'utf8');
        const fallbackTitle = path.basename(abs, path.extname(abs));
        const parsed = parseObsidianMarkdown(raw, fallbackTitle);
        rawVaultByRel.set(rel, raw);
        parsedVaultByRel.set(rel, parsed);
        summary.wikilinksIndexed += parsed.wikilinks.length;
        if (parsed.digbyId) {
          const list = relsByDigbyId.get(parsed.digbyId) ?? [];
          list.push(rel);
          relsByDigbyId.set(parsed.digbyId, list);
        }
      } catch {
        // skip unreadable file
      }
    }
    // Disambiguate duplicated Obsidian files sharing a digby_id: keep the
    // tracked canonical path (or first lexicographic path) and skip copies so
    // a duplicate never silently clobbers edits to the original note.
    const vaultRelByDigbyId = new Map<string, string>();
    const duplicateDigbyIdRels = new Set<string>();
    for (const [digbyId, rels] of relsByDigbyId.entries()) {
      const trackedRel = nextEntries[digbyId]?.relPath;
      const canonicalRel = trackedRel && rels.includes(trackedRel) ? trackedRel : rels[0];
      vaultRelByDigbyId.set(digbyId, canonicalRel);
      for (const rel of rels) {
        if (rel !== canonicalRel) duplicateDigbyIdRels.add(rel);
      }
    }

    const pruneNoteRevisions = async (noteId: string): Promise<void> => {
      if (
        typeof (prisma as any).noteRevision?.findMany !== 'function' ||
        typeof (prisma as any).noteRevision?.deleteMany !== 'function'
      ) {
        return;
      }
      const keep: Array<{ version: number }> = await (prisma as any).noteRevision.findMany({
        where: { noteId },
        orderBy: { version: 'desc' },
        take: NOTE_LIMITS.revisionsKept,
        select: { version: true },
      });
      if (keep.length < NOTE_LIMITS.revisionsKept) return;
      const floor = keep[keep.length - 1].version;
      await (prisma as any).noteRevision.deleteMany({
        where: { noteId, version: { lt: floor } },
      });
    };

    const normalizeVaultFields = (
      doc: ReturnType<typeof parseObsidianMarkdown>,
      folderCandidate: string | null,
    ) => ({
      title: stripNul(doc.title).replace(/[\r\n]+/g, ' ').trim().slice(0, NOTE_LIMITS.titleMax) || 'Untitled',
      body: stripNul(doc.body).slice(0, NOTE_LIMITS.bodyMax),
      folder: normalizeFolder(stripNul(folderCandidate ?? '')),
      tags: normalizeTags(doc.tags),
      pinned: doc.pinned === true,
    });

    // Helper: apply 3-way import/update for an already-linked note (matched by digby_id or relPath)
    const reconcileLinkedVaultDoc = async (
      noteId: string,
      rel: string,
      doc: ReturnType<typeof parseObsidianMarkdown>,
      effectiveFolder: string | null,
      prev: ObsidianSyncEntryState | undefined,
    ): Promise<void> => {
      if (prev?.tombstoned) {
        summary.skippedTombstoned += 1;
        return;
      }
      const live = liveByIdForReconcile.get(noteId);
      if (!live) {
        summary.skippedTombstoned += 1;
        return;
      }
      if (stripNul(doc.body).length > NOTE_LIMITS.bodyMax) {
        summary.skippedFiles += 1;
        return;
      }
      const norm = normalizeVaultFields(doc, effectiveFolder);
      const vaultHash = computeObsidianContentHash(norm);
      const digbyHash = computeObsidianContentHash({
        title: live.title,
        body: live.body,
        folder: live.folder,
        tags: live.tags,
        pinned: live.pinned,
      });
      const baseHash = prev?.baseHash ?? doc.digbyHash ?? digbyHash;
      const vaultChanged = vaultHash !== baseHash;
      const digbyChanged = digbyHash !== baseHash;

      if (!vaultChanged) {
        summary.skippedUnchanged += 1;
        return;
      }
      const recordConflict = (): void => {
        let conflictFilePath: string | undefined;
        if (!dryRun && cfg.direction === 'bidirectional') {
          const absTarget = resolveContainedPath(
            vaultRealRoot,
            path.join(vaultRealRoot, rel.replace(/\.md$/i, '.digby-conflict.md')),
          );
          if (absTarget) {
            const rendered = renderObsidianNote({
              id: live.id,
              title: live.title,
              body: live.body,
              folder: live.folder,
              tags: live.tags,
              pinned: live.pinned,
              updatedAt: live.updatedAt,
            });
            fs.writeFileSync(absTarget, rendered.markdown, 'utf8');
            conflictFilePath = path.relative(vaultRealRoot, absTarget).split(path.sep).join('/');
          }
        }
        summary.conflicts.push({
          noteId: live.id,
          relPath: rel,
          title: live.title,
          reason: 'both_modified',
          ...(conflictFilePath ? { conflictFilePath } : {}),
        });
      };

      if (vaultChanged && digbyChanged && vaultHash !== digbyHash) {
        // 3-way conflict: preserve BOTH sides without silently clobbering user prose
        recordConflict();
        return;
      }

      // Only vault changed -> update Digby Note with optimistic concurrency check on `version`
      if (!dryRun && (prisma as any).note?.updateMany) {
        const updateRes = await (prisma as any).note.updateMany({
          where: {
            id: live.id,
            userId,
            ...(typeof live.version === 'number' ? { version: live.version } : {}),
          },
          data: {
            title: norm.title,
            body: norm.body,
            folder: norm.folder,
            tags: norm.tags,
            pinned: norm.pinned,
            version: { increment: 1 },
          },
        });
        if (typeof updateRes?.count === 'number' && updateRes.count === 0) {
          // Concurrent Notes-page save advanced `version` — preserve both sides as a conflict
          recordConflict();
          return;
        }
        const nextVersion = typeof live.version === 'number' ? live.version + 1 : 2;
        live.version = nextVersion;
        if (typeof (prisma as any).noteRevision?.create === 'function') {
          await (prisma as any).noteRevision.create({
            data: {
              noteId: live.id,
              version: nextVersion,
              title: norm.title,
              body: norm.body,
              source: 'user',
              chatId: null,
              summary: 'Synced from Obsidian vault',
            },
          }).catch(() => undefined);
          await pruneNoteRevisions(live.id).catch(() => undefined);
        }
      }
      live.title = norm.title;
      live.body = norm.body;
      live.folder = norm.folder;
      live.tags = norm.tags;
      live.pinned = norm.pinned;
      nextEntries[live.id] = { noteId: live.id, relPath: rel, baseHash: vaultHash, syncedAt: nowIso };
      prevByRelPath.set(rel, nextEntries[live.id]);
      stateDirty = true;
      summary.updatedNotes += 1;
    };

    // ── 1. IMPORT (Obsidian → Digby) ───────────────────────────────────────────
    const exportNotesPrefix = `${cfg.exportSubdir}/Notes/`;
    const inferFolderFromRel = (relPath: string): string | null => {
      if (relPath.startsWith(exportNotesPrefix)) {
        const inside = path.posix.dirname(relPath.slice(exportNotesPrefix.length));
        return inside && inside !== '.' ? inside.slice(0, 120) : null;
      }
      const dir = path.posix.dirname(relPath);
      return dir && dir !== '.' ? dir.slice(0, 120) : null;
    };

    if (cfg.direction === 'bidirectional' || cfg.direction === 'import_only') {
      for (const [rel, doc] of parsedVaultByRel.entries()) {
        // Never re-import Digby's generated Memory mirror as a Note
        if (doc.digbyKind === 'memory') continue;
        // Skip duplicate Obsidian copies sharing another file's digby_id
        if (duplicateDigbyIdRels.has(rel)) {
          summary.skippedFiles += 1;
          continue;
        }

        const inferredFolder = doc.folder || inferFolderFromRel(rel);

        if (doc.digbyId) {
          await reconcileLinkedVaultDoc(doc.digbyId, rel, doc, inferredFolder, nextEntries[doc.digbyId]);
          continue;
        }

        // Reject bodies over NOTE_LIMITS.bodyMax instead of silently truncating prose
        if (stripNul(doc.body).length > NOTE_LIMITS.bodyMax) {
          summary.skippedFiles += 1;
          continue;
        }

        // Unstamped vault file: check prior sync state by relPath so import_only (or a prior
        // failed frontmatter stamp) never creates duplicate notes on subsequent syncs.
        const prevByRel = prevByRelPath.get(rel);
        if (prevByRel) {
          if (prevByRel.tombstoned) {
            const candidateHash = computeObsidianContentHash(normalizeVaultFields(doc, inferredFolder));
            if (candidateHash === prevByRel.baseHash) {
              summary.skippedTombstoned += 1;
              continue;
            }
            // Unstamped replacement file with different content at a tombstoned path:
            // prune the stale tombstone and import the new file cleanly.
            delete nextEntries[prevByRel.noteId];
            prevByRelPath.delete(rel);
            stateDirty = true;
          } else {
            await reconcileLinkedVaultDoc(prevByRel.noteId, rel, doc, inferredFolder, prevByRel);
            continue;
          }
        }

        // Brand-new Obsidian note -> import into Digby Notes (enforcing NOTE_LIMITS)
        if (totalUserNotes >= NOTE_LIMITS.notesPerUser) {
          summary.skippedFiles += 1;
          continue;
        }
        const norm = normalizeVaultFields(doc, inferredFolder);
        if (dryRun) {
          totalUserNotes += 1;
          summary.importedNotes += 1;
          continue;
        }
        if ((prisma as any).note?.create) {
          const created = await (prisma as any).note.create({
            data: {
              userId,
              title: norm.title,
              body: norm.body,
              folder: norm.folder,
              tags: norm.tags,
              pinned: norm.pinned,
              version: 1,
              createdVia: 'obsidian_sync',
            },
            select: { id: true, updatedAt: true },
          });
          if (typeof (prisma as any).noteRevision?.create === 'function') {
            await (prisma as any).noteRevision.create({
              data: {
                noteId: created.id,
                version: 1,
                title: norm.title,
                body: norm.body,
                source: 'create',
                chatId: null,
                summary: 'Imported from Obsidian vault',
              },
            }).catch(() => undefined);
          }
          totalUserNotes += 1;
          const importedHash = computeObsidianContentHash(norm);
          nextEntries[created.id] = { noteId: created.id, relPath: rel, baseHash: importedHash, syncedAt: nowIso };
          prevByRelPath.set(rel, nextEntries[created.id]);
          stateDirty = true;
          vaultRelByDigbyId.set(created.id, rel);
          liveNoteById.set(created.id, {
            id: created.id,
            title: norm.title,
            body: norm.body,
            folder: norm.folder,
            tags: norm.tags,
            pinned: norm.pinned,
            version: 1,
            updatedAt: created.updatedAt ?? new Date(),
          });
          summary.importedNotes += 1;
          // Stamp digby_id back into frontmatter in bidirectional mode by splicing
          // only the four digby_* lines into the original frontmatter so block
          // scalars, nested maps, comments, and formatting survive byte-for-byte.
          if (cfg.direction === 'bidirectional') {
            const absTarget = resolveContainedPath(vaultRealRoot, path.join(vaultRealRoot, rel));
            if (absTarget) {
              const stamped = stampDigbyFrontmatter(rawVaultByRel.get(rel) ?? '', {
                id: created.id,
                kind: 'note',
                updatedAt: created.updatedAt ?? nowIso,
                hash: importedHash,
              });
              try {
                fs.writeFileSync(absTarget, stamped, 'utf8');
                rawVaultByRel.set(rel, stamped);
                parsedVaultByRel.set(rel, parseObsidianMarkdown(stamped, norm.title));
              } catch (err: any) {
                logger.warn(`obsidian: failed to stamp frontmatter for note ${created.id.slice(0, 8)}: ${err?.message ?? err}`);
              }
            }
          }
        }
      }
    }

    // ── 2. EXPORT (Digby → Obsidian) ───────────────────────────────────────────
    if (cfg.direction === 'bidirectional' || cfg.direction === 'export_only') {
      const conflictIds = new Set(summary.conflicts.map((c) => c.noteId));
      const claimedRels = new Set<string>(vaultRelByDigbyId.values());
      for (const entry of Object.values(nextEntries)) {
        if (!entry.tombstoned && entry.relPath) claimedRels.add(entry.relPath);
      }

      for (const note of liveNoteById.values()) {
        if (conflictIds.has(note.id)) continue;
        const digbyHash = computeObsidianContentHash({
          title: note.title,
          body: note.body,
          folder: note.folder,
          tags: note.tags,
          pinned: note.pinned,
        });
        const prev = nextEntries[note.id];
        const existingRel = vaultRelByDigbyId.get(note.id) ?? prev?.relPath;
        if (prev && prev.baseHash === digbyHash && existingRel && parsedVaultByRel.has(existingRel)) {
          summary.skippedUnchanged += 1;
          continue;
        }

        const folderParts = note.folder
          ? note.folder.split('/').map((s) => slugifyObsidianFilename(s)).filter(Boolean).slice(0, 3)
          : [];
        const baseName = slugifyObsidianFilename(note.title);
        let defaultRel = [cfg.exportSubdir, 'Notes', ...folderParts, `${baseName}.md`].join('/');
        if (!existingRel && claimedRels.has(defaultRel)) {
          defaultRel = [cfg.exportSubdir, 'Notes', ...folderParts, `${baseName}-${note.id.slice(0, 8)}.md`].join('/');
        }
        const relPath = existingRel || defaultRel;
        claimedRels.add(relPath);
        const absTarget = resolveContainedPath(vaultRealRoot, path.join(vaultRealRoot, relPath));
        if (!absTarget) continue;

        const existingRaw = rawVaultByRel.get(relPath);
        const existingParsed = parsedVaultByRel.get(relPath);

        // Never overwrite an existing path on disk that the walk did not read
        // (e.g. >500-file walk cap, >256 KB, depth >8, dot-dir, symlink) OR an
        // existing file that does not belong to this Digby note (e.g. an
        // untracked user file in export_only mode or at the note cap).
        if (existingRaw === undefined) {
          if (pathExistsSync(absTarget)) {
            summary.skippedFiles += 1;
            continue;
          }
        } else if (existingParsed?.digbyId !== note.id) {
          summary.skippedFiles += 1;
          continue;
        }

        const noteRenderInput = {
          id: note.id,
          title: note.title,
          body: note.body,
          folder: note.folder,
          tags: note.tags,
          pinned: note.pinned,
          updatedAt: note.updatedAt,
        };
        const rendered = existingRaw !== undefined
          ? updateObsidianNotePreservingFrontmatter(existingRaw, noteRenderInput)
          : renderObsidianNote(noteRenderInput);

        if (!dryRun) {
          fs.mkdirSync(path.dirname(absTarget), { recursive: true });
          fs.writeFileSync(absTarget, rendered.markdown, 'utf8');
          rawVaultByRel.set(relPath, rendered.markdown);
          parsedVaultByRel.set(relPath, parseObsidianMarkdown(rendered.markdown, note.title));
        }
        nextEntries[note.id] = { noteId: note.id, relPath, baseHash: rendered.hash, syncedAt: nowIso };
        stateDirty = true;
        summary.exportedNotes += 1;
      }

      // Export non-secret UserMemory facts as a clean Obsidian Markdown reference note
      if (cfg.includeMemory) {
        const memRow = await prisma.userMemory.findUnique({ where: { userId }, select: { facts: true } });
        const factsObj =
          memRow?.facts && typeof memRow.facts === 'object' && !Array.isArray(memRow.facts)
            ? (memRow.facts as Record<string, unknown>)
            : {};
        const factEntries = Object.entries(factsObj)
          .filter(([k, v]) => !isSensitiveMemoryFact(k, v))
          .sort(([a], [b]) => a.localeCompare(b));

        const memRel = `${cfg.exportSubdir}/Memory/Digby Memory.md`;
        const absMem = resolveContainedPath(vaultRealRoot, path.join(vaultRealRoot, memRel));
        if (factEntries.length > 0 && absMem) {
          const memLines = [
            '# Digby Personal Memory',
            '',
            '_Read-only mirror generated by Digby. Edit or forget facts in Digby Memory Studio._',
            '',
            ...factEntries.map(([k, v]) => {
              const val = typeof v === 'string' ? stripNul(v) : JSON.stringify(v);
              return `- **${stripNul(k)}**: ${val}`;
            }),
          ];
          const rendered = renderObsidianNote({
            id: `memory:${userId}`,
            kind: 'memory',
            title: 'Digby Personal Memory',
            body: memLines.join('\n'),
            folder: `${cfg.exportSubdir}/Memory`,
            tags: ['digby-memory'],
            updatedAt: nowIso,
          });
          if (!dryRun) {
            fs.mkdirSync(path.dirname(absMem), { recursive: true });
            fs.writeFileSync(absMem, rendered.markdown, 'utf8');
          }
          summary.exportedMemoryFacts = factEntries.length;
        } else if (factEntries.length === 0 && absMem && !dryRun && fs.existsSync(absMem)) {
          // Remove stale memory mirror when all facts were deleted or secret-filtered
          try { fs.unlinkSync(absMem); } catch { /* ignore */ }
        }
      }
    }

    completedSummary = summary;
    return summary;
  } finally {
    activeSyncs.delete(userId);
    // Persist sync state on normal completion OR partial progress before a mid-run fs throw
    // so already-created notes are never duplicated on the next sync.
    if (!dryRun && syncState && (completedSummary || stateDirty)) {
      await storePut(obsidianConfigNamespace(userId), 'sync-state', {
        entries: nextEntries,
        lastSyncAt: completedSummary ? nowIso : syncState.lastSyncAt,
        lastSummary: completedSummary ?? syncState.lastSummary,
      } as unknown as Record<string, unknown>).catch(() => undefined);
    }
  }
}

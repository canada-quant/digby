/**
 * AGT-8 — the SYNC ENGINE: one bounded, resumable run of one source
 * (docs/WORK_SYNC.md "How a sync runs").
 *
 *   1. FEED — read provider pages (crawl: the full enumeration; delta: the
 *      incremental feed) up to WORK_SYNC_LIMITS.pagesPerRun / the run budget.
 *      The cursor is persisted after EVERY page, so a crash, a deploy or a
 *      429 resumes exactly where the last page ended. Each change is applied
 *      to the item rows at once:
 *        - deleted / trashed / lost access  → the item row is deleted (its
 *          ACL rows and chunks cascade) — gone from retrieval immediately;
 *        - changed (org source)            → aclStale: the item is HIDDEN from
 *          org retrieval until its permissions are re-read (a delta entry may
 *          mean its sharing changed — fail closed, no stale window);
 *        - content fingerprint changed     → queued for re-indexing.
 *      A finished CRAWL sweeps every item the enumeration did not return
 *      (generation mark-and-sweep — also how a Graph 410 resync converges).
 *   2. WORK — re-read queued ACLs (hidden items first) and (re)index queued
 *      files, bounded per run; caps (size / type / count) and the include /
 *      exclude rules are applied here.
 *   3. SWEEP — org sources: every WORK_SYNC_LIMITS.aclSweepIntervalMs, the
 *      oldest-checked items have their permissions re-read even if no delta
 *      reported them (inherited-permission changes the feed did not surface).
 *
 * Failures never throw out of runSource: a 429 / 503 beyond what one call will
 * wait parks the source until Retry-After (backoffUntil); other failures back
 * off exponentially; a missing connection or scope is recorded as a status.
 * PRIVACY: logs carry source / item ids and counts — never a file name, a
 * path, content or an address.
 */

import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import { adapterFor, type NormalizedItem, type ProviderAdapter, type SourceRef } from './providers';
import {
  principalsFromDrivePermissions,
  principalsFromEnterprisePermissions,
  principalsFromGraphPermissions,
  type AclSnapshot,
} from './acl';
import { classifySyncError, ProviderHttpError, SyncStateError, type WorkSyncErrorCode } from './errors';
import { ExtractionFailedError, extractWorkText, indexItemText } from './indexer';
import { missingWorkSyncScopes } from './work-sync-scopes';
import {
  WORK_SYNC_LIMITS, extractFamily, isEnterpriseTokenProvider, isGoogleNative, isPermissionMode, pathAllowed, workSyncAvailable,
  type PermissionMode, type WorkSyncKind, type WorkSyncProvider,
} from './work-sync-config';

type Db = typeof prisma;

export interface SourceToken { ok: true; token: string; scopes: string[] }
export type TokenResult = SourceToken | { ok: false; code: WorkSyncErrorCode };

export interface EngineDeps {
  db: Db;
  adapterFor(provider: string): ProviderAdapter;
  token(source: { provider: string; ownerUserId: string; googleLabel: string | null }): Promise<TokenResult>;
  now(): number;
  airgap(): boolean;
}

const defaultDeps: EngineDeps = {
  get db() { return prisma; },
  adapterFor,
  async token(source) {
    if (source.provider === 'microsoft') {
      const { getValidMicrosoftToken } = await import('../microsoft/token-manager');
      const r = await getValidMicrosoftToken(source.ownerUserId);
      if (!r.ok) return { ok: false, code: r.reason === 'not_configured' ? 'not_configured' : r.reason === 'not_connected' ? 'not_connected' : 'token_refresh' };
      return { ok: true, token: r.token, scopes: r.row.scopes ?? [] };
    }
    if (isEnterpriseTokenProvider(source.provider)) {
      const { loadEnterpriseConnectorToken } = await import('./enterprise-providers');
      const t = await loadEnterpriseConnectorToken(source.ownerUserId, source.provider);
      return t ? { ok: true, token: t, scopes: [] } : { ok: false, code: 'not_connected' };
    }
    const row = await (prisma as any).googleOAuthToken.findFirst({
      where: { userId: source.ownerUserId, ...(source.googleLabel ? { label: source.googleLabel } : {}) },
      orderBy: { createdAt: 'asc' },
      select: { label: true, scopes: true },
    });
    if (!row) return { ok: false, code: 'not_connected' };
    const { getValidToken } = await import('../google/token-manager');
    const t = await getValidToken(source.ownerUserId, row.label);
    return t ? { ok: true, token: t, scopes: row.scopes ?? [] } : { ok: false, code: 'token_refresh' };
  },
  now: () => Date.now(),
  airgap: () => !workSyncAvailable(),
};

let deps: EngineDeps = defaultDeps;
/** Tests only. */
export function __setEngineDepsForTests(d: Partial<EngineDeps> | null): void {
  deps = d ? { ...defaultDeps, ...d } : defaultDeps;
}
export function engineDeps(): EngineDeps { return deps; }

export interface RunSummary {
  sourceId: string;
  outcome: 'ok' | 'skipped' | 'backoff' | 'error' | 'needs_consent';
  pages: number;
  changes: number;
  removed: number;
  aclRefreshed: number;
  indexed: number;
  skipped: number;
  swept: number;
  code?: WorkSyncErrorCode;
}

interface SourceRow {
  id: string; kind: string; provider: string; ownerUserId: string; googleLabel: string | null;
  target: unknown; includePaths: string[]; excludePaths: string[]; maxFileBytes: number; maxItems: number;
  permissionMode: string; status: string; phase: string; cursor: string | null; generation: number;
  backoffUntil: Date | null; consecutiveFailures: number; tenantKey: string | null; lastAclSweepAt: Date | null;
}

const asObj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

function backoffMs(failures: number): number {
  return Math.min(WORK_SYNC_LIMITS.backoffMaxMs, WORK_SYNC_LIMITS.backoffBaseMs * 2 ** Math.max(0, failures - 1));
}

function aclFor(provider: string, perms: any[], ctx: { mode: PermissionMode; tenantKey: string | null; driveOwnerGroupId?: string | null; now: number }): AclSnapshot {
  if (provider === 'google') {
    return principalsFromDrivePermissions(perms, { mode: ctx.mode, tenantKey: ctx.tenantKey, now: ctx.now });
  }
  if (isEnterpriseTokenProvider(provider)) {
    return principalsFromEnterprisePermissions(provider, perms, { mode: ctx.mode, tenantKey: ctx.tenantKey, now: ctx.now });
  }
  return principalsFromGraphPermissions(perms, { mode: ctx.mode, tenantKey: ctx.tenantKey, driveOwnerGroupId: ctx.driveOwnerGroupId ?? null, now: ctx.now });
}

// ── Stage 1: apply one change ────────────────────────────────────────────────

async function applyChange(src: SourceRow, it: NormalizedItem, phase: string): Promise<'removed' | 'upserted' | 'ignored'> {
  const db = deps.db;
  if (it.removed) {
    const r = await db.workSyncItem.deleteMany({ where: { sourceId: src.id, externalId: it.externalId } });
    return r.count ? 'removed' : 'ignored';
  }
  const org = src.kind === 'org';
  const existing = await db.workSyncItem.findUnique({
    where: { sourceId_externalId: { sourceId: src.id, externalId: it.externalId } },
    select: { id: true, contentHash: true, status: true, needsContent: true, aclStale: true },
  });
  const base = {
    parentExternalId: it.parentExternalId,
    isFolder: it.isFolder,
    name: it.name.slice(0, 500),
    mimeType: it.mimeType.slice(0, 200),
    webUrl: it.webUrl,
    sizeBytes: Math.min(it.sizeBytes, 2_147_483_647),
    modifiedAt: it.modifiedAt,
    lastSeenGeneration: src.generation,
  };
  if (it.isFolder) {
    // Folders are kept only to resolve paths: never indexed, never retrievable.
    await db.workSyncItem.upsert({
      where: { sourceId_externalId: { sourceId: src.id, externalId: it.externalId } },
      create: { sourceId: src.id, externalId: it.externalId, ...base, status: 'skipped', skipReason: 'folder', needsContent: false, aclStale: false, needsAcl: false, path: it.isRoot ? '' : null },
      update: { ...base, ...(it.isRoot ? { path: '' } : {}) },
    });
    // A folder that moved or was renamed invalidates its descendants' cached paths.
    if (existing) await db.workSyncItem.updateMany({ where: { sourceId: src.id, parentExternalId: it.externalId }, data: { path: null } });
    return 'upserted';
  }
  const contentChanged = !existing || existing.contentHash !== it.contentHash || existing.status === 'pending' || existing.status === 'error';
  if (!existing) {
    await db.workSyncItem.create({
      data: {
        sourceId: src.id, externalId: it.externalId, ...base, contentHash: it.contentHash,
        status: 'pending', needsContent: true, aclStale: org, needsAcl: org,
      },
    });
    return 'upserted';
  }
  await db.workSyncItem.update({
    where: { id: existing.id },
    data: {
      ...base,
      contentHash: it.contentHash,
      path: null, // re-derived when processed (a move changes it)
      ...(contentChanged ? { needsContent: true, status: 'pending', attempts: 0 } : {}),
      // A DELTA entry may be a sharing change: hide until the ACL is re-read (fail closed).
      // A full re-CRAWL re-reads every ACL in the background without hiding the source.
      ...(org ? (phase === 'delta' ? { aclStale: true, needsAcl: true } : { needsAcl: true }) : {}),
    },
  });
  return 'upserted';
}

// ── Stage 2: paths, ACLs, content ────────────────────────────────────────────

/** "/Folder/Sub/name.ext" for an item, walking stored folders (fetching unknown ones, bounded). null = unknown. */
async function resolvePath(src: SourceRow, ref: SourceRef, adapter: ProviderAdapter, token: string, item: { name: string; parentExternalId: string | null }): Promise<string | null> {
  const db = deps.db;
  const names: string[] = [item.name];
  let parent = item.parentExternalId;
  // A Google shared drive's id IS its root folder's id.
  const rootId = typeof ref.target.sharedDriveId === 'string' ? ref.target.sharedDriveId : null;
  for (let depth = 0; parent && depth < 30; depth++) {
    if (rootId && parent === rootId) return `/${names.reverse().join('/')}`;
    let row = await db.workSyncItem.findUnique({
      where: { sourceId_externalId: { sourceId: src.id, externalId: parent } },
      select: { name: true, parentExternalId: true, isFolder: true, path: true },
    });
    if (row && row.isFolder && row.path !== null && row.path !== undefined) {
      return `${row.path}/${names.reverse().join('/')}`.replace(/\/+/g, '/');
    }
    if (!row) {
      const f = await adapter.folder(token, ref, parent);
      if (!f) return null;
      await db.workSyncItem.upsert({
        where: { sourceId_externalId: { sourceId: src.id, externalId: f.externalId } },
        create: { sourceId: src.id, externalId: f.externalId, parentExternalId: f.parentExternalId, isFolder: true, name: f.name.slice(0, 500), mimeType: 'folder', status: 'skipped', skipReason: 'folder', needsContent: false, aclStale: false, needsAcl: false, lastSeenGeneration: src.generation, path: f.isRoot ? '' : null },
        update: {},
      });
      if (f.isRoot) return `/${names.reverse().join('/')}`;
      row = { name: f.name, parentExternalId: f.parentExternalId, isFolder: true, path: null };
    }
    if (!row.parentExternalId) {
      // A parentless folder is a drive root.
      return `/${names.reverse().join('/')}`;
    }
    names.push(row.name);
    parent = row.parentExternalId;
  }
  return null;
}

async function refreshAcl(src: SourceRow, ref: SourceRef, adapter: ProviderAdapter, token: string, item: { id: string; externalId: string }): Promise<'ok' | 'removed'> {
  const db = deps.db;
  let perms: any[];
  try {
    perms = await adapter.permissions(token, ref, item.externalId);
  } catch (err) {
    // 404: gone. 403: the connecting account lost access — it can no longer vouch for the ACL. Both: drop it (fail closed).
    if (err instanceof ProviderHttpError && (err.status === 404 || err.status === 403)) {
      await db.workSyncItem.deleteMany({ where: { id: item.id } });
      return 'removed';
    }
    throw err;
  }
  const mode: PermissionMode = isPermissionMode(src.permissionMode) ? src.permissionMode : 'standard';
  const snap = aclFor(src.provider, perms, { mode, tenantKey: src.tenantKey, driveOwnerGroupId: (asObj(src.target).driveOwnerGroupId as string | null) ?? null, now: deps.now() });
  await db.$transaction([
    db.workSyncItemPrincipal.deleteMany({ where: { itemId: item.id } }),
    ...(snap.entries.length ? [db.workSyncItemPrincipal.createMany({ data: snap.entries.map((e) => ({ itemId: item.id, principal: e.principal, role: e.role })), skipDuplicates: true })] : []),
    db.workSyncItem.update({ where: { id: item.id }, data: { aclStale: false, needsAcl: false, aclCheckedAt: new Date(deps.now()), aclUnresolved: snap.unresolved } }),
  ]);
  return 'ok';
}

type ContentOutcome = 'indexed' | 'skipped' | 'error';

async function processContent(src: SourceRow, ref: SourceRef, adapter: ProviderAdapter, token: string, item: any): Promise<ContentOutcome> {
  const db = deps.db;
  const skip = async (reason: string): Promise<ContentOutcome> => {
    await db.$transaction([
      db.workSyncChunk.deleteMany({ where: { itemId: item.id } }),
      db.workSyncItem.update({ where: { id: item.id }, data: { status: 'skipped', skipReason: reason, needsContent: false, chunkCount: 0 } }),
    ]);
    return 'skipped';
  };
  const family = extractFamily(item.mimeType, item.name);
  if (!family) return skip('type');
  if (!isGoogleNative(item.mimeType) && item.sizeBytes > src.maxFileBytes) return skip('too_large');
  // Count cap: the source holds at most maxItems indexed / pending files.
  const counted = await db.workSyncItem.count({ where: { sourceId: src.id, isFolder: false, status: 'indexed' } });
  if (item.status !== 'indexed' && counted >= src.maxItems) return skip('count_cap');
  let path: string | null = item.path ?? null;
  if (path === null) path = await resolvePath(src, ref, adapter, token, item).catch(() => null);
  if (path !== null && path !== item.path) await db.workSyncItem.update({ where: { id: item.id }, data: { path: path.slice(0, 2000) } });
  if (!pathAllowed(path, src.includePaths, src.excludePaths)) return skip(path === null ? 'path_unknown' : 'excluded');
  try {
    const { bytes, mimeType } = await adapter.content(token, ref, { externalId: item.externalId, mimeType: item.mimeType }, src.maxFileBytes);
    void mimeType; // Google-native files arrive exported (Docs / Slides as text, Sheets as xlsx) — the family already says how to read them
    const text = await extractWorkText(family, bytes, item.name);
    if (!text.trim()) return skip('empty');
    const { chunkCount } = await indexItemText({ id: item.id, sourceId: src.id, name: item.name, path, webUrl: item.webUrl }, text);
    await db.workSyncItem.update({ where: { id: item.id }, data: { status: 'indexed', skipReason: null, needsContent: false, chunkCount, indexedAt: new Date(deps.now()), attempts: 0 } });
    return 'indexed';
  } catch (err) {
    if (err instanceof ProviderHttpError && err.status === 413) return skip('too_large');
    if (err instanceof ProviderHttpError && (err.status === 404 || err.status === 403)) {
      await db.workSyncItem.deleteMany({ where: { id: item.id } });
      return 'skipped';
    }
    if (err instanceof ProviderHttpError && (err.status === 429 || err.status === 503 || err.status === 0 || err.status >= 500)) throw err; // source-level backoff
    const attempts = Number(item.attempts ?? 0) + 1;
    await db.workSyncItem.update({
      where: { id: item.id },
      data: { status: 'error', skipReason: err instanceof ExtractionFailedError ? 'extract_failed' : 'index_failed', attempts, needsContent: attempts < 3 },
    });
    logger.warn(`work-sync: item ${item.id} of source ${src.id} failed to index (attempt ${attempts}): ${err instanceof ExtractionFailedError ? 'extraction' : String((err as any)?.message ?? err).slice(0, 60).replace(/[^\w :.-]/g, '')}`);
    return 'error';
  }
}

// ── The run ──────────────────────────────────────────────────────────────────

async function sweepUnseen(src: SourceRow): Promise<number> {
  const r = await deps.db.workSyncItem.deleteMany({ where: { sourceId: src.id, lastSeenGeneration: { lt: src.generation } } });
  return r.count;
}

async function recordCounts(sourceId: string): Promise<void> {
  const db = deps.db;
  const [indexed, skipped, chunks, unresolved] = await Promise.all([
    db.workSyncItem.count({ where: { sourceId, isFolder: false, status: 'indexed' } }),
    db.workSyncItem.count({ where: { sourceId, isFolder: false, status: { in: ['skipped', 'error'] } } }),
    db.workSyncChunk.count({ where: { sourceId } }),
    db.workSyncItem.aggregate({ where: { sourceId }, _sum: { aclUnresolved: true } }),
  ]);
  await db.workSyncSource.update({ where: { id: sourceId }, data: { itemCount: indexed, skippedCount: skipped, chunkCount: chunks, unresolvedGrants: unresolved._sum.aclUnresolved ?? 0 } });
}

/** Run one source once (bounded). Never throws. */
export async function runSource(sourceId: string, opts: { force?: boolean } = {}): Promise<RunSummary> {
  const db = deps.db;
  const sum: RunSummary = { sourceId, outcome: 'ok', pages: 0, changes: 0, removed: 0, aclRefreshed: 0, indexed: 0, skipped: 0, swept: 0 };
  const started = deps.now();
  const overBudget = () => deps.now() - started > WORK_SYNC_LIMITS.runBudgetMs;
  let src = (await db.workSyncSource.findUnique({ where: { id: sourceId } })) as SourceRow | null;
  if (!src) return { ...sum, outcome: 'skipped' };
  if (deps.airgap()) {
    await db.workSyncSource.update({ where: { id: src.id }, data: { lastError: 'airgap', lastErrorAt: new Date(deps.now()) } }).catch(() => {});
    return { ...sum, outcome: 'skipped', code: 'airgap' };
  }
  if (src.status === 'paused') return { ...sum, outcome: 'skipped' };
  if (!opts.force && src.backoffUntil && src.backoffUntil.getTime() > deps.now()) return { ...sum, outcome: 'backoff' };

  try {
    const tok = await deps.token({ provider: src.provider, ownerUserId: src.ownerUserId, googleLabel: src.googleLabel });
    if (!tok.ok) throw new SyncStateError(tok.code);
    if (missingWorkSyncScopes(src.provider as WorkSyncProvider, src.kind as WorkSyncKind, tok.scopes).length) {
      await db.workSyncSource.update({ where: { id: src.id }, data: { status: 'needs_consent', lastError: 'needs_consent', lastErrorAt: new Date(deps.now()), lastSyncAt: new Date(deps.now()) } });
      return { ...sum, outcome: 'needs_consent', code: 'needs_consent' };
    }
    const token = tok.token;
    const adapter = deps.adapterFor(src.provider);
    let ref: SourceRef = { id: src.id, kind: src.kind as WorkSyncKind, target: asObj(src.target), tenantKey: src.tenantKey };
    if (ref.target.resolved !== true) {
      // Once per source: the drive id, the drive's owning group (Graph) and the tenant / domain that scopes links.
      const resolved = await adapter.resolveTarget(token, ref);
      const target = { ...resolved.target, resolved: true };
      src = (await db.workSyncSource.update({ where: { id: src.id }, data: { target: target as any, tenantKey: resolved.tenantKey } })) as SourceRow;
      ref = { ...ref, target, tenantKey: resolved.tenantKey };
    }
    if (src.status !== 'active') src = (await db.workSyncSource.update({ where: { id: src.id }, data: { status: 'active' } })) as SourceRow;

    // ── 1. FEED ──
    for (let p = 0; p < WORK_SYNC_LIMITS.pagesPerRun && !overBudget(); p++) {
      let page;
      try {
        page = src.phase === 'delta' && src.cursor
          ? await adapter.deltaPage(token, ref, src.cursor)
          : await adapter.crawlPage(token, ref, src.cursor);
      } catch (err) {
        // The provider invalidated the cursor (Graph 410 Gone; Drive rejects a token): start a fresh enumeration.
        const status = (err as ProviderHttpError)?.status;
        if (status === 410 || (src.phase === 'delta' && src.provider === 'google' && (status === 400 || status === 404))) {
          src = (await db.workSyncSource.update({ where: { id: src.id }, data: { phase: 'crawl', cursor: null, generation: { increment: 1 }, lastError: 'cursor_reset', lastErrorAt: new Date(deps.now()) } })) as SourceRow;
          logger.info(`work-sync: source ${src.id} cursor reset by the provider — full re-crawl (generation ${src.generation})`);
          continue;
        }
        throw err;
      }
      sum.pages += 1;
      for (const it of page.items) {
        const r = await applyChange(src, it, src.phase);
        if (r === 'removed') sum.removed += 1;
        if (r !== 'ignored') sum.changes += 1;
      }
      const finishedCrawl = page.done && src.phase === 'crawl';
      src = (await db.workSyncSource.update({
        where: { id: src.id },
        data: { cursor: page.cursor, ...(finishedCrawl ? { phase: 'delta' } : {}) },
      })) as SourceRow;
      if (finishedCrawl) sum.swept += await sweepUnseen(src);
      if (page.done) break;
    }

    // ── 2. WORK ── hidden (stale-ACL) items first, then queued ACL re-reads, then content.
    const org = src.kind === 'org';
    if (org) {
      const aclQueue = await db.workSyncItem.findMany({
        where: { sourceId: src.id, isFolder: false, OR: [{ aclStale: true }, { needsAcl: true }] },
        orderBy: [{ aclStale: 'desc' }, { updatedAt: 'asc' }],
        take: WORK_SYNC_LIMITS.itemsPerRun * 2,
        select: { id: true, externalId: true },
      });
      for (const item of aclQueue) {
        if (overBudget()) break;
        if ((await refreshAcl(src, ref, adapter, token, item)) === 'removed') sum.removed += 1;
        else sum.aclRefreshed += 1;
      }
    }
    const contentQueue = await db.workSyncItem.findMany({
      where: { sourceId: src.id, isFolder: false, needsContent: true, ...(org ? { aclStale: false } : {}) },
      orderBy: { updatedAt: 'asc' },
      take: WORK_SYNC_LIMITS.itemsPerRun,
    });
    for (const item of contentQueue) {
      if (overBudget()) break;
      const r = await processContent(src, ref, adapter, token, item);
      if (r === 'indexed') sum.indexed += 1; else sum.skipped += 1;
    }

    // ── 3. SWEEP ── periodic ACL re-check (org sources).
    if (org && !overBudget()) {
      const due = !src.lastAclSweepAt || deps.now() - src.lastAclSweepAt.getTime() >= WORK_SYNC_LIMITS.aclSweepIntervalMs;
      if (due) {
        const cutoff = new Date(deps.now() - WORK_SYNC_LIMITS.aclSweepIntervalMs);
        const old = await db.workSyncItem.findMany({
          where: { sourceId: src.id, isFolder: false, aclStale: false, OR: [{ aclCheckedAt: null }, { aclCheckedAt: { lt: cutoff } }] },
          orderBy: { aclCheckedAt: 'asc' },
          take: WORK_SYNC_LIMITS.aclSweepBatch,
          select: { id: true, externalId: true },
        });
        let done = true;
        for (const item of old) {
          if (overBudget()) { done = false; break; }
          if ((await refreshAcl(src, ref, adapter, token, item)) === 'removed') sum.removed += 1;
          else sum.aclRefreshed += 1;
        }
        // The sweep is "done" for this interval once no item older than the cutoff is left.
        if (done && old.length < WORK_SYNC_LIMITS.aclSweepBatch) await db.workSyncSource.update({ where: { id: src.id }, data: { lastAclSweepAt: new Date(deps.now()) } });
      }
    }

    await recordCounts(src.id);
    await db.workSyncSource.update({
      where: { id: src.id },
      data: { lastSyncAt: new Date(deps.now()), lastSuccessAt: new Date(deps.now()), consecutiveFailures: 0, backoffUntil: null, lastError: null, lastErrorAt: null },
    });
    logger.info(`work-sync: source ${src.id} run — ${sum.pages} page(s), ${sum.changes} change(s), ${sum.removed} removed, ${sum.aclRefreshed} ACL(s), ${sum.indexed} indexed, ${sum.skipped} skipped, ${sum.swept} swept`);
    return sum;
  } catch (err) {
    const { code, retryAfterMs } = classifySyncError(err);
    const failures = (src?.consecutiveFailures ?? 0) + 1;
    const wait = code === 'throttled' && retryAfterMs !== undefined ? Math.max(retryAfterMs, 1000) : backoffMs(failures);
    const status = code === 'needs_consent' ? 'needs_consent' : code === 'not_connected' || code === 'token_refresh' || code === 'not_configured' || code === 'target_not_found' || code === 'forbidden' ? 'error' : src!.status === 'paused' ? 'paused' : 'active';
    await db.workSyncSource.update({
      where: { id: sourceId },
      data: { status, lastError: code, lastErrorAt: new Date(deps.now()), lastSyncAt: new Date(deps.now()), consecutiveFailures: failures, backoffUntil: new Date(deps.now() + wait) },
    }).catch(() => {});
    logger.warn(`work-sync: source ${sourceId} run failed: ${code}${retryAfterMs !== undefined ? ` (retry after ${Math.ceil(retryAfterMs / 1000)} s)` : ''} — next attempt in ${Math.ceil(wait / 1000)} s`);
    return { ...sum, outcome: code === 'throttled' ? 'backoff' : 'error', code };
  }
}

/** Admin / owner action: start a full re-crawl (every item re-enumerated, every ACL re-read; unchanged content is not re-downloaded). */
export async function requestRecrawl(sourceId: string): Promise<void> {
  const db = deps.db;
  await db.$transaction([
    db.workSyncSource.update({ where: { id: sourceId }, data: { phase: 'crawl', cursor: null, generation: { increment: 1 }, backoffUntil: null, consecutiveFailures: 0, lastAclSweepAt: null } }),
    db.workSyncItem.updateMany({ where: { sourceId, isFolder: false }, data: { needsAcl: true } }),
  ]);
}

/**
 * Re-apply a source's include / exclude rules to what is already indexed
 * (DB-only — called when an admin edits the rules). A file whose stored path
 * now fails is dropped from the index at once; a file a rule used to exclude is
 * queued for indexing.
 */
export async function reapplyPathRules(sourceId: string): Promise<{ excluded: number; requeued: number }> {
  const db = deps.db;
  const src = await db.workSyncSource.findUnique({ where: { id: sourceId }, select: { includePaths: true, excludePaths: true } });
  if (!src) return { excluded: 0, requeued: 0 };
  let excluded = 0;
  let requeued = 0;
  let cursor: string | undefined;
  for (;;) {
    const rows = await db.workSyncItem.findMany({
      where: { sourceId, isFolder: false, OR: [{ status: 'indexed' }, { status: 'pending' }, { status: 'skipped', skipReason: { in: ['excluded', 'path_unknown'] } }] },
      orderBy: { id: 'asc' },
      take: 500,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      select: { id: true, path: true, status: true, skipReason: true },
    });
    if (!rows.length) break;
    for (const r of rows) {
      const ok = pathAllowed(r.path ?? null, src.includePaths, src.excludePaths);
      if (!ok && (r.status === 'indexed' || r.status === 'pending')) {
        await db.$transaction([
          db.workSyncChunk.deleteMany({ where: { itemId: r.id } }),
          db.workSyncItem.update({ where: { id: r.id }, data: { status: 'skipped', skipReason: r.path === null ? 'path_unknown' : 'excluded', needsContent: false, chunkCount: 0 } }),
        ]);
        excluded += 1;
      } else if ((ok || r.path === null) && r.status === 'skipped') {
        await db.workSyncItem.update({ where: { id: r.id }, data: { status: 'pending', skipReason: null, needsContent: true, path: null } });
        requeued += 1;
      }
    }
    cursor = rows[rows.length - 1].id;
    if (rows.length < 500) break;
  }
  return { excluded, requeued };
}

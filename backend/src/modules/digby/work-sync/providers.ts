/**
 * AGT-8 — the two provider adapters behind the sync engine (docs/WORK_SYNC.md
 * "What we call, and why"). Verified against the vendor reference docs
 * (2026-11-20):
 *
 * MICROSOFT GRAPH v1.0
 *   - GET /drives/{id}/root/delta — enumerate, then incremental: follow
 *     `@odata.nextLink` until an `@odata.deltaLink`; later calls start from the
 *     deltaLink. Deleted items carry the `deleted` facet. An expired token is
 *     `410 Gone` (resyncChangesApplyDifferences / …UploadDifferences): we start a
 *     fresh enumeration and sweep what it no longer returns. Items are tracked
 *     BY ID (delta omits parentReference.path). Delegated least privilege:
 *     Files.Read (own drive) / Files.Read.All or Sites.Read.All (libraries).
 *   - GET /drives/{id}/items/{id}/permissions — the item's effective sharing
 *     permissions (direct + inherited). An owner sees every grant; a non-owner
 *     only the grants that apply to them — so an org source is connected by a
 *     library owner (a narrower view only ever hides files).
 *     The `Prefer: deltashowsharingchanges` header would flag permission-only
 *     changes, but it requires Sites.FullControl.All (application) — not
 *     requested. Without it, delta returns an item whose sharing changed
 *     (sharing info for changed items, inherited included), we re-read its
 *     permissions, and the periodic ACL sweep catches the rest.
 *   - GET /drives/{id}/items/{id}/content — 302 to a pre-authenticated URL,
 *     followed without the token (graph-client graphDownload).
 *   - GET /me/transitiveMemberOf (principals.service) — User.Read suffices
 *     for the signed-in user's own memberships.
 * GOOGLE DRIVE v3
 *   - changes.getStartPageToken + changes.list (pageToken, includeRemoved,
 *     supportsAllDrives, includeItemsFromAllDrives, driveId for a shared
 *     drive): `nextPageToken` while a page is incomplete, `newStartPageToken`
 *     at the end — neither expires. A start token only reports FUTURE changes,
 *     so the first pass takes the token, enumerates with files.list, then
 *     switches to changes.
 *   - permissions.list (supportsAllDrives, pageSize ≤ 100): type user | group |
 *     domain | anyone, emailAddress, domain, role, allowFileDiscovery, deleted,
 *     expirationTime.
 *   - files.get alt=media (binary) / files.export (Docs → text/plain, Slides →
 *     text/plain, Sheets → xlsx so every sheet is kept; export caps at 10 MB).
 *
 * Every call takes ids and returns metadata / bytes — nothing here logs a file
 * name or content.
 */

import { graphRequest, graphDownload, GraphApiError } from '../microsoft/graph-client';
import { DIRECTORY_API, DRIVE_API, googleRequest } from './google-http';
import { ProviderHttpError } from './errors';
import { GOOGLE_DOC, GOOGLE_FOLDER, GOOGLE_SHEET, GOOGLE_SLIDES, WORK_SYNC_LIMITS, isProvider, type WorkSyncKind, type WorkSyncProvider } from './work-sync-config';
import { confluenceAdapter, jiraAdapter, linearAdapter, notionAdapter } from './enterprise-providers';

export interface NormalizedItem {
  externalId: string;
  removed: boolean;
  isFolder: boolean;
  /** A drive root (no parent — the path anchor). */
  isRoot?: boolean;
  name: string;
  mimeType: string;
  sizeBytes: number;
  modifiedAt: Date | null;
  webUrl: string | null;
  parentExternalId: string | null;
  contentHash: string | null;
}

export interface PageResult {
  items: NormalizedItem[];
  /** The cursor to persist after this page (resumable). */
  cursor: string;
  /** The enumeration / delta is drained (persist and stop paging until the next run). */
  done: boolean;
}

/** What an adapter needs from the source row. */
export interface SourceRef {
  id: string;
  kind: WorkSyncKind;
  target: Record<string, unknown>;
  tenantKey: string | null;
}

export interface ResolvedTarget {
  target: Record<string, unknown>;
  tenantKey: string | null;
  /** Display label for the source (a drive / library / shared drive name). */
  name?: string;
}

export interface ProviderAdapter {
  /** Resolve the drive id, tenant / domain and (Graph) the drive's owning group, once per source. */
  resolveTarget(token: string, src: SourceRef): Promise<ResolvedTarget>;
  /** One page of the full enumeration (phase 'crawl'). `cursor` null = start. */
  crawlPage(token: string, src: SourceRef, cursor: string | null): Promise<PageResult>;
  /** One page of the incremental feed (phase 'delta'). */
  deltaPage(token: string, src: SourceRef, cursor: string): Promise<PageResult>;
  /** The item's raw permission list (paged here). */
  permissions(token: string, src: SourceRef, externalId: string): Promise<any[]>;
  /** One folder's metadata (path resolution when its row is unknown). null = gone. */
  folder(token: string, src: SourceRef, externalId: string): Promise<NormalizedItem | null>;
  /** The file's bytes (binary) or exported bytes (Google-native). */
  content(token: string, src: SourceRef, item: { externalId: string; mimeType: string }, maxBytes: number): Promise<{ bytes: Buffer; mimeType: string; name?: string }>;
}

// ── Cursor encoding (opaque JSON in work_sync_sources.cursor) ────────────────

export function encodeCursor(c: Record<string, string | null | undefined>): string {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(c)) if (typeof v === 'string' && v) out[k] = v;
  return JSON.stringify(out);
}
export function decodeCursor(raw: string | null | undefined): Record<string, string> {
  if (!raw) return {};
  try {
    const j = JSON.parse(raw);
    return j && typeof j === 'object' && !Array.isArray(j) ? (j as Record<string, string>) : {};
  } catch {
    return {};
  }
}

const str = (v: unknown): string => (typeof v === 'string' ? v : v == null ? '' : String(v));
const date = (v: unknown): Date | null => {
  const t = typeof v === 'string' ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? new Date(t) : null;
};

/** Normalize a Graph error into the engine's error (status + retry hint carried over). */
function graphErr(err: unknown): never {
  if (err instanceof GraphApiError) throw new ProviderHttpError(err.status, err.code, err.retryAfterMs);
  throw err;
}

// ── Microsoft ────────────────────────────────────────────────────────────────

const DELTA_SELECT = 'id,name,file,folder,root,package,deleted,size,parentReference,webUrl,lastModifiedDateTime,cTag,eTag';

/** A Graph access token's `tid` claim (work / school tokens are JWTs; consumer tokens are opaque → null). */
export function tenantFromAccessToken(token: string): string | null {
  const parts = String(token ?? '').split('.');
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return typeof payload?.tid === 'string' ? payload.tid : null;
  } catch {
    return null;
  }
}

export function normalizeDriveItem(it: any): NormalizedItem | null {
  if (!it || typeof it !== 'object' || !it.id) return null;
  const isRoot = !!it.root;
  const isFolder = isRoot || !!it.folder || !!it.package;
  const hashes = it.file?.hashes ?? {};
  const contentHash = str(hashes.quickXorHash || hashes.sha256Hash || hashes.sha1Hash || it.cTag) || (it.lastModifiedDateTime ? `${it.lastModifiedDateTime}:${it.size ?? 0}` : '');
  return {
    externalId: str(it.id),
    removed: !!it.deleted,
    isFolder,
    isRoot,
    name: isRoot ? '' : str(it.name),
    mimeType: isFolder ? 'folder' : str(it.file?.mimeType) || 'application/octet-stream',
    sizeBytes: Number.isFinite(Number(it.size)) ? Math.max(0, Math.floor(Number(it.size))) : 0,
    modifiedAt: date(it.lastModifiedDateTime),
    webUrl: typeof it.webUrl === 'string' && /^https:\/\//i.test(it.webUrl) ? it.webUrl : null,
    parentExternalId: it.parentReference?.id ? str(it.parentReference.id) : null,
    contentHash: contentHash || null,
  };
}

function driveIdOf(src: SourceRef): string {
  const d = str(src.target.driveId);
  if (!d) throw new ProviderHttpError(404, 'no_drive');
  return d;
}
const seg = (s: string) => encodeURIComponent(s);

export const microsoftAdapter: ProviderAdapter = {
  async resolveTarget(token, src) {
    try {
      const target = { ...src.target };
      // personal: the user's own OneDrive. org: the library named by driveId, else the site's default library.
      const path = src.kind === 'personal'
        ? '/me/drive'
        : target.driveId ? `/drives/${seg(str(target.driveId))}` : target.siteId ? `/sites/${seg(str(target.siteId))}/drive` : null;
      if (!path) throw new ProviderHttpError(404, 'no_drive');
      const d: any = await graphRequest(token, path, { operation: 'drive read', query: { $select: 'id,name,owner,webUrl' } });
      target.driveId = str(d?.id);
      // A group-connected SharePoint site's library is owned by its Microsoft 365 group (site-group mapping, acl.ts).
      target.driveOwnerGroupId = d?.owner?.group?.id ? str(d.owner.group.id) : null;
      const name = str(d?.name) || undefined;
      if (!target.driveId) throw new ProviderHttpError(404, 'no_drive');
      let tenantKey = src.tenantKey ?? tenantFromAccessToken(token);
      if (!tenantKey && src.kind === 'org') {
        try {
          const org: any = await graphRequest(token, '/organization', { operation: 'tenant read', query: { $select: 'id' }, maxRetries: 1 });
          tenantKey = str(org?.value?.[0]?.id) || null;
        } catch { tenantKey = null; }
      }
      return { target, tenantKey, name };
    } catch (err) { return graphErr(err); }
  },

  async crawlPage(token, src, cursor) {
    const c = decodeCursor(cursor);
    return msDeltaPage(token, c.next || `/drives/${seg(driveIdOf(src))}/root/delta`);
  },

  async deltaPage(token, _src, cursor) {
    const c = decodeCursor(cursor);
    if (!c.next) throw new ProviderHttpError(410, 'no_cursor');
    return msDeltaPage(token, c.next);
  },

  async permissions(token, src, externalId) {
    try {
      const out: any[] = [];
      let next: string | undefined = `/drives/${seg(driveIdOf(src))}/items/${seg(externalId)}/permissions`;
      for (let pages = 0; next && pages < 10; pages++) {
        const page: any = await graphRequest(token, next, { operation: 'permissions read' });
        if (Array.isArray(page?.value)) out.push(...page.value);
        next = typeof page?.['@odata.nextLink'] === 'string' ? page['@odata.nextLink'] : undefined;
      }
      return out;
    } catch (err) { return graphErr(err); }
  },

  async folder(token, src, externalId) {
    try {
      const it: any = await graphRequest(token, `/drives/${seg(driveIdOf(src))}/items/${seg(externalId)}`, { operation: 'folder read', query: { $select: 'id,name,root,folder,package,parentReference,webUrl' } });
      return normalizeDriveItem(it);
    } catch (err) {
      if (err instanceof GraphApiError && err.status === 404) return null;
      return graphErr(err);
    }
  },

  async content(token, src, item, maxBytes) {
    try {
      const bytes = await graphDownload(token, `/drives/${seg(driveIdOf(src))}/items/${seg(item.externalId)}/content`, { operation: 'file download', maxBytes });
      return { bytes, mimeType: item.mimeType };
    } catch (err) { return graphErr(err); }
  },
};

async function msDeltaPage(token: string, url: string): Promise<PageResult> {
  try {
    const isAbsolute = /^https?:\/\//i.test(url);
    const page: any = await graphRequest(token, url, {
      operation: 'drive delta',
      query: isAbsolute ? undefined : { $select: DELTA_SELECT, $top: WORK_SYNC_LIMITS.pageSize },
    });
    const items = (Array.isArray(page?.value) ? page.value : []).map(normalizeDriveItem).filter(Boolean) as NormalizedItem[];
    const nextLink = typeof page?.['@odata.nextLink'] === 'string' ? page['@odata.nextLink'] : null;
    const deltaLink = typeof page?.['@odata.deltaLink'] === 'string' ? page['@odata.deltaLink'] : null;
    if (nextLink) return { items, cursor: encodeCursor({ next: nextLink }), done: false };
    if (deltaLink) return { items, cursor: encodeCursor({ next: deltaLink }), done: true };
    throw new ProviderHttpError(502, 'no_link');
  } catch (err) { return graphErr(err); }
}

// ── Google ───────────────────────────────────────────────────────────────────

const FILE_FIELDS = 'id,name,mimeType,size,modifiedTime,webViewLink,parents,md5Checksum,version,ownedByMe,trashed,driveId';

export function normalizeDriveFile(f: any, opts: { personal: boolean } = { personal: false }): NormalizedItem | null {
  if (!f || typeof f !== 'object' || !f.id) return null;
  const isFolder = f.mimeType === GOOGLE_FOLDER;
  // Personal sync covers the files the user OWNS; a file that left their ownership leaves the index.
  const removed = f.trashed === true || (opts.personal && f.ownedByMe === false && !isFolder);
  return {
    externalId: str(f.id),
    removed,
    isFolder,
    isRoot: isFolder && (!Array.isArray(f.parents) || f.parents.length === 0),
    name: str(f.name),
    mimeType: str(f.mimeType) || 'application/octet-stream',
    sizeBytes: Number.isFinite(Number(f.size)) ? Math.max(0, Math.floor(Number(f.size))) : 0,
    modifiedAt: date(f.modifiedTime),
    webUrl: typeof f.webViewLink === 'string' && /^https:\/\//i.test(f.webViewLink) ? f.webViewLink : null,
    parentExternalId: Array.isArray(f.parents) && f.parents.length ? str(f.parents[0]) : null,
    contentHash: str(f.md5Checksum || f.version || f.modifiedTime) || null,
  };
}

function sharedDriveId(src: SourceRef): string | null {
  return src.kind === 'org' ? str(src.target.sharedDriveId) || null : null;
}

function driveScope(src: SourceRef): Record<string, string | boolean> {
  const d = sharedDriveId(src);
  return d ? { driveId: d, includeItemsFromAllDrives: true, supportsAllDrives: true } : { supportsAllDrives: true };
}

const EXPORT_AS: Readonly<Record<string, string>> = Object.freeze({
  [GOOGLE_DOC]: 'text/plain',
  [GOOGLE_SLIDES]: 'text/plain',
  [GOOGLE_SHEET]: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
});
/** Drive's export limit (files.export): exported content is capped at 10 MB. */
export const GOOGLE_EXPORT_MAX_BYTES = 10 * 1024 * 1024;

export const googleAdapter: ProviderAdapter = {
  async resolveTarget(token, src) {
    const target = { ...src.target };
    let name: string | undefined;
    const d = sharedDriveId(src);
    if (src.kind === 'org') {
      if (!d) throw new ProviderHttpError(404, 'no_drive');
      const drive: any = await googleRequest(token, `${DRIVE_API}/drives/${seg(d)}`, { query: { fields: 'id,name' } });
      name = str(drive?.name) || undefined;
    }
    let tenantKey = src.tenantKey;
    if (!tenantKey && src.kind === 'org') {
      // The connecting account's Workspace domain (the anyone-with-link scope). about.get carries the user's address.
      const about: any = await googleRequest(token, `${DRIVE_API}/about`, { query: { fields: 'user(emailAddress)' } });
      const email = str(about?.user?.emailAddress).toLowerCase();
      tenantKey = email.includes('@') ? email.slice(email.lastIndexOf('@') + 1) : null;
    }
    return { target, tenantKey, name };
  },

  async crawlPage(token, src, cursor) {
    const c = decodeCursor(cursor);
    let start = c.start;
    if (!start) {
      // Take the start token BEFORE enumerating: every change after this point is replayed by the delta phase.
      const t: any = await googleRequest(token, `${DRIVE_API}/changes/startPageToken`, { query: { ...driveScope(src) } });
      start = str(t?.startPageToken);
      if (!start) throw new ProviderHttpError(502, 'no_start_token');
    }
    const d = sharedDriveId(src);
    const page: any = await googleRequest(token, `${DRIVE_API}/files`, {
      query: {
        pageSize: WORK_SYNC_LIMITS.pageSize,
        pageToken: c.files || undefined,
        fields: `nextPageToken,files(${FILE_FIELDS})`,
        q: d ? 'trashed = false' : "'me' in owners and trashed = false",
        corpora: d ? 'drive' : 'user',
        ...driveScope(src),
      },
    });
    const items = (Array.isArray(page?.files) ? page.files : []).map((f: any) => normalizeDriveFile(f, { personal: src.kind === 'personal' })).filter(Boolean) as NormalizedItem[];
    const nextFiles = str(page?.nextPageToken);
    if (nextFiles) return { items, cursor: encodeCursor({ start, files: nextFiles }), done: false };
    return { items, cursor: encodeCursor({ page: start }), done: true };
  },

  async deltaPage(token, src, cursor) {
    const c = decodeCursor(cursor);
    if (!c.page) throw new ProviderHttpError(410, 'no_cursor');
    const page: any = await googleRequest(token, `${DRIVE_API}/changes`, {
      query: {
        pageToken: c.page,
        pageSize: WORK_SYNC_LIMITS.pageSize,
        includeRemoved: true,
        spaces: 'drive',
        fields: `nextPageToken,newStartPageToken,changes(changeType,removed,fileId,file(${FILE_FIELDS}))`,
        ...(sharedDriveId(src) ? {} : { restrictToMyDrive: true }),
        ...driveScope(src),
      },
    });
    const items: NormalizedItem[] = [];
    for (const ch of Array.isArray(page?.changes) ? page.changes : []) {
      if (ch?.changeType && ch.changeType !== 'file') continue;
      const fileId = str(ch?.fileId || ch?.file?.id);
      if (!fileId) continue;
      if (ch.removed === true || !ch.file) {
        items.push({ externalId: fileId, removed: true, isFolder: false, name: '', mimeType: '', sizeBytes: 0, modifiedAt: null, webUrl: null, parentExternalId: null, contentHash: null });
        continue;
      }
      const n = normalizeDriveFile(ch.file, { personal: src.kind === 'personal' });
      if (n) items.push(n);
    }
    const next = str(page?.nextPageToken);
    if (next) return { items, cursor: encodeCursor({ page: next }), done: false };
    const fresh = str(page?.newStartPageToken);
    if (!fresh) throw new ProviderHttpError(502, 'no_start_token');
    return { items, cursor: encodeCursor({ page: fresh }), done: true };
  },

  async permissions(token, _src, externalId) {
    const out: any[] = [];
    let pageToken: string | undefined;
    for (let pages = 0; pages < 10; pages++) {
      const page: any = await googleRequest(token, `${DRIVE_API}/files/${seg(externalId)}/permissions`, {
        query: {
          supportsAllDrives: true,
          pageSize: 100,
          pageToken,
          fields: 'nextPageToken,permissions(id,type,emailAddress,domain,role,allowFileDiscovery,deleted,expirationTime,view)',
        },
      });
      if (Array.isArray(page?.permissions)) out.push(...page.permissions);
      pageToken = str(page?.nextPageToken) || undefined;
      if (!pageToken) break;
    }
    return out;
  },

  async folder(token, src, externalId) {
    try {
      const f: any = await googleRequest(token, `${DRIVE_API}/files/${seg(externalId)}`, { query: { fields: FILE_FIELDS, supportsAllDrives: true } });
      return normalizeDriveFile(f, { personal: false });
    } catch (err) {
      if (err instanceof ProviderHttpError && err.status === 404) return null;
      throw err;
    }
  },

  async content(token, _src, item, maxBytes) {
    const exportAs = EXPORT_AS[item.mimeType];
    if (exportAs) {
      const bytes = await googleRequest<Buffer>(token, `${DRIVE_API}/files/${seg(item.externalId)}/export`, { query: { mimeType: exportAs }, as: 'buffer', maxBytes: Math.min(maxBytes, GOOGLE_EXPORT_MAX_BYTES) });
      return { bytes, mimeType: exportAs };
    }
    const bytes = await googleRequest<Buffer>(token, `${DRIVE_API}/files/${seg(item.externalId)}`, { query: { alt: 'media', supportsAllDrives: true }, as: 'buffer', maxBytes });
    return { bytes, mimeType: item.mimeType };
  },
};

/** Google Directory: the groups an address (a user OR a group) is a member of — one page set, ids → addresses. */
export async function directoryGroupsOf(token: string, memberKey: string): Promise<string[]> {
  const out: string[] = [];
  let pageToken: string | undefined;
  for (let pages = 0; pages < 10; pages++) {
    const page: any = await googleRequest(token, `${DIRECTORY_API}/groups`, { query: { userKey: memberKey, maxResults: 200, pageToken, fields: 'nextPageToken,groups(email)' } });
    for (const g of Array.isArray(page?.groups) ? page.groups : []) if (typeof g?.email === 'string') out.push(g.email.toLowerCase());
    pageToken = str(page?.nextPageToken) || undefined;
    if (!pageToken) break;
  }
  return out;
}

/** Extensible Work-Sync provider registry (SOTA Phase 5C): Microsoft, Google, Jira, Confluence, Notion, Linear. */
export const providerRegistry = new Map<WorkSyncProvider, ProviderAdapter>([
  ['microsoft', microsoftAdapter],
  ['google', googleAdapter],
  ['jira', jiraAdapter],
  ['confluence', confluenceAdapter],
  ['notion', notionAdapter],
  ['linear', linearAdapter],
]);

export function registerProviderAdapter(provider: WorkSyncProvider, adapter: ProviderAdapter): void {
  providerRegistry.set(provider, adapter);
}

export function registeredProviders(): WorkSyncProvider[] {
  return [...providerRegistry.keys()];
}

export function adapterFor(provider: string): ProviderAdapter {
  if (isProvider(provider)) {
    const hit = providerRegistry.get(provider);
    if (hit) return hit;
  }
  return microsoftAdapter;
}

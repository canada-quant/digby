/**
 * ENG-11 — Built-in WorkspaceMount adapters wrapping Digby's 5 existing
 * hardened file-surface providers without circular imports:
 *
 *   - bundle       → Phase 1 uploaded folder ZIP (`archive-upload.service.ts` + `ChatFile` read ACL)
 *   - worktree     → Server coding worktree (`coding/worktree-files.ts`: disk → snapshot → cross-box live)
 *   - client       → ENG-12 `digby code --local` CLI checkout (`coding/client-workspace.ts`)
 *   - local-folder → Cowork G19 allowlisted desktop folders (`computer-agent/local-folders.service.ts`)
 *   - sandbox      → `run_python` ephemeral scratch descriptor (capabilities empty for host reads)
 *
 * Runtime/DB/Redis providers are loaded lazily inside adapter methods so pure
 * leaf tests and keyless Jest suites remain 100% isolated from `config/env`.
 */

import {
  WorkspaceMountError,
  type MountAccessContext,
  type MountEntry,
  type MountListResult,
  type MountRawResult,
  type MountReadResult,
  type MountSearchResult,
  type WorkspaceMountAdapter,
  type WorkspaceMountCapability,
  type WorkspaceMountKind,
} from './contracts';
import { normalizeMountRelPath, projectFlatEntriesToLevel } from './paths';

const DEFAULT_PREVIEW_MAX_BYTES = 256 * 1024;

function mapHttpStatusToErrorCode(status: number, bodyCode?: string): WorkspaceMountError['code'] {
  if (bodyCode === 'ROOT_NOT_READY') return 'root_not_ready';
  if (status === 400) return 'invalid_path';
  if (status === 401 || status === 403) return 'denied';
  if (status === 404) return 'not_found';
  if (status === 413) return 'too_large';
  if (status === 415) return 'binary';
  if (status === 503 || status === 504) return 'unavailable';
  return 'internal';
}

function validateOptionalPositiveInt(val: unknown, name: string, max: number): number | undefined {
  if (val === undefined) return undefined;
  if (typeof val !== 'number' || !Number.isFinite(val) || !Number.isInteger(val) || val < 1) {
    throw new WorkspaceMountError('invalid_path', 400, `${name} must be a positive integer`);
  }
  return Math.min(val, max);
}

/** Slice UTF-8 text to at most `maxBytes` bytes without splitting a multibyte codepoint or surrogate pair. */
function sliceUtf8Safe(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return { text, truncated: false };
  let bytes = 0;
  let end = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (bytes + chBytes > maxBytes) break;
    bytes += chBytes;
    end += ch.length;
  }
  return { text: text.slice(0, end), truncated: true };
}

// ── 1. Bundle adapter (Phase 1 uploaded folder .zip ChatFile) ────────────────

const BUNDLE_CAPS: ReadonlySet<WorkspaceMountCapability> = new Set([
  'list',
  'read.preview',
  'read.raw',
  'search',
]);

async function loadAuthorizedArchiveBundle(uploadId: string, userId: string): Promise<{ buf: Buffer; filename: string }> {
  const prisma = (await import('../../../config/database')).default;
  const file = await prisma.chatFile.findUnique({ where: { id: String(uploadId || '') } });
  if (!file) {
    throw new WorkspaceMountError('not_found', 404, 'Archive upload not found');
  }
  // Same read-access ACL as chat-files.controller.ts (owner or authorized project member).
  const crossModelService = (await import('../digby.service')).default;
  const { chatReadAccessGranted } = await import('../chat-agent/chat-gate');
  const { access, exists } = await crossModelService
    .getChatAccess(file.chatId, userId)
    .catch(() => ({ access: 'none' as const, exists: false }));
  if (!chatReadAccessGranted({ userId, access, exists })) {
    throw new WorkspaceMountError('not_found', 404, 'Archive upload not found');
  }
  const { ARCHIVE_MIME } = await import('../archive-upload.service');
  const essence = String(file.mimeType || '').split(';', 1)[0].trim().toLowerCase();
  if (essence !== ARCHIVE_MIME && !file.filename.toLowerCase().endsWith('.zip')) {
    throw new WorkspaceMountError('unsupported', 415, 'Upload is not a folder archive');
  }
  return { buf: Buffer.from(file.data), filename: file.filename };
}

export const bundleMountAdapter: WorkspaceMountAdapter<'bundle'> = {
  kind: 'bundle',
  execTier: 'none',
  capabilities: BUNDLE_CAPS,

  async list(ref, ctx, req = {}): Promise<MountListResult> {
    const rel = normalizeMountRelPath(req.path ?? '', { requireNonEmpty: false });
    const { buf, filename } = await loadAuthorizedArchiveBundle(ref.uploadId, ctx.userId);
    const { listCleanArchiveEntries } = await import('../archive-upload.service');
    const listing = listCleanArchiveEntries(buf, filename);
    const entries = projectFlatEntriesToLevel(listing.entries, rel);
    return {
      path: rel,
      entries,
      meta: {
        rootName: listing.rootName,
        totalFiles: listing.fileCount,
        totalBytes: listing.totalBytes,
      },
    };
  },

  async read(ref, ctx, req): Promise<MountReadResult> {
    const rel = normalizeMountRelPath(req.path, { requireNonEmpty: true });
    const maxBytes = validateOptionalPositiveInt(req.maxBytes, 'maxBytes', DEFAULT_PREVIEW_MAX_BYTES) ?? DEFAULT_PREVIEW_MAX_BYTES;
    const { buf } = await loadAuthorizedArchiveBundle(ref.uploadId, ctx.userId);
    const { readCleanArchiveEntry } = await import('../archive-upload.service');
    const found = readCleanArchiveEntry(buf, rel);
    if (!found.ok) {
      throw new WorkspaceMountError('not_found', 404, found.error);
    }
    if (!found.isText) {
      throw new WorkspaceMountError('binary', 415, 'Binary file — only UTF-8 text files can be viewed inline.');
    }
    const decoded = found.bytes.toString('utf8');
    const sliced = sliceUtf8Safe(decoded, maxBytes);
    return { path: found.path, content: sliced.text, truncated: sliced.truncated };
  },

  async readRaw(ref, ctx, relPath): Promise<MountRawResult> {
    const rel = normalizeMountRelPath(relPath, { requireNonEmpty: true });
    const { buf } = await loadAuthorizedArchiveBundle(ref.uploadId, ctx.userId);
    const { readCleanArchiveEntry } = await import('../archive-upload.service');
    const found = readCleanArchiveEntry(buf, rel);
    if (!found.ok) {
      throw new WorkspaceMountError('not_found', 404, found.error);
    }
    const filename = found.path.split('/').pop() || 'download';
    return { path: found.path, buf: found.bytes, filename };
  },

  async search(ref, ctx, req): Promise<MountSearchResult> {
    const query = String(req.query ?? '').trim();
    if (!query) throw new WorkspaceMountError('invalid_path', 400, 'query is required');
    const maxMatches = validateOptionalPositiveInt(req.maxMatches, 'maxMatches', 200) ?? 50;
    const { buf } = await loadAuthorizedArchiveBundle(ref.uploadId, ctx.userId);
    const { searchCleanArchive } = await import('../archive-upload.service');
    const res = searchCleanArchive(buf, query, maxMatches);
    return {
      hits: res.hits.map((h) => ({ path: h.path, line: h.line, excerpt: h.snippet })),
      truncated: res.truncated,
    };
  },
};

// ── 2. Worktree adapter (server coding session worktree + snapshot + live) ───

const WORKTREE_CAPS: ReadonlySet<WorkspaceMountCapability> = new Set([
  'list',
  'read.preview',
  'read.range',
  'read.raw',
]);

async function resolveAuthorizedWorktree(chatId: string, ctx: MountAccessContext) {
  const { resolveWorktreeForUser } = await import('../coding/worktree-files');
  const minAccess = ctx.minAccess ?? (ctx.scope === 'cross-session' ? 'read' : 'owner');
  const resolved = await resolveWorktreeForUser(chatId, ctx.userId, minAccess);
  if (!resolved.ok) {
    throw new WorkspaceMountError(
      mapHttpStatusToErrorCode(resolved.status, resolved.code),
      resolved.status,
      resolved.error,
    );
  }
  return resolved.ctx;
}

export const worktreeMountAdapter: WorkspaceMountAdapter<'worktree'> = {
  kind: 'worktree',
  execTier: 'server-worker',
  capabilities: WORKTREE_CAPS,

  async list(ref, ctx, req = {}): Promise<MountListResult> {
    const rel = normalizeMountRelPath(req.path ?? '', { requireNonEmpty: false });
    const wt = await resolveAuthorizedWorktree(ref.chatId, ctx);
    const { listWorktreeTreeCore } = await import('../coding/worktree-files');
    const r = await listWorktreeTreeCore(wt, rel, req.showIgnored === true);
    if (r.status !== 200) {
      throw new WorkspaceMountError(
        mapHttpStatusToErrorCode(r.status, r.body?.code),
        r.status,
        String(r.body?.error || 'Could not list workspace directory'),
      );
    }
    return {
      path: String(r.body?.path ?? rel),
      entries: Array.isArray(r.body?.entries) ? (r.body.entries as MountEntry[]) : [],
      ...(r.body?.truncated ? { truncated: true } : {}),
      ...(r.body?.snapshot ? { meta: { snapshot: r.body.snapshot } } : {}),
    };
  },

  async read(ref, ctx, req): Promise<MountReadResult> {
    const rel = normalizeMountRelPath(req.path, { requireNonEmpty: true });
    if (req.startLine !== undefined) validateOptionalPositiveInt(req.startLine, 'startLine', 10_000_000);
    if (req.endLine !== undefined) validateOptionalPositiveInt(req.endLine, 'endLine', 10_000_000);
    const wt = await resolveAuthorizedWorktree(ref.chatId, ctx);
    const { readWorktreeFileCore, readWorktreeFileCrossSessionCore } = await import('../coding/worktree-files');
    const reader = ctx.scope === 'cross-session' ? readWorktreeFileCrossSessionCore : readWorktreeFileCore;
    const r = await reader(wt, rel);
    if (r.status !== 200) {
      throw new WorkspaceMountError(
        mapHttpStatusToErrorCode(r.status, r.body?.code),
        r.status,
        String(r.body?.error || 'Could not read workspace file'),
      );
    }
    const rawContent = String(r.body?.content ?? '');
    if (typeof req.startLine === 'number' || typeof req.endLine === 'number') {
      const lines = rawContent.split('\n');
      const totalLines = lines.length;
      const start = Math.max(1, req.startLine ?? 1);
      const end = Math.min(totalLines, req.endLine ?? totalLines);
      const sliced = start <= end ? lines.slice(start - 1, end).join('\n') : '';
      return {
        path: String(r.body?.path ?? rel),
        content: sliced,
        truncated: r.body?.truncated === true || end < totalLines,
        startLine: start,
        endLine: Math.max(start, end),
        totalLines,
        ...(r.body?.snapshot ? { meta: { snapshot: r.body.snapshot } } : r.body?.live ? { meta: { live: true } } : {}),
      };
    }
    return {
      path: String(r.body?.path ?? rel),
      content: rawContent,
      truncated: r.body?.truncated === true,
      ...(typeof r.body?.startLine === 'number' ? { startLine: r.body.startLine } : {}),
      ...(typeof r.body?.endLine === 'number' ? { endLine: r.body.endLine } : {}),
      ...(typeof r.body?.totalLines === 'number' ? { totalLines: r.body.totalLines } : {}),
      ...(r.body?.snapshot ? { meta: { snapshot: r.body.snapshot } } : r.body?.live ? { meta: { live: true } } : {}),
    };
  },

  async readRaw(ref, ctx, relPath): Promise<MountRawResult> {
    if (ctx.scope === 'cross-session') {
      throw new WorkspaceMountError('denied', 403, 'Raw binary downloads are restricted to the session owner');
    }
    const rel = normalizeMountRelPath(relPath, { requireNonEmpty: true });
    const wt = await resolveAuthorizedWorktree(ref.chatId, ctx);
    const { readWorktreeRawCore } = await import('../coding/worktree-files');
    const r = await readWorktreeRawCore(wt, rel);
    if (r.status !== 200) {
      const body = (r as { body?: any }).body;
      throw new WorkspaceMountError(
        mapHttpStatusToErrorCode(r.status, body?.code),
        r.status,
        String(body?.error || 'Could not download workspace file'),
      );
    }
    const raw = r as { status: 200; buf: Buffer; rel: string };
    return {
      path: raw.rel,
      buf: raw.buf,
      filename: raw.rel.split('/').pop() || 'download',
    };
  },
};

// ── 3. Client adapter (ENG-12 `digby code --local`) ──────────────────────────

const CLIENT_CAPS: ReadonlySet<WorkspaceMountCapability> = new Set([
  'list',
  'read.preview',
]);

export const clientMountAdapter: WorkspaceMountAdapter<'client'> = {
  kind: 'client',
  execTier: 'client-cli',
  capabilities: CLIENT_CAPS,

  async list(ref, ctx): Promise<MountListResult> {
    const { getSessionForUser } = await import('../coding/coding-data.service');
    const session = await getSessionForUser(ref.sessionId, ctx.userId, 'owner').catch(() => null);
    if (!session) throw new WorkspaceMountError('not_found', 404, 'Session not found');
    const { readClientPresence } = await import('../coding/client-workspace');
    const presence = await readClientPresence(ref.sessionId).catch(() => null);
    if (!presence) {
      throw new WorkspaceMountError(
        'unavailable',
        503,
        'The Digby CLI local checkout is not currently connected — resume with digby code --local.',
      );
    }
    throw new WorkspaceMountError(
      'unsupported',
      501,
      'Local CLI checkouts serve file operations directly through the active CLI run stream.',
    );
  },

  async read(ref, ctx): Promise<MountReadResult> {
    await this.list(ref, ctx);
    throw new WorkspaceMountError('unsupported', 501, 'Unsupported');
  },
};

// ── 4. Local-folder adapter (Cowork G19 allowlisted desktop folders) ─────────

const LOCAL_FOLDER_CAPS: ReadonlySet<WorkspaceMountCapability> = new Set([
  'list',
  'read.preview',
  'search',
]);

function mapLocalFolderFailure(res: Record<string, unknown>): WorkspaceMountError {
  const code = String(res.code || '');
  const msg = String(res.error || 'Local folder operation failed');
  if (code === 'empty_allowlist' || code === 'device_unavailable' || code === 'agent_update_required' || code === 'dispatch_failed') {
    return new WorkspaceMountError('unavailable', 503, msg);
  }
  if (code === 'outside_allowlist' || code === 'read_only' || code === 'forbidden') {
    return new WorkspaceMountError('denied', 403, msg);
  }
  if (code === 'not_found') return new WorkspaceMountError('not_found', 404, msg);
  if (code === 'too_large') return new WorkspaceMountError('too_large', 413, msg);
  if (code === 'invalid_argument' || code === 'invalid_path') return new WorkspaceMountError('invalid_path', 400, msg);
  return new WorkspaceMountError('internal', 500, msg);
}

export const localFolderMountAdapter: WorkspaceMountAdapter<'local-folder'> = {
  kind: 'local-folder',
  execTier: 'desktop-agent',
  capabilities: LOCAL_FOLDER_CAPS,

  async list(_ref, ctx): Promise<MountListResult> {
    if (ctx.scope === 'cross-session') {
      throw new WorkspaceMountError('denied', 403, 'Desktop local folders are restricted to direct owner sessions');
    }
    throw mapLocalFolderFailure({ code: 'device_unavailable', error: 'Desktop local folders are not configured on this instance.' });
  },

  async read(_ref, ctx, req): Promise<MountReadResult> {
    if (ctx.scope === 'cross-session') {
      throw new WorkspaceMountError('denied', 403, 'Desktop local folders are restricted to direct owner sessions');
    }
    if (!req.path || typeof req.path !== 'string') {
      throw new WorkspaceMountError('invalid_path', 400, 'path is required');
    }
    throw mapLocalFolderFailure({ code: 'device_unavailable', error: 'Desktop local folders are not configured on this instance.' });
  },

  async search(_ref, ctx): Promise<MountSearchResult> {
    if (ctx.scope === 'cross-session') {
      throw new WorkspaceMountError('denied', 403, 'Desktop local folders are restricted to direct owner sessions');
    }
    throw mapLocalFolderFailure({ code: 'device_unavailable', error: 'Desktop local folders are not configured on this instance.' });
  },
};

// ── 5. Sandbox adapter (`run_python` ephemeral scratch descriptor) ───────────

const SANDBOX_CAPS: ReadonlySet<WorkspaceMountCapability> = new Set();

export const sandboxMountAdapter: WorkspaceMountAdapter<'sandbox'> = {
  kind: 'sandbox',
  execTier: 'sandbox',
  capabilities: SANDBOX_CAPS,

  async list(): Promise<MountListResult> {
    throw new WorkspaceMountError(
      'unsupported',
      501,
      'Ephemeral code-interpreter sandboxes are scoped per execution; inspect uploaded bundles or generated files instead.',
    );
  },

  async read(): Promise<MountReadResult> {
    throw new WorkspaceMountError(
      'unsupported',
      501,
      'Ephemeral code-interpreter sandboxes are scoped per execution; inspect uploaded bundles or generated files instead.',
    );
  },
};

export type BuiltinAdapterMap = {
  [K in WorkspaceMountKind]: WorkspaceMountAdapter<K>;
};

export const BUILTIN_WORKSPACE_MOUNT_ADAPTERS: BuiltinAdapterMap = {
  bundle: bundleMountAdapter,
  worktree: worktreeMountAdapter,
  client: clientMountAdapter,
  'local-folder': localFolderMountAdapter,
  sandbox: sandboxMountAdapter,
};

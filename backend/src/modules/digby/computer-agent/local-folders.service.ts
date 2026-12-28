/**
 * Scoped Local-Folder Access ("Cowork Mode" — G19) service & broker relay.
 *
 * Persists each user's allowlisted local folder configuration in
 * `context-store.ts` under namespace `['cowork-local-folders', 'user', userId]`
 * (key `'config'`), with ZERO Prisma schema changes.
 *
 * Default allowlist is ALWAYS EMPTY (`[]`). Every operation validates:
 *  1. Non-empty allowlist for the caller (and target device if scoped);
 *  2. Paired desktop agent online & computer-capable (`selectComputerDriver`);
 *  3. Backend fail-closed lexical guard (`validateLocalPathLexical` + byte/entry caps);
 *  4. Per-dispatch HMAC-SHA256 allowlist signature bound to the paired agent's
 *     `tokenHash` so the Mac/Windows agent cryptographically verifies the
 *     allowlist before enforcing its own `fs.realpathSync` disk guard.
 */

import { randomUUID } from 'crypto';
import { AppError } from '../../../middleware/app-error';
import logger from '../../../utils/logger';
import { storeGet, storePut } from '../memory/context-store';
import { agentBroker } from '../imessage/agent-link';
import { getAgentTokenHash, listAgents, type IMessageAgentRow } from '../imessage/imessage.service';
import { selectComputerDriver } from './driver';
import {
  MAX_ALLOWED_FOLDERS,
  MAX_LIST_ENTRIES,
  MAX_READ_BYTES,
  MAX_SEARCH_MATCHES,
  MAX_WRITE_BYTES,
  inferAllowedFolderPlatform,
  signLocalFoldersAllowlist,
  validateAllowedFolderPath,
  validateLocalPathLexical,
  type AllowedLocalFolder,
  type LocalFileOperation,
  type LocalFolderAccessMode,
  type WireAllowedFolder,
} from './local-files-guard';

export const LOCAL_FOLDERS_STORE_KEY = 'config';
export const LOCAL_FILE_OP_TIMEOUT_MS = 30_000;

export function localFoldersNamespace(userId: string): string[] {
  return ['cowork-local-folders', 'user', userId];
}

interface StoredLocalFolders {
  folders?: unknown;
}

export interface AddLocalFolderInput {
  path: string;
  label?: string;
  mode?: LocalFolderAccessMode;
  deviceId?: string | null;
}

function sanitizeStoredFolder(raw: unknown): AllowedLocalFolder | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || !r.id.trim()) return null;
  const valid = validateAllowedFolderPath(r.path);
  if (!valid.ok) return null;
  const mode: LocalFolderAccessMode = r.mode === 'read_write' ? 'read_write' : 'read_only';
  const label = typeof r.label === 'string' && r.label.trim() ? r.label.trim().slice(0, 80) : undefined;
  const deviceId = typeof r.deviceId === 'string' && r.deviceId.trim() ? r.deviceId.trim().slice(0, 120) : null;
  const createdAt = typeof r.createdAt === 'string' && r.createdAt ? r.createdAt : new Date().toISOString();
  return {
    id: r.id.trim(),
    path: valid.normalizedPath,
    ...(label ? { label } : {}),
    mode,
    deviceId,
    createdAt,
  };
}

/** List the caller's configured allowed local folders (empty array by default). */
export async function listAllowedLocalFolders(userId: string): Promise<AllowedLocalFolder[]> {
  const row = await storeGet<StoredLocalFolders>(localFoldersNamespace(userId), LOCAL_FOLDERS_STORE_KEY);
  if (!row || !Array.isArray(row.folders)) return [];
  const clean: AllowedLocalFolder[] = [];
  for (const item of row.folders) {
    const f = sanitizeStoredFolder(item);
    if (f) clean.push(f);
    if (clean.length >= MAX_ALLOWED_FOLDERS) break;
  }
  return clean;
}

async function saveAllowedLocalFolders(userId: string, folders: AllowedLocalFolder[]): Promise<void> {
  await storePut(localFoldersNamespace(userId), LOCAL_FOLDERS_STORE_KEY, {
    folders: folders.slice(0, MAX_ALLOWED_FOLDERS),
  });
}

function pathKeyForDedup(normalizedPath: string, style: 'posix' | 'windows', deviceId: string | null): string {
  const p = style === 'windows' ? normalizedPath.toLowerCase() : normalizedPath;
  return `${deviceId ? deviceId.toLowerCase() : '*'}::${p}`;
}

/** Add a validated allowed local folder to the user's Cowork allowlist. */
export async function addAllowedLocalFolder(
  userId: string,
  input: AddLocalFolderInput,
): Promise<AllowedLocalFolder> {
  const valid = validateAllowedFolderPath(input.path);
  if (!valid.ok) {
    throw new AppError(400, valid.error);
  }

  const mode: LocalFolderAccessMode = input.mode === 'read_write' ? 'read_write' : 'read_only';
  const label = typeof input.label === 'string' && input.label.trim() ? input.label.trim().slice(0, 80) : undefined;
  const deviceId = typeof input.deviceId === 'string' && input.deviceId.trim() ? input.deviceId.trim().slice(0, 120) : null;

  const existing = await listAllowedLocalFolders(userId);
  if (existing.length >= MAX_ALLOWED_FOLDERS) {
    throw new AppError(400, `You can configure at most ${MAX_ALLOWED_FOLDERS} allowed local folders.`);
  }

  const newKey = pathKeyForDedup(valid.normalizedPath, valid.style, deviceId);
  const dup = existing.find((f) => {
    const vf = validateAllowedFolderPath(f.path);
    if (!vf.ok) return false;
    return pathKeyForDedup(vf.normalizedPath, vf.style, f.deviceId ?? null) === newKey;
  });
  if (dup) {
    throw new AppError(409, `Folder "${valid.normalizedPath}" is already in your allowed local folders.`);
  }

  const folder: AllowedLocalFolder = {
    id: randomUUID(),
    path: valid.normalizedPath,
    ...(label ? { label } : {}),
    mode,
    deviceId,
    createdAt: new Date().toISOString(),
  };

  await saveAllowedLocalFolders(userId, [...existing, folder]);
  return folder;
}

/** Remove an allowed local folder by id (strictly scoped to caller's userId). */
export async function removeAllowedLocalFolder(
  userId: string,
  folderId: string,
): Promise<{ deleted: true; id: string }> {
  const id = String(folderId || '').trim();
  const existing = await listAllowedLocalFolders(userId);
  const next = existing.filter((f) => f.id !== id);
  if (next.length === existing.length) {
    throw new AppError(404, 'Allowed local folder not found.');
  }
  await saveAllowedLocalFolders(userId, next);
  return { deleted: true, id };
}

/** Filter the user's allowlist to folders applicable to a specific paired device. */
export function foldersForDevice(
  folders: readonly AllowedLocalFolder[],
  device: Pick<IMessageAgentRow, 'id' | 'deviceId' | 'label' | 'deviceName'> | { id: string; deviceId?: string | null; label?: string | null; deviceName?: string | null },
): WireAllowedFolder[] {
  const identifiers = new Set(
    [device.id, device.deviceId, device.label, device.deviceName]
      .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      .map((x) => x.trim().toLowerCase()),
  );
  return folders
    .filter((f) => !f.deviceId || identifiers.has(f.deviceId.trim().toLowerCase()))
    .map((f) => ({ path: f.path, mode: f.mode }));
}

export interface LocalFileDispatchArgs {
  path?: string;
  query?: string;
  filenameOnly?: boolean;
  limit?: number;
  maxMatches?: number;
  maxBytes?: number;
  offsetBytes?: number;
  content?: string;
  overwrite?: boolean;
  device?: string | null;
}

function clampBound(raw: unknown, def: number, min: number, max: number): number {
  const n = typeof raw === 'number' && Number.isFinite(raw) ? Math.floor(raw) : def;
  return Math.min(max, Math.max(min, n));
}

const OP_TO_METHOD: Record<LocalFileOperation, string> = {
  list: 'local_list_files',
  read: 'local_read_file',
  search: 'local_search_files',
  write: 'local_write_file',
};

/**
 * Validate a proposed `local_write_file` call BEFORE staging a confirmation card
 * (doomed-action rule) so forbidden paths, read-only folders, oversized bodies,
 * or empty allowlists fail fast without staging a broken card.
 */
export async function prevalidateLocalWrite(
  userId: string,
  args: { path?: unknown; content?: unknown; device?: string | null },
): Promise<{ ok: true; normalizedPath: string; byteLength: number; matchedFolder: WireAllowedFolder } | { ok: false; code: string; error: string }> {
  if (typeof args.content !== 'string') {
    return { ok: false, code: 'invalid_argument', error: 'content must be a string.' };
  }
  const byteLength = Buffer.byteLength(args.content, 'utf8');
  if (byteLength > MAX_WRITE_BYTES) {
    return {
      ok: false,
      code: 'too_large',
      error: `Content size (${byteLength} bytes) exceeds maximum allowed write size (${MAX_WRITE_BYTES} bytes).`,
    };
  }
  const folders = await listAllowedLocalFolders(userId);
  const wireAll: WireAllowedFolder[] = folders.map((f) => ({ path: f.path, mode: f.mode }));
  const check = validateLocalPathLexical(args.path, wireAll, 'write');
  if (!check.ok) {
    return { ok: false, code: check.code, error: check.error };
  }
  return {
    ok: true,
    normalizedPath: check.normalizedPath,
    byteLength,
    matchedFolder: check.matchedFolder,
  };
}

/**
 * Relay one scoped local-folder operation to the user's paired Mac/Windows
 * desktop agent over `agentBroker`, enforcing backend lexical checks + HMAC
 * allowlist signing before dispatch.
 */
export async function dispatchLocalFileOperation(
  userId: string,
  operation: LocalFileOperation,
  args: LocalFileDispatchArgs,
): Promise<Record<string, unknown>> {
  const method = OP_TO_METHOD[operation];
  const allFolders = await listAllowedLocalFolders(userId);
  if (allFolders.length === 0) {
    return {
      ok: false,
      tool: method,
      code: 'empty_allowlist',
      error:
        'No allowed local folders are configured yet. Ask the user to add specific folders in Account → Developer → Allowed local folders first.',
    };
  }

  // Resolve an online paired Mac or Windows desktop agent. Ticket c416dbb5:
  // the allowlist's path style tells us the user's OS even when nothing is
  // paired — pass it so the no-paired-agent status names the right desktop
  // app and next step (a Windows folder never reads "no Digby Mac agent").
  const platformHint = inferAllowedFolderPlatform(allFolders);
  const sel = await selectComputerDriver(userId, args.device ?? undefined, undefined, { platformHint });
  if (!sel.driver || !sel.agentId) {
    return {
      ok: false,
      tool: method,
      code: 'device_unavailable',
      error: `No online paired desktop agent is available for local folder access: ${sel.status}`,
    };
  }

  // Match device metadata so device-pinned folders apply accurately.
  const paired = await listAgents(userId).catch(() => [] as IMessageAgentRow[]);
  const matchedAgent = paired.find((a) => a.id === sel.agentId) ?? {
    id: sel.agentId,
    deviceId: null,
    label: sel.device || '',
    deviceName: sel.device || null,
  };
  const wireFolders = foldersForDevice(allFolders, matchedAgent);
  if (wireFolders.length === 0) {
    return {
      ok: false,
      tool: method,
      code: 'empty_allowlist',
      error: `No allowed local folders are enabled for paired device "${sel.device || sel.agentId}".`,
    };
  }

  // Backend fail-closed lexical validation + cap checks before dispatching over Redis.
  const opParams: Record<string, unknown> = {};
  if (operation === 'list') {
    const rawPath = typeof args.path === 'string' ? args.path.trim() : '';
    if (rawPath) {
      const check = validateLocalPathLexical(rawPath, wireFolders, 'list');
      if (!check.ok) return { ok: false, tool: method, code: check.code, error: check.error };
      opParams.path = check.normalizedPath;
    }
    opParams.limit = clampBound(args.limit, MAX_LIST_ENTRIES, 1, MAX_LIST_ENTRIES);
  } else if (operation === 'read') {
    const check = validateLocalPathLexical(args.path, wireFolders, 'read');
    if (!check.ok) return { ok: false, tool: method, code: check.code, error: check.error };
    opParams.path = check.normalizedPath;
    opParams.maxBytes = clampBound(args.maxBytes, MAX_READ_BYTES, 1, MAX_READ_BYTES);
    if (typeof args.offsetBytes === 'number' && Number.isFinite(args.offsetBytes) && args.offsetBytes > 0) {
      opParams.offsetBytes = Math.floor(args.offsetBytes);
    }
  } else if (operation === 'search') {
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    if (!query) {
      return { ok: false, tool: method, code: 'invalid_argument', error: 'query must be a non-empty string.' };
    }
    if (query.length > 200) {
      return { ok: false, tool: method, code: 'invalid_argument', error: 'query must be 200 characters or fewer.' };
    }
    opParams.query = query;
    const rawPath = typeof args.path === 'string' ? args.path.trim() : '';
    if (rawPath) {
      const check = validateLocalPathLexical(rawPath, wireFolders, 'search');
      if (!check.ok) return { ok: false, tool: method, code: check.code, error: check.error };
      opParams.path = check.normalizedPath;
    }
    opParams.filenameOnly = args.filenameOnly === true;
    opParams.maxMatches = clampBound(args.maxMatches, MAX_SEARCH_MATCHES, 1, MAX_SEARCH_MATCHES);
  } else if (operation === 'write') {
    if (typeof args.content !== 'string') {
      return { ok: false, tool: method, code: 'invalid_argument', error: 'content must be a string.' };
    }
    const byteLength = Buffer.byteLength(args.content, 'utf8');
    if (byteLength > MAX_WRITE_BYTES) {
      return {
        ok: false,
        tool: method,
        code: 'too_large',
        error: `Content size (${byteLength} bytes) exceeds maximum allowed write size (${MAX_WRITE_BYTES} bytes).`,
      };
    }
    const check = validateLocalPathLexical(args.path, wireFolders, 'write');
    if (!check.ok) return { ok: false, tool: method, code: check.code, error: check.error };
    opParams.path = check.normalizedPath;
    opParams.content = args.content;
    if (args.overwrite === false) opParams.overwrite = false;
  }

  // Cryptographically sign the allowlist with the paired agent's tokenHash.
  const tokenHash = await getAgentTokenHash(sel.agentId, userId);
  if (!tokenHash) {
    return {
      ok: false,
      tool: method,
      code: 'device_unavailable',
      error: 'Could not verify the paired desktop agent signing credential — re-pair the device and retry.',
    };
  }
  const signed = signLocalFoldersAllowlist(wireFolders, tokenHash);

  try {
    const rawResult = await agentBroker.dispatch(
      sel.agentId,
      method,
      { ...opParams, ...signed },
      LOCAL_FILE_OP_TIMEOUT_MS,
      { capability: 'computer' },
    );
    if (rawResult && typeof rawResult === 'object') {
      const rec = rawResult as Record<string, unknown>;
      if (rec.ok === false) {
        return {
          ok: false,
          tool: method,
          device: sel.device,
          platform: sel.platform,
          ...(rec.code ? { code: rec.code } : {}),
          error: String(rec.error || 'Local file operation refused by desktop agent.'),
        };
      }
      return {
        ...rec,
        ok: true,
        tool: method,
        device: sel.device,
        platform: sel.platform,
      };
    }
    return {
      ok: true,
      tool: method,
      device: sel.device,
      platform: sel.platform,
      result: rawResult,
    };
  } catch (err: any) {
    const msg = err?.message || String(err);
    logger.warn(`local-folders: dispatch ${method} to agent=${sel.agentId} failed: ${msg}`);
    if (/Unknown method/i.test(msg)) {
      return {
        ok: false,
        tool: method,
        device: sel.device,
        platform: sel.platform,
        code: 'agent_update_required',
        error: `Paired desktop agent "${sel.device || sel.agentId}" does not yet support ${method} — update the Digby desktop agent to use local folder access.`,
      };
    }
    return {
      ok: false,
      tool: method,
      device: sel.device,
      platform: sel.platform,
      code: 'dispatch_failed',
      error: msg,
    };
  }
}

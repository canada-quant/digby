/**
 * ENG-11 — Unified WorkspaceMount contracts (pure leaf — zero Prisma/Redis/env imports).
 *
 * A WorkspaceMount is a stateless, path-addressed FILE SURFACE separated cleanly
 * from execution placement (`ExecTarget`). Every mount declares:
 *   - `kind`:        which file-surface provider backs it
 *   - `execTier`:    descriptive label of the execution boundary (never selects execution)
 *   - `capabilities`: the exact set of file-surface operations this adapter supports
 *
 * Effective capability at call time is ALWAYS:
 *   adapter.capabilities ∩ caller permissions ∩ scope/path policy ∩ live binding.
 */

export type WorkspaceMountKind = 'bundle' | 'worktree' | 'client' | 'local-folder' | 'sandbox';

export type WorkspaceMountCapability =
  | 'list'
  | 'read.preview'
  | 'read.range'
  | 'read.raw'
  | 'search';

/** Descriptive execution boundary (orthogonal to WorkspaceMount file I/O). */
export type WorkspaceExecTier =
  | 'none'
  | 'sandbox'
  | 'server-worker'
  | 'client-cli'
  | 'desktop-agent';

export type MountRef =
  | { kind: 'bundle'; uploadId: string; label?: string }
  | { kind: 'worktree'; chatId: string; label?: string }
  | { kind: 'client'; sessionId: string; label?: string }
  | { kind: 'local-folder'; folderId?: string; device?: string | null; label?: string }
  | { kind: 'sandbox'; chatId: string; label?: string };

export interface MountAccessContext {
  userId: string;
  /** 'owner' = direct user surface (Files tab / owner tool); 'cross-session' = sibling/parent agent tool (adds .digbyignore soft layer). */
  scope: 'owner' | 'cross-session';
  minAccess?: 'owner' | 'read';
}

export interface MountDescriptor {
  ref: MountRef;
  label: string;
  execTier: WorkspaceExecTier;
  capabilities: WorkspaceMountCapability[];
}

export interface MountEntry {
  name: string;
  path: string;
  type: 'file' | 'dir';
  size?: number;
  mtime?: number;
  status?: 'M' | 'A' | 'D' | '?';
  isText?: boolean;
  isSecret?: true;
}

export interface MountListRequest {
  path?: string;
  showIgnored?: boolean;
  limit?: number;
}

export interface MountListResult {
  path: string;
  entries: MountEntry[];
  truncated?: boolean;
  meta?: Record<string, unknown>;
}

export interface MountReadRequest {
  path: string;
  startLine?: number;
  endLine?: number;
  maxBytes?: number;
  offsetBytes?: number;
}

export interface MountReadResult {
  path: string;
  content: string;
  truncated: boolean;
  startLine?: number;
  endLine?: number;
  totalLines?: number;
  meta?: Record<string, unknown>;
}

export interface MountRawResult {
  path: string;
  buf: Buffer;
  filename: string;
}

export interface MountSearchRequest {
  query: string;
  path?: string;
  filenameOnly?: boolean;
  maxMatches?: number;
}

export interface MountSearchHit {
  path: string;
  line?: number;
  excerpt?: string;
}

export interface MountSearchResult {
  hits: MountSearchHit[];
  truncated?: boolean;
}

export type WorkspaceMountErrorCode =
  | 'invalid_path'
  | 'denied'
  | 'not_found'
  | 'root_not_ready'
  | 'unsupported'
  | 'unavailable'
  | 'too_large'
  | 'binary'
  | 'internal';

export class WorkspaceMountError extends Error {
  constructor(
    public readonly code: WorkspaceMountErrorCode,
    public readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = 'WorkspaceMountError';
    Object.setPrototypeOf(this, WorkspaceMountError.prototype);
  }
}

export interface WorkspaceMountAdapter<K extends WorkspaceMountKind = WorkspaceMountKind> {
  readonly kind: K;
  readonly execTier: WorkspaceExecTier;
  readonly capabilities: ReadonlySet<WorkspaceMountCapability>;
  list(ref: Extract<MountRef, { kind: K }>, ctx: MountAccessContext, req?: MountListRequest): Promise<MountListResult>;
  read(ref: Extract<MountRef, { kind: K }>, ctx: MountAccessContext, req: MountReadRequest): Promise<MountReadResult>;
  readRaw?(ref: Extract<MountRef, { kind: K }>, ctx: MountAccessContext, relPath: string): Promise<MountRawResult>;
  search?(ref: Extract<MountRef, { kind: K }>, ctx: MountAccessContext, req: MountSearchRequest): Promise<MountSearchResult>;
}

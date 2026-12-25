/**
 * ENG-11 — Stateless WorkspaceMount dispatch & discovery service.
 *
 * Enforces capability intersection and explicit actor context on every file
 * operation before delegating to the registered adapter. Accepts an injected
 * adapter map so unit tests exercise dispatch, authorization, and error
 * semantics cleanly without Prisma or Redis.
 */

import {
  WorkspaceMountError,
  type MountAccessContext,
  type MountDescriptor,
  type MountListRequest,
  type MountListResult,
  type MountRawResult,
  type MountReadRequest,
  type MountReadResult,
  type MountRef,
  type MountSearchRequest,
  type MountSearchResult,
  type WorkspaceMountAdapter,
  type WorkspaceMountCapability,
  type WorkspaceMountKind,
} from './contracts';
import { BUILTIN_WORKSPACE_MOUNT_ADAPTERS, type BuiltinAdapterMap } from './adapters';

export class WorkspaceMountService {
  constructor(private readonly adapters: BuiltinAdapterMap = BUILTIN_WORKSPACE_MOUNT_ADAPTERS) {}

  private adapterFor<K extends WorkspaceMountKind>(kind: K): WorkspaceMountAdapter<K> {
    const adapter = this.adapters[kind];
    if (!adapter) {
      throw new WorkspaceMountError('unsupported', 400, `Unknown workspace mount kind: ${String(kind)}`);
    }
    return adapter as WorkspaceMountAdapter<K>;
  }

  private assertAuthorizedCtx(ctx: MountAccessContext): void {
    if (!ctx || typeof ctx.userId !== 'string' || !ctx.userId.trim()) {
      throw new WorkspaceMountError('denied', 401, 'Authentication required');
    }
  }

  /** Compute effective capabilities (adapter support ∩ scope policy). */
  effectiveCapabilities(kind: WorkspaceMountKind, ctx: MountAccessContext): WorkspaceMountCapability[] {
    const adapter = this.adapterFor(kind);
    const caps = new Set(adapter.capabilities);
    if (ctx.scope === 'cross-session') {
      // Raw binary downloads and desktop local folders never open cross-session.
      caps.delete('read.raw');
      if (kind === 'local-folder' || kind === 'client') {
        caps.clear();
      }
    }
    return [...caps];
  }

  describe(ref: MountRef, ctx: MountAccessContext): MountDescriptor {
    const adapter = this.adapterFor(ref.kind);
    return {
      ref,
      label: ref.label || ref.kind,
      execTier: adapter.execTier,
      capabilities: this.effectiveCapabilities(ref.kind, ctx),
    };
  }

  async list(ref: MountRef, ctx: MountAccessContext, req: MountListRequest = {}): Promise<MountListResult> {
    this.assertAuthorizedCtx(ctx);
    const adapter = this.adapterFor(ref.kind);
    if (!this.effectiveCapabilities(ref.kind, ctx).includes('list')) {
      throw new WorkspaceMountError(
        adapter.capabilities.has('list') ? 'denied' : 'unsupported',
        adapter.capabilities.has('list') ? 403 : 501,
        `Mount kind "${ref.kind}" does not permit directory listing in scope "${ctx.scope}"`,
      );
    }
    return adapter.list(ref as any, ctx, req);
  }

  async read(ref: MountRef, ctx: MountAccessContext, req: MountReadRequest): Promise<MountReadResult> {
    this.assertAuthorizedCtx(ctx);
    const adapter = this.adapterFor(ref.kind);
    const wantsRange = typeof req.startLine === 'number' || typeof req.endLine === 'number';
    const requiredCap: WorkspaceMountCapability = wantsRange ? 'read.range' : 'read.preview';
    if (!this.effectiveCapabilities(ref.kind, ctx).includes(requiredCap)) {
      throw new WorkspaceMountError(
        adapter.capabilities.has(requiredCap) ? 'denied' : 'unsupported',
        adapter.capabilities.has(requiredCap) ? 403 : 501,
        `Mount kind "${ref.kind}" does not permit ${requiredCap} in scope "${ctx.scope}"`,
      );
    }
    return adapter.read(ref as any, ctx, req);
  }

  async readRaw(ref: MountRef, ctx: MountAccessContext, relPath: string): Promise<MountRawResult> {
    this.assertAuthorizedCtx(ctx);
    const adapter = this.adapterFor(ref.kind);
    if (!this.effectiveCapabilities(ref.kind, ctx).includes('read.raw') || !adapter.readRaw) {
      throw new WorkspaceMountError(
        adapter.capabilities.has('read.raw') ? 'denied' : 'unsupported',
        adapter.capabilities.has('read.raw') ? 403 : 501,
        `Mount kind "${ref.kind}" does not permit raw downloads in scope "${ctx.scope}"`,
      );
    }
    return adapter.readRaw(ref as any, ctx, relPath);
  }

  async search(ref: MountRef, ctx: MountAccessContext, req: MountSearchRequest): Promise<MountSearchResult> {
    this.assertAuthorizedCtx(ctx);
    const adapter = this.adapterFor(ref.kind);
    if (!this.effectiveCapabilities(ref.kind, ctx).includes('search') || !adapter.search) {
      throw new WorkspaceMountError(
        adapter.capabilities.has('search') ? 'denied' : 'unsupported',
        adapter.capabilities.has('search') ? 403 : 501,
        `Mount kind "${ref.kind}" does not permit search in scope "${ctx.scope}"`,
      );
    }
    return adapter.search(ref as any, ctx, req);
  }

  /**
   * Discover active mounts associated with an owned chat (uploaded folder
   * bundles, attached server worktree / local CLI checkout, and allowlisted
   * Cowork desktop folders). Read-only; never provisions workspaces.
   */
  async resolveChatMounts(chatId: string, ctx: MountAccessContext): Promise<MountDescriptor[]> {
    this.assertAuthorizedCtx(ctx);
    const mounts: MountDescriptor[] = [];

    const crossModelService = (await import('../digby.service')).default;
    const { chatReadAccessGranted } = await import('../chat-agent/chat-gate');
    const { access, exists } = await crossModelService
      .getChatAccess(chatId, ctx.userId)
      .catch(() => ({ access: 'none' as const, exists: false }));
    if (!chatReadAccessGranted({ userId: ctx.userId, access, exists })) return mounts;

    const prisma = (await import('../../../config/database')).default;
    const chat = await prisma.crossModelChat.findUnique({
      where: { id: chatId },
      select: { id: true, userId: true },
    });
    if (!chat) return mounts;
    const isOwner = chat.userId === ctx.userId;

    const [codingState, uploads] = await Promise.all([
      prisma.chatCodingState.findUnique({ where: { id: chatId }, select: { id: true, branch: true } }).catch(() => null),
      prisma.chatFile.findMany({
        where: {
          chatId,
          OR: [
            { mimeType: { in: ['application/zip', 'application/x-zip-compressed'] } },
            { filename: { endsWith: '.zip', mode: 'insensitive' } },
          ],
        },
        select: { id: true, filename: true },
        orderBy: { createdAt: 'desc' },
        take: 25,
      }).catch(() => []),
    ]);

    if (codingState) {
      const { readClientWorkspaceFlag } = await import('../coding/client-workspace');
      const clientFlag = await readClientWorkspaceFlag(chatId).catch(() => null);
      if (clientFlag) {
        // Client CLI mounts are strictly owner-only — never expose to shared project members.
        if (isOwner && ctx.scope === 'owner') {
          mounts.push(this.describe({ kind: 'client', sessionId: chatId, label: clientFlag.name || 'Local checkout' }, ctx));
        }
      } else {
        const wtCtx: MountAccessContext = isOwner ? ctx : { ...ctx, scope: 'cross-session', minAccess: 'read' };
        mounts.push(this.describe({ kind: 'worktree', chatId, label: codingState.branch ? `Workspace (${codingState.branch})` : 'Workspace' }, wtCtx));
      }
    }

    for (const u of uploads) {
      mounts.push(this.describe({ kind: 'bundle', uploadId: u.id, label: u.filename }, ctx));
    }

    return mounts;
  }
}

export const workspaceMountService = new WorkspaceMountService();
export * from './contracts';
export * from './paths';

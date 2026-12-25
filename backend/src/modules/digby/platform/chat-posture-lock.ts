/**
 * Postgres row-lock serialization & authoritative posture loader for
 * cross-posture chat mutations (Phase 4 consolidation).
 *
 * Acquires `SELECT id FROM "crossmodel_chats" WHERE id = $1 FOR UPDATE` inside
 * a short `READ COMMITTED` interactive transaction so conflicting writers
 * (Ghost Mode, Public Share Link, Channels/Team identity, Workspace attach)
 * serialize cleanly on the chat row without TOCTOU races.
 *
 * Mock-safe: when running under partial-mock unit tests where `$transaction`
 * or `$queryRaw` is omitted, executes cleanly against the injected/global client.
 */

import prisma from '../../../config/database';
import {
  computeChatSettingsPolicy,
  isShareLinkActive,
  type ChatPostureFacts,
  type EffectiveChatSettingsPolicy,
} from './chat-settings-policy';
import { ghostModeDisabled } from '../chat-agent/ghost-runtime';

export async function withChatPostureLock<T>(
  chatId: string,
  fn: (tx: any, inRealTx: boolean) => Promise<T>,
  client: any = prisma,
): Promise<T> {
  if (typeof client?.$transaction === 'function' && typeof client?.$queryRaw === 'function') {
    return client.$transaction(
      async (tx: any) => {
        if (typeof tx?.$queryRaw === 'function') {
          await tx.$queryRaw`SELECT id FROM "crossmodel_chats" WHERE id = ${chatId} FOR NO KEY UPDATE`;
        }
        return fn(tx, true);
      },
      { isolationLevel: 'ReadCommitted' },
    );
  }
  // If a caller passed an already-open Prisma TransactionClient directly
  // (which exposes $queryRaw without root $transaction), still take the row lock!
  if (typeof client?.$queryRaw === 'function') {
    await client.$queryRaw`SELECT id FROM "crossmodel_chats" WHERE id = ${chatId} FOR NO KEY UPDATE`;
    return fn(client, true);
  }
  return fn(client, false);
}

/**
 * Check whether a chat currently has an active, unexpired public share link.
 * Pass `{ strict: true }` on write/run-start guards so real DB errors propagate
 * and fail closed (rolling back Postgres transactions cleanly) instead of
 * returning false.
 */
export async function hasActiveShareLinkForChat(
  chatId: string,
  client: any = prisma,
  opts: { strict?: boolean } = {},
): Promise<boolean> {
  if (typeof client?.chatShareLink?.findUnique !== 'function') return false;
  if (opts.strict) {
    const link = await Promise.resolve(
      client.chatShareLink.findUnique({ where: { chatId }, select: { isActive: true, expiresAt: true } }),
    );
    return isShareLinkActive(link);
  }
  const link = await Promise.resolve(
    client.chatShareLink.findUnique({ where: { chatId }, select: { isActive: true, expiresAt: true } }),
  ).catch(() => null);
  return isShareLinkActive(link);
}

/**
 * Load authoritative posture facts for a chat and project them into
 * EffectiveChatSettingsPolicy (bounded reads, zero N+1).
 */
export async function loadEffectiveChatSettingsPolicy(
  chat: {
    id: string;
    userId: string;
    isSupervisor?: boolean | null;
    isProjectSupervisor?: boolean | null;
    archivedAt?: Date | string | null;
    ghostMode?: boolean | null;
    namedAgentId?: string | null;
  },
  viewer: { userId: string; isChild?: boolean },
  opts: { hasWorkspaceState: boolean; codeCapable?: boolean },
  client: any = prisma,
): Promise<EffectiveChatSettingsPolicy> {
  const isOwner = chat.userId === viewer.userId;
  const [activePublicLink, ownsIdentity] = await Promise.all([
    isOwner ? hasActiveShareLinkForChat(chat.id, client) : Promise.resolve(false),
    chat.namedAgentId && typeof client?.namedAgent?.findFirst === 'function'
      ? client.namedAgent
          .findFirst({
            where: { id: chat.namedAgentId, ownerId: chat.userId, homeChatId: chat.id },
            select: { id: true },
          })
          .then((r: any) => !!r)
          .catch(() => false)
      : Promise.resolve(false),
  ]);

  const facts: ChatPostureFacts = {
    isOwner,
    isChild: viewer.isChild === true,
    isSupervisor: chat.isSupervisor === true,
    isProjectSupervisor: chat.isProjectSupervisor === true,
    isArchived: Boolean(chat.archivedAt),
    workspaceAttached: opts.hasWorkspaceState,
    ghostMode: chat.ghostMode === true,
    activePublicLink,
    namedAgentBound: Boolean(chat.namedAgentId),
    isLinkedChat: Boolean(chat.namedAgentId) && !ownsIdentity,
    workspaceAttachSupported: opts.codeCapable !== false,
    ghostFeatureEnabled: !ghostModeDisabled(),
  };

  return computeChatSettingsPolicy(facts);
}

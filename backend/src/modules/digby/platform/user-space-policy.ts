/**
 * Centralized User Space policy leaf (Phase 3 consolidation — zero Prisma/env side effects).
 *
 * Every user owns ONE hidden personal Workspace project (`isUserSpace: true`)
 * into which ungrouped chats are auto-filed. Previously, 11+ backend modules
 * carried ad-hoc `isUserSpace` checks. This pure leaf is the single source of
 * truth for:
 *   1. Identity & default creation properties (adult → 'blank' ephemeral sandbox; kid → null)
 *   2. Per-chat memory / extraction isolation (`USER_SPACE_CHAT_ISOLATION_DISABLED=1` kill switch)
 *   3. Ordinary-project surface eligibility (catalog, fleet, project digests,
 *      project supervisors, procedural promotion, federated recall, memory TOC,
 *      auto-local-workspace, archive, bundle export)
 *
 * Inputs MUST come from persisted project records — never client-supplied claims
 * or display names.
 */

export const USER_SPACE_NAME = 'Workspace';

export type UserSpaceProjectFacts = Readonly<{
  isUserSpace?: boolean | null;
}>;

export type UserSpaceFlags = Readonly<{
  disableChatIsolation: boolean;
}>;

export type UserSpaceChatScope = 'same-chat' | 'same-project';

export type OrdinaryProjectSurface =
  | 'catalog'
  | 'fleet'
  | 'project-digest'
  | 'project-supervisor'
  | 'procedural-promotion'
  | 'federated-recall'
  | 'memory-toc'
  | 'auto-local-workspace'
  | 'archive';

export function parseUserSpaceFlags(env: NodeJS.ProcessEnv = process.env): UserSpaceFlags {
  return { disableChatIsolation: env.USER_SPACE_CHAT_ISOLATION_DISABLED === '1' };
}

export function isUserSpaceProject(project: UserSpaceProjectFacts | null | undefined): boolean {
  return project?.isUserSpace === true;
}

/**
 * Memory/context scope for a chat inside a project:
 *   - Plain/coding non-supervisor chats inside User Space stay `'same-chat'`
 *     isolated (no shared project state, no cross-chat learnings from the space)
 *     unless `USER_SPACE_CHAT_ISOLATION_DISABLED=1` is set.
 *   - Ordinary projects (and supervisor chats, which never live in User Space)
 *     use `'same-project'`.
 */
export function userSpaceChatScope(
  chat: { isUserSpace?: boolean | null; isSupervisorChat?: boolean },
  flags: UserSpaceFlags = parseUserSpaceFlags(),
): UserSpaceChatScope {
  if (flags.disableChatIsolation) return 'same-project';
  return chat.isUserSpace === true && chat.isSupervisorChat !== true ? 'same-chat' : 'same-project';
}

export function shouldIsolateUserSpaceChat(
  chat: { isUserSpace?: boolean | null; isSupervisorChat?: boolean },
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return userSpaceChatScope(chat, parseUserSpaceFlags(env)) === 'same-chat';
}

/**
 * Coding-session post-run project-state extraction guard: never extract shared
 * project state into the hidden User Space project (unless the isolation kill
 * switch explicitly disables isolation).
 */
export function shouldSkipUserSpaceProjectState(
  project: UserSpaceProjectFacts | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return isUserSpaceProject(project) && !parseUserSpaceFlags(env).disableChatIsolation;
}

/**
 * Record-level eligibility check for surfaces that belong strictly to ordinary
 * user-created projects (never the hidden personal User Space).
 */
export function eligibleForOrdinaryProjectSurface(
  project: UserSpaceProjectFacts | null | undefined,
  _surface: OrdinaryProjectSurface,
): boolean {
  return !isUserSpaceProject(project);
}

/** Canonical Prisma `where` fragment excluding the hidden User Space. */
export function excludeUserSpaceWhere(): { isUserSpace: false } {
  return { isUserSpace: false };
}

/**
 * Creation defaults for `ensureUserSpace` (adults get ephemeral `'blank'`
 * session-chained sandboxes so personal chats do not allocate bare git repos;
 * kid accounts stay strictly `null` / non-code-capable).
 */
export function personalWorkspaceDefaults(ownerIsChild: boolean): {
  name: string;
  isUserSpace: true;
  isPublic: false;
  supervised: true;
  repoProvider: 'blank' | null;
} {
  return {
    name: USER_SPACE_NAME,
    isUserSpace: true,
    isPublic: false,
    supervised: true,
    repoProvider: ownerIsChild ? null : 'blank',
  };
}

/** Warning string emitted when exporting a bundle from a User Space project. */
export function userSpaceBundleWarning(project: UserSpaceProjectFacts | null | undefined): string | null {
  if (!isUserSpaceProject(project)) return null;
  return (
    'This is a USER-SPACE project. The flag is intentionally NOT carried: the destination allows one ' +
    'user-space project per owner, so importing it would collide.'
  );
}

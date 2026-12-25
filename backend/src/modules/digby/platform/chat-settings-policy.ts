/**
 * Phase 4 Consolidation — Server-computed EffectiveChatSettingsPolicy &
 * shared chat-posture mutual-exclusion guards (pure leaf — zero Prisma/Redis/env imports).
 *
 * Single authoritative posture invariant across ALL chat surfaces and seams:
 *
 *   !(W && (G || P || N)) && !(G && (P || N))
 *
 * where:
 *   W = workspaceAttached (ChatCodingState satellite exists)
 *   G = ghostMode (crossmodel_chats.ghostMode === true)
 *   P = activePublicLink (active, unexpired ChatShareLink)
 *   N = namedAgentBound (namedAgentId != null — Slack/Teams/Meetings/Team Publishing identity)
 *
 * Both the Settings UI projection (`computeChatSettingsPolicy`) and all 3
 * enforcement seams (workspace attach, capability enable, coding run-start)
 * share the exact same predicates so UI and backend can never drift.
 */

export type ChatSettingKey =
  | 'standingInstructions'
  | 'followUps'
  | 'ghostMode'
  | 'publicShare'
  | 'reachAndTeam'
  | 'autonomy'
  | 'workspaceAttach'
  | 'workspaceControls'
  | 'isolation';

export type ChatSettingLockedReason =
  | 'owner_required'
  | 'kid_account'
  | 'archived'
  | 'supervisor_chat'
  | 'linked_chat'
  | 'workspace_attached'
  | 'ghost_mode_enabled'
  | 'public_link_active'
  | 'channel_or_team_active';

export type ChatSettingPolicy =
  | { supported: false; visible: false; editable: false; lockedReason: null }
  | { supported: true; visible: false; editable: false; lockedReason: null }
  | { supported: true; visible: true; editable: true; lockedReason: null }
  | { supported: true; visible: true; editable: false; lockedReason: ChatSettingLockedReason };

export type EffectiveChatSettingsPolicy = Readonly<Record<ChatSettingKey, ChatSettingPolicy>>;

export interface ChatPostureFacts {
  isOwner: boolean;
  isChild: boolean;
  isSupervisor: boolean;
  isProjectSupervisor: boolean;
  isArchived: boolean;
  workspaceAttached: boolean;
  ghostMode: boolean;
  activePublicLink: boolean;
  namedAgentBound: boolean;
  /** True when the chat belongs to someone else's/another chat's named identity (channel thread / meeting chat / teammate thread). */
  isLinkedChat: boolean;
  /** True when the chat is in a code-capable folder or can auto-provision a workspace on demand. */
  workspaceAttachSupported?: boolean;
  /** True unless instance disabled ghost mode globally. */
  ghostFeatureEnabled?: boolean;
}

export type PostureGuardVerdict =
  | { ok: true }
  | { ok: false; statusCode: 400 | 403 | 409; reason: ChatSettingLockedReason; message: string };

const unsupported = (): ChatSettingPolicy => ({
  supported: false,
  visible: false,
  editable: false,
  lockedReason: null,
});

const hidden = (): ChatSettingPolicy => ({
  supported: true,
  visible: false,
  editable: false,
  lockedReason: null,
});

const editable = (): ChatSettingPolicy => ({
  supported: true,
  visible: true,
  editable: true,
  lockedReason: null,
});

const locked = (lockedReason: ChatSettingLockedReason): ChatSettingPolicy => ({
  supported: true,
  visible: true,
  editable: false,
  lockedReason,
});

/** Pure helper: is a ChatShareLink row currently active and unexpired? */
export function isShareLinkActive(
  link: { isActive?: boolean | null; expiresAt?: Date | string | null } | null | undefined,
  now: Date = new Date(),
): boolean {
  if (!link || link.isActive !== true) return false;
  if (!link.expiresAt) return true;
  const exp = link.expiresAt instanceof Date ? link.expiresAt : new Date(link.expiresAt);
  return Number.isFinite(exp.getTime()) ? exp.getTime() > now.getTime() : true;
}

/**
 * Shared guard for attaching a coding workspace satellite (`convertChatToCoding`
 * and `ensureChatWorkspaceState`).
 */
export function assertCanAttachWorkspace(facts: Pick<
  ChatPostureFacts,
  'isChild' | 'isSupervisor' | 'isProjectSupervisor' | 'ghostMode' | 'activePublicLink' | 'namedAgentBound' | 'isArchived'
>): PostureGuardVerdict {
  if (facts.namedAgentBound) {
    return {
      ok: false,
      statusCode: 400,
      reason: 'channel_or_team_active',
      message: 'A chat that others can reach, that watches your inbox or that is shared with a team cannot become a coding session — start a separate coding session from it instead; its result comes back here.',
    };
  }
  if (facts.ghostMode) {
    return {
      ok: false,
      statusCode: 400,
      reason: 'ghost_mode_enabled',
      message: 'Turn off Ghost mode before attaching a workspace — workspace sessions do not run on the private Ghost endpoint.',
    };
  }
  if (facts.activePublicLink) {
    return {
      ok: false,
      statusCode: 400,
      reason: 'public_link_active',
      message: 'Revoke this chat’s public share link before attaching a workspace — workspace sessions cannot be shared publicly.',
    };
  }
  if (facts.isSupervisor) {
    return {
      ok: false,
      statusCode: 400,
      reason: 'supervisor_chat',
      message: 'The Fleet Supervisor chat cannot be converted to a coding session',
    };
  }
  if (facts.isProjectSupervisor) {
    return {
      ok: false,
      statusCode: 400,
      reason: 'supervisor_chat',
      message: 'A project supervisor chat cannot be converted to a coding session — it orchestrates workers, it is not one',
    };
  }
  if (facts.isChild) {
    return {
      ok: false,
      statusCode: 403,
      reason: 'kid_account',
      message: 'Coding is not available for child accounts',
    };
  }
  if (facts.isArchived) {
    return {
      ok: false,
      statusCode: 400,
      reason: 'archived',
      message: 'Restore this chat from the archive before attaching a workspace.',
    };
  }
  return { ok: true };
}

/**
 * Shared guard for enabling/disabling Ghost Mode (`crossmodel.service.ts updateChat`).
 * Preserves existing supervisor and coding-session error copy verbatim.
 */
export function assertCanSetGhostMode(
  facts: Pick<
    ChatPostureFacts,
    'isSupervisor' | 'isProjectSupervisor' | 'workspaceAttached' | 'activePublicLink' | 'namedAgentBound'
  >,
  nextGhostMode: boolean,
): PostureGuardVerdict {
  if (facts.isSupervisor || facts.isProjectSupervisor) {
    return {
      ok: false,
      statusCode: 400,
      reason: 'supervisor_chat',
      message: 'A supervisor chat cannot run in ghost mode — its models are platform seats and its memory is the fleet audit trail',
    };
  }
  if (facts.workspaceAttached) {
    return {
      ok: false,
      statusCode: 400,
      reason: 'workspace_attached',
      message: 'A coding session cannot run in ghost mode — its agent is the satellite\'s model (set_session_model)',
    };
  }
  if (nextGhostMode) {
    if (facts.activePublicLink) {
      return {
        ok: false,
        statusCode: 400,
        reason: 'public_link_active',
        message: 'Revoke this chat’s public share link before turning on Ghost mode — Ghost chats cannot be shared publicly.',
      };
    }
    if (facts.namedAgentBound) {
      return {
        ok: false,
        statusCode: 400,
        reason: 'channel_or_team_active',
        message: 'Turn off channels, inbox watch, and team publishing before turning on Ghost mode.',
      };
    }
  }
  return { ok: true };
}

/**
 * Shared guard for creating/reactivating a public share link (`sharing.service.ts`).
 */
export function assertCanCreatePublicShare(
  facts: Pick<ChatPostureFacts, 'workspaceAttached' | 'ghostMode'>,
): { ok: true } | { ok: false; reason: 'coding_chat' | 'ghost_chat'; message: string } {
  if (facts.workspaceAttached) {
    return { ok: false, reason: 'coding_chat', message: 'Coding chats cannot be shared publicly' };
  }
  if (facts.ghostMode) {
    return { ok: false, reason: 'ghost_chat', message: 'Ghost mode chats cannot be shared publicly' };
  }
  return { ok: true };
}

/**
 * Defense-in-depth run-start guard for workspace/coding runs (`coding/run-executor.ts`).
 * Fails closed BEFORE provisioning worktrees, loading credentials, or invoking seats
 * if a chat somehow carries a conflicting Ghost / Public / Channel posture.
 */
export function assertCanStartWorkspaceRun(
  facts: Pick<ChatPostureFacts, 'ghostMode' | 'activePublicLink' | 'namedAgentBound'>,
): PostureGuardVerdict {
  if (facts.ghostMode) {
    return {
      ok: false,
      statusCode: 409,
      reason: 'ghost_mode_enabled',
      message: 'Workspace run blocked: this chat has Ghost mode enabled. Turn off Ghost mode or start a separate workspace chat.',
    };
  }
  if (facts.namedAgentBound) {
    return {
      ok: false,
      statusCode: 409,
      reason: 'channel_or_team_active',
      message: 'Workspace run blocked: this chat is published to channels or a team. Start a separate workspace chat instead.',
    };
  }
  if (facts.activePublicLink) {
    return {
      ok: false,
      statusCode: 409,
      reason: 'public_link_active',
      message: 'Workspace run blocked: this chat has an active public share link. Revoke the public link before running workspace tasks.',
    };
  }
  return { ok: true };
}

/**
 * Project persisted chat posture facts into the server-computed
 * EffectiveChatSettingsPolicy consumed by SessionSettingsSection.
 */
export function computeChatSettingsPolicy(facts: ChatPostureFacts): EffectiveChatSettingsPolicy {
  const supervisor = facts.isSupervisor || facts.isProjectSupervisor;
  const ghostEnabled = facts.ghostFeatureEnabled !== false;
  const wsAttachSupported = facts.workspaceAttachSupported !== false;

  // Standing instructions
  let standingInstructions: ChatSettingPolicy;
  if (facts.isChild) {
    standingInstructions = hidden();
  } else if (!facts.isOwner) {
    standingInstructions = hidden();
  } else if (supervisor) {
    standingInstructions = locked('supervisor_chat');
  } else if (facts.isArchived) {
    standingInstructions = locked('archived');
  } else {
    standingInstructions = editable();
  }

  // Follow-up chips
  let followUps: ChatSettingPolicy;
  if (facts.isChild || !facts.isOwner) {
    followUps = hidden();
  } else if (facts.isArchived) {
    followUps = locked('archived');
  } else {
    followUps = editable();
  }

  // Ghost mode (visible & locked on workspace-backed chats so UI explains WHY it is off!)
  let ghostMode: ChatSettingPolicy;
  if (!ghostEnabled) {
    ghostMode = unsupported();
  } else if (facts.isChild || !facts.isOwner) {
    ghostMode = hidden();
  } else if (supervisor) {
    ghostMode = locked('supervisor_chat');
  } else if (facts.workspaceAttached) {
    ghostMode = locked('workspace_attached');
  } else if (facts.activePublicLink) {
    ghostMode = locked('public_link_active');
  } else if (facts.namedAgentBound) {
    ghostMode = locked('channel_or_team_active');
  } else if (facts.isArchived) {
    ghostMode = locked('archived');
  } else {
    ghostMode = editable();
  }

  // Public share link (visible & locked on workspace-backed and ghost chats)
  let publicShare: ChatSettingPolicy;
  if (facts.isChild || !facts.isOwner) {
    publicShare = hidden();
  } else if (facts.workspaceAttached) {
    publicShare = locked('workspace_attached');
  } else if (facts.ghostMode) {
    publicShare = locked('ghost_mode_enabled');
  } else if (facts.isArchived) {
    publicShare = locked('archived');
  } else {
    publicShare = editable();
  }

  // Channels / inbox watch / team publishing (`ChatCapabilitiesSection`)
  let reachAndTeam: ChatSettingPolicy;
  if (facts.isChild || !facts.isOwner) {
    reachAndTeam = hidden();
  } else if (supervisor) {
    reachAndTeam = locked('supervisor_chat');
  } else if (facts.workspaceAttached) {
    reachAndTeam = locked('workspace_attached');
  } else if (facts.isLinkedChat) {
    reachAndTeam = locked('linked_chat');
  } else if (facts.ghostMode) {
    reachAndTeam = locked('ghost_mode_enabled');
  } else if (facts.isArchived) {
    reachAndTeam = locked('archived');
  } else {
    reachAndTeam = editable();
  }

  // Autonomy
  let autonomy: ChatSettingPolicy;
  if (facts.isChild || !facts.isOwner) {
    autonomy = hidden();
  } else if (facts.isArchived) {
    autonomy = locked('archived');
  } else {
    autonomy = editable();
  }

  // Attach workspace (only when not yet workspace-backed)
  let workspaceAttach: ChatSettingPolicy;
  if (facts.workspaceAttached || !wsAttachSupported) {
    workspaceAttach = unsupported();
  } else if (facts.isChild || !facts.isOwner) {
    workspaceAttach = hidden();
  } else if (supervisor) {
    workspaceAttach = locked('supervisor_chat');
  } else if (facts.ghostMode) {
    workspaceAttach = locked('ghost_mode_enabled');
  } else if (facts.activePublicLink) {
    workspaceAttach = locked('public_link_active');
  } else if (facts.namedAgentBound) {
    workspaceAttach = locked('channel_or_team_active');
  } else if (facts.isArchived) {
    workspaceAttach = locked('archived');
  } else {
    workspaceAttach = editable();
  }

  // Workspace controls (push, PR, agent mode)
  let workspaceControls: ChatSettingPolicy;
  if (!facts.workspaceAttached) {
    workspaceControls = unsupported();
  } else if (facts.isChild || !facts.isOwner) {
    workspaceControls = hidden();
  } else if (facts.ghostMode) {
    workspaceControls = locked('ghost_mode_enabled');
  } else if (facts.namedAgentBound) {
    workspaceControls = locked('channel_or_team_active');
  } else if (facts.activePublicLink) {
    workspaceControls = locked('public_link_active');
  } else {
    workspaceControls = editable();
  }

  // Network / sandbox isolation
  let isolation: ChatSettingPolicy;
  if (!facts.workspaceAttached) {
    isolation = unsupported();
  } else if (facts.isChild || !facts.isOwner) {
    isolation = hidden();
  } else if (facts.ghostMode) {
    isolation = locked('ghost_mode_enabled');
  } else if (facts.namedAgentBound) {
    isolation = locked('channel_or_team_active');
  } else if (facts.activePublicLink) {
    isolation = locked('public_link_active');
  } else {
    isolation = editable();
  }

  return {
    standingInstructions,
    followUps,
    ghostMode,
    publicShare,
    reachAndTeam,
    autonomy,
    workspaceAttach,
    workspaceControls,
    isolation,
  };
}

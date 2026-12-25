/**
 * Unit tests for Phase 4 EffectiveChatSettingsPolicy & shared posture parity guards:
 *   !(W && (G || P || N)) && !(G && (P || N))
 */

import {
  assertCanAttachWorkspace,
  assertCanCreatePublicShare,
  assertCanSetGhostMode,
  assertCanStartWorkspaceRun,
  computeChatSettingsPolicy,
  isShareLinkActive,
  type ChatPostureFacts,
} from './chat-settings-policy';

const BASE_PLAIN_OWNER: ChatPostureFacts = {
  isOwner: true,
  isChild: false,
  isSupervisor: false,
  isProjectSupervisor: false,
  isArchived: false,
  workspaceAttached: false,
  ghostMode: false,
  activePublicLink: false,
  namedAgentBound: false,
  isLinkedChat: false,
  workspaceAttachSupported: true,
  ghostFeatureEnabled: true,
};

describe('Phase 4 — computeChatSettingsPolicy', () => {
  it('plain owner chat allows instructions, followUps, ghostMode, publicShare, reachAndTeam, autonomy, workspaceAttach; hides workspace-only controls', () => {
    const p = computeChatSettingsPolicy(BASE_PLAIN_OWNER);
    expect(p.standingInstructions).toEqual({ supported: true, visible: true, editable: true, lockedReason: null });
    expect(p.followUps).toEqual({ supported: true, visible: true, editable: true, lockedReason: null });
    expect(p.ghostMode).toEqual({ supported: true, visible: true, editable: true, lockedReason: null });
    expect(p.publicShare).toEqual({ supported: true, visible: true, editable: true, lockedReason: null });
    expect(p.reachAndTeam).toEqual({ supported: true, visible: true, editable: true, lockedReason: null });
    expect(p.autonomy).toEqual({ supported: true, visible: true, editable: true, lockedReason: null });
    expect(p.workspaceAttach).toEqual({ supported: true, visible: true, editable: true, lockedReason: null });
    expect(p.workspaceControls.supported).toBe(false);
    expect(p.isolation.supported).toBe(false);
  });

  it('workspace-backed chat locks ghostMode, publicShare, and reachAndTeam with workspace_attached (visible explanations!) and unlocks workspaceControls + isolation', () => {
    const p = computeChatSettingsPolicy({ ...BASE_PLAIN_OWNER, workspaceAttached: true });
    expect(p.ghostMode).toEqual({ supported: true, visible: true, editable: false, lockedReason: 'workspace_attached' });
    expect(p.publicShare).toEqual({ supported: true, visible: true, editable: false, lockedReason: 'workspace_attached' });
    expect(p.reachAndTeam).toEqual({ supported: true, visible: true, editable: false, lockedReason: 'workspace_attached' });
    expect(p.workspaceAttach.supported).toBe(false);
    expect(p.workspaceControls).toEqual({ supported: true, visible: true, editable: true, lockedReason: null });
    expect(p.isolation).toEqual({ supported: true, visible: true, editable: true, lockedReason: null });
  });

  it('Ghost mode chat locks publicShare, reachAndTeam, and workspaceAttach with ghost_mode_enabled', () => {
    const p = computeChatSettingsPolicy({ ...BASE_PLAIN_OWNER, ghostMode: true });
    expect(p.ghostMode.editable).toBe(true);
    expect(p.publicShare).toEqual({ supported: true, visible: true, editable: false, lockedReason: 'ghost_mode_enabled' });
    expect(p.reachAndTeam).toEqual({ supported: true, visible: true, editable: false, lockedReason: 'ghost_mode_enabled' });
    expect(p.workspaceAttach).toEqual({ supported: true, visible: true, editable: false, lockedReason: 'ghost_mode_enabled' });
  });

  it('publicly shared chat locks ghostMode and workspaceAttach with public_link_active', () => {
    const p = computeChatSettingsPolicy({ ...BASE_PLAIN_OWNER, activePublicLink: true });
    expect(p.ghostMode).toEqual({ supported: true, visible: true, editable: false, lockedReason: 'public_link_active' });
    expect(p.workspaceAttach).toEqual({ supported: true, visible: true, editable: false, lockedReason: 'public_link_active' });
  });

  it('channel/team-published chat locks ghostMode and workspaceAttach with channel_or_team_active', () => {
    const p = computeChatSettingsPolicy({ ...BASE_PLAIN_OWNER, namedAgentBound: true });
    expect(p.ghostMode).toEqual({ supported: true, visible: true, editable: false, lockedReason: 'channel_or_team_active' });
    expect(p.workspaceAttach).toEqual({ supported: true, visible: true, editable: false, lockedReason: 'channel_or_team_active' });
  });

  it('hides owner-only controls from kid accounts and non-owner members', () => {
    const kid = computeChatSettingsPolicy({ ...BASE_PLAIN_OWNER, isChild: true });
    for (const k of Object.keys(kid) as Array<keyof typeof kid>) {
      expect(kid[k].visible).toBe(false);
    }
    const member = computeChatSettingsPolicy({ ...BASE_PLAIN_OWNER, isOwner: false });
    for (const k of Object.keys(member) as Array<keyof typeof member>) {
      expect(member[k].visible).toBe(false);
    }
  });

  it('locks supervisor chats cleanly', () => {
    const sup = computeChatSettingsPolicy({ ...BASE_PLAIN_OWNER, isProjectSupervisor: true });
    expect(sup.standingInstructions.lockedReason).toBe('supervisor_chat');
    expect(sup.ghostMode.lockedReason).toBe('supervisor_chat');
    expect(sup.reachAndTeam.lockedReason).toBe('supervisor_chat');
    expect(sup.workspaceAttach.lockedReason).toBe('supervisor_chat');
  });
});

describe('Phase 4 — shared enforcement parity guards', () => {
  it('isShareLinkActive honors isActive and expiresAt cleanly', () => {
    const now = new Date('2026-12-25T00:00:00Z');
    expect(isShareLinkActive(null, now)).toBe(false);
    expect(isShareLinkActive({ isActive: false, expiresAt: null }, now)).toBe(false);
    expect(isShareLinkActive({ isActive: true, expiresAt: null }, now)).toBe(true);
    expect(isShareLinkActive({ isActive: true, expiresAt: new Date('2026-12-24T23:59:59Z') }, now)).toBe(false);
    expect(isShareLinkActive({ isActive: true, expiresAt: new Date('2026-12-26T00:00:00Z') }, now)).toBe(true);
  });

  it('assertCanAttachWorkspace rejects Ghost, active public link, named-agent, supervisor, and child chats', () => {
    expect(assertCanAttachWorkspace(BASE_PLAIN_OWNER).ok).toBe(true);
    expect(assertCanAttachWorkspace({ ...BASE_PLAIN_OWNER, ghostMode: true })).toMatchObject({ ok: false, statusCode: 400, reason: 'ghost_mode_enabled' });
    expect(assertCanAttachWorkspace({ ...BASE_PLAIN_OWNER, activePublicLink: true })).toMatchObject({ ok: false, statusCode: 400, reason: 'public_link_active' });
    expect(assertCanAttachWorkspace({ ...BASE_PLAIN_OWNER, namedAgentBound: true })).toMatchObject({ ok: false, statusCode: 400, reason: 'channel_or_team_active' });
    expect(assertCanAttachWorkspace({ ...BASE_PLAIN_OWNER, isSupervisor: true })).toMatchObject({ ok: false, statusCode: 400, reason: 'supervisor_chat' });
    expect(assertCanAttachWorkspace({ ...BASE_PLAIN_OWNER, isChild: true })).toMatchObject({ ok: false, statusCode: 403, reason: 'kid_account' });
  });

  it('assertCanSetGhostMode enforces mutual exclusion with workspace, public link, and channels/team', () => {
    expect(assertCanSetGhostMode(BASE_PLAIN_OWNER, true).ok).toBe(true);
    expect(assertCanSetGhostMode({ ...BASE_PLAIN_OWNER, workspaceAttached: true }, true)).toMatchObject({ ok: false, reason: 'workspace_attached' });
    expect(assertCanSetGhostMode({ ...BASE_PLAIN_OWNER, activePublicLink: true }, true)).toMatchObject({ ok: false, reason: 'public_link_active' });
    expect(assertCanSetGhostMode({ ...BASE_PLAIN_OWNER, namedAgentBound: true }, true)).toMatchObject({ ok: false, reason: 'channel_or_team_active' });
    // Turning Ghost OFF on a plain chat with no workspace/supervisor stays allowed.
    expect(assertCanSetGhostMode({ ...BASE_PLAIN_OWNER, activePublicLink: true }, false).ok).toBe(true);
  });

  it('assertCanCreatePublicShare blocks both coding and Ghost chats', () => {
    expect(assertCanCreatePublicShare({ workspaceAttached: false, ghostMode: false }).ok).toBe(true);
    expect(assertCanCreatePublicShare({ workspaceAttached: true, ghostMode: false })).toMatchObject({ ok: false, reason: 'coding_chat' });
    expect(assertCanCreatePublicShare({ workspaceAttached: false, ghostMode: true })).toMatchObject({ ok: false, reason: 'ghost_chat' });
  });

  it('assertCanStartWorkspaceRun fails closed on corrupt conflicting rows', () => {
    expect(assertCanStartWorkspaceRun({ ghostMode: false, activePublicLink: false, namedAgentBound: false }).ok).toBe(true);
    expect(assertCanStartWorkspaceRun({ ghostMode: true, activePublicLink: false, namedAgentBound: false })).toMatchObject({ ok: false, statusCode: 409, reason: 'ghost_mode_enabled' });
    expect(assertCanStartWorkspaceRun({ ghostMode: false, activePublicLink: true, namedAgentBound: false })).toMatchObject({ ok: false, statusCode: 409, reason: 'public_link_active' });
    expect(assertCanStartWorkspaceRun({ ghostMode: false, activePublicLink: false, namedAgentBound: true })).toMatchObject({ ok: false, statusCode: 409, reason: 'channel_or_team_active' });
  });

  it('exhaustive 2^6 truth-table parity: computeChatSettingsPolicy never drifts from write guards', () => {
    expect(assertCanAttachWorkspace({ ...BASE_PLAIN_OWNER, isArchived: true })).toMatchObject({
      ok: false,
      statusCode: 400,
      reason: 'archived',
    });

    const bools = [false, true];
    for (const workspaceAttached of bools) {
      for (const ghostMode of bools) {
        for (const activePublicLink of bools) {
          for (const namedAgentBound of bools) {
            for (const isSupervisor of bools) {
              for (const isArchived of bools) {
                const facts: ChatPostureFacts = {
                  ...BASE_PLAIN_OWNER,
                  workspaceAttached,
                  ghostMode,
                  activePublicLink,
                  namedAgentBound,
                  isSupervisor,
                  isArchived,
                };
                const policy = computeChatSettingsPolicy(facts);

                // Attach workspace parity (when not already workspace-attached)
                if (!workspaceAttached) {
                  expect(policy.workspaceAttach.editable).toBe(assertCanAttachWorkspace(facts).ok);
                } else {
                  expect(policy.workspaceAttach.supported).toBe(false);
                }

                // Enable Ghost parity (archived chats also lock Ghost in UI policy)
                const ghostEnableOk = assertCanSetGhostMode(facts, true).ok && !isArchived;
                expect(policy.ghostMode.editable).toBe(ghostEnableOk);

                // Public share parity (archived chats also lock publicShare in UI policy)
                const shareOk = assertCanCreatePublicShare(facts).ok && !isArchived;
                expect(policy.publicShare.editable).toBe(shareOk);
              }
            }
          }
        }
      }
    }
  });
});

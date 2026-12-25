/**
 * Unit tests for centralized User Space policy (`user-space-policy.ts`).
 */

import {
  USER_SPACE_NAME,
  eligibleForOrdinaryProjectSurface,
  excludeUserSpaceWhere,
  isUserSpaceProject,
  parseUserSpaceFlags,
  personalWorkspaceDefaults,
  shouldIsolateUserSpaceChat,
  shouldSkipUserSpaceProjectState,
  userSpaceBundleWarning,
  userSpaceChatScope,
  type OrdinaryProjectSurface,
} from './user-space-policy';

describe('user-space-policy', () => {
  const ordinary = { isUserSpace: false };
  const personal = { isUserSpace: true };

  it('identifies persisted isUserSpace strictly', () => {
    expect(isUserSpaceProject(personal)).toBe(true);
    expect(isUserSpaceProject(ordinary)).toBe(false);
    expect(isUserSpaceProject({ isUserSpace: null })).toBe(false);
    expect(isUserSpaceProject(null)).toBe(false);
  });

  it('isolates non-supervisor User Space chats by default and respects kill switch =1 only', () => {
    expect(userSpaceChatScope({ isUserSpace: true }, parseUserSpaceFlags({}))).toBe('same-chat');
    expect(shouldIsolateUserSpaceChat({ isUserSpace: true }, {})).toBe(true);
    expect(shouldIsolateUserSpaceChat({ isUserSpace: true, isSupervisorChat: true }, {})).toBe(false);
    expect(shouldIsolateUserSpaceChat({ isUserSpace: false }, {})).toBe(false);

    // Only exact '1' disables isolation.
    expect(shouldIsolateUserSpaceChat({ isUserSpace: true }, { USER_SPACE_CHAT_ISOLATION_DISABLED: 'true' })).toBe(true);
    expect(shouldIsolateUserSpaceChat({ isUserSpace: true }, { USER_SPACE_CHAT_ISOLATION_DISABLED: '1' })).toBe(false);
    expect(shouldSkipUserSpaceProjectState(personal, {})).toBe(true);
    expect(shouldSkipUserSpaceProjectState(personal, { USER_SPACE_CHAT_ISOLATION_DISABLED: '1' })).toBe(false);
    expect(shouldSkipUserSpaceProjectState(ordinary, {})).toBe(false);
  });

  it('excludes User Space across every ordinary-project surface', () => {
    const surfaces: OrdinaryProjectSurface[] = [
      'catalog',
      'fleet',
      'project-digest',
      'project-supervisor',
      'procedural-promotion',
      'federated-recall',
      'memory-toc',
      'auto-local-workspace',
      'archive',
    ];
    for (const s of surfaces) {
      expect(eligibleForOrdinaryProjectSurface(ordinary, s)).toBe(true);
      expect(eligibleForOrdinaryProjectSurface(personal, s)).toBe(false);
    }
    expect(excludeUserSpaceWhere()).toEqual({ isUserSpace: false });
  });

  it('computes adult vs kid personal workspace creation defaults safely', () => {
    expect(personalWorkspaceDefaults(false)).toEqual({
      name: USER_SPACE_NAME,
      isUserSpace: true,
      isPublic: false,
      supervised: true,
      repoProvider: 'blank',
    });
    expect(personalWorkspaceDefaults(true)).toEqual({
      name: USER_SPACE_NAME,
      isUserSpace: true,
      isPublic: false,
      supervised: true,
      repoProvider: null,
    });
  });

  it('emits bundle export warning strictly for User Space projects', () => {
    expect(userSpaceBundleWarning(ordinary)).toBeNull();
    expect(userSpaceBundleWarning(personal)).toContain('USER-SPACE project');
  });
});

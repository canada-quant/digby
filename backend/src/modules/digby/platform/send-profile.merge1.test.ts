/**
 * ONE per-message harness-profile rule (`platform/send-profile.ts`):
 *   1. `escalation`                  → `chat` (Dig deeper deepens a chat answer, even on a satellite chat)
 *   2. `capability.hasWorkspaceState` → `coding` (workspace explicitly attached)
 *   3. Otherwise                     → `chat` (never auto-converts on a keyword)
 */

const mockGetChatCapability = jest.fn();
jest.mock('../coding/coding-data.service', () => ({
  getChatCapability: (...a: any[]) => mockGetChatCapability(...a),
}));

import { resolveSendProfile } from './send-profile';

const CHAT = {
  id: 'chat-0000-1111',
  userId: 'u1',
  projectId: 'p1',
  title: 'T',
  isSupervisor: false,
  isProjectSupervisor: false,
};

const CAP_SATELLITE = { codeCapable: true, hasWorkspaceState: true, workspaceReady: true };
const CAP_CAPABLE_ONLY = { codeCapable: true, hasWorkspaceState: false, workspaceReady: false };
const CAP_PLAIN = { codeCapable: false, hasWorkspaceState: false, workspaceReady: false };

beforeEach(() => {
  jest.clearAllMocks();
  mockGetChatCapability.mockResolvedValue(CAP_CAPABLE_ONLY);
});

describe('resolveSendProfile — crisp 3-branch routing rule', () => {
  it('routes to coding iff the chat already carries a workspace satellite', async () => {
    mockGetChatCapability.mockResolvedValue(CAP_SATELLITE);
    const d = await resolveSendProfile({
      chat: { ...CHAT, isProjectSupervisor: true },
      senderUserId: 'u1',
      message: 'what is the weather',
    });
    expect(d).toEqual({
      profile: 'coding',
      capability: CAP_SATELLITE,
      attached: false,
      declined: null,
    });
  });

  it('a Dig-deeper escalation always stays on chat, even on a chat with a workspace satellite', async () => {
    mockGetChatCapability.mockResolvedValue(CAP_SATELLITE);
    const d = await resolveSendProfile({
      chat: CHAT,
      senderUserId: 'u1',
      message: 'dig deeper on that answer',
      escalation: true,
    });
    expect(d).toEqual({
      profile: 'chat',
      capability: CAP_SATELLITE,
      attached: false,
      declined: 'escalation',
    });
  });

  it('a satellite-less chat stays on chat even when codeCapable=true and the message contains code keywords (never auto-converts)', async () => {
    mockGetChatCapability.mockResolvedValue(CAP_CAPABLE_ONLY);
    const d = await resolveSendProfile({
      chat: CHAT,
      senderUserId: 'u1',
      message: 'fix the failing build in agent.ts',
    });
    expect(d).toEqual({
      profile: 'chat',
      capability: CAP_CAPABLE_ONLY,
      attached: false,
      declined: 'no_workspace',
    });
  });

  it('an incapable chat stays on chat', async () => {
    mockGetChatCapability.mockResolvedValue(CAP_PLAIN);
    const d = await resolveSendProfile({
      chat: CHAT,
      senderUserId: 'u1',
      message: 'fix the failing build',
    });
    expect(d).toEqual({
      profile: 'chat',
      capability: CAP_PLAIN,
      attached: false,
      declined: 'no_workspace',
    });
  });

  it('fails closed to chat if the capability lookup throws', async () => {
    mockGetChatCapability.mockRejectedValue(new Error('db down'));
    const d = await resolveSendProfile({
      chat: CHAT,
      senderUserId: 'u1',
      message: 'fix the failing build',
    });
    expect(d).toEqual({
      profile: 'chat',
      capability: { codeCapable: false, hasWorkspaceState: false, workspaceReady: false },
      attached: false,
      declined: 'no_workspace',
    });
  });
});

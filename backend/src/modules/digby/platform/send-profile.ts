/**
 * ONE per-message harness-profile rule, in ONE place.
 *
 * A workspace is an explicitly attached capability (`⋯ → Attach workspace`,
 * `attach_workspace`, or `start_coding_session`), NEVER silently auto-converted
 * on a keyword in a plain chat:
 *
 *   1. `input.escalation`              → `chat` (Dig deeper deepens a chat answer)
 *   2. `capability.hasWorkspaceState`  → `coding` (workspace already attached)
 *   3. Otherwise                       → `chat`
 *
 * Fail-closed on capability read errors: degrades to `chat`.
 */

import type { ChatCapability } from '../coding/coding-data.service';

/** Which harness a single message runs. */
export type SendProfile = 'coding' | 'chat';

/** Why routing stayed on the chat profile (null when routing coding). */
export type ProbeDecline = 'escalation' | 'no_workspace';

export interface SendProfileChat {
  id: string;
  userId: string;
  projectId?: string | null;
  title?: string;
  isSupervisor?: boolean | null;
  isProjectSupervisor?: boolean | null;
}

export interface ResolveSendProfileInput {
  chat: SendProfileChat;
  /** The user id performing the send. */
  senderUserId: string;
  message: string;
  /** Caller metadata (retained for signature stability; routing never auto-converts). */
  origin?: 'user' | 'agent' | 'webhook';
  segment?: string;
  hasUploads?: boolean;
  /** A Dig-deeper escalation: deepens a chat answer and never routes coding. */
  escalation?: boolean;
  senderIsChild?: boolean;
  probe?: boolean;
}

export interface SendProfileDecision {
  profile: SendProfile;
  capability: ChatCapability;
  /** Always false — workspaces are attached explicitly, never converted on send. */
  attached: boolean;
  /** Why routing stayed on chat (null when routing coding). */
  declined: ProbeDecline | null;
}

const CAP_NONE: ChatCapability = { codeCapable: false, hasWorkspaceState: false, workspaceReady: false };

/**
 * THE per-message harness-profile rule. Shared by the REST send seam,
 * the web SSE stream seam, and the back-compat GET start seam.
 */
export async function resolveSendProfile(input: ResolveSendProfileInput): Promise<SendProfileDecision> {
  const { getChatCapability } = await import('../coding/coding-data.service');
  const capability = await getChatCapability(input.chat as any).catch(() => CAP_NONE);

  // Dig-deeper deepens a chat answer — never enters the coding harness even on a satellite chat.
  if (input.escalation) {
    return { profile: 'chat', capability, attached: false, declined: 'escalation' };
  }

  // Only an explicitly attached workspace satellite routes to the coding harness.
  if (capability.hasWorkspaceState) {
    return { profile: 'coding', capability, attached: false, declined: null };
  }

  return { profile: 'chat', capability, attached: false, declined: 'no_workspace' };
}

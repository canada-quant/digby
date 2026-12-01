/**
 * Which supervisor dashboard a chat's side panel leads with (owner 2026-10-08: "project supervisor chats on the
 * sidebar dont show the projects overview and schedules … goals sessions working on todos cost and token usage …
 * build out a special sidebar specifically for project supervisors? and then also a special sidebar for the fleet
 * supervisor"). A Fleet Supervisor chat (isSupervisor) gets the Fleet panel; a project supervisor chat
 * (isProjectSupervisor + its projectId) gets that project's panel — first in the side panel and opened by default.
 * Every other chat is unchanged. Rendering: app/crossmodel/components/supervisor-panel/*.
 */

export type SupervisorPanelKind = 'project' | 'fleet';
export interface SupervisorPanelTarget { kind: SupervisorPanelKind; projectId: string | null }

/** Minimum viewport width (px) at which opening a supervisor chat auto-opens the right-hand side panel. */
export const SUPERVISOR_PANEL_AUTO_OPEN_MIN_WIDTH = 1024;

export function supervisorPanelFor(chat: { isSupervisor?: boolean | null; isProjectSupervisor?: boolean | null; projectId?: string | null } | null | undefined): SupervisorPanelTarget | null {
  if (!chat) return null;
  if (chat.isSupervisor) return { kind: 'fleet', projectId: chat.projectId ?? null };
  if (chat.isProjectSupervisor && chat.projectId) return { kind: 'project', projectId: chat.projectId };
  return null;
}

/**
 * Whether opening a supervisor chat should automatically open the right-hand
 * side-panel drawer. Desktop viewports (>= 1024 px) have room beside the chat;
 * narrower/mobile viewports keep the drawer closed by default so it never
 * covers the conversation.
 */
export function shouldAutoOpenSupervisorPanel(
  target: SupervisorPanelTarget | null | undefined,
  viewportWidth: number | null | undefined,
): boolean {
  if (!target) return false;
  return typeof viewportWidth === 'number' && Number.isFinite(viewportWidth) && viewportWidth >= SUPERVISOR_PANEL_AUTO_OPEN_MIN_WIDTH;
}

export interface SupervisorAutoOpenTracker {
  /** Record the active chatId; switching to a different chat resets the per-visit auto-open guard. */
  observeChat(chatId: string | null | undefined): void;
  /**
   * Returns true at most once per active chat visit when the supervisor side
   * panel should auto-open on desktop. Keeping this tracker at module scope
   * preserves the guard across plain↔coding remounts of the same chatId so a
   * manually closed panel is never forced back open.
   */
  claimAutoOpen(
    chatId: string | null | undefined,
    target: SupervisorPanelTarget | null | undefined,
    viewportWidth: number | null | undefined,
  ): boolean;
  /** Reset tracker state (for tests). */
  reset(): void;
}

export function createSupervisorAutoOpenTracker(): SupervisorAutoOpenTracker {
  let activeChatId: string | null = null;
  let autoOpenedChatId: string | null = null;
  return {
    observeChat(chatId) {
      const next = chatId ?? null;
      if (next !== activeChatId) {
        activeChatId = next;
        autoOpenedChatId = null;
      }
    },
    claimAutoOpen(chatId, target, viewportWidth) {
      if (!chatId) return false;
      if (chatId !== activeChatId) {
        activeChatId = chatId;
        autoOpenedChatId = null;
      }
      if (autoOpenedChatId === chatId) return false;
      autoOpenedChatId = chatId;
      return shouldAutoOpenSupervisorPanel(target, viewportWidth);
    },
    reset() {
      activeChatId = null;
      autoOpenedChatId = null;
    },
  };
}

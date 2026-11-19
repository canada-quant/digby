/**
 * CHAT-10 — which chats ran the code interpreter in GHOST mode during the turn
 * now in flight. A ghost chat's sandbox lives for one turn: run_python marks
 * the chat here, and the turn's end (chat-agent.service runChatAgentTurn) takes
 * the mark and removes the sandbox.
 *
 * PURE LEAF — no imports, so the chat-agent service can read it statically and
 * only load the sandbox module when there is actually something to remove.
 */

/**
 * Every GeneratedFile row run_python writes opens its textContent with this
 * marker — the one handle deleteChat has to delete a GHOST chat's Python
 * outputs with the chat (generated_files has no "made by" column).
 */
export const PYTHON_OUTPUT_MARKER = '[Python output]';

const ghostTurns = new Set<string>();

/** run_python ran in this ghost chat during the current turn. */
export function markGhostPythonTurn(chatId: string): void {
  if (chatId) ghostTurns.add(chatId);
}

/** Take (and clear) the mark — true when the chat's sandbox must be removed now. */
export function takeGhostPythonTurn(chatId: string | null | undefined): boolean {
  return !!chatId && ghostTurns.delete(chatId);
}

/** Test seam. */
export function __resetGhostPythonTurnsForTest(): void {
  ghostTurns.clear();
}

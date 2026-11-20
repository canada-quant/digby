/**
 * An in-memory hand-over from the "Ask Digby" Shortcut (app/intent/[id].tsx,
 * after its App Group check) to the chat screen, which sends the text as the
 * user's first message. Deliberately NOT a URL parameter: a digby://chat link
 * from anywhere else can never make the app send a message — at most a
 * digby://new-chat?text= link pre-fills the composer for the user to send.
 */

const pending = new Map<string, string>();

export function setPendingSend(chatId: string, text: string): void {
  pending.set(chatId, text);
}

/** Take (and forget) the text waiting for this chat, if any. */
export function takePendingSend(chatId: string): string | undefined {
  const text = pending.get(chatId);
  pending.delete(chatId);
  return text;
}

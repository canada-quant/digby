/**
 * An in-memory hand-over from the "Ask Digby" Shortcut (app/intent/[id].tsx,
 * after its App Group check) or the Share Sheet intake screen (app/share.tsx)
 * to the chat screen, which sends the text (and optional pre-uploaded
 * `uploadIds`) as the user's message. Deliberately NOT a URL parameter: a
 * digby://chat link from anywhere else can never make the app send a message —
 * at most a digby://new-chat?text= link pre-fills the composer for the user to
 * send.
 */

export interface PendingSendPayload {
  text: string;
  uploadIds?: string[];
}

const pending = new Map<string, PendingSendPayload>();

export function setPendingSend(chatId: string, text: string, uploadIds?: string[]): void {
  pending.set(chatId, {
    text,
    ...(uploadIds && uploadIds.length > 0 ? { uploadIds } : {}),
  });
}

/** Take (and forget) the full payload (text + optional uploadIds) waiting for this chat. */
export function takePendingSendPayload(chatId: string): PendingSendPayload | undefined {
  const payload = pending.get(chatId);
  pending.delete(chatId);
  return payload;
}

/** Take (and forget) the text waiting for this chat, if any. Backwards-compatible wrapper. */
export function takePendingSend(chatId: string): string | undefined {
  return takePendingSendPayload(chatId)?.text;
}

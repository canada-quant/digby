/**
 * Send an iMessage via AppleScript (Messages.app automation).
 *
 * - 1-to-1 direct messages: pass recipient and text as argv items to the
 *   `on run argv` handler so the message body is never interpolated into the
 *   script source — no escaping bugs, no script injection.
 * - Group chats (G19): when `opts.chatGuid` is provided, validate + escape the
 *   chat GUID against AppleScript injection and target `chat id "<escaped>"`
 *   in Messages.app while still passing the message text strictly via `argv`.
 *
 * First send triggers a macOS Automation permission prompt.
 */

import { execFile } from 'child_process';

const SEND_SCRIPT = `on run argv
  set targetBuddy to item 1 of argv
  set targetText to item 2 of argv
  tell application "Messages"
    set theService to 1st account whose service type = iMessage
    set theBuddy to participant targetBuddy of theService
    send targetText to theBuddy
  end tell
end run`;

const MAX_CHAT_GUID_LEN = 200;
const SAFE_CHAT_GUID_RE = /^[A-Za-z0-9_;:+\-.@#]+$/;

/**
 * Escape a string for safe inclusion inside an AppleScript double-quoted literal.
 * Strips control characters (including CR/LF/NUL) and escapes backslashes + double quotes.
 * Pure.
 */
export function escapeAppleScriptString(value: string): string {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"');
}

/**
 * Validate a Messages.app `chat.guid` (e.g. `iMessage;+;chat123456789012345678`).
 * Rejects control characters, whitespace, quotes, backslashes, parentheses, and
 * shell/AppleScript metacharacters. Throws on invalid input (fail-closed). Pure.
 */
export function validateChatGuid(chatGuid: string): string {
  const trimmed = String(chatGuid ?? '').trim();
  if (!trimmed || trimmed.length > MAX_CHAT_GUID_LEN) {
    throw new Error('Invalid chatGuid: must be a non-empty string up to 200 characters');
  }
  if (!SAFE_CHAT_GUID_RE.test(trimmed)) {
    throw new Error('Invalid chatGuid: contains disallowed characters');
  }
  return trimmed;
}

/**
 * Build the AppleScript source that sends `argv[1]` to a group chat identified
 * by `chat id "<escaped-chatGuid>"`. Validates AND escapes `chatGuid` against
 * AppleScript injection. Pure.
 */
export function buildGroupSendScript(chatGuid: string): string {
  const valid = validateChatGuid(chatGuid);
  const escaped = escapeAppleScriptString(valid);
  return `on run argv
  set targetText to item 1 of argv
  tell application "Messages"
    set targetChat to chat id "${escaped}"
    send targetText to targetChat
  end tell
end run`;
}

export interface SendMessageOptions {
  /** Group chat GUID (`chat.guid` from chat.db). When set, replies to the group chat instead of a 1-to-1 buddy. */
  chatGuid?: string;
}

/**
 * Build the `osascript` argv array for either a 1-to-1 buddy send or a group
 * `chat id` send. Pure (testable without invoking osascript).
 */
export function buildSendCommand(
  to: string,
  text: string,
  opts?: SendMessageOptions,
): { args: string[]; target: string; mode: 'direct' | 'group' } {
  const rawChatGuid = typeof opts?.chatGuid === 'string' ? opts.chatGuid.trim() : '';
  if (rawChatGuid) {
    const validGuid = validateChatGuid(rawChatGuid);
    return {
      args: ['-e', buildGroupSendScript(validGuid), text],
      target: validGuid,
      mode: 'group',
    };
  }
  return {
    args: ['-e', SEND_SCRIPT, to, text],
    target: to,
    mode: 'direct',
  };
}

export function sendMessage(
  to: string,
  text: string,
  opts?: SendMessageOptions,
  execFileImpl: typeof execFile = execFile,
): Promise<{ sent: boolean; to: string; chatGuid?: string }> {
  return new Promise((resolve, reject) => {
    let cmd: ReturnType<typeof buildSendCommand>;
    try {
      cmd = buildSendCommand(to, text, opts);
    } catch (err) {
      reject(err);
      return;
    }
    execFileImpl(
      'osascript',
      cmd.args,
      { timeout: 15000 },
      (err, _stdout, stderr) => {
        if (err) {
          reject(new Error((stderr && stderr.trim()) || err.message));
          return;
        }
        if (cmd.mode === 'group') {
          resolve({ sent: true, to: cmd.target, chatGuid: cmd.target });
        } else {
          resolve({ sent: true, to });
        }
      },
    );
  });
}

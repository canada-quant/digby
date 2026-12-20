/**
 * CHAT-15 — notes stay out of the ENG-17 training export.
 *
 * A note is the user's own content. What reached the CHAT — the user's
 * messages and the assistant's answers — is exported like any turn (and goes
 * through the export's privacy pass). What only the MODEL saw is not:
 *   - the attached-notes context block is system context, which the export
 *     never reads (it is rebuilt per turn and never persisted);
 *   - the note tools' results (list_notes / read_note bodies and excerpts,
 *     create_note / edit_note receipts and diffs) are replaced by a marker;
 *   - the note text in their ARGUMENTS (create_note body / title / folder /
 *     tags, edit_note hunks / append / title) is dropped — only noteId stays.
 *
 * Pure leaf: no imports. trajectory-builder.ts applies it to a run's steps
 * before anything else reads them.
 */

export const NOTE_TOOL_NAMES_FOR_EXPORT: ReadonlySet<string> = new Set(['list_notes', 'read_note', 'create_note', 'edit_note']);

export const NOTE_EXPORT_MARKER = '[note content omitted: notes are excluded from the training export]';

/** The arguments a note tool call keeps in the export (ids and paging only). */
const KEEP_ARGS: ReadonlySet<string> = new Set(['noteId', 'offset', 'limit', 'attach', 'confirmationId']);

function redactArgs(args: unknown): unknown {
  if (typeof args === 'string') {
    try { return redactArgs(JSON.parse(args)); } catch { return {}; }
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) return {};
  const out: Record<string, unknown> = {};
  let dropped = false;
  for (const [k, v] of Object.entries(args as Record<string, unknown>)) {
    if (KEEP_ARGS.has(k)) out[k] = v;
    else dropped = true;
  }
  if (dropped) out.omitted = NOTE_EXPORT_MARKER;
  return out;
}

interface StepLike {
  type: string;
  name?: string;
  content?: string;
  toolCalls?: Array<{ name: string; args: unknown }>;
}

/** Redact the note tools' content in place. Returns how many texts were replaced. */
export function redactNoteToolSteps(steps: StepLike[]): number {
  let n = 0;
  for (const s of steps) {
    if (s.type === 'tool_result' && s.name && NOTE_TOOL_NAMES_FOR_EXPORT.has(s.name)) {
      if (s.content !== NOTE_EXPORT_MARKER) { s.content = NOTE_EXPORT_MARKER; n += 1; }
    }
    if (s.type === 'assistant' && Array.isArray(s.toolCalls)) {
      for (const tc of s.toolCalls) {
        if (tc && NOTE_TOOL_NAMES_FOR_EXPORT.has(tc.name)) { tc.args = redactArgs(tc.args); n += 1; }
      }
    }
  }
  return n;
}

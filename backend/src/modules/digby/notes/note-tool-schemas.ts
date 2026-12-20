/**
 * CHAT-15 — the assistant's note tools: list_notes, read_note, create_note,
 * edit_note. Schemas + names only (a pure leaf: coding/agent.ts imports it
 * statically for the tool lists; the executor, note-tools.ts, is imported
 * lazily at dispatch).
 *
 * Descriptions are held to the tool-description budget (800 characters
 * top-level, 400 per parameter — coding/tool-description-budget.test.ts) and
 * carry no provenance. The why lives here:
 *   - edit_note is PATCH-STYLE (apply_patch's exact-match hunks, note-patch.ts):
 *     a rewrite-the-whole-note tool would let one bad turn silently drop text;
 *     a hunk that does not match exactly once is refused, atomically.
 *   - create_note attaches the new note to the chat by default, so it rides
 *     the chat's context and a later scheduled run of the chat may edit it.
 *   - The write gating (human vs machine runs, ghost chats) is enforced in
 *     note-tools.ts, not described to the model at length.
 *
 * Ported from the public repo (canada-quant/digby 567ee30, PR #128 — CHAT-15).
 */

export const NOTE_TOOL_NAMES = ['list_notes', 'read_note', 'create_note', 'edit_note'] as const;
export type NoteToolName = (typeof NOTE_TOOL_NAMES)[number];
const NAMES: ReadonlySet<string> = new Set(NOTE_TOOL_NAMES);

export function isNoteToolName(name: unknown): name is NoteToolName {
  return typeof name === 'string' && NAMES.has(name);
}

/** The tools that change a note (create_note makes one; edit_note changes one). */
export const NOTE_WRITE_TOOL_NAMES: readonly NoteToolName[] = ['create_note', 'edit_note'];

/**
 * The first line of a SUCCESSFUL edit_note result (note-tools.ts editNoteTool):
 * `Edited note "<title>" · id <uuid> · now version <n> (<summary>).` — the chat
 * card's layout contract (frontend lib/note-edit.ts). A refusal, a staged
 * confirmation or a failed patch never starts this way.
 */
export const NOTE_EDIT_RESULT_HEAD_RE = /^Edited note ".*" · id [0-9a-f-]{36} · now version \d+ \([^)]*\)\./;

/**
 * Is this tool result a successful note edit (the card the user reads and can
 * Undo)? The minimal view keeps exactly these results — they are the user's
 * own note text, not machinery (view/minimal-view.ts). Pure.
 */
export function isNoteEditCardResult(name: unknown, result: unknown): result is string {
  return name === 'edit_note' && typeof result === 'string' && NOTE_EDIT_RESULT_HEAD_RE.test(result);
}

export const NOTE_TOOL_SCHEMAS = [
  {
    type: 'function' as const,
    function: {
      name: 'list_notes',
      description: 'List the user\'s notes (their Notes page): title, id, folder, tags, when each changed, and whether it is attached to this chat (attached notes are already in your context). Pass query to search titles and text. Then read_note for a whole note, edit_note to change one, create_note for a new one.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Words to look for in note titles and text (optional).' },
          limit: { type: 'number', description: 'Most notes to list (default 20, at most 100).' },
        },
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'read_note',
      description: 'Read one of the user\'s notes in full (markdown) with its current version. Long notes are paged: pass offset to continue where the last read stopped. Quote text from here exactly when you edit the note.',
      parameters: {
        type: 'object',
        properties: {
          noteId: { type: 'string', description: 'The note id (from list_notes or an attached note).' },
          offset: { type: 'number', description: '0-based character offset (default 0).' },
        },
        required: ['noteId'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'create_note',
      description: 'Save a NEW note to the user\'s Notes page when they ask you to write something down, start a note, or keep a list, plan, draft or summary for later. The body is markdown. The note is attached to this chat, so it stays in your context and you can change it later with edit_note. Never use it to change an existing note.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'A short title (one line).' },
          body: { type: 'string', description: 'The note in markdown.' },
          folder: { type: 'string', description: 'Optional folder name to file it under.' },
          tags: { type: 'array', items: { type: 'string' }, description: 'Optional tags.' },
          attach: { type: 'boolean', description: 'Attach it to this chat (default true).' },
          confirmationId: { type: 'string', description: 'Omit on the first call; after needsConfirmation, re-call with ONLY this id once the user confirms in a NEW message.' },
        },
        required: ['title', 'body'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'edit_note',
      description: 'Change one of the user\'s notes IN PLACE with find / replace hunks. Each old_string must appear exactly once in the note (quote it exactly, with enough surrounding text to be unique) and is replaced by new_string. All hunks apply together or none do. append adds text at the end; title renames it. Every edit is saved as a revision the user can undo. Prefer small hunks to rewriting the note.',
      parameters: {
        type: 'object',
        properties: {
          noteId: { type: 'string', description: 'The note id (from list_notes or an attached note).' },
          hunks: {
            type: 'array',
            description: 'Replacements, applied in order.',
            items: {
              type: 'object',
              properties: {
                old_string: { type: 'string', description: 'Exact text from the note; it must appear exactly once.' },
                new_string: { type: 'string', description: 'The text to put in its place ("" deletes it).' },
              },
              required: ['old_string', 'new_string'],
            },
          },
          append: { type: 'string', description: 'Text to add at the end of the note.' },
          title: { type: 'string', description: 'A new title (optional).' },
          confirmationId: { type: 'string', description: 'Omit on the first call; after needsConfirmation, re-call with ONLY this id once the user confirms in a NEW message.' },
        },
        required: ['noteId'],
      },
    },
  },
];

/**
 * CHAT-15 notes — the bounds, in one place (the API enforces them; the
 * migration deliberately has no CHECK constraints so they can move).
 *
 * Pure leaf: no imports.
 */

export const NOTE_LIMITS = Object.freeze({
  /** Title characters (single line). */
  titleMax: 200,
  /** Body characters (markdown). */
  bodyMax: 100_000,
  /** Folder label characters (single line). */
  folderMax: 80,
  /** Tags per note, and characters per tag. */
  tagsMax: 12,
  tagMax: 40,
  /** Live + archived notes one account may hold. */
  notesPerUser: 2_000,
  /** Revisions kept per note (the newest; older ones are pruned on write). */
  revisionsKept: 50,
  /** Quick saves by the person within this window coalesce into one revision (autosave). */
  coalesceMs: 10 * 60_000,
  /** Notes attached to one chat. */
  attachmentsPerChat: 5,
  /** List page size (API and list_notes). */
  listPage: 100,
  /** Search query characters. */
  queryMax: 200,
  /** edit_note: hunks per call. */
  hunksMax: 50,
  /** read_note: characters per call (longer notes are paged). */
  readMax: 40_000,
  /** Attached-note context: characters per note, and in total across a chat's notes. */
  contextPerNote: 8_000,
  contextTotal: 16_000,
});

/** Revision sources. */
export const NOTE_REVISION_SOURCES = ['create', 'user', 'assistant', 'restore'] as const;
export type NoteRevisionSource = (typeof NOTE_REVISION_SOURCES)[number];

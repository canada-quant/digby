/**
 * Notes (CHAT-15) — edit_note's result text, parsed for the chat card
 * (app/crossmodel/components/notes/NoteEditCard.tsx).
 *
 * The backend's success result (backend notes/note-tools.ts editNoteTool) is a
 * layout contract: one header line
 *
 *   Edited note "<title>" · id <uuid> · now version <n> (<summary>). Saved as a revision — …
 *
 * then apply_patch's diff shape (`--- `, `+++ `, `@@ … @@`, `-` / `+` lines).
 * Anything else — a refusal, a staged confirm card, a failed patch — parses
 * as null and the transcript falls back to the generic tool card. Pure.
 */

export interface ParsedNoteEdit {
  title: string;
  noteId: string;
  version: number;
  summary: string;
  diff: Array<{ type: 'add' | 'del' | 'hunk'; text: string }>;
}

const HEADER_RE = /^Edited note "(.*)" · id ([0-9a-f-]{36}) · now version (\d+) \(([^)]*)\)\./i;

export function parseNoteEditResult(result: unknown): ParsedNoteEdit | null {
  if (typeof result !== 'string') return null;
  const lines = result.split('\n');
  const m = HEADER_RE.exec(lines[0] ?? '');
  if (!m) return null;
  const diff: ParsedNoteEdit['diff'] = [];
  for (const line of lines.slice(1)) {
    if (line.startsWith('--- ') || line.startsWith('+++ ')) continue;
    if (line.startsWith('@@')) diff.push({ type: 'hunk', text: line.replace(/^@@\s*|\s*@@$/g, '') });
    else if (line.startsWith('+')) diff.push({ type: 'add', text: line.slice(1) });
    else if (line.startsWith('-')) diff.push({ type: 'del', text: line.slice(1) });
  }
  return { title: m[1], noteId: m[2], version: Number(m[3]), summary: m[4], diff };
}

/** The Notes page link for one note (the page opens it from ?note=). */
export function noteHref(noteId: string): string {
  return `/notes?note=${encodeURIComponent(noteId)}`;
}

/**
 * stream-highlight — the ONE rule deciding whether a syntax-highlighted HTML
 * blob may be painted for the code currently on screen.
 *
 * WHY (ticket 335f7c15, "poor formatting … when it is generating"): the
 * highlight is produced by an ASYNC pass (shiki's `codeToHtml`). While a fence
 * streams, every new chunk changes `code` and kicks off a highlight for it; the
 * pass for the chunk before is still in flight. A component that stored only
 * the resulting html therefore painted the PREVIOUS chunk's markup for the
 * in-flight window, then snapped to the new text when the promise resolved —
 * once per streamed chunk, inside a code fence.
 *
 * The invariant: highlight markup is derived from ONE exact source string, so
 * it is only valid for THAT string. Anything else must fall back to the plain
 * `<pre>` (same text, same box, no reflow) rather than show stale glyphs.
 *
 * Pure and dependency-free — pinned in vitest.
 */

export interface HighlightValue {
  /** The exact code string the html was produced from. */
  code: string;
  html: string;
}

/**
 * The html safe to paint for `code`, or null when there is none.
 *
 * A missing highlight (still streaming, or the pass failed) is NOT an error:
 * the caller renders the unhighlighted code.
 */
export function highlightFor(current: HighlightValue | null | undefined, code: string): string | null {
  if (!current) return null;
  if (typeof current.html !== 'string' || current.html === '') return null;
  // Identity by VALUE: a stale blob for a longer/shorter prefix of the same
  // fence must never be shown as if it were this chunk.
  return current.code === code ? current.html : null;
}
/**
 * Position conversion between the model and the language server (ENG-13).
 *
 * The model speaks 1-based lines and 1-based CHARACTER columns (Unicode code
 * points — what a person counts in the line read_file showed). LSP speaks
 * 0-based lines and 0-based UTF-16 code-unit offsets (the protocol default
 * `positionEncoding`). A JS string is UTF-16, so an LSP `character` is a plain
 * string index into the line; only astral characters (emoji, some CJK) differ
 * between the two column systems.
 *
 * Line terminators follow the protocol: \r\n, \n and \r all end a line.
 *
 * Pure leaf.
 */

export interface LspPosition { line: number; character: number }
export interface LspRange { start: LspPosition; end: LspPosition }

/** UTF-16 offset of every line start (index 0 = 0). */
export function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 13 /* \r */) {
      if (text.charCodeAt(i + 1) === 10) i++;
      starts.push(i + 1);
    } else if (c === 10 /* \n */) {
      starts.push(i + 1);
    }
  }
  return starts;
}

/** The text of line `line0` (0-based) without its terminator, or null past the end. */
export function lineText(text: string, starts: number[], line0: number): string | null {
  if (!Number.isInteger(line0) || line0 < 0 || line0 >= starts.length) return null;
  const from = starts[line0];
  let to = line0 + 1 < starts.length ? starts[line0 + 1] : text.length;
  if (to > from && text.charCodeAt(to - 1) === 10) to--;
  if (to > from && text.charCodeAt(to - 1) === 13) to--;
  return text.slice(from, to);
}

/** 1-based code-point column → 0-based UTF-16 offset in `line` (clamped to the line end). */
export function columnToUtf16(line: string, column1: number): number {
  const want = Math.max(0, Math.floor(column1) - 1);
  let cp = 0;
  let i = 0;
  while (i < line.length && cp < want) {
    const c = line.charCodeAt(i);
    i += c >= 0xd800 && c <= 0xdbff && i + 1 < line.length ? 2 : 1;
    cp++;
  }
  return i;
}

/** 0-based UTF-16 offset in `line` → 1-based code-point column (clamped to the line end). */
export function utf16ToColumn(line: string, character: number): number {
  const stop = Math.max(0, Math.min(line.length, Math.floor(character)));
  let cp = 0;
  let i = 0;
  while (i < stop) {
    const c = line.charCodeAt(i);
    i += c >= 0xd800 && c <= 0xdbff && i + 1 < line.length ? 2 : 1;
    cp++;
  }
  return cp + 1;
}

/**
 * The absolute UTF-16 offset of an LSP position in `text`, or null when the
 * line is past the end. A character past the line end is clamped to it (the
 * protocol's rule), so it never reaches into the next line.
 */
export function offsetAt(text: string, starts: number[], pos: LspPosition): number | null {
  if (!pos || !Number.isInteger(pos.line) || !Number.isInteger(pos.character) || pos.line < 0 || pos.character < 0) return null;
  const line = lineText(text, starts, pos.line);
  if (line === null) return null;
  return starts[pos.line] + Math.min(pos.character, line.length);
}

/** The identifier around a UTF-16 offset of a line ('' when none) — for "Renamed foo → bar" and result headers. */
export function wordAt(line: string, character: number): string {
  const isWord = (ch: string) => /[\p{L}\p{N}_$]/u.test(ch);
  let s = Math.max(0, Math.min(line.length, character));
  let e = s;
  while (s > 0 && isWord(line[s - 1])) s--;
  while (e < line.length && isWord(line[e])) e++;
  return line.slice(s, e);
}

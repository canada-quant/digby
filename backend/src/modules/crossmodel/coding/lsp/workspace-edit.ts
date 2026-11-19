/**
 * WorkspaceEdit → an atomic multi-file patch (ENG-13, lsp_rename).
 *
 * The language server answers a rename with a WorkspaceEdit: per-file lists of
 * TextEdits (`changes`, or `documentChanges` of TextDocumentEdits). This leaf
 * turns it into a validated plan BEFORE anything is written:
 *   - only `file://` URIs, every one inside the worktree (lexically here; the
 *     executor re-checks symlinks with edit_file's resolveRealInside);
 *   - resource operations (create / rename / delete file) are refused — a symbol
 *     rename never needs them, and they would bypass the checkpoint;
 *   - a file named twice is refused (documentChanges are sequential, and the
 *     second list's ranges would refer to text the first one rewrote);
 *   - within a file, edits are applied on the ORIGINAL text by UTF-16 offset
 *     (the protocol's default position encoding — a JS string index); overlapping
 *     ranges are refused; inserts at the same position keep their array order.
 * Anything refused refuses the whole rename: the result is all or nothing.
 *
 * Pure leaf: path + positions.ts + uri.ts.
 */

import * as path from 'path';
import { lineStarts, offsetAt, type LspRange } from './positions';
import { fileUriToPath } from './uri';

export interface LspTextEdit { range: LspRange; newText: string }
export interface FileEdits {
  uri: string;
  edits: LspTextEdit[];
  /** TextDocumentEdit.textDocument.version (null / absent = the server did not pin one). */
  version?: number | null;
}
export type WorkspaceEditParse = { ok: true; files: FileEdits[] } | { ok: false; errors: string[] };

/** Files / edits one rename may touch (a rename past these is not a rename the model should apply blind). */
export const LSP_RENAME_MAX_FILES = 200;
export const LSP_RENAME_MAX_EDITS = 5_000;

function isRange(r: any): r is LspRange {
  const pos = (p: any) => p && Number.isInteger(p.line) && Number.isInteger(p.character) && p.line >= 0 && p.character >= 0;
  return !!r && pos(r.start) && pos(r.end);
}

function parseEdits(uri: string, raw: unknown, errors: string[]): LspTextEdit[] {
  if (!Array.isArray(raw)) { errors.push(`${uri}: edits is not a list`); return []; }
  const out: LspTextEdit[] = [];
  raw.forEach((e: any, i: number) => {
    // An AnnotatedTextEdit / SnippetTextEdit carries the same range + newText (a snippet is refused: it has no plain text).
    if (e && typeof e.snippet === 'object') { errors.push(`${uri}: edit ${i + 1} is a snippet edit`); return; }
    if (!e || !isRange(e.range) || typeof e.newText !== 'string') { errors.push(`${uri}: edit ${i + 1} is malformed`); return; }
    out.push({ range: e.range, newText: e.newText });
  });
  return out;
}

/** Flatten a WorkspaceEdit into one entry per file. Pure. */
export function parseWorkspaceEdit(edit: unknown): WorkspaceEditParse {
  const errors: string[] = [];
  const files: FileEdits[] = [];
  const seen = new Set<string>();
  const add = (uri: string, rawEdits: unknown, version?: number | null) => {
    if (seen.has(uri)) { errors.push(`${uri}: the server edited this file in two separate steps — refusing a sequential multi-step edit`); return; }
    seen.add(uri);
    files.push({ uri, edits: parseEdits(uri, rawEdits, errors), ...(version !== undefined ? { version } : {}) });
  };
  const we = edit as { changes?: Record<string, unknown>; documentChanges?: unknown[] } | null;
  if (!we || typeof we !== 'object') return { ok: false, errors: ['the server returned no edit'] };
  if (Array.isArray(we.documentChanges)) {
    we.documentChanges.forEach((dc: any, i: number) => {
      if (dc && typeof dc.kind === 'string') {
        errors.push(`change ${i + 1} is a file ${dc.kind} operation (${String(dc.uri ?? dc.oldUri ?? '').slice(0, 200)}) — lsp_rename only applies text edits`);
        return;
      }
      const uri = dc?.textDocument?.uri;
      if (typeof uri !== 'string') { errors.push(`change ${i + 1} names no document`); return; }
      const v = dc.textDocument.version;
      add(uri, dc.edits, typeof v === 'number' ? v : null);
    });
  } else if (we.changes && typeof we.changes === 'object') {
    for (const [uri, edits] of Object.entries(we.changes)) add(uri, edits);
  }
  const nonEmpty = files.filter((f) => f.edits.length);
  if (errors.length) return { ok: false, errors };
  return { ok: true, files: nonEmpty };
}

export { fileUriToPath, pathToFileUri } from './uri';

/** The worktree-relative path of `abs`, or null when it is outside `root`. */
export function relativeInside(root: string, abs: string): string | null {
  const r = path.resolve(root);
  const a = path.resolve(abs);
  if (a === r) return null;
  if (!a.startsWith(r + path.sep)) return null;
  return path.relative(r, a);
}

export interface RenameTarget { uri: string; abs: string; rel: string; edits: LspTextEdit[]; version?: number | null }

/** Map every file of the edit into the worktree, refusing anything outside it (lexical check). Pure. */
export function confineEditTargets(files: FileEdits[], worktree: string): { ok: true; targets: RenameTarget[] } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const targets: RenameTarget[] = [];
  let editCount = 0;
  for (const f of files) {
    const abs = fileUriToPath(f.uri);
    if (!abs) { errors.push(`${f.uri.slice(0, 200)}: not a local file URI`); continue; }
    const rel = relativeInside(worktree, abs);
    if (!rel) { errors.push(`${path.basename(abs)}: outside the worktree — refusing to edit files the session does not own`); continue; }
    editCount += f.edits.length;
    targets.push({ uri: f.uri, abs, rel, edits: f.edits, ...(f.version !== undefined ? { version: f.version } : {}) });
  }
  if (targets.length > LSP_RENAME_MAX_FILES) errors.push(`the rename touches ${targets.length} files — over the ${LSP_RENAME_MAX_FILES}-file cap; rename in smaller steps or with ast_rewrite`);
  if (editCount > LSP_RENAME_MAX_EDITS) errors.push(`the rename makes ${editCount} edits — over the ${LSP_RENAME_MAX_EDITS}-edit cap`);
  return errors.length ? { ok: false, errors } : { ok: true, targets };
}

export type ApplyEditsResult = { ok: true; text: string; edits: number } | { ok: false; error: string };

/**
 * Apply one file's TextEdits to its ORIGINAL text. Every range must lie in the
 * text (a line past the end is refused; a character past a line end is clamped,
 * the protocol's rule) and no two ranges may overlap. Pure.
 */
export function applyTextEdits(text: string, edits: LspTextEdit[]): ApplyEditsResult {
  const starts = lineStarts(text);
  const spans: Array<{ start: number; end: number; newText: string; order: number }> = [];
  for (let i = 0; i < edits.length; i++) {
    const e = edits[i];
    const start = offsetAt(text, starts, e.range.start);
    const end = offsetAt(text, starts, e.range.end);
    if (start === null || end === null) return { ok: false, error: `edit ${i + 1} reaches past the end of the file (line ${Math.max(e.range.start.line, e.range.end.line) + 1}; the file has ${starts.length})` };
    if (end < start) return { ok: false, error: `edit ${i + 1} ends before it starts` };
    spans.push({ start, end, newText: e.newText, order: i });
  }
  spans.sort((a, b) => a.start - b.start || a.end - b.end || a.order - b.order);
  for (let i = 1; i < spans.length; i++) {
    const prev = spans[i - 1];
    const cur = spans[i];
    // Touching ranges are fine; a shared start is fine only for pure inserts (array order decides).
    if (cur.start < prev.end || (cur.start === prev.start && prev.end > prev.start && cur.end > cur.start)) {
      return { ok: false, error: `edits ${prev.order + 1} and ${cur.order + 1} overlap` };
    }
  }
  let out = '';
  let at = 0;
  for (const s of spans) {
    out += text.slice(at, s.start) + s.newText;
    at = s.end;
  }
  out += text.slice(at);
  return { ok: true, text: out, edits: spans.length };
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * The success receipt. The first line always starts "Renamed " (finish-run's
 * executed-proof line); one "- <path>: N edits" line per file follows
 * (lspRenameChangedPaths reads them back).
 */
export function renderRenameSuccess(oldName: string, newName: string, files: Array<{ rel: string; edits: number }>, opts: { checkpointed: boolean }): string {
  const total = files.reduce((n, f) => n + f.edits, 0);
  const from = oldName ? oldName : 'the symbol';
  const head = `Renamed ${from} → ${newName} in ${plural(files.length, 'file')} (${plural(total, 'edit')})${opts.checkpointed ? ' — one checkpoint step: rewind_to_step undoes the whole rename' : ''}.`;
  return [head, ...files.map((f) => `- ${f.rel}: ${plural(f.edits, 'edit')}`)].join('\n');
}

/** The files a successful lsp_rename result names (finish-run change proof). Pure. */
export function lspRenameChangedPaths(result: string): string[] {
  const text = String(result ?? '');
  if (!/^Renamed \S/.test(text)) return [];
  const out: string[] = [];
  for (const line of text.split('\n').slice(1)) {
    const m = /^- (.+): \d+ edits?$/.exec(line);
    if (!m) break;
    out.push(m[1]);
  }
  return out;
}

/** The atomic refusal. Starts "Tool lsp_rename failed:" — the harness's generic failure envelope. */
export function renderRenameFailure(problems: string[]): string {
  const shown = problems.slice(0, 10).map((p) => `- ${p}`);
  const more = problems.length > shown.length ? [`- … and ${problems.length - shown.length} more`] : [];
  return [
    `Tool lsp_rename failed: ${plural(problems.length, 'problem')} — NOTHING was written (the rename is atomic; every file is unchanged):`,
    ...shown,
    ...more,
  ].join('\n');
}

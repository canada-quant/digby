/**
 * apply_patch — the multi-hunk sibling of edit_file (ENG-14).
 *
 * edit_file makes ONE exact replacement per call, so a change that touches
 * five spots in a file (or one spot in each of five files) costs five model
 * turns and leaves the tree half-edited when the fourth quote misses.
 * apply_patch takes every replacement in one call:
 *
 *   apply_patch({ edits: [{ path, hunks: [{ old_string, new_string }, …] }, …] })
 *
 * FORMAT — exact-match hunks, not a unified diff. A unified diff makes the
 * model reproduce line numbers, hunk headers and context counts byte-for-byte
 * (models get those wrong, and a fuzzy applier then guesses where to land).
 * An exact-match hunk carries only the text to find and the text to put there:
 * the contract edit_file already teaches, with edit_file's own field names, so
 * its miss diagnostics (edit-file-hint.ts, which speak of old_string) apply
 * unchanged.
 *
 * SEMANTICS
 *   - Hunks apply IN ORDER. Each old_string must occur exactly once in the file
 *     as it stands after the earlier hunks (the same non-overlapping count
 *     edit_file uses).
 *   - A hunk whose match touches text an EARLIER hunk wrote is refused
 *     ("overlaps hunk N"): hunks are independent edits, never edits of edits.
 *   - ATOMIC: every hunk of every file is validated before anything is written.
 *     One failure ⇒ nothing is written, and the refusal lists every failing
 *     file + hunk (1-based, plus the array index) + reason.
 *   - Replacement is LITERAL (no $-pattern interpretation; the edit_file
 *     lesson recorded in tools.ts).
 *
 * SAFETY (tools.ts executeApplyPatch does the I/O with edit_file's helpers:
 * rootPathRefusal, resolveRealInside for worktree + symlink confinement,
 * healNodeAccess for the root-owned-file case). This module adds the target
 * checks edit_file never had: a regular file, at most
 * EDIT_CHECKPOINT_MAX_FILE_BYTES before AND after (past that bound a checkpoint
 * is not restorable, so the patch could not be undone as one step), not binary
 * (binary-sniff.ts, the Files tab's test) and valid UTF-8 (a lossy decode
 * would corrupt bytes on write).
 *
 * Leaf: fs + the edit_file hint / checkpoint / binary-sniff leaves. No env, no prisma.
 */

import * as fs from 'fs/promises';
import type { Stats } from 'fs';
import { editFileMissDiagnostic, editFileMultiDiagnostic, clipEditFileHint } from './edit-file-hint';
import { EDIT_CHECKPOINT_MAX_FILE_BYTES } from './edit-checkpoints';
import { SNIFF_BYTES, isProbablyBinary } from './binary-sniff';

export const APPLY_PATCH_TOOL = 'apply_patch';
/** Files per call. */
export const APPLY_PATCH_MAX_FILES = 20;
/** Hunks per call, across all files. */
export const APPLY_PATCH_MAX_HUNKS = 100;
/** Per-file size bound (before and after the patch) — the checkpoint bound, so every patch stays undoable. */
export const APPLY_PATCH_MAX_FILE_BYTES = EDIT_CHECKPOINT_MAX_FILE_BYTES;
/** The diff preview in the result. */
export const APPLY_PATCH_PREVIEW_MAX_CHARS = 4000;
/** Lines shown per side of one hunk in the preview. */
export const APPLY_PATCH_PREVIEW_SIDE_LINES = 12;
/** Problems listed in one refusal. */
export const APPLY_PATCH_MAX_PROBLEMS_SHOWN = 10;

export interface PatchHunk { oldString: string; newString: string; replaceAll?: boolean }
export interface PatchFileInput { path: string; hunks: PatchHunk[] }
export type ApplyPatchParse = { ok: true; files: PatchFileInput[] } | { ok: false; errors: string[] };

/** A JSON-stringified array (some gateways stringify nested arguments) → the array; anything else unchanged. */
function maybeJsonArray(v: unknown): unknown {
  if (typeof v !== 'string') return v;
  const t = v.trim();
  if (!t.startsWith('[')) return v;
  try { return JSON.parse(t); } catch { return v; }
}

const hunkLabel = (i: number, total: number) => `hunk ${i + 1}/${total} (hunks[${i}])`;

/** Read a file-path field accepting common model aliases (path | file_path | file | filePath). */
function readEditPath(obj: Record<string, unknown>): string {
  for (const key of ['path', 'file_path', 'file', 'filePath'] as const) {
    if (typeof obj[key] === 'string' && (obj[key] as string).trim()) return obj[key] as string;
  }
  return '';
}

/**
 * Validate the call's shape. Canonical: `{ edits: [{ path, hunks: [{ old_string, new_string, replace_all? }] }] }`.
 * Tolerated (never advertised): a top-level `{ path, hunks }` for one file,
 * `file_path` / `file` / `filePath` as path aliases, single-hunk `{ path, old_string, new_string }`
 * entries in `edits`, and `old` / `new` as hunk keys. Every problem is reported, not just the first.
 */
export function parseApplyPatchArgs(args: unknown): ApplyPatchParse {
  const a = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
  let edits = maybeJsonArray(a.edits);
  const topPath = readEditPath(a);
  if (edits === undefined && topPath.trim()) {
    if (a.hunks !== undefined) edits = [{ path: topPath, hunks: a.hunks }];
    else if (a.old_string !== undefined || a.oldString !== undefined || a.old !== undefined) {
      edits = [{ path: topPath, hunks: [{ old_string: a.old_string, new_string: a.new_string, oldString: a.oldString, newString: a.newString, old: a.old, new: a.new, replace_all: a.replace_all, replaceAll: a.replaceAll }] }];
    }
  }
  if (!Array.isArray(edits) || edits.length === 0) {
    return { ok: false, errors: ['edits must be a non-empty array of { path, hunks: [{ old_string, new_string }, …] } (one entry per file)'] };
  }
  if (edits.length > APPLY_PATCH_MAX_FILES) {
    return { ok: false, errors: [`edits names ${edits.length} files — at most ${APPLY_PATCH_MAX_FILES} per call; split the patch`] };
  }
  const errors: string[] = [];
  const files: PatchFileInput[] = [];
  let totalHunks = 0;
  edits.forEach((raw, fi) => {
    const e = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const p = readEditPath(e);
    const where = p.trim() ? p : `edits[${fi}]`;
    if (!p.trim()) errors.push(`edits[${fi}]: path is missing or empty — give the file's worktree-relative path`);
    let hunksRaw = maybeJsonArray(e.hunks);
    if (hunksRaw === undefined && (e.old_string !== undefined || e.oldString !== undefined || e.old !== undefined)) {
      hunksRaw = [{ old_string: e.old_string, new_string: e.new_string, oldString: e.oldString, newString: e.newString, old: e.old, new: e.new, replace_all: e.replace_all, replaceAll: e.replaceAll }];
    }
    if (!Array.isArray(hunksRaw) || hunksRaw.length === 0) {
      errors.push(`${where}: hunks must be a non-empty array of { old_string, new_string }`);
      return;
    }
    totalHunks += hunksRaw.length;
    const hunks: PatchHunk[] = [];
    hunksRaw.forEach((hr, hi) => {
      const h = (hr && typeof hr === 'object' ? hr : {}) as Record<string, unknown>;
      const o = h.old_string !== undefined ? h.old_string : h.oldString !== undefined ? h.oldString : h.old;
      const n = h.new_string !== undefined ? h.new_string : h.newString !== undefined ? h.newString : h.new;
      const replaceAll = h.replace_all === true || h.replaceAll === true;
      const label = `${where} ${hunkLabel(hi, hunksRaw.length)}`;
      if (typeof o !== 'string') { errors.push(`${label}: old_string is missing`); return; }
      if (o === '') { errors.push(`${label}: old_string is empty — every hunk must quote existing text (create or overwrite a file with write_file)`); return; }
      if (typeof n !== 'string') { errors.push(`${label}: new_string is missing — use "" to delete the old text`); return; }
      if (o === n) { errors.push(`${label}: old_string and new_string are identical — nothing to change; drop the hunk`); return; }
      hunks.push({ oldString: o, newString: n, ...(replaceAll ? { replaceAll: true } : {}) });
    });
    if (p.trim() && hunks.length === hunksRaw.length) files.push({ path: p, hunks });
  });
  if (totalHunks > APPLY_PATCH_MAX_HUNKS) errors.unshift(`the patch has ${totalHunks} hunks — at most ${APPLY_PATCH_MAX_HUNKS} per call; split it`);
  return errors.length ? { ok: false, errors } : { ok: true, files };
}

/** The file paths a call names (finish-run's executed tier: one file_change proof per path). [] when the args do not parse. */
export function applyPatchTargetPaths(args: unknown): string[] {
  const p = parseApplyPatchArgs(args);
  return p.ok ? p.files.map((f) => f.path) : [];
}

// ── Planning (pure) ──────────────────────────────────────────────────────────

export type HunkFailureReason = 'not_found' | 'ambiguous' | 'overlap';
export interface HunkFailure { hunk: number; reason: HunkFailureReason; detail: string }
export interface AppliedHunk {
  hunk: number;
  /** 1-based line in the PATCHED file where the changed lines start. */
  line: number;
  /** Whole lines removed / added (the full-line view, common lines trimmed). */
  removed: string[];
  added: string[];
}
export interface FilePatchPlan {
  /** The patched content (meaningful only when failures is empty). */
  next: string;
  applied: AppliedHunk[];
  failures: HunkFailure[];
  linesAdded: number;
  linesRemoved: number;
}

/** Start offsets of the non-overlapping occurrences of `needle` — edit_file's split count, with positions. */
function occurrences(hay: string, needle: string): number[] {
  const out: number[] = [];
  let i = hay.indexOf(needle);
  while (i !== -1) {
    out.push(i);
    i = hay.indexOf(needle, i + needle.length);
  }
  return out;
}

interface Region { hunk: number; start: number; end: number }

/** Does the match [s, e) touch text an earlier hunk wrote? An empty region (a deletion point) is touched only when strictly inside the match. */
function touches(s: number, e: number, r: Region): boolean {
  return r.end > r.start ? s < r.end && r.start < e : s < r.start && r.start < e;
}

function trimCommonLines(before: string[], after: string[]): { prefix: number; removed: string[]; added: string[] } {
  let p = 0;
  while (p < before.length && p < after.length && before[p] === after[p]) p++;
  let q = 0;
  while (q < before.length - p && q < after.length - p && before[before.length - 1 - q] === after[after.length - 1 - q]) q++;
  return { prefix: p, removed: before.slice(p, before.length - q), added: after.slice(p, after.length - q) };
}

function lineStarts(s: string): number[] {
  const offs = [0];
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 10) offs.push(i + 1);
  return offs;
}

function lineOf(offs: number[], idx: number): number {
  let lo = 0, hi = offs.length - 1, ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (offs[mid] <= idx) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans + 1;
}

/**
 * Apply `hunks` to `content` in memory. A failing hunk is recorded and SKIPPED
 * so the later hunks are still checked (the refusal lists every problem in one
 * round); the caller writes nothing unless `failures` is empty. Pure.
 */
export function planFilePatch(content: string, hunks: PatchHunk[]): FilePatchPlan {
  let cur = content;
  const regions: Region[] = [];
  const failures: HunkFailure[] = [];
  const pending: Array<{ hunk: number; region: Region; prefix: number; removed: string[]; added: string[] }> = [];
  let shifted = false; // an earlier hunk changed the line count (hint line numbers are then post-hunk)
  for (let i = 0; i < hunks.length; i++) {
    const { oldString: o, newString: n, replaceAll } = hunks[i];
    const at = occurrences(cur, o);
    const postNote = shifted ? ' (line numbers count the earlier hunks of this patch as applied)' : '';
    if (at.length === 0) {
      const hint = editFileMissDiagnostic(cur, o);
      failures.push({ hunk: i, reason: 'not_found', detail: `old_string not found — read the file and match exactly${hint ? ` [hint: ${clipEditFileHint(hint)}${postNote}]` : ''}` });
      continue;
    }
    if (at.length > 1 && !replaceAll) {
      failures.push({ hunk: i, reason: 'ambiguous', detail: `old_string appears ${at.length}× — it must be unique [${clipEditFileHint(editFileMultiDiagnostic(cur, o))}${postNote}]` });
      continue;
    }
    const targets = replaceAll ? at : [at[0]];
    const overlapHit = targets
      .map((s) => regions.find((r) => touches(s, s + o.length, r)))
      .find((r): r is Region => !!r);
    if (overlapHit) {
      failures.push({ hunk: i, reason: 'overlap', detail: `overlaps hunk ${overlapHit.hunk + 1} (hunks[${overlapHit.hunk}]) — its old_string matches text that hunk wrote; hunks may not edit each other's output, so merge the two into one hunk` });
      continue;
    }
    const delta = n.length - o.length;
    let cumulativeShift = 0;
    for (const origStart of targets) {
      const s = origStart + cumulativeShift;
      const e = s + o.length;
      // The full-line view of the change: from the start of the match's first
      // line to the end of its last line (a match ending in "\n" ends there).
      const ls = s === 0 ? 0 : cur.lastIndexOf('\n', s - 1) + 1;
      const nl = cur.indexOf('\n', e);
      const le = cur.charCodeAt(e - 1) === 10 ? e : nl === -1 ? cur.length : nl;
      const core = trimCommonLines(cur.slice(ls, le).split('\n'), (cur.slice(ls, s) + n + cur.slice(e, le)).split('\n'));
      if (core.added.length !== core.removed.length) shifted = true;
      cur = cur.slice(0, s) + n + cur.slice(e);
      for (const r of regions) if (r.start >= e) { r.start += delta; r.end += delta; }
      const region: Region = { hunk: i, start: s, end: s + n.length };
      regions.push(region);
      pending.push({ hunk: i, region, prefix: core.prefix, removed: core.removed, added: core.added });
      cumulativeShift += delta;
    }
  }
  const offs = lineStarts(cur);
  const applied: AppliedHunk[] = pending.map((h) => ({ hunk: h.hunk, line: lineOf(offs, h.region.start) + h.prefix, removed: h.removed, added: h.added }));
  return {
    next: cur,
    applied,
    failures,
    linesAdded: applied.reduce((t, h) => t + h.added.length, 0),
    linesRemoved: applied.reduce((t, h) => t + h.removed.length, 0),
  };
}

// ── Target loading (the checks edit_file never had) ─────────────────────────

export type PatchTarget = { ok: true; text: string } | { ok: false; reason: string };

/** Read one resolved target for patching, or say why it cannot be patched. Never throws.
 *  `tool` names the caller in the reasons (ENG-13: lsp_rename loads its targets through this too). */
export async function loadPatchTarget(abs: string, tool: string = APPLY_PATCH_TOOL): Promise<PatchTarget> {
  let st: Stats;
  try {
    st = await fs.stat(abs);
  } catch (err: any) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return { ok: false, reason: `file not found — ${tool} edits EXISTING files; create a new file with write_file` };
    return { ok: false, reason: `cannot read it (${err?.code || err?.message || err})` };
  }
  if (st.isDirectory()) return { ok: false, reason: 'is a directory, not a file' };
  if (!st.isFile()) return { ok: false, reason: 'is not a regular file' };
  if (st.size > APPLY_PATCH_MAX_FILE_BYTES) {
    return { ok: false, reason: `is ${st.size} bytes — over the ${APPLY_PATCH_MAX_FILE_BYTES}-byte patch cap (past it rewind_to_step could not restore the file); edit it with run_command` };
  }
  let buf: Buffer;
  try {
    buf = await fs.readFile(abs);
  } catch (err: any) {
    return { ok: false, reason: `cannot read it (${err?.code || err?.message || err})` };
  }
  if (isProbablyBinary(buf.subarray(0, SNIFF_BYTES))) return { ok: false, reason: `looks binary (NUL bytes / control characters) — ${tool} edits text files only` };
  const text = buf.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(buf)) return { ok: false, reason: 'is not valid UTF-8 text — rewriting it would corrupt its bytes; edit it with run_command' };
  return { ok: true, text };
}

// ── Rendering ────────────────────────────────────────────────────────────────

export function formatHunkFailure(path: string, totalHunks: number, f: HunkFailure): string {
  return `${path} ${hunkLabel(f.hunk, totalHunks)}: ${f.detail}`;
}

/** The atomic refusal. Starts "Tool apply_patch failed:" — the harness's generic failure envelope (learnings-index FAILURE_MARKERS). */
export function renderApplyPatchFailure(problems: string[]): string {
  const shown = problems.slice(0, APPLY_PATCH_MAX_PROBLEMS_SHOWN).map((p) => `- ${p}`);
  const more = problems.length > shown.length ? [`- … and ${problems.length - shown.length} more`] : [];
  return [
    `Tool apply_patch failed: ${problems.length === 1 ? '1 problem' : `${problems.length} problems`} — NOTHING was written (the patch is atomic; every file is unchanged):`,
    ...shown,
    ...more,
    'Fix the listed hunks and resend the WHOLE patch (re-read the files first if your quotes may be stale).',
  ].join('\n');
}

function clipSide(lines: string[]): string[] {
  return lines.length > APPLY_PATCH_PREVIEW_SIDE_LINES
    ? [...lines.slice(0, APPLY_PATCH_PREVIEW_SIDE_LINES - 1), `… (+${lines.length - (APPLY_PATCH_PREVIEW_SIDE_LINES - 1)} more lines)`]
    : lines;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * The success receipt: one summary line (always starts "Patched " — finish-run's
 * executed-proof line), one line per file, then a +/- preview capped at
 * APPLY_PATCH_PREVIEW_MAX_CHARS (same diff shape as edit_file's, so the UI
 * colors it).
 */
export function renderApplyPatchSuccess(files: Array<{ path: string; plan: FilePatchPlan }>, opts: { checkpointed: boolean }): string {
  const hunks = files.reduce((t, f) => t + f.plan.applied.length, 0);
  const added = files.reduce((t, f) => t + f.plan.linesAdded, 0);
  const removed = files.reduce((t, f) => t + f.plan.linesRemoved, 0);
  const head = `Patched ${plural(files.length, 'file')} (${plural(hunks, 'hunk')}, +${added} −${removed})${opts.checkpointed ? ' — one checkpoint step: rewind_to_step undoes the whole patch' : ''}.`;
  const perFile = files.map((f) => `- ${f.path}: ${plural(f.plan.applied.length, 'hunk')}, +${f.plan.linesAdded} −${f.plan.linesRemoved}`);
  const diff: string[] = [];
  for (const f of files) {
    diff.push(`--- ${f.path}`, `+++ ${f.path}`);
    for (const h of f.plan.applied) {
      diff.push(`@@ hunk ${h.hunk + 1} · line ${h.line} @@`, ...clipSide(h.removed).map((l) => `-${l}`), ...clipSide(h.added).map((l) => `+${l}`));
    }
  }
  let preview = diff.join('\n');
  if (preview.length > APPLY_PATCH_PREVIEW_MAX_CHARS) {
    let cut = preview.lastIndexOf('\n', APPLY_PATCH_PREVIEW_MAX_CHARS);
    if (cut < APPLY_PATCH_PREVIEW_MAX_CHARS / 2) cut = APPLY_PATCH_PREVIEW_MAX_CHARS;
    preview = `${preview.slice(0, cut)}\n… (diff preview clipped at ${APPLY_PATCH_PREVIEW_MAX_CHARS} chars — git_diff shows the whole change)`;
  }
  return [head, ...perFile, preview].join('\n');
}

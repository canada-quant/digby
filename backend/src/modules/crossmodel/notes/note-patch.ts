/**
 * CHAT-15 — edit_note's PATCH semantics: ENG-14's apply_patch hunks, applied
 * to a note's markdown body instead of a worktree file.
 *
 *   edit_note({ noteId, hunks: [{ old_string, new_string }, …], append?, title? })
 *
 * The hunk rules are apply_patch's own (coding/apply-patch.ts planFilePatch,
 * reused as-is — one implementation of the contract):
 *   - hunks apply IN ORDER; each old_string must occur EXACTLY ONCE in the
 *     body as it stands after the earlier hunks — a missing quote is refused
 *     (not_found), and so is a quote that appears more than once (ambiguous);
 *   - a hunk may not match text an earlier hunk wrote (overlap);
 *   - ATOMIC: every hunk is checked before anything is written; one failure
 *     and the note is unchanged, with every failing hunk listed;
 *   - replacement is literal (no $-patterns).
 * Two note-only conveniences ride the same call: `append` adds text at the
 * end (a hunk needs a quote, and an empty note has none), and `title`
 * renames. Bounds: NOTE_LIMITS.hunksMax hunks, the body cap after the edit.
 *
 * Pure leaf: the apply-patch planner and the limits. No env, no prisma.
 */

import { planFilePatch, type AppliedHunk, type PatchHunk } from '../../digby/coding/apply-patch';
import { NOTE_LIMITS } from './note-limits';

export interface NoteEditInput {
  hunks: PatchHunk[];
  append?: string;
  title?: string;
}

export type NoteEditParse = { ok: true; edit: NoteEditInput } | { ok: false; errors: string[] };

/** A JSON-stringified array (some gateways stringify nested arguments) → the array. */
function maybeJsonArray(v: unknown): unknown {
  if (typeof v !== 'string') return v;
  const t = v.trim();
  if (!t.startsWith('[')) return v;
  try { return JSON.parse(t); } catch { return v; }
}

const label = (i: number, total: number) => `change ${i + 1}/${total} (hunks[${i}])`;

/** Validate edit_note's arguments (everything but noteId). Every problem is reported. */
export function parseNoteEditArgs(args: unknown): NoteEditParse {
  const a = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
  const errors: string[] = [];
  const hunks: PatchHunk[] = [];
  const raw = maybeJsonArray(a.hunks);
  if (raw !== undefined && raw !== null) {
    if (!Array.isArray(raw)) {
      errors.push('hunks must be an array of { old_string, new_string }');
    } else {
      if (raw.length > NOTE_LIMITS.hunksMax) errors.push(`the edit has ${raw.length} hunks — at most ${NOTE_LIMITS.hunksMax} per call; split it`);
      raw.forEach((hr, i) => {
        const h = (hr && typeof hr === 'object' ? hr : {}) as Record<string, unknown>;
        const o = h.old_string !== undefined ? h.old_string : h.old;
        const n = h.new_string !== undefined ? h.new_string : h.new;
        const where = label(i, raw.length);
        if (typeof o !== 'string') { errors.push(`${where}: old_string is missing`); return; }
        if (o === '') { errors.push(`${where}: old_string is empty — quote existing text (use append to add at the end)`); return; }
        if (typeof n !== 'string') { errors.push(`${where}: new_string is missing — use "" to delete the old text`); return; }
        if (o === n) { errors.push(`${where}: old_string and new_string are identical — nothing to change; drop the hunk`); return; }
        hunks.push({ oldString: o, newString: n });
      });
    }
  }
  let append: string | undefined;
  if (a.append !== undefined && a.append !== null) {
    if (typeof a.append !== 'string') errors.push('append must be a string');
    else if (a.append.length) append = a.append;
  }
  let title: string | undefined;
  if (a.title !== undefined && a.title !== null) {
    if (typeof a.title !== 'string') errors.push('title must be a string');
    else {
      const t = a.title.trim();
      if (!t) errors.push('title is empty — omit it to keep the current title');
      else if (/[\r\n]/.test(t)) errors.push('title must be a single line');
      else if (t.length > NOTE_LIMITS.titleMax) errors.push(`title is ${t.length} characters — at most ${NOTE_LIMITS.titleMax}`);
      else title = t;
    }
  }
  if (!errors.length && !hunks.length && append === undefined && title === undefined) {
    errors.push('nothing to change — pass hunks (find / replace), append, or title');
  }
  return errors.length ? { ok: false, errors } : { ok: true, edit: { hunks, ...(append !== undefined ? { append } : {}), ...(title !== undefined ? { title } : {}) } };
}

export interface NoteEditPlanOk {
  ok: true;
  body: string;
  title: string;
  applied: AppliedHunk[];
  appendedLines: string[];
  linesAdded: number;
  linesRemoved: number;
  /** Hunks applied + the append + a rename. */
  changes: number;
  renamed: boolean;
}
export type NoteEditPlan = NoteEditPlanOk | { ok: false; problems: string[] };

/** The `[hint: …]` an apply-patch miss carries (edit-file-hint.ts), or ''. */
function hintOf(detail: string): string {
  const m = /\[hint: ([\s\S]*)\]\s*$/.exec(detail);
  return m ? ` [hint: ${m[1]}]` : '';
}

/** Apply the edit in memory. Pure; the caller writes only an `ok` plan. */
export function planNoteEdit(body: string, title: string, edit: NoteEditInput): NoteEditPlan {
  const problems: string[] = [];
  let next = body;
  let applied: AppliedHunk[] = [];
  let linesAdded = 0;
  let linesRemoved = 0;
  if (edit.hunks.length) {
    const plan = planFilePatch(body, edit.hunks);
    for (const f of plan.failures) {
      const where = label(f.hunk, edit.hunks.length);
      if (f.reason === 'not_found') problems.push(`${where}: old_string was not found in the note — call read_note and quote the text exactly${hintOf(f.detail)}`);
      else if (f.reason === 'ambiguous') problems.push(`${where}: ${f.detail.replace(/^old_string appears (\d+)× — it must be unique/, 'old_string appears $1× in the note — quote more of the surrounding text so it is unique')}`);
      else problems.push(`${where}: ${f.detail}`);
    }
    next = plan.next;
    applied = plan.applied;
    linesAdded = plan.linesAdded;
    linesRemoved = plan.linesRemoved;
  }
  let appendedLines: string[] = [];
  if (edit.append !== undefined) {
    const sep = !next.length || next.endsWith('\n') ? '' : '\n';
    next = `${next}${sep}${edit.append}`;
    appendedLines = edit.append.replace(/\n$/, '').split('\n');
    linesAdded += appendedLines.length;
  }
  if (next.length > NOTE_LIMITS.bodyMax) problems.push(`the note would be ${next.length} characters — at most ${NOTE_LIMITS.bodyMax}`);
  const nextTitle = edit.title ?? title;
  const renamed = nextTitle !== title;
  if (!problems.length && next === body && !renamed) problems.push('the edit changes nothing — the note already reads that way');
  if (problems.length) return { ok: false, problems };
  return {
    ok: true,
    body: next,
    title: nextTitle,
    applied,
    appendedLines,
    linesAdded,
    linesRemoved,
    changes: applied.length + (edit.append !== undefined ? 1 : 0) + (renamed ? 1 : 0),
    renamed,
  };
}

/** Problems shown in one refusal. */
const MAX_PROBLEMS_SHOWN = 10;

/** The atomic refusal (starts "Tool edit_note failed:" — the harness's generic failure envelope). */
export function renderNoteEditFailure(problems: string[]): string {
  const shown = problems.slice(0, MAX_PROBLEMS_SHOWN).map((p) => `- ${p}`);
  const more = problems.length > shown.length ? [`- … and ${problems.length - shown.length} more`] : [];
  return [
    `Tool edit_note failed: ${problems.length === 1 ? '1 problem' : `${problems.length} problems`} — NOTHING was changed (the edit is atomic; the note is as it was):`,
    ...shown,
    ...more,
    'Fix the listed changes and resend the WHOLE edit (call read_note first if your quotes may be stale).',
  ].join('\n');
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** "2 changes, +3 −1" (the revision summary and the result header). */
export function noteEditSummary(plan: Pick<NoteEditPlanOk, 'changes' | 'linesAdded' | 'linesRemoved'>): string {
  return `${plural(plan.changes, 'change')}, +${plan.linesAdded} −${plan.linesRemoved}`;
}

/** Diff preview cap (characters) and lines per side of one hunk. */
export const NOTE_DIFF_PREVIEW_MAX_CHARS = 4_000;
const SIDE_LINES = 12;

function clipSide(lines: string[]): string[] {
  return lines.length > SIDE_LINES ? [...lines.slice(0, SIDE_LINES - 1), `… (+${lines.length - (SIDE_LINES - 1)} more lines)`] : lines;
}

/** The +/- preview of an ok plan (apply_patch's diff shape, so the UI colours it the same way). */
export function renderNoteDiff(title: string, plan: NoteEditPlanOk, previousTitle?: string): string {
  const out: string[] = [`--- ${previousTitle ?? title}`, `+++ ${title}`];
  for (const h of plan.applied) {
    out.push(`@@ change ${h.hunk + 1} · line ${h.line} @@`, ...clipSide(h.removed).map((l) => `-${l}`), ...clipSide(h.added).map((l) => `+${l}`));
  }
  if (plan.appendedLines.length) out.push('@@ appended at the end @@', ...clipSide(plan.appendedLines).map((l) => `+${l}`));
  let preview = out.join('\n');
  if (preview.length > NOTE_DIFF_PREVIEW_MAX_CHARS) {
    let cut = preview.lastIndexOf('\n', NOTE_DIFF_PREVIEW_MAX_CHARS);
    if (cut < NOTE_DIFF_PREVIEW_MAX_CHARS / 2) cut = NOTE_DIFF_PREVIEW_MAX_CHARS;
    preview = `${preview.slice(0, cut)}\n… (diff preview clipped — the note's history shows the whole change)`;
  }
  return preview;
}

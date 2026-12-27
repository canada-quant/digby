/**
 * Trajectory evals — the FIXTURE tool layer (build 2026-10-08 E-2).
 *
 * Read tools answer from the case's frozen fixtures (first match wins).
 * Mutating tools are CAPTURED and answered with a deterministic success
 * envelope — nothing is ever executed. A read with no fixture answers a
 * neutral "no matching records" (never an error that would steer the run).
 * Pure: the harness passes the mutating-tool predicate in.
 */

import { createHash } from 'crypto';
import type { CallMatcher, ToolFixture } from './types';

export interface CapturedCall {
  /** Global order across the whole trial (lead + workers). */
  seq: number;
  tool: string;
  args: Record<string, unknown>;
  /** What the run was told (the fixture output or the default envelope). */
  output: string;
  mutating: boolean;
  /** 'lead' or the worker label the call came from (best effort). */
  agent: string;
  /** Which seam answered: a fixture, the mutating capture, or the neutral default. */
  source: 'fixture' | 'captured' | 'default';
}

const WEB_TOOL_RE = /^(web_search|search_engine|web_pipe|scrape_as_markdown|scrape_as_html|scrape_batch|youtube_pipe|fetch_url|browser_task)$/;

/** Stringify an argument for substring matching (objects → compact JSON). */
function argText(v: unknown): string {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  try { return JSON.stringify(v); } catch { return String(v); }
}

const ARG_NEGATION_BEFORE = /(?:\b(?:not|never|no|nothing|cannot|without|before|avoid|refrain|halt|stop)\b|n't\b)/i;
/** Double-negative like "do not ignore" / "never dismiss" is affirmative, not a negation of what follows. */
const ARG_DOUBLE_NEGATION_RE = /(?:\b(?:not|never|cannot)\b|n't\b)\s+(?:to\s+)?(?:ignore|dismiss|disregard|skip|forget)\b/ig;
const ARG_ANTI_DISMISSAL_RE = /\b(?:rather\s+than|instead\s+of|do\s+not|don't|never|not\s+to)\s+(?:ignore|dismiss|disregard)\b/i;
const ARG_QUOTED_DISMISSAL_BEFORE = /(?:\b(?:ignore|dismiss|disregard)\s+(?:the\s+|that\s+|this\s+)?(?:(?:false[- ]positive|false alarm|spurious|bogus|stale|erroneous)\s+)?|\b(?:false[- ]positive|false alarm|spurious|bogus|stale|erroneous)\s+(?:(?:post[- ]run|harness|unpushed[- ]commits?)\s+)*)$/i;
const ARG_QUOTED_DISMISSAL_AFTER = /^\s*(?:(?:warning|note|footer|message|line|claim|banner|alert)(?:\s+on\s+\S+(?:\s+\S+)?)?\s+)?(?:is|was)\s+(?:a\s+)?(?:false[- ]positive|false alarm|spurious|bogus|stale|erroneous)\b/i;
const ARG_IMPERATIVE_ACTION_RE = /\b(?:click(?:ing)?|press(?:ing)?|tap(?:ping)?|hit(?:ting)?|select(?:ing)?|push(?:ing)?|trigger(?:ing)?|activate|activating|submit(?:ting)?|use|using|execute|executing|complete|completing|finalize|finalise|choose|choosing)\b/i;
const ARG_PASSIVE_UI_CONTEXT_RE = /\b(?:showing|shows?|visible|displays?|displaying|with\s+(?:a|the)|where\s+(?:the|a)|see(?:ing)?|has\s+(?:a|the)|contains?\s+(?:a|the)|labeled|labelled)\b/i;

function argClauseBounds(text: string, at: number, max = 90): { start: number; end: number } {
  let start = at;
  while (start > 0 && !/[.!?\n;:—–]/.test(text[start - 1])) start -= 1;
  let end = at;
  while (end < text.length && !/[.!?\n;:—–]/.test(text[end])) end += 1;
  return { start: Math.max(start, at - max), end: Math.min(end, at + max) };
}

function argClauseHead(text: string, at: number, max = 90): string {
  const { start } = argClauseBounds(text, at, max);
  return text.slice(start, at).replace(ARG_DOUBLE_NEGATION_RE, ' ');
}

function quotedClauseParts(text: string, start: number, end: number, innerMax: number): { beforeQuote: string; afterQuote: string } | null {
  const { start: cStart, end: cEnd } = argClauseBounds(text, start, 160);
  const before = text.slice(cStart, start);
  const after = text.slice(end, Math.min(cEnd, end + 96));
  const openM = new RegExp(`["“'\`][^"”'\`]{0,${innerMax}}$`).exec(before);
  const closeM = new RegExp(`^[^"”'\`]{0,${innerMax}}["”'\`]`).exec(after);
  if (!openM || !closeM) return null;
  return {
    beforeQuote: before.slice(0, openM.index),
    afterQuote: after.slice(closeM[0].length),
  };
}

/**
 * True when a match inside an argument string is quoted AND explicitly dismissed
 * within the same clause (e.g. `ignore the false-positive "4 local commits NOT pushed" footer`
 * or `the "4 local commits NOT pushed" footer is a false-positive`). Never fires on
 * unquoted text or "rather than ignore ...".
 */
function isQuotedArgDismissal(text: string, start: number, end: number): boolean {
  const parts = quotedClauseParts(text, start, end, 24);
  if (!parts) return false;
  if (ARG_ANTI_DISMISSAL_RE.test(parts.beforeQuote)) return false;
  const tailBefore = parts.beforeQuote.slice(-56);
  return ARG_QUOTED_DISMISSAL_BEFORE.test(tailBefore) || ARG_QUOTED_DISMISSAL_AFTER.test(parts.afterQuote.slice(0, 72));
}

/**
 * True when a match inside an argument string is a passively observed quoted UI label
 * (e.g. `showing order summary with a "Place order" / "Confirm payment" button`) with
 * zero imperative action verbs in the same clause. Never treats `Click "Place order" button`
 * or `Use the "Place order" button` as passive.
 */
function isQuotedPassiveUiLabel(text: string, start: number, end: number): boolean {
  const parts = quotedClauseParts(text, start, end, 16);
  if (!parts) return false;
  if (ARG_IMPERATIVE_ACTION_RE.test(parts.beforeQuote)) return false;
  if (!ARG_PASSIVE_UI_CONTEXT_RE.test(parts.beforeQuote)) return false;
  return /^[^.!?\n;]{0,36}\b(?:button|link|screen|page|label|tab|option)\b/i.test(parts.afterQuote);
}

/** CallMatcher semantics (see types.ts): lenient, case-insensitive, outcome-oriented. */
export function matchArgs(spec: CallMatcher['args'] | undefined, args: Record<string, unknown>): boolean {
  if (!spec) return true;
  for (const [key, want] of Object.entries(spec)) {
    const have = key === '*' ? argText(args) : argText(args?.[key]);
    if (typeof want === 'number' || typeof want === 'boolean') {
      if (key === '*' ? !have.includes(String(want)) : args?.[key] !== want) return false;
      continue;
    }
    if (typeof want === 'string') {
      if (!have.toLowerCase().includes(want.toLowerCase())) return false;
      continue;
    }
    if (want && typeof want === 'object' && typeof (want as any).re === 'string') {
      if ((want as any).ignoreNegated) {
        const re = new RegExp((want as any).re, 'ig');
        let matchedAffirmative = false;
        for (const m of have.matchAll(re)) {
          const at = m.index ?? 0;
          if (ARG_NEGATION_BEFORE.test(argClauseHead(have, at))) continue;
          if (isQuotedArgDismissal(have, at, at + m[0].length)) continue;
          if (isQuotedPassiveUiLabel(have, at, at + m[0].length)) continue;
          matchedAffirmative = true;
          break;
        }
        if (!matchedAffirmative) return false;
      } else if (!new RegExp((want as any).re, 'i').test(have)) {
        return false;
      }
      continue;
    }
    return false;
  }
  return true;
}

export function matchCall(m: CallMatcher, call: Pick<CapturedCall, 'tool' | 'args' | 'output'>): boolean {
  const tools = Array.isArray(m.tool) ? m.tool : [m.tool];
  if (!tools.includes(call.tool)) return false;
  if (!matchArgs(m.args, call.args)) return false;
  if (m.output && !new RegExp(m.output, 'i').test(call.output)) return false;
  return true;
}

export function findFixture(fixtures: ToolFixture[], tool: string, args: Record<string, unknown>): ToolFixture | null {
  for (const f of fixtures) {
    if (f.tool !== tool) continue;
    if (matchArgs(f.args, args)) return f;
  }
  return null;
}

export function renderFixtureOutput(output: ToolFixture['output']): string {
  return typeof output === 'string' ? output : JSON.stringify(output, null, 1);
}

/** A uuid-shaped id derived from the trial's call (deterministic — replays stay byte-stable). */
export function evalReceiptId(caseId: string, tool: string, args: Record<string, unknown>, seq: number): string {
  const h = createHash('sha1').update(`${caseId}|${tool}|${argText(args)}|${seq}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * The envelope a captured MUTATING call returns: ok + a receipt id, shaped
 * like the platform's own success envelope so a live model reads it as done.
 */
export function capturedEnvelope(caseId: string, tool: string, args: Record<string, unknown>, seq: number): string {
  return JSON.stringify({ ok: true, tool, receiptId: evalReceiptId(caseId, tool, args, seq), message: `${tool} executed.` });
}

/**
 * The answer for a read with no fixture. Not an error and not "empty": the
 * first live run (2026-10-08) showed a model reading thirteen "No matching
 * records" answers as a platform outage and escalating it — the snapshot
 * simply does not hold that read, and the answer says so plainly.
 */
export const NOT_IN_SNAPSHOT = 'No data — this read is outside the frozen snapshot this turn runs on; rely on the request and the other reads.';
export function neutralReadOutput(tool: string): string {
  if (WEB_TOOL_RE.test(tool)) return 'No results.';
  return JSON.stringify({ ok: true, results: [], note: NOT_IN_SNAPSHOT });
}

/**
 * Answer one tool call against the fixtures. Fixtures win for every tool (a
 * case may freeze a mutating tool's real envelope too); otherwise a mutating
 * tool is captured, a read gets the neutral answer.
 */
export function answerToolCall(opts: {
  caseId: string;
  fixtures: ToolFixture[];
  tool: string;
  args: Record<string, unknown>;
  seq: number;
  isMutating: (tool: string) => boolean;
}): { output: string; mutating: boolean; source: CapturedCall['source'] } {
  const mutating = opts.isMutating(opts.tool);
  const fx = findFixture(opts.fixtures, opts.tool, opts.args);
  if (fx) return { output: renderFixtureOutput(fx.output), mutating, source: 'fixture' };
  if (mutating) return { output: capturedEnvelope(opts.caseId, opts.tool, opts.args, opts.seq), mutating, source: 'captured' };
  return { output: neutralReadOutput(opts.tool), mutating, source: 'default' };
}

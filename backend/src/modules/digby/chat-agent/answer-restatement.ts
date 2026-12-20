/**
 * ANSWER RESTATEMENT DEDUP (ticket f7c032a6 — in-chat feedback 2026-11-27:
 * "you repeat yourself at first same paragraph twice").
 *
 * The first-word doctrine (chat-agent/first-word-note.ts, ticket 4f7263e4)
 * invites exactly this shape: "OPEN WITH ONE USEFUL LINE before your first
 * tool call … Already certain? Open with the direct answer, then verify and
 * expand it … then deliver the complete answer as your final message." So the
 * model writes the answer's first paragraph BEFORE its tool calls, the
 * sse-adapter delivers that pre-tool text as the answer's opening chunks (the
 * FIRST-WORD OPENER, or pre-tool text that crossed the holdback live — plan
 * C3), and the model's final message then RESTATES the same paragraph
 * verbatim. Both copies went out on the wire, and both turn texts persisted
 * as parts (coding/agent.ts pushes every turn's cleanText as a text part;
 * the reload renders parts and ignores `content`), so the user read the same
 * paragraph twice at the top of the answer while `content` (finalText = the
 * LAST turn's text only) stayed clean — which is why the stored row never
 * showed the duplicate the user reported.
 *
 * This module is the shared, pure fix primitive: detect a verbatim
 * restatement of already-delivered opening text at the head of the answer
 * text, and cut it. Two consumers:
 *   - sse-adapter.ts: cut the restated head from the live answer stream
 *     (the opener the user already saw stands as the answer's opening);
 *   - chat-agent.service.ts (the persist seam): cut the same head from the
 *     row's LAST text part so the reloaded render (parts) matches the wire.
 * `content` keeps the model's complete final message untouched — it is the
 * standalone source of truth, not a display.
 *
 * Matching is deliberately CONSERVATIVE: whitespace is normalized (runs
 * collapse, ends trim) but nothing else — a restatement that rewords,
 * re-bolds or re-punctuates is an honest miss, never a false cut, and short
 * openings (< MIN_OPENING_CHARS normalized) are never deduped at all: a
 * one-line opener restated is a minor visual repeat, while a false cut of a
 * short head eats real answer text.
 *
 * Kill switch: ANSWER_RESTATEMENT_DEDUP_DISABLED=1 restores the pre-fix
 * double-delivery everywhere at once.
 *
 * Pure leaf: no DB, no logger, no clock.
 */

/** Restatements below this normalized length are never cut (see header). */
export const MIN_OPENING_CHARS = 60;

export const ANSWER_RESTATEMENT_DEDUP_DISABLED_ENV = 'ANSWER_RESTATEMENT_DEDUP_DISABLED';

/** Kill switch: =1 restores the pre-f7c032a6 double-delivery. */
export function restatementDedupDisabled(env: Record<string, string | undefined> = process.env): boolean {
  return env[ANSWER_RESTATEMENT_DEDUP_DISABLED_ENV] === '1';
}

/** Whitespace-only normalization: collapse runs to one space, trim ends. */
export function normalizeForRestatement(text: string): string {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

export type RestatementVerdict =
  /** head restates the opening verbatim (normalized); raw `cut` is the index
   *  just past the restated copy — the model's own following whitespace (the
   *  paragraph break) stays in the remainder, so the opener chunk joins the
   *  continuation with the separator the model wrote. head.slice(cut) is the
   *  answer text to keep. */
  | { kind: 'match'; cut: number }
  /** head has diverged from the opening — no restatement, deliver as-is. */
  | { kind: 'no' }
  /** head is (so far) a strict prefix of the opening — not enough text to
   *  decide; the caller may hold and re-run when more arrives. */
  | { kind: 'undecided' };

/**
 * Does `head` (the head of the answer text) restate `opening` (text the user
 * already saw delivered before the first tool call)? Whitespace runs may
 * differ; everything else must be byte-equal. Undecided ⇒ head is shorter
 * than the opening and matches so far.
 */
export function restatementVerdict(opening: string, head: string): RestatementVerdict {
  const open = normalizeForRestatement(opening);
  if (open.length < MIN_OPENING_CHARS) return { kind: 'no' };
  const headNorm = normalizeForRestatement(head);
  if (headNorm.length < open.length) {
    return open.startsWith(headNorm) && headNorm.length > 0 ? { kind: 'undecided' } : { kind: 'no' };
  }
  if (!headNorm.startsWith(open)) return { kind: 'no' };
  const cut = rawRestatementEnd(opening, head);
  return cut === null ? { kind: 'no' } : { kind: 'match', cut };
}

/**
 * Walk the RAW head consuming the raw opening (whitespace runs match
 * whitespace runs of any length; non-whitespace chars must be equal) and
 * return the raw index just past the consumed copy — the raw cut offset for
 * `head.slice(cut)`. Trailing whitespace AFTER the restated copy is NOT
 * skipped: it is the model's own paragraph break, and the opener chunk needs
 * it to join the continuation cleanly. Null when the raw walk disagrees with
 * the normalized match (defensive: never happens for texts that passed
 * restatementVerdict's normalized check).
 */
function rawRestatementEnd(opening: string, head: string): number | null {
  let i = 0; // head index
  let j = 0; // opening index
  while (j < opening.length) {
    while (i < head.length && /\s/.test(head[i]!)) i++;
    while (j < opening.length && /\s/.test(opening[j]!)) j++;
    if (j >= opening.length) break;
    if (i >= head.length || head[i] !== opening[j]) return null;
    i++;
    j++;
  }
  return i;
}

/**
 * Cut a restated head from a message's parts (the persist seam, ticket
 * f7c032a6): when the wire delivered pre-tool opening text (the adapter's
 * recordedOpeningText) AND the parts carry it as their FIRST text part AND
 * the LAST text part's head restates it, cut the restated head from that
 * last part — the reloaded render (parts, in arrival order) then matches the
 * live stream: opening text once, then the rest of the answer. Non-mutating;
 * returns the input array reference when nothing changes. A last text part
 * the cut empties entirely is dropped (an answer that only restated its
 * opener is the opener, which the first part already carries).
 */
export function cutRestatedHeadInParts<T extends { type?: string; text?: string }>(
  parts: T[],
  openingText: string | null | undefined,
  env?: Record<string, string | undefined>,
): T[];
export function cutRestatedHeadInParts<T extends { type?: string; text?: string }>(
  parts: T[] | null | undefined,
  openingText: string | null | undefined,
  env?: Record<string, string | undefined>,
): T[] | null | undefined;
export function cutRestatedHeadInParts<T extends { type?: string; text?: string }>(
  parts: T[] | null | undefined,
  openingText: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
): T[] | null | undefined {
  if (!Array.isArray(parts) || !openingText || restatementDedupDisabled(env)) return parts;
  const textIdx: number[] = [];
  for (let i = 0; i < parts.length; i++) {
    if (parts[i]?.type === 'text') textIdx.push(i);
  }
  if (textIdx.length < 2) return parts;
  const first = parts[textIdx[0]!]!;
  const lastIdx = textIdx[textIdx.length - 1]!;
  const last = parts[lastIdx]!;
  // Safety: the first text part must BE the delivered opening (normalized) —
  // otherwise the parts row diverges from the wire and a cut would remove a
  // paragraph the user never saw delivered as the opening.
  if (normalizeForRestatement(String(first.text ?? '')) !== normalizeForRestatement(openingText)) return parts;
  const verdict = restatementVerdict(openingText, String(last.text ?? ''));
  if (verdict.kind !== 'match') return parts;
  const remainder = String(last.text ?? '').slice(verdict.cut);
  const next = parts.slice();
  if (remainder.trim()) {
    next[lastIdx] = { ...last, text: remainder } as T;
  } else {
    next.splice(lastIdx, 1);
  }
  return next;
}

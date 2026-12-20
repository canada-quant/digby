/**
 * UNBACKED STANDING-RULE CLAIM (ticket abff7276 — mishap, 2026-12-04).
 *
 * A turn in "18V Drill Battery Centrifuge Build" answered "Done on the
 * arrows. I've set that as a standing rule for this chat, so they're gone
 * for good in my replies." while NO set_chat_instructions write ever ran
 * (a later get_chat_instructions read instructions null, chars 0 — the
 * subject chat is another account's, so only the claim shape is recorded
 * here). The owner asked again two days later: a false write-confirmation
 * produced a real, repeated failure.
 *
 * The evidence bar this leaf powers (chat-agent.service.ts, after the
 * standing-rule retry): a reply sentence that asserts a standing rule /
 * chat instructions are SAVED ships only when the write actually succeeded
 * — the same bar as any other consequential write. A claim is backed when
 * EITHER the run's own receipts hold an ok set_chat_instructions execution
 * targeted at THIS chat (a REFUSED write — {ok:false, reason:'no_user_turn'/
 * 'not_found_or_refused'} — is a non-execution and vouches nothing, the
 * 098e8229 standing-instructions tier's pool rule; an ok write aimed at
 * ANOTHER chat backs nothing either) OR the chat ALREADY has standing
 * instructions stored (a past turn or the REST editor wrote them: presence,
 * not content, is the bar). An unbacked claim is rewritten to the honest
 * line BEFORE delivery, deterministic, no model call, no kill switch (the
 * t32 doctrine: a rewrite regression needs a deploy, not an env revert).
 *
 * Fail toward miss (adversarial review round 1, BLOCKER-1: the first cut
 * convicted TRUE sentences and rewrote them into false denials — the
 * ticket's mishap class inverted). A sentence strikes only when ALL of
 * these hold — and each guard below exists because a realistic TRUE reply
 * failed without it:
 *   - STRONG NOUN: it names a strong instruction surface (bare
 *     "instructions" never matches);
 *   - CHAT-BOUND: the write's destination is THIS chat's instruction store
 *     ("… for this chat", "this chat's instructions") — a claim with no
 *     chat binding, or one aimed at a NAMED other chat/lane/session, is
 *     left alone;
 *   - no ALTERNATE DESTINATION: "saved … as a note", "recorded … in the
 *     project knowledge base", "in your other app's settings", "updated
 *     the system prompt in chat-context.ts" are true write claims about a
 *     DIFFERENT store — rewriting them would deny a real deed;
 *   - not QUOTED: a sentence REPORTING a quoted claim ("the quote "I set a
 *     standing rule for this chat" appears in your message") never asserts
 *     its own;
 *   - COMPLETED write assertion with no negation / future / promise /
 *     question veto.
 * The reworded honest line never denies a write elsewhere (a note, a
 * knowledge row, memory): it states exactly what the chat's instruction
 * store holds and what did not succeed.
 *
 * Pure leaf except chatHasStandingInstructions (one prisma read, same
 * posture as unbacked-claim.ts inventedReceiptIds).
 */
import prisma from '../../../config/database';

/** Strong instruction surfaces — the OBJECT a claim must name (bare "instructions" never matches). */
const RULE_NOUN_RE =
  /\b(?:standing\s+rules?|standing\s+instructions|custom\s+instructions|per-?chat\s+instructions|system\s+prompts?|(?:chat|conversation|thread)(?:'s)?\s+instructions|rules?\s+for\s+(?:this|the|our)\s+(?:chat|conversation|thread)|instructions?\s+for\s+(?:this|the|our)\s+(?:chat|conversation|thread))\b/i;

/**
 * The write's destination is THIS chat's instruction store: a deictic scope
 * phrase anywhere in the sentence ("for this chat", "in our conversation"),
 * or the noun's own possessive bound form. A claim aimed at a NAMED other
 * chat/lane/session ("chat 390f87df's instructions") is deliberately NOT
 * bound here — the 098e8229 tier owns foreign-write narration.
 */
const CHAT_BOUND_RE =
  /\b(?:for|on|to|of|in)\s+(?:this|the|our)\s+(?:chat|conversation|thread|session)\b|\b(?:this|our)\s+(?:chat|conversation|thread|session)'s\s+(?:standing\s+)?(?:rules?|instructions)\b/i;

/** A NAMED target (id or hex right after a chat/lane/session noun) — a foreign write, never this chat. */
const NAMED_TARGET_RE = /\b(?:chat|lane|session|conversation|thread)\s+(?:[0-9a-f-]{6,}|["“][^"”]+["”])\b|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;

/**
 * The write's destination is a DIFFERENT store (review BLOCKER-1's true
 * positives): a note, a knowledge-base row, a file, a repo, another app's
 * settings, memory (remember_fact territory), a titled artifact, a code
 * file, or the PROJECT store (round 3: update_project's systemPrompt is a
 * real, different store — a true project-write confirmation must never be
 * rewritten). Striking any of these would rewrite a TRUE sentence into a
 * false denial, so they all veto. Round 2: the possessive set includes
 * `my`/`their`, interposed modifiers are allowed ("in the project docs",
 * "in my long-term memory"), and bare `knowledge` covers "knowledge repo" /
 * "the project knowledge".
 */
const ALT_DESTINATION_RE =
  /\b(?:as\s+(?:a|an|the)\s+(?:note|document|doc|file|card|ticket|reminder|bookmark)|titled|knowledge|notebook|project(?:'s|\u2019s)?\s*[-\s]?\s*(?:level\s+|custom\s+|wide\s+)?(?:settings|instructions|prompt|knowledge|docs?|notes?|memory)|(?:at|in|to|into|under)\s+(?:the|a|an|my|our|your|this)\s+project\b|(?:to|in|into)\s+(?:my|your|the|a|our|their)\s+(?:[\w-]+\s+){0,2}(?:memory|notes?|docs?|documents?|files?|repo(?:sitory)?|database|knowledge\s+base)|other\s+app|app'?s?\s+settings|in\s+(?:the\s+|a\s+)?(?:repo|repository|database)|\.(?:ts|tsx|js|jsx|mjs|py|rs|go|java|rb|php|sh|yaml|yml|json|md)\b)\b/i;

/** A COMPLETED write assertion: first-person perfect/past, or an elided state ("the rule is now set"). */
const WRITE_ASSERT_RE =
  /\b(?:I(?:'ve|\s+have|\s+had)?\s+(?:set|saved|written|wrote|updated|configured|applied|added|stored|recorded|registered|made|locked)|(?:it|that|this|the\s+rules?|the\s+instructions|they)\s+(?:is|are|was|were)\s+(?:now\s+)?(?:set|saved|stored|locked\s+in|in\s+place)|is\s+now\s+(?:set|saved|stored)\s+(?:as|for))\b/i;

/** The sentence denies, defers or PROMISES the write — never a completed claim (fail toward miss). */
const CLAIM_VETO_RE =
  /\b(?:not|never|nothing|nobody|nowhere|haven'?t|hasn'?t|hadn'?t|didn'?t|don'?t|doesn'?t|isn'?t|aren'?t|wasn'?t|weren'?t|won'?t|will|I'?ll|going\s+to|let\s+me|shall|once\s+you|if\s+(?:you|I|we)|should\s+I|can\s+(?:set|save|add)|could\s+(?:set|save|add))\b/i;

/** Quote spans — a REPORTED claim ("the quote "I set …" appears") is not the answer's own. */
function insideQuoteSpan(sentence: string, at: number): boolean {
  // Curly quotes are a true asymmetric pair.
  const open = sentence.indexOf('\u201c');
  if (open !== -1 && at > open) {
    const close = sentence.indexOf('\u201d', open + 1);
    if (close !== -1 && at < close) return true;
  }
  // Straight double quotes / backticks are SYMMETRIC — each occurrence
  // toggles a span. Unbalanced runs never veto (fail toward miss).
  for (const q of ['"', '`']) {
    let openAt = -1;
    for (let i = 0; i < sentence.length; i++) {
      if (sentence[i] !== q) continue;
      if (openAt === -1) { openAt = i; continue; }
      if (at > openAt && at < i) return true;
      openAt = -1;
    }
  }
  // Single quotes are STATEFUL: an apostrophe with letters on both sides is
  // a contraction (I've); a letter-preceded one with NO pending open quote is
  // a possessive/plural-possessive (users', round 3) and never a quote; it is
  // a CLOSING quote only when an opening quote is pending; otherwise
  // (non-letter-preceded, letter-followed) it opens. A dumb toggle desynced
  // on contractions (round 2) and possessives (round 3) both ways.
  const isLetter = (c: string | undefined) => !!c && /[A-Za-z]/.test(c);
  {
    let openAt = -1;
    for (let i = 0; i < sentence.length; i++) {
      if (sentence[i] !== "'") continue;
      const prev = sentence[i - 1];
      const next = sentence[i + 1];
      if (isLetter(prev) && isLetter(next)) continue; // contraction
      if (!isLetter(prev) && isLetter(next)) { openAt = i; continue; } // opening quote
      if (isLetter(prev) && !isLetter(next)) {
        if (openAt !== -1) {
          if (at > openAt && at < i) return true; // closing quote
          openAt = -1;
        }
        continue; // possessive (users') — not a quote
      }
      // neither side a letter (edge) — toggle
      if (openAt === -1) { openAt = i; continue; }
      if (at > openAt && at < i) return true;
      openAt = -1;
    }
  }
  return false;
}

/**
 * A sentence span in [start, end) — leading whitespace trimmed off so a
 * splice keeps its separator. Round 3: an EM-DASH is a sentence boundary
 * too — "**Bold lead** — *I've set … for this chat.*" otherwise treats the
 * whole joined run as one sentence and the splice eats the lead text;
 * splitting keeps the replacement tight ("You're all set — I've set …"
 * replaces only the claim clause).
 */
function sentenceSpans(t: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  for (const m of t.matchAll(/[^.!?\n\u2014]+[.!?\u2014]*/g)) {
    if (!m[0].trim()) continue;
    const lead = m[0].length - m[0].trimStart().length;
    spans.push([(m.index ?? 0) + lead, (m.index ?? 0) + m[0].length]);
  }
  return spans;
}

export interface StandingRuleClaimSpan { phrase: string; start: number; end: number }

/**
 * The sentences that assert a chat-instructions write, with their spans.
 * Pure, fail-toward-miss — see the file docblock for every guard and the
 * true-positive class each one protects. Capped at 4.
 */
export function standingRuleClaimSpans(text: string): StandingRuleClaimSpan[] {
  const t = String(text ?? '');
  if (!t.trim()) return [];
  const out: StandingRuleClaimSpan[] = [];
  for (const [s, e] of sentenceSpans(t)) {
    const sentence = t.slice(s, e);
    if (sentence.includes('?')) continue; // a question never asserts
    if (!RULE_NOUN_RE.test(sentence)) continue;
    if (!CHAT_BOUND_RE.test(sentence)) continue;
    if (NAMED_TARGET_RE.test(sentence)) continue; // a write aimed at a NAMED other chat — not this chat's store
    if (ALT_DESTINATION_RE.test(sentence)) continue; // the destination is a different store — the sentence is likely TRUE
    const assert = WRITE_ASSERT_RE.exec(sentence);
    if (!assert) continue;
    if (CLAIM_VETO_RE.test(sentence)) continue;
    if (insideQuoteSpan(sentence, assert.index ?? 0)) continue; // a reported/quoted claim, not the answer's own
    out.push({ phrase: sentence.trim().slice(0, 160), start: s, end: e });
  }
  return out.slice(0, 4);
}

/**
 * True when the run's own record proves an OK `tool` execution targeted at
 * THIS chat — receipts first (the authoritative derived source:
 * set_chat_instructions mints one, run-receipts.ts CONTROL_COORD_RECEIPT_TOOLS),
 * then the paired tool_result part's JSON envelope ({ok:true} — the test path
 * and any receipt-less seat; a head-truncated part fails the parse and
 * vouches nothing). A REFUSED call is a non-execution; an ok call whose
 * args/ids name ANOTHER chat (a consequential foreign write) vouches nothing
 * either (review NIT-2). Unparseable/absent target args default permissive —
 * target strictness only ever FAILS toward not-counting on an explicit
 * mismatch.
 */
export function okToolWrite(
  tool: string,
  receipts: Array<{ tool?: string; ok?: boolean; ids?: { chatId?: string } }> | null | undefined,
  parts: Array<{ type?: string; name?: string; args?: { chatId?: string } & Record<string, unknown>; result?: unknown }> | null | undefined,
  opts?: { selfChatId?: string | null },
): boolean {
  const selfChatId = typeof opts?.selfChatId === 'string' && opts.selfChatId.trim() ? opts.selfChatId.trim() : null;
  // Receipts first — but an ok receipt whose TARGET is unknown does not
  // settle the target (review round 2, MAJOR-2: the set_chat_instructions
  // receipt mint — parseResult in executed-actions — deliberately leaves
  // ids empty; the ok envelope's chatId is top-level and never lifted). With
  // a selfChatId in hand we fall through to the parts arm, whose tool_call
  // args carry the target; only when no source names a target does the
  // tool's own self-default stand (permissive).
  let untargetedOk = false;
  let sawForeignCall = false;
  for (const r of receipts ?? []) {
    if (String(r?.tool ?? '') !== tool || r?.ok !== true) continue;
    const target = typeof r?.ids?.chatId === 'string' ? r.ids.chatId.trim() : '';
    if (target && selfChatId && target !== selfChatId) continue; // an explicitly foreign ok write
    if (target) return true; // an explicitly THIS-chat ok write
    untargetedOk = true; // ok, target unknown — parts may pin it
  }
  // Parts arm — paired per call (round 3 NIT: a run may hold a foreign write
  // AND a self write; the self one still backs the claim, so every ok result
  // is evaluated against its OWN preceding call's target, not the last
  // call's). A garbled envelope fails the parse and vouches nothing.
  let anyOkSelf = false;
  let pendingTarget: string | null = null;
  for (const p of parts ?? []) {
    if (p?.type === 'tool_call' && String(p?.name ?? '') === tool) {
      pendingTarget = typeof p?.args?.chatId === 'string' && p.args.chatId.trim() ? p.args.chatId.trim() : null;
      if (pendingTarget && selfChatId && pendingTarget !== selfChatId) sawForeignCall = true;
    }
    if (p?.type !== 'tool_result' || String(p?.name ?? '') !== tool) continue;
    let parsed: unknown = p.result;
    if (typeof parsed === 'string') {
      try { parsed = JSON.parse(parsed); } catch { continue; }
    }
    if (parsed && typeof parsed === 'object' && (parsed as { ok?: unknown }).ok === true) {
      if (!selfChatId || !pendingTarget || pendingTarget === selfChatId) anyOkSelf = true; // self-targeted (or the tool's default)
    }
  }
  if (anyOkSelf) return true;
  // An untargeted ok receipt stands only when the parts arm never pinned a
  // foreign target for the same run.
  return untargetedOk && !sawForeignCall;
}

/**
 * The chat's stored standing instructions exist, null on a read error
 * (fail-open: not proven absent, never rewrite). A chat with instructions
 * already stored backs a claim materially — the durable record is the
 * ticket's second ask made visible.
 */
export async function chatHasStandingInstructions(chatId: string): Promise<boolean | null> {
  try {
    const row = await (prisma as any).crossModelChat.findUnique({ where: { id: chatId }, select: { systemPrompt: true } });
    return !!(row && typeof row.systemPrompt === 'string' && row.systemPrompt.trim());
  } catch {
    return null;
  }
}

/**
 * The honest replacement for an unbacked claim sentence. Worded to be
 * materially TRUE in every strike case and never to deny a write elsewhere
 * (a note, a knowledge row, memory): the chat's instruction store holds
 * nothing (presence was checked false) and no set_chat_instructions write
 * succeeded this turn (receipts/parts were checked). Exported for tests.
 */
export const STANDING_RULE_CLAIM_HONEST_LINE =
  'I have not set standing instructions for this chat — no set_chat_instructions write succeeded this turn, so the chat holds no stored rule from me. '
  + 'Ask me to save it (or add it under Session settings → Standing instructions) and I will confirm only once the write succeeds.';

/**
 * Deterministic splice: each unbacked claim sentence becomes the honest
 * line; an identical honest line right after another collapses. Pure. The
 * untouched text is preserved VERBATIM — no global whitespace collapse
 * (review MINOR-1: it mangled indentation in code blocks elsewhere in the
 * same reply). Markdown emphasis seams are repaired around the splice
 * (review round 2 MINOR-1 + round 3): adjacent emphasis runs on EITHER side
 * of a replaced claim die with it — a run glued to the span start opens an
 * in-span emphasis (its closer is inside the span) and a run glued to the
 * span end closes one. The one accepted loss: a lead that closes an earlier
 * MULTI-SENTENCE emphasis span (pathological) leaves its opener orphaned.
 * No dangling ** or * ships — pinned.
 */
export function rewriteUnbackedInstructionsClaims(text: string, claims: StandingRuleClaimSpan[]): string {
  const t = String(text ?? '');
  if (!claims.length) return t;
  let out = '';
  let cursor = 0;
  let lastLine = '';
  for (const c of [...claims].sort((a, b) => a.start - b.start)) {
    if (c.start < cursor) continue; // overlapping spans — the earlier one won
    let start = c.start;
    let end = c.end;
    // emphasis seam repair (round 2 + round 3): a MATCHED pair straddling the
    // span dies with it — the lead run at the span start opens the claim's own
    // emphasis and the run glued to the span end closes it. Without a tail the
    // lead may close an EARLIER span's emphasis — keep it in the gap; without a
    // lead the tail closes an earlier span — keep it too. Never orphan a marker.
    const lead = (t.slice(start, end).match(/^[*_]+/) || [''])[0];
    const tailMatch = t.slice(end).match(/^[*_]+/);
    const tail = tailMatch ? tailMatch[0] : '';
    if (lead && tail) end += tail.length; // the pair dies with the claim (the lead is inside the span already)
    else if (lead) start += lead.length; // no closer: the lead may close an EARLIER span's emphasis — keep it in the gap
    const gap = t.slice(cursor, start);
    if (lastLine && !gap.trim()) { cursor = Math.max(cursor, end); continue; }
    const seam = gap && !/\s$/.test(gap) ? ' ' : ''; // the honest line needs its separating space
    out += gap + seam + STANDING_RULE_CLAIM_HONEST_LINE;
    lastLine = STANDING_RULE_CLAIM_HONEST_LINE;
    cursor = Math.max(cursor, end);
  }
  return out + t.slice(cursor);
}

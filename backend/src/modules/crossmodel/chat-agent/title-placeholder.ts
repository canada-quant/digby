// ─── Chat placeholder title — ONE canonical definition ─────────────────────
// The frontend pre-seeds a brand-new chat's sidebar title from the first
// message (frontend/app/crossmodel/page.tsx — auto-create chat block), and the
// backend stale-title repair must recognize that EXACT shape to give a chat
// its second chance (ticket 26385762). Previously the two ends matched only by
// two accidents: the frontend used slice(0,60)+'…' UNTRIMMED while the backend
// compared against substring(0,60).trim() with no ellipsis, and separately
// leaned on a catch-all endsWith('…'). KEEP THE FRONTEND FORMULA IN SYNC —
// it mirrors placeholderTitle() verbatim (cross-reference comment on both ends).
export function placeholderTitle(message: string): string {
  return message.slice(0, 60) + (message.length > 60 ? '…' : '');
}

// The question as cleanQuestionForTitle() (moonshot.integration.ts) leaves it:
// whitespace collapsed and trimmed. The local title fallback is exactly this
// value's 60-char prefix, so fallback detection must compare against THIS —
// not the raw message, whose double spaces would never prefix-match.
export function normalizeQuestionForTitle(message: string): string {
  return String(message ?? '').replace(/\s+/g, ' ').trim();
}

// Is `title` a question-derived FALLBACK rather than a generated title?
//
// Case-SENSITIVE by design (ticket 17fb04cd). The real fallbacks all PRESERVE
// the question's capitalisation — cleanQuestionForTitle() does not touch case,
// and the frontend pre-seed is a raw slice — so a case-preserving prefix of
// the question IS a fallback. A title-cased rendering of the same words
// ("Test Image Generator" for "test image generator") is what the title chain
// PRODUCES, and the old case-insensitive comparison convicted it: the run-end
// repair then regenerated, the utility chain returned empty, and the local
// fallback wrote the raw question over a perfectly good title. Comparing
// case-sensitively is what tells the two apart; recall against the real
// fallback shapes is preserved and pinned in title-placeholder.17fb04cd.test.ts.
function isQuestionFallbackTitle(title: string, normalizedMessage: string): boolean {
  if (!normalizedMessage) return false;
  // The local fallback's EXACT value at any length: the 60-char prefix of the
  // whitespace-normalized question. Catches short fallbacks that the ≥20-char
  // rule below must skip (a question with runs of spaces collapses here but
  // never equals the raw `trimmedMsg`).
  if (title === normalizedMessage.substring(0, 60)) return true;
  // The local/legacy fallback truncation: a ≥20-char case-preserving SPAN of
  // the question. CONTAINMENT, not a prefix — cleanQuestionForTitle() strips
  // attachment filenames, UUIDs and email addresses ANYWHERE in the message
  // (moonshot.integration.ts), so the fallback is frequently NOT a prefix:
  //   "user@example.com what is the Investigators order"
  //     -> "what is the Investigators order"      (mid-message, not a prefix)
  //   "report.pdf, what are the key risks"
  //     -> ", what are the key risks"             (leading comma survives)
  // Deleting a token leaves the rest contiguous, so membership is the honest
  // test. (A deletion that CONCATENATES two sides — "see <uuid> summarise" ->
  // "see summarise" — was never caught before either; this is not a widening
  // or a narrowing of that legacy gap.) Case-SENSITIVE: that is the whole
  // point of the fix, and the fallbacks never change case.
  if (title.length >= 20 && normalizedMessage.includes(title)) return true;
  // Reverse shape: a title that OPENS with the question's first 20 characters
  // (a fallback that appended to the question head). A question shorter than
  // ~10 characters is too weak a signal to convict on — that guard is legacy
  // (audit p10) and is kept so this fix cannot widen recall.
  const head = normalizedMessage.substring(0, 20);
  return head.length > 10 && title.startsWith(head);
}

// Stale shapes worth repairing (legacy heuristics, audit p10 + ticket 26385762):
// the frontend placeholder itself, any '…'-terminated truncation, the stock
// placeholders, the raw question verbatim, a near-empty title, or a
// question-derived fallback (case-preserving prefix of the question).
export function isStaleChatTitle(title: string, message: string): boolean {
  const trimmedMsg = message.substring(0, 60).trim();
  return (
    title === placeholderTitle(message) ||
    title.endsWith('…') ||
    title === 'New Conversation' ||
    title === 'New Chat' ||
    title === trimmedMsg ||
    title.length <= 3 ||
    isQuestionFallbackTitle(title, normalizeQuestionForTitle(message))
  );
}

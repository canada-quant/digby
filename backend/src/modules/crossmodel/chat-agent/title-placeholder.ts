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

// Stale shapes worth repairing (legacy heuristics, audit p10 + ticket 26385762):
// the frontend placeholder itself, any '…'-terminated truncation, the stock
// placeholders, the raw question verbatim, a near-empty title, or a
// ≥20-char CASE-PRESERVED prefix of the question (the local-fallback shape).
//
// Case sensitivity is load-bearing (ticket 17fb04cd): the local fallback is
// cleanQuestionForTitle(message).substring(0, 60), which preserves the
// message's case. A case-insensitive `includes` also matched a legitimate
// generated title that merely capitalised the question ("Test Image
// Generator" vs "test image generator"), so the run-end repair treated the
// good title as a placeholder and overwrote it with the raw question.
export function isStaleChatTitle(title: string, message: string): boolean {
  const trimmedMsg = message.substring(0, 60).trim();
  return (
    title === placeholderTitle(message) ||
    title.endsWith('…') ||
    title === 'New Conversation' ||
    title === 'New Chat' ||
    title === trimmedMsg ||
    title.length <= 3 ||
    (title.length >= 20 && trimmedMsg.startsWith(title)) ||
    (trimmedMsg.length > 10 && title.startsWith(trimmedMsg.substring(0, 20)))
  );
}

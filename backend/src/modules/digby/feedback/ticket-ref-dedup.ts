/**
 * Referenced-ticket-ID dedup (pure leaf, no env / prisma imports).
 *
 * Prevents supervisors and coordination lanes from spawning duplicate tickets
 * (and colliding ticket lanes) when calling `dispatch_platform_task` or
 * `file_feedback` to wrap or escalate an EXISTING open ticket by ID.
 *
 * Precision guardrails (never over-collapse):
 *   - Must reference a SINGLE ticket ID in an explicit ticket-noun frame
 *     (`ticket <id>`, `feedback ticket <id>`, `triage ticket <id>`, etc.) —
 *     bare 8-hex tokens, commit SHAs, session/chat/goal/todo IDs never match.
 *   - Multi-ticket summaries referencing 2+ distinct ticket IDs return `null`
 *     (never collapse an umbrella/rollup ticket onto one of its members).
 *   - Dependency / prerequisite / follow-up frames (`depends on ticket <id>`,
 *     `blocked on ticket <id>`, `follow-up to ticket <id>`, `supersedes ticket
 *     <id>`, `split from ticket <id>`) return `null` — those intentionally file
 *     a distinct ticket that relates to an existing one.
 */

const TICKET_REF_RE = /\b(?:feedback\s+|platform\s+|triage\s+|existing\s+|open\s+)?ticket\s+#?([0-9a-f]{8}(?:-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?)\b/gi;

const PAREN_TICKET_REF_RE = /\(\s*ticket\s+#?([0-9a-f]{8}(?:-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?)\s*\)/gi;

const SEPARATE_WORK_CONTEXT_RE = /\b(?:depends?\s+on|blocked\s+(?:on|by)|waiting\s+on|after|follow[- ]?up\s+(?:to|from|on)|supersedes?|split\s+from|separate\s+from|distinct\s+from|unrelated\s+to|regression\s+from|caused\s+by|introduced\s+by)\s+(?:feedback\s+|platform\s+|existing\s+|open\s+)?ticket\s+#?[0-9a-f]{8}\b/i;

const BODY_WRAPPER_RE = /\b(?:for|on|of|re:?|regarding|about|dispatched?\s+for|escalat(?:e|ing|ion)\s+(?:for|of)|dispatch(?:ing)?|fix(?:ing)?|close|closing|re-?open(?:ing)?|follow\s+through\s+on)\s+(?:existing\s+|open\s+|feedback\s+|platform\s+)?ticket\s+#?([0-9a-f]{8}(?:-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?)\b/gi;

/** Collapse a full UUID and its 8-hex prefix into one canonical entry (preferring the full UUID). */
function dedupeHexRefs(rawIds: string[]): string[] {
  const lower = rawIds.map((s) => s.toLowerCase());
  const fullByPrefix = new Map<string, string>();
  const prefixes = new Set<string>();
  for (const id of lower) {
    const p8 = id.slice(0, 8);
    prefixes.add(p8);
    if (id.length === 36) fullByPrefix.set(p8, id);
  }
  return [...prefixes].map((p8) => fullByPrefix.get(p8) ?? p8);
}

function collectMatches(text: string, re: RegExp): string[] {
  const out: string[] = [];
  re.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m[1]) out.push(m[1]);
  }
  return out;
}

/**
 * Extract the single canonical ticket ID a filing explicitly wraps, or `null`
 * if the filing cites zero tickets, multiple distinct tickets, or cites a
 * ticket only as a dependency / follow-up / cause.
 *
 * Checks title first (most reliable signal: e.g. `Fix X (ticket a1b2c3d4)`,
 * `ticket a1b2c3d4: ...`, `... — ticket a1b2c3d4`), and falls back to the first
 * 600 chars of the description only when the body uses an explicit wrapping
 * frame (`for ticket <id>`, `fix ticket <id>`, `escalate ticket <id>`, etc.)
 * and names no other distinct ticket anywhere in title + body head.
 */
export function extractReferencedTicketId(title: string, description?: string): string | null {
  const t = String(title || '').trim();
  const dHead = String(description || '').slice(0, 600);
  if (!t && !dHead) return null;

  if (SEPARATE_WORK_CONTEXT_RE.test(t)) return null;

  const titleIds = dedupeHexRefs([
    ...collectMatches(t, TICKET_REF_RE),
    ...collectMatches(t, PAREN_TICKET_REF_RE),
  ]);
  const bodyAllIds = dedupeHexRefs([
    ...collectMatches(dHead, TICKET_REF_RE),
    ...collectMatches(dHead, PAREN_TICKET_REF_RE),
  ]);

  if (titleIds.length > 1) return null;
  if (titleIds.length === 1) {
    const combined = dedupeHexRefs([...titleIds, ...bodyAllIds]);
    if (combined.length > 1) return null;
    if (SEPARATE_WORK_CONTEXT_RE.test(dHead)) return null;
    return combined[0];
  }

  // Title named no ticket ID: accept an explicit wrapper frame in the body head
  // ONLY when it names a single ticket and no separate-work cue is present.
  if (SEPARATE_WORK_CONTEXT_RE.test(dHead)) return null;
  if (bodyAllIds.length !== 1) return null;
  const wrapped = dedupeHexRefs(collectMatches(dHead, BODY_WRAPPER_RE));
  return wrapped.length === 1 && wrapped[0].slice(0, 8) === bodyAllIds[0].slice(0, 8)
    ? bodyAllIds[0]
    : null;
}

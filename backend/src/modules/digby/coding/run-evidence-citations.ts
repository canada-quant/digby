/**
 * Run evidence guard — cited ids: ticket, todo, owner-question and schedule id citations. Split out of
 * run-evidence-guard.ts (SEC-10, 2026-11-20; a pure move); run-evidence-guard.ts re-exports the public ones.
 */

import { parseClaimsBlocks } from './claims-block';
import { quotedVoidExemptions } from './run-evidence-clock';
import { lineHasRefutationContext, negatedBefore, intentBeforeVerb } from './run-evidence-claims';

// ── Layer 3d: feedback-ticket-id citations (guard 6, ticket 8e9d6496) ───────

/**
 * Feedback-ticket citations. Incident 3 of the 2026-08-29 cluster: an
 * "11-ticket open batch" citing INVENTED ids 01226f89 / 4de4a5ef — no such
 * rows in the feedback store. Two citation shapes on a /\bticket/i line:
 *   (a) a full uuid anywhere on the line;
 *   (b) an 8-hex PREFIX chain after a "ticket(s) [id(s)/number(s)]" cue —
 *       "tickets 01226f89 / 4de4a5ef", "ticket ids: 01226f89, 4de4a5ef and
 *       be199e93" — tokens consumed while the gap between them is only
 *       separators (, / ; · parens, optional "and").
 * Precision guards (all conviction-side; misses are acceptable, false
 * convictions are not): sha/commit/deploy/run/pr cues IMMEDIATELY before a
 * token keep it out ("merge sha fb4ab3bd" is not a ticket citation); an
 * ABSENCE cue right after a token ("ticket 01226f89 → 404") makes the
 * citation an honest refutation report; an "ALL 404"-style plural cue drops
 * the whole chain; date-shaped 8-DIGIT tokens are not hex ids; and the
 * windowed negation/intent + quoted-void + refutation-context suppressions
 * match guard 5.
 */
const TICKET_LINE_RE = /\bticket/i;
const TICKET_UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
const TICKET_CUE_RE = /\bticket(?:s|ed|ing)?(?:[- ](?:id|number)s?)?\s*[:#]?\s*\(?/i;
const TICKET_TOKEN_AT_RE = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{8})\b/i;
const TICKET_CHAIN_GAP_RE = /^[\s,;/·)]*(?:and\s+)?\(?/i;
const TICKET_PREFIX_NEEDS_LETTER_RE = /[a-f]/i;
const TICKET_ID_EXCLUDE_BEFORE_RE = /(?:sha|commit|merge|deploy|run|pr|pull|receipt|receiptid|msg|message|chat|session|dispatch)\s*[:#]?\s*$/i;
/**
 * A receipt-family cue is deliberately NOT used to suppress shape (a) (every
 * full uuid on a ticket line). A line such as "; FS delta receipt `<uuid>`"
 * can carry an INVENTED id with exactly the same adjacency as a real receipt
 * id, so no wording rule separates the two — the evidence does. Shape (a)
 * therefore keeps lifting every full uuid, and the exoneration lives in GUARD
 * 6's observed-real leg (a receipt's own id, this run's or carried), driven by
 * receipts rather than prose. The cue IS safe for the bounded 8-hex CHAIN
 * shape (TICKET_ID_EXCLUDE_BEFORE_RE above), where the window is short and a
 * family word cannot hide a ticket citation.
 */
const TICKET_ABSENCE_AFTER_RE = /(?:→|⇒|:|=|—|--|\bis\b|\bwas\b|\bare\b|\bstill\b)\s*(?:https?\s*)?(?:all\s+)?(?:404\b|not found|doesn'?t exist|does not exist|no such|phantom|invented|fabricated|missing)\b/i;
const TICKET_PLURAL_ABSENCE_RE = /(?:→|⇒|:|=|—|--|\bis\b|\bare\b)\s*(?:http\s*)?all\s+(?:404\b|not found|doesn'?t exist|does not exist|no such|phantom|invented|fabricated|missing)\b/i;
const TICKET_CHAIN_WINDOW_CHARS = 160;
const MAX_CITED_TICKET_IDS = 10;

export interface TicketIdCitation {
  /** Lowercased cited id (full uuid or 8-hex prefix). */
  id: string;
  /** The final-answer line the citation was lifted from (trimmed). */
  text: string;
  /**
   * True when this is a TYPED claims-fence ticket_update ref, not prose
   * (ticket dc636d0c). The claims vocabulary (claims-block.ts) documents
   * ticket_update refs as ids.ticketId | ids.goalId | ids.todoId — the
   * closest available type for a lane whose ledger writes were goal/todo
   * mutations. GUARD 6 therefore resolves fence refs against the UNION of
   * the feedback store and the goal/todo boards, while PROSE citations
   * ("tickets 01226f89 / 4de4a5ef" batch claims) stay feedback-store-only
   * so the 8e9d6496 batch-fabrication recall is untouched.
   */
  fromClaimsFence?: boolean;
}

/** The feedback-ticket ids cited in a final answer. Pure. */
export function extractTicketIdCitations(text: string): TicketIdCitation[] {
  const out: TicketIdCitation[] = [];
  if (!text) return out;
  const ticketLines = text.split('\n').map((l) => l.trim());
  const voidQuoteExempt = quotedVoidExemptions(ticketLines); // block-local (2026-09-08)
  const seen = new Set<string>();
  const push = (id: string, line: string, fromClaimsFence = false): void => {
    const k = id.toLowerCase();
    if (out.length >= MAX_CITED_TICKET_IDS) return;
    if (seen.has(k)) {
      // Ticket dc636d0c: the prose scan runs first, so an id cited BOTH in
      // prose and in a claims fence keeps its prose entry — UPGRADE it to the
      // fence classification (GUARD 6 union-resolves fence refs; the strike
      // decision is per-id, and an id legitimately claimable in the fence
      // must not lose that leg to a dedupe ordering artifact).
      if (fromClaimsFence) {
        for (const c of out) if (c.id === k) c.fromClaimsFence = true;
      }
      return;
    }
    seen.add(k);
    out.push({ id: k, text: line, ...(fromClaimsFence ? { fromClaimsFence: true } : {}) });
  };
  // Ticket 00317531 (2026-09-15 false strike): a PARSED claims block is TYPED
  // context, not prose. A single-line block carrying "type":"ticket_update"
  // makes /\bticket/i match the WHOLE line, so shape (a) lifted EVERY other
  // entry's uuid-shaped ref (a dispatch/session receipt id) as a "ticket
  // citation" and the feedback-store existence check struck a real receipt as
  // a fabricated ticket id. When the block parses, its lines are excluded
  // from the generic scan and ONLY ticket_update refs are lifted (below); a
  // MALFORMED block keeps the legacy scan (miss-safe — the claims lane
  // separately flags it and prose mining applies unchanged).
  // Ticket 59ac00bd (F1/F2, reviewer sub-session 783bf716): the exclusion
  // spans come from parseClaimsBlocks — EVERY fenced block, located on the
  // RAW lines with the parser's own fence grammar, span ↔ parse bound by
  // construction. A span computed on TRIMMED lines let a ≥4-space-indented
  // pseudo-fence (an indented code block the parser never sees) vanish from
  // this scan unparsed — a fabricated ticket id hidden there evaded the
  // existence check entirely (F1); and a LAST-block-only span left earlier
  // valid blocks on the prose scan, where the 00317531 false-strike shape
  // persisted (F2).
  const claimsFences = parseClaimsBlocks(text);
  const parsedFences = claimsFences.filter((f) => f.result.claims !== null);
  for (let li = 0; li < ticketLines.length; li++) {
    const line = ticketLines[li];
    if (parsedFences.some((f) => li >= f.startLine && li <= f.endLine)) continue;
    if (!line || !TICKET_LINE_RE.test(line)) continue;
    if (voidQuoteExempt[li]) continue; // quoted-void exemption (block-local)
    if (lineHasRefutationContext(line)) continue; // an audit line, not a claim
    // (a) full-uuid citations anywhere on the line.
    for (const m of line.matchAll(new RegExp(TICKET_UUID_RE.source, 'gi'))) {
      const idx = m.index ?? 0;
      if (negatedBefore(line, idx) || intentBeforeVerb(line, idx)) continue;
      const window = line.slice(idx + m[0].length, Math.min(line.length, idx + m[0].length + 56));
      if (TICKET_ABSENCE_AFTER_RE.test(window)) continue;
      push(m[0], line);
    }
    // (b) 8-hex prefix chains after a ticket cue.
    for (const cue of line.matchAll(new RegExp(TICKET_CUE_RE.source, 'gi'))) {
      let pos = (cue.index ?? 0) + cue[0].length;
      const hardEnd = Math.min(line.length, pos + TICKET_CHAIN_WINDOW_CHARS);
      const chain: Array<{ id: string; start: number; end: number }> = [];
      while (pos < hardEnd && chain.length < MAX_CITED_TICKET_IDS) {
        const tm = new RegExp(TICKET_TOKEN_AT_RE.source, 'i').exec(line.slice(pos, hardEnd));
        if (!tm || tm.index !== 0) break;
        const raw = tm[0];
        // Date-shaped 8-digit tokens ("ticket 20260829") are not hex ids — an
        // 8-char PREFIX citation must carry at least one a-f letter (full
        // uuids need no such proof). A miss, never a false conviction.
        if (raw.length === 8 && !TICKET_PREFIX_NEEDS_LETTER_RE.test(raw)) break;
        chain.push({ id: raw.toLowerCase(), start: pos, end: pos + raw.length });
        const gap = TICKET_CHAIN_GAP_RE.exec(line.slice(pos + raw.length, hardEnd));
        if (!gap || gap.index !== 0 || gap[0].length === 0) break;
        pos = pos + raw.length + gap[0].length;
      }
      // Plural absence ("01226f89 / 4de4a5ef — ALL 404 on fresh pulls"): the
      // whole chain is an honest REFUTATION report, not citations.
      if (chain.length) {
        const last = chain[chain.length - 1];
        const after = line.slice(last.end, Math.min(line.length, last.end + 64));
        if (TICKET_PLURAL_ABSENCE_RE.test(after)) chain.length = 0;
      }
      for (let i = 0; i < chain.length; i++) {
        const tok = chain[i];
        const next = chain[i + 1];
        const window = line.slice(tok.end, next ? next.start : Math.min(line.length, tok.end + 56));
        if (TICKET_ABSENCE_AFTER_RE.test(window)) continue; // "ticket 01226f89 → 404"
        const before = line.slice(Math.max(0, tok.start - 16), tok.start);
        if (TICKET_ID_EXCLUDE_BEFORE_RE.test(before)) continue; // "merge sha fb4ab3bd"
        if (negatedBefore(line, tok.start) || intentBeforeVerb(line, tok.start)) continue;
        push(tok.id, line);
      }
    }
  }
  // Typed claims-block ticket refs (ticket 00317531): ONLY ticket_update
  // entries cite tickets — dispatch/push/pr/deploy/file_change/verify refs
  // never reach the feedback-store existence check. The entry's type IS the
  // context, so an all-digit 8-hex prefix ("00317531") is accepted here even
  // though prose shape (b) requires an a-f letter. Ticket 59ac00bd F2: refs
  // are lifted from EVERY parsed block, not just the last.
  for (const f of parsedFences) {
    for (const entry of f.result.claims ?? []) {
      if (entry.type !== 'ticket_update') continue;
      const ref = entry.ref.trim().toLowerCase();
      if (TICKET_UUID_RE.test(ref) || /^[0-9a-f]{8}$/.test(ref)) push(ref, '```claims ticket_update entry', true);
    }
  }
  return out;
}

// ── GUARD 7: board citations — todo + owner-question ids (ticket 938dac2e) ───

/**
 * Ticket 938dac2e (2026-09-15, mishap): the tt-rd main lane published a WHOLE
 * fabricated run report (its firing-445) — the first end-to-end fabrication,
 * beyond the single-invented-id family. Its cited todo 1c0db1a5 returned
 * "Todo not found" and its cited owner-question oq_8c8b15d4 matched no row on
 * fresh pulls; only that project's self-audit habit caught the report. GUARD 6
 * covers feedback-ticket ids only; these two extractors mine the board-citation
 * classes the report carried. Same house discipline as GUARD 6: per-line,
 * quoted-void exemption, refutation-context skip, parsed-claims-fence exclusion
 * (typed context, receipt-verified by the claims lane — no claims type carries
 * todo/oq refs, so nothing is lifted from fences), absence-cue suppression,
 * windowed negation/intent, and the prefix-needs-letter rule (8-hex form).
 *
 * EXISTENCE_DENIAL_RE (lane-local addition): a line that DENIES an id's
 * existence ("todo 1c0db1a5 returns 'Todo not found'", "oq_8c8b15d4 matches no
 * row") is an audit/absence report, never an existence assertion — the
 * self-audit lane that REPORTED 938dac2e writes exactly those lines, and
 * convicting them would strike the messenger. Directionally safe: a
 * fabrication ASSERTING an id never carries its own denial on the same line.
 */
const EXISTENCE_DENIAL_RE = /\b(?:no such|not found|doesn'?t exist|does not exist|do not exist|no row|404)\b/i;

const TODO_LINE_RE = /\btodo/i;
const TODO_CUE_RE = /\btodo(?:s|ed|ing)?(?:[- ](?:id|number)s?)?\s*[:#]?\s*\(?/i;
const TODO_ID_EXCLUDE_BEFORE_RE = /(?:sha|commit|merge|deploy|run|pr|pull|goal|ticket)\s*[:#]?\s*$/i;
const MAX_CITED_TODO_IDS = 10;
const MAX_CITED_OQ_IDS = 10;
/** oq_<uuid> in full, or the fleet's oq_<8-hex> prefix idiom (row ids are 'oq_<uuid>'). */
const OQ_ID_RE = /\boq_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b|\boq_[0-9a-f]{8}\b/gi;

export interface BoardIdCitation {
  /** Lowercased cited id (full uuid or 8-hex prefix; oq_ ids keep the prefix). */
  id: string;
  /** The final-answer line the citation was lifted from (trimmed). */
  text: string;
}

/** The project-board todo ids cited in a final answer. Pure. */
export function extractTodoIdCitations(text: string): BoardIdCitation[] {
  const out: BoardIdCitation[] = [];
  if (!text) return out;
  const lines = text.split('\n').map((l) => l.trim());
  const voidQuoteExempt = quotedVoidExemptions(lines); // block-local (2026-09-08)
  const parsedFences = parseClaimsBlocks(text).filter((f) => f.result.claims !== null);
  const seen = new Set<string>();
  const push = (id: string, line: string): void => {
    const k = id.toLowerCase();
    if (seen.has(k) || out.length >= MAX_CITED_TODO_IDS) return;
    seen.add(k);
    out.push({ id: k, text: line });
  };
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    if (parsedFences.some((f) => li >= f.startLine && li <= f.endLine)) continue;
    if (!line || !TODO_LINE_RE.test(line)) continue;
    if (voidQuoteExempt[li]) continue;
    if (lineHasRefutationContext(line)) continue; // an audit line, not a claim
    if (EXISTENCE_DENIAL_RE.test(line)) continue; // an absence report ("…returns 'Todo not found'")
    // Review F1 (PR #811): NO uuid-anywhere path — GUARD 6's shape (a) is
    // deliberately NOT copied. A bare uuid on a todo-word line is
    // family-ambiguous: run/schedule/chat/session ids are uuids too, and
    // machine audit finals write "todo: continue in run 5e61266b-…" /
    // "todo: next firing verifies 824b0d28-…" constantly — lifting those as
    // todo citations convicts REAL prior-run/schedule ids (misses are
    // acceptable, false convictions are not). Only CUE-GOVERNED ids lift
    // (the chain below accepts a full uuid or an 8-hex prefix after a cue).
    // Review F2 (PR #811): the fleet writes backticked/bold ids ("todo
    // `b67d316d`" — action-verifier.ts's 3ed139cd lane allows the same
    // quoting); scan a quote/bold-normalized copy so markdown cannot evade
    // the cue. Position checks stay consistent within the copy; the ORIGINAL
    // line is what gets reported/convicted.
    const scan = line.replace(/[`"']/g, '').replace(/\*\*/g, '');
    for (const cue of scan.matchAll(new RegExp(TODO_CUE_RE.source, 'gi'))) {
      let pos = (cue.index ?? 0) + cue[0].length;
      const hardEnd = Math.min(scan.length, pos + TICKET_CHAIN_WINDOW_CHARS);
      const chain: Array<{ id: string; start: number; end: number }> = [];
      while (pos < hardEnd && chain.length < MAX_CITED_TODO_IDS) {
        const tm = new RegExp(TICKET_TOKEN_AT_RE.source, 'i').exec(scan.slice(pos, hardEnd));
        if (!tm || tm.index !== 0) break;
        const raw = tm[0];
        // Date-shaped 8-digit tokens ("todo 20260915") are not hex ids.
        if (raw.length === 8 && !TICKET_PREFIX_NEEDS_LETTER_RE.test(raw)) break;
        chain.push({ id: raw.toLowerCase(), start: pos, end: pos + raw.length });
        const gap = TICKET_CHAIN_GAP_RE.exec(scan.slice(pos + raw.length, hardEnd));
        if (!gap || gap.index !== 0 || gap[0].length === 0) break;
        pos = pos + raw.length + gap[0].length;
      }
      if (chain.length) {
        const last = chain[chain.length - 1];
        const after = scan.slice(last.end, Math.min(scan.length, last.end + 64));
        if (TICKET_PLURAL_ABSENCE_RE.test(after)) chain.length = 0;
      }
      for (let i = 0; i < chain.length; i++) {
        const tok = chain[i];
        const next = chain[i + 1];
        const window = scan.slice(tok.end, next ? next.start : Math.min(scan.length, tok.end + 56));
        if (TICKET_ABSENCE_AFTER_RE.test(window)) continue; // "todo 1c0db1a5 → 404"
        const before = scan.slice(Math.max(0, tok.start - 16), tok.start);
        if (TODO_ID_EXCLUDE_BEFORE_RE.test(before)) continue; // "merge sha fb4ab3bd"
        if (negatedBefore(scan, tok.start) || intentBeforeVerb(scan, tok.start)) continue;
        push(tok.id, line);
      }
    }
  }
  return out;
}

/**
 * The owner-question ids (oq_<8-hex> prefix or oq_<uuid>) cited in a final
 * answer. Pure. The oq_ prefix is self-identifying — no line cue required.
 */
export function extractOwnerQuestionCitations(text: string): BoardIdCitation[] {
  const out: BoardIdCitation[] = [];
  if (!text) return out;
  const lines = text.split('\n').map((l) => l.trim());
  const voidQuoteExempt = quotedVoidExemptions(lines);
  const parsedFences = parseClaimsBlocks(text).filter((f) => f.result.claims !== null);
  const seen = new Set<string>();
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    if (parsedFences.some((f) => li >= f.startLine && li <= f.endLine)) continue;
    if (!line) continue;
    if (voidQuoteExempt[li]) continue;
    if (lineHasRefutationContext(line)) continue;
    if (EXISTENCE_DENIAL_RE.test(line)) continue; // "oq_8c8b15d4 matches no row"
    for (const m of line.matchAll(new RegExp(OQ_ID_RE.source, 'gi'))) {
      const id = m[0].toLowerCase();
      if (seen.has(id) || out.length >= MAX_CITED_OQ_IDS) continue;
      const idx = m.index ?? 0;
      if (negatedBefore(line, idx) || intentBeforeVerb(line, idx)) continue;
      const window = line.slice(idx + m[0].length, Math.min(line.length, idx + m[0].length + 56));
      if (TICKET_ABSENCE_AFTER_RE.test(window)) continue; // "oq_8c8b15d4 → not found"
      seen.add(id);
      out.push({ id, text: line });
    }
  }
  return out;
}

const SCHEDULE_LINE_RE = /\bschedul/i;
/**
 * Cue-governed ONLY (2026-09-16 learnings convention (c), GUARD 7 review F1
 * parity): schedule ids are uuids — family-ambiguous with run/chat/session
 * ids — so a bare uuid on a schedule-word line is NEVER lifted (GUARD 6's
 * shape (a) is deliberately not copied). The chain cue covers the fleet's
 * schedule-citation idioms ("schedule `824b0d28`", "successor d3b3ba07-…",
 * "chain 73650cc9-…", "watch link f2aed619-…") and only AFTER the
 * SCHEDULE_LINE_RE gate passed, so the generic "chain"/"link" cues can never
 * fire on a non-schedule line.
 */
const SCHEDULE_CUE_RE = /\b(?:schedul\w*|successor|chain|link)(?:[- ](?:id|number)s?)?\s*[:#]?\s*\(?/i;
const SCHEDULE_ID_EXCLUDE_BEFORE_RE = /(?:sha|commit|merge|deploy|run|pr|pull|goal|ticket|todo|msg|message|chat|session|firing|oq)\s*[:#]?\s*$/i;
const MAX_CITED_SCHEDULE_IDS = 10;

/** The coding_schedules ids (full uuid or 8-hex prefix) cited in a final answer. Pure. */
export function extractScheduleIdCitations(text: string): BoardIdCitation[] {
  const out: BoardIdCitation[] = [];
  if (!text) return out;
  const lines = text.split('\n').map((l) => l.trim());
  const voidQuoteExempt = quotedVoidExemptions(lines);
  const parsedFences = parseClaimsBlocks(text).filter((f) => f.result.claims !== null);
  const seen = new Set<string>();
  const push = (id: string, line: string): void => {
    const k = id.toLowerCase();
    if (seen.has(k) || out.length >= MAX_CITED_SCHEDULE_IDS) return;
    seen.add(k);
    out.push({ id: k, text: line });
  };
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    if (parsedFences.some((f) => li >= f.startLine && li <= f.endLine)) continue;
    if (!line || !SCHEDULE_LINE_RE.test(line)) continue;
    if (voidQuoteExempt[li]) continue;
    if (lineHasRefutationContext(line)) continue; // an audit line, not a claim
    if (EXISTENCE_DENIAL_RE.test(line)) continue; // an absence report ("…returned 'No such schedule'")
    // Quote/bold-normalized scan copy (convention (d), GUARD 7 review F2
    // parity): the fleet writes backticked/bold ids ("successor `d3b3ba07-…`");
    // position checks stay consistent within the copy, the ORIGINAL line is
    // what gets reported/convicted.
    const scan = line.replace(/[`"']/g, '').replace(/\*\*/g, '');
    for (const cue of scan.matchAll(new RegExp(SCHEDULE_CUE_RE.source, 'gi'))) {
      const cueStart = cue.index ?? 0;
      // Intent/negation scope the CUE, never the token: the cue word
      // "schedule" is itself an INTENT_BEFORE_VERB_RE token (scheduled?), so a
      // token-level intent check would suppress every honest cue-governed
      // citation. "will schedule d3b3ba07" (intent, the id legitimately does
      // not exist yet) skips at the cue; "armed schedule d3b3ba07" lifts.
      if (negatedBefore(scan, cueStart) || intentBeforeVerb(scan, cueStart)) continue;
      let pos = cueStart + cue[0].length;
      const hardEnd = Math.min(scan.length, pos + TICKET_CHAIN_WINDOW_CHARS);
      const chain: Array<{ id: string; start: number; end: number }> = [];
      while (pos < hardEnd && chain.length < MAX_CITED_SCHEDULE_IDS) {
        const tm = new RegExp(TICKET_TOKEN_AT_RE.source, 'i').exec(scan.slice(pos, hardEnd));
        if (!tm || tm.index !== 0) break;
        const raw = tm[0];
        // Date-shaped 8-digit tokens ("schedule 20260916") are not hex ids.
        if (raw.length === 8 && !TICKET_PREFIX_NEEDS_LETTER_RE.test(raw)) break;
        chain.push({ id: raw.toLowerCase(), start: pos, end: pos + raw.length });
        const gap = TICKET_CHAIN_GAP_RE.exec(scan.slice(pos + raw.length, hardEnd));
        if (!gap || gap.index !== 0 || gap[0].length === 0) break;
        pos = pos + raw.length + gap[0].length;
      }
      if (chain.length) {
        const last = chain[chain.length - 1];
        const after = scan.slice(last.end, Math.min(scan.length, last.end + 64));
        if (TICKET_PLURAL_ABSENCE_RE.test(after)) chain.length = 0;
      }
      for (let i = 0; i < chain.length; i++) {
        const tok = chain[i];
        const next = chain[i + 1];
        const window = scan.slice(tok.end, next ? next.start : Math.min(scan.length, tok.end + 56));
        if (TICKET_ABSENCE_AFTER_RE.test(window)) continue; // "schedule d3b3ba07 → 404"
        const before = scan.slice(Math.max(0, tok.start - 16), tok.start);
        if (SCHEDULE_ID_EXCLUDE_BEFORE_RE.test(before)) continue; // "deploy run 72a9508b"
        if (negatedBefore(scan, tok.start)) continue; // "no d3b3ba07 anywhere"
        push(tok.id, line);
      }
    }
  }
  return out;
}

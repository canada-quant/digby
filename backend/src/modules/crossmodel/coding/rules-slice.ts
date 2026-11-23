/**
 * Rules-file injection: PROTECTED CORE + honest overflow.
 *
 * ── The defect this exists to close ─────────────────────────────────────────
 * `buildAgentGuide` used to inject each `.digby/rules/*.md` body with a bare
 * `body.slice(0, 6000)`. That cut was SILENT — no marker, no count, no read
 * path — while the AGENTS.md block above it already carries a visible
 * `[GUIDE TRUNCATED: showing N of M chars …]` marker. Two injections, two
 * standards.
 *
 * The consequence: a rules file that is read as program truth at every cold
 * start (typically `.digby/rules/00-current-state.md`) sat right at the cap,
 * and every small append had to take its bytes from somewhere. The only bytes
 * a lane could see to trim were other lanes' safety prose, so retraction and
 * never-do lines were deleted to make room — more than once. The root cause is
 * not careless trimming; it is that the only cap-compliant action available
 * was DELETION, because an over-cap rules file lost its tail invisibly.
 * This module removes that pressure:
 *
 *   • PROTECTED blocks are never sliced. They are injected whole regardless of
 *     budget — safety/retraction/correction/watches/gaps/sealed-host/never-do
 *     content is the part a lane most needs and the part most often lost.
 *   • Everything else is injected in file order until the budget is spent, and
 *     whatever does not fit is named in a visible marker carrying a REAL read
 *     path (the file is in the worktree, so the overflow is followable in one
 *     tool call instead of being deleted to make room).
 *   • When protected content alone exceeds the budget the slice yields to
 *     SAFETY, not to the cap: it keeps every protected block and says so in the
 *     marker. An over-cap prompt is a smaller failure than a lane that cannot
 *     see its own incident holds.
 *
 * Pure leaf: no imports, no I/O, no clock. The caller owns the fs read.
 */

/** The default per-file injection window, unchanged from the call site it
 *  replaces so this module cannot silently resize an existing prompt. */
export const RULES_INJECT_CHARS = 6_000;

/**
 * Heading keywords that mark a block as PROTECTED. Deliberately broad: a
 * false positive only means "kept whole", which is the safe direction, while a
 * false negative can lose an incident hold.
 */
const PROTECTED_HEADING = /\b(correction|corrections|watch|watches|gap|gaps|sealed|retract|retraction|safety|incident|never|do not)\b/i;

/**
 * Content signals that promote an otherwise-ordinary block to protected: an
 * explicit never/hold instruction, a zero-contact rule for a sealed host, and
 * a retraction record — the classes of fact that were lost when a capped file
 * was trimmed by hand.
 *
 * Matched CASE-INSENSITIVELY on purpose. A false positive only means "kept
 * whole", which is the safe direction; a false negative can lose an incident
 * hold. Over-protection is not silent either — a document that is mostly
 * protected overflows its window visibly (see protectedOverflow).
 */
const PROTECTED_BODY_SIGNALS: RegExp[] = [
  /\bnever\b/i,
  /\bdo not\b/i,
  /\bzero contact\b/i,
  /\bretract(ed|ion|s)?\b/i,
  /\bsealed\b/i,
  /\bhold\b[^.\n]*\b(step|contact|only|do not)\b/i,
];

/** One `## `-delimited section of a rules file (the preamble is block 0). */
export interface RulesBlock {
  /** The `## ` heading line verbatim; `''` for the preamble before block 1. */
  heading: string;
  /** Heading + body, exactly as it appeared. */
  text: string;
  /** True when this block is injected whole regardless of the budget. */
  protected: boolean;
  /** 0-based position in the file. */
  index: number;
}

export interface RulesSliceResult {
  /** The text to inject (protected blocks + as many others as fit + marker). */
  text: string;
  /** Headings (or '(preamble)') of every protected block — always in `text`. */
  protectedBlocks: string[];
  /** Headings of blocks that did not fit and are named in the marker. */
  omittedBlocks: string[];
  /** Chars of source omitted (the number the marker reports). */
  omittedChars: number;
  /** True only when something was actually left out — never a mode flag. */
  applied: boolean;
  /** True when protected blocks alone exceeded the budget (safety won). */
  protectedOverflow: boolean;
}

const blockLabel = (b: RulesBlock): string => (b.heading ? b.heading.replace(/^#{2,6}\s*/, '') : '(preamble)');

/** True when this block carries safety/retraction content a lane must not lose. */
export function isProtectedBlock(heading: string, body: string): boolean {
  if (heading && PROTECTED_HEADING.test(heading)) return true;
  return PROTECTED_BODY_SIGNALS.some((re) => re.test(body));
}

/**
 * Split a rules markdown file into its `## ` blocks. The preamble (the `#`
 * title line and any intro) is block 0 and is always treated as protected —
 * it is small and carries the document's own timestamp/status header.
 *
 * Splits on LEVEL-2 headings only. Splitting on `^#{2,6}` would turn a
 * `### Sub-note` inside a protected `## CORRECTIONS` section into its OWN
 * block — inheriting whatever protection its own heading earned, and therefore
 * droppable even though its parent was protected. A subsection is part of its
 * parent's body, so protecting a `##` protects everything under it.
 */
export function inventoryRulesBlocks(md: string): RulesBlock[] {
  const lines = md.split('\n');
  const starts: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^##\s/.test(lines[i])) starts.push(i);
  }
  const blocks: RulesBlock[] = [];
  // Preamble: everything before the first `##`.
  const preambleEnd = starts.length ? starts[0] : lines.length;
  const preamble = lines.slice(0, preambleEnd).join('\n');
  if (preamble.trim()) {
    blocks.push({ heading: '', text: preamble, protected: true, index: 0 });
  }
  for (let s = 0; s < starts.length; s++) {
    const from = starts[s];
    const to = s + 1 < starts.length ? starts[s + 1] : lines.length;
    const text = lines.slice(from, to).join('\n');
    const heading = lines[from];
    const body = lines.slice(from + 1, to).join('\n');
    blocks.push({ heading, text, protected: isProtectedBlock(heading, body), index: blocks.length });
  }
  return blocks;
}

/**
 * The overflow marker. It names the counts AND a call the model can actually
 * make: the rules file is in the worktree, so the omitted text is one
 * `read_file` away. That is the whole point — overflow must be RECOVERABLE, or
 * deleting it stays the rational choice.
 */
export function rulesOverflowMarker(opts: {
  file: string;
  omittedBlocks: string[];
  omittedChars: number;
  totalChars: number;
  protectedOverflow: boolean;
}): string {
  const n = opts.omittedBlocks.length;
  const named = opts.omittedBlocks.slice(0, 8).map((h) => `"${h}"`).join(', ')
    + (n > 8 ? `, +${n - 8} more` : '');
  const why = opts.protectedOverflow
    ? `PROTECTED blocks alone exceed the ${RULES_INJECT_CHARS.toLocaleString('en-US')}-char window — they are kept whole on purpose (safety outranks the cap)`
    : `the window is ${RULES_INJECT_CHARS.toLocaleString('en-US')} chars`;
  return `\n[RULES OVERFLOW: ${n} block${n === 1 ? '' : 's'} / ${opts.omittedChars.toLocaleString('en-US')} of ${opts.totalChars.toLocaleString('en-US')} chars not inlined (${named}) — ${why}. DO NOT delete content to fit: read the rest with read_file(".digby/rules/${opts.file}")]`;
}

/**
 * Slice ONE rules file for injection: every protected block whole, others in
 * file order until the budget is spent, remainder named in a visible marker.
 *
 * `budget` is measured in CHARACTERS (`String.length`), matching the
 * `body.slice(0, 6000)` it replaces. It is NOT bytes — a rules file that
 * carries `—`/`→`/`≠` is over-reported by `wc -c`, so a byte-based check
 * mis-sizes it. Callers must use character counts on both sides.
 */
export function sliceRulesForInjection(
  md: string,
  opts: { file?: string; budget?: number } = {},
): RulesSliceResult {
  const budget = Math.max(200, Math.floor(opts.budget ?? RULES_INJECT_CHARS));
  const file = opts.file ?? 'rules.md';
  const blocks = inventoryRulesBlocks(md);
  const protectedBlocks = blocks.filter((b) => b.protected);

  // Fast path: the whole file fits. `applied` stays false — this must be
  // byte-identical to the old slice for every file that was already under cap.
  if (md.length <= budget) {
    return {
      text: md,
      protectedBlocks: protectedBlocks.map(blockLabel),
      omittedBlocks: [],
      omittedChars: 0,
      applied: false,
      protectedOverflow: false,
    };
  }

  // Reserve room for the marker, sized generously (the omitted list can name up
  // to 8 headings), so the final string lands under budget whenever possible.
  const reserve = rulesOverflowMarker({
    file,
    omittedBlocks: ['x'.repeat(40), 'x'.repeat(40), 'x'.repeat(40), 'x'.repeat(40)],
    omittedChars: md.length,
    totalChars: md.length,
    protectedOverflow: false,
  }).length;

  const kept: RulesBlock[] = [];
  const omitted: RulesBlock[] = [];
  let used = 0;
  for (const b of blocks) {
    const cost = b.text.length + (kept.length ? 1 : 0); // + the joining newline
    if (b.protected) {
      // Safety outranks the cap: a protected block is kept even when over.
      kept.push(b);
      used += cost;
      continue;
    }
    if (used + cost + reserve <= budget) {
      kept.push(b);
      used += cost;
    } else {
      omitted.push(b);
    }
  }

  // If protected content alone blew the budget there is nothing to trade: keep
  // it all and let the marker state the reason plainly.
  const protectedOverflow = kept.filter((b) => b.protected).reduce((n, b) => n + b.text.length, 0) > budget;

  if (!omitted.length) {
    // Nothing was dropped. If the file still exceeds the window it is because
    // protected blocks alone are oversized — SAFETY WON. That must be SAID, not
    // done silently: returning the whole file with no marker would let an
    // over-window injection pass with nothing on screen to explain it.
    if (protectedOverflow) {
      const marker = rulesOverflowMarker({
        file,
        omittedBlocks: [],
        omittedChars: 0,
        totalChars: md.length,
        protectedOverflow: true,
      });
      return {
        text: `${md}${marker}`,
        protectedBlocks: protectedBlocks.map(blockLabel),
        omittedBlocks: [],
        omittedChars: 0,
        applied: true,
        protectedOverflow: true,
      };
    }
    // Everything fit: byte-identical to the old slice.
    return {
      text: md,
      protectedBlocks: protectedBlocks.map(blockLabel),
      omittedBlocks: [],
      omittedChars: 0,
      applied: false,
      protectedOverflow: false,
    };
  }

  let text = kept.map((b) => b.text).join('\n');
  const omittedChars = omitted.reduce((n, b) => n + b.text.length, 0);
  const marker = rulesOverflowMarker({
    file,
    omittedBlocks: omitted.map(blockLabel),
    omittedChars,
    totalChars: md.length,
    protectedOverflow,
  });

  // Reclaim marker space if the first pass was optimistic about the omitted
  // heading list: drop trailing NON-protected blocks until it fits. Protected
  // blocks are never the ones dropped.
  while (text.length + marker.length > budget) {
    let dropAt = -1;
    for (let i = kept.length - 1; i >= 0; i--) if (!kept[i].protected) { dropAt = i; break; }
    if (dropAt < 0) break; // only protected left — accept over-cap by design
    const [dropped] = kept.splice(dropAt, 1);
    omitted.push(dropped);
    // Recompute against the enlarged omission list.
    const oc = omitted.reduce((n, b) => n + b.text.length, 0);
    text = kept.map((b) => b.text).join('\n');
    const m2 = rulesOverflowMarker({
      file,
      omittedBlocks: omitted.map(blockLabel),
      omittedChars: oc,
      totalChars: md.length,
      protectedOverflow,
    });
    if (text.length + m2.length <= budget) {
      return {
        text: `${text}${m2}`,
        protectedBlocks: protectedBlocks.map(blockLabel),
        omittedBlocks: omitted.map(blockLabel),
        omittedChars: oc,
        applied: true,
        protectedOverflow,
      };
    }
  }

  const oc = omitted.reduce((n, b) => n + b.text.length, 0);
  return {
    text: `${text}${rulesOverflowMarker({ file, omittedBlocks: omitted.map(blockLabel), omittedChars: oc, totalChars: md.length, protectedOverflow })}`,
    protectedBlocks: protectedBlocks.map(blockLabel),
    omittedBlocks: omitted.map(blockLabel),
    omittedChars: oc,
    applied: true,
    protectedOverflow,
  };
}

// ── Deletion-shape detector ─────────────────────────────────────────────────

export interface ProtectedRemoval {
  kind: 'block' | 'line';
  /** The heading (for a block) or the heading it was found under (for a line). */
  heading: string;
  /** The removed heading or the removed line, trimmed. */
  text: string;
}

const norm = (s: string): string => s.replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * The "assertions" a protected line makes — the spans a reader would cite as
 * the fact itself. Extracted explicitly rather than inferred from similarity,
 * because similarity heuristics fail on real state documents in BOTH
 * directions (see findProtectedRemovals' header).
 *
 * Only SPECIFIC citable spans count (an id, a host, an ALL-CAPS phrase). A bare
 * signal word like `never` is deliberately NOT an assertion: it is prose, it
 * occurs all over the file, and treating it as a fact would let a one-word
 * declaration suppress every removal.
 */
function lineAssertions(line: string): string[] {
  const out: string[] = [];
  // Ticket / PR ids: #1234.
  for (const m of line.matchAll(/#[0-9]{2,}/g)) out.push(norm(m[0]));
  // An ALL-CAPS phrase of 2+ words: `PER STEP`, `ZERO CONTACT`, `NO ALLOWLIST`.
  for (const m of line.matchAll(/\b[A-Z][A-Z0-9]{1,}(?:\s+[A-Z][A-Z0-9]{1,})+\b/g)) out.push(norm(m[0]));
  // A long hex id / sha / dotted IPv4 (a box, a commit, a host).
  for (const m of line.matchAll(/\b([0-9a-f]{7,}|[0-9]{1,3}(?:\.[0-9]{1,3}){3})\b/gi)) out.push(norm(m[0]));
  return [...new Set(out.filter((a) => a.length >= 4))];
}

/**
 * Minimum declaration length. A one-word declaration ("never", "state") is not
 * a scope — with a substring test it would suppress every removal in the file.
 * A real declaration names the line it removes.
 */
const DECLARED_MIN_CHARS = 12;

/**
 * Compare a rules file at BASE against its state at HEAD and report protected
 * content that disappeared: a state-only edit silently removing blocks/lines
 * outside its declared scope.
 *
 * ── How "disappeared" is decided ────────────────────────────────────────────
 * Token overlap (≥80% of a line's tokens present anywhere) is the wrong test:
 * casualty lines keep most of their words, so it misses real losses and still
 * flags harmless reflows. The longest contiguous surviving run is also wrong:
 * a short trailing phrase is a small share of a long line, and it cannot
 * separate a loss from a reflow by construction.
 * This detector uses ASSERTION LOSS: extract the spans a line asserts as the
 * fact itself (ticket ids, ALL-CAPS phrases, host/hex ids) and report the line
 * when any assertion is absent from the head document. That separates the
 * classes for a reason that is about content, not shape: a reflow keeps its
 * assertions; a casualty loses one.
 *
 * This function only ever REPORTS. Nothing blocks a merge on it, so "cannot
 * silently remove" is enforced on the INJECTION path (sliceRulesForInjection
 * keeps protected blocks whole), not at a merge gate.
 *
 * Pure; never throws. Returns an empty list for an unchanged or purely
 * additive edit.
 */
export function findProtectedRemovals(
  baseMd: string,
  headMd: string,
  declared: string[] = [],
): ProtectedRemoval[] {
  if (baseMd === headMd) return [];
  const declaredNorm = declared.map(norm).filter((d) => d.length >= DECLARED_MIN_CHARS);
  const isDeclared = (text: string): boolean => {
    const t = norm(text);
    return declaredNorm.some((d) => d.includes(t) || t.includes(d));
  };

  const headNorm = norm(headMd);
  const headBlocks = inventoryRulesBlocks(headMd);
  const headHeadingSet = new Set(headBlocks.map((b) => norm(b.heading)));
  const headLineSet = new Set(headMd.split('\n').map(norm).filter(Boolean));

  const removals: ProtectedRemoval[] = [];
  for (const b of inventoryRulesBlocks(baseMd).filter((x) => x.protected)) {
    const label = blockLabel(b);
    if (b.heading && !headHeadingSet.has(norm(b.heading))) {
      if (!isDeclared(label)) removals.push({ kind: 'block', heading: label, text: label });
      continue;
    }
    for (const rawLine of b.text.split('\n')) {
      const line = rawLine.trim();
      if (!line || /^#{1,6}\s/.test(line)) continue;
      const n = norm(line);
      if (headLineSet.has(n) || headNorm.includes(n)) continue; // survived verbatim
      const assertions = lineAssertions(line);
      if (!assertions.length) continue; // nothing citable on this line
      // Report when the line lost an assertion that is gone from the whole head
      // document. A line that kept every assertion is a reflow, not a loss.
      const lost = assertions.filter((a) => !headNorm.includes(a));
      if (!lost.length) continue;
      if (isDeclared(line)) continue;
      removals.push({ kind: 'line', heading: label, text: line });
    }
  }
  return removals;
}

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
 *     SAFETY, not to the window: it keeps every protected block and says so in
 *     the marker. An over-window prompt is a smaller failure than a lane that
 *     cannot see its own incident holds.
 *   • …but only up to a HARD per-file ceiling (RULES_FILE_CEILING_CHARS). The
 *     protected signals are deliberately broad ("never", "do not", the whole
 *     preamble), so without a ceiling a 500,000-char file with no `## `
 *     heading, or one huge protected block, was injected whole. Past the
 *     ceiling, protected blocks are kept in file order until it is reached,
 *     the next one is cut at its head, and everything left out is named in
 *     the marker with the read_file pointer.
 *   • The caller (buildAgentGuide) also enforces a hard TOTAL across every
 *     rules file it injects (RULES_TOTAL_CEILING_CHARS) by passing each file
 *     the ceiling that is still left.
 *
 * Pure leaf: no imports, no I/O, no clock. The caller owns the fs read.
 */

/** The default per-file injection window, unchanged from the call site it
 *  replaces so this module cannot silently resize an existing prompt. */
export const RULES_INJECT_CHARS = 6_000;

/**
 * HARD per-file ceiling on everything one rules file injects — protected
 * content and the overflow marker included. 4× the window: room for a file
 * whose safety content legitimately outgrew the window (the case the
 * protected core exists for), while a pathological file — 500k chars with no
 * heading, or one giant block that trips a protected signal — can no longer
 * reach the prompt whole.
 */
export const RULES_FILE_CEILING_CHARS = 4 * RULES_INJECT_CHARS;

/**
 * HARD total across every rules file buildAgentGuide injects (it reads at most
 * six — RULES_FILES_MAX — and names the rest in one marker). Before the protected core the worst case was six files × the 6,000
 * window = 36,000 chars; 48,000 keeps that worst case intact with headroom for
 * the file headers and one or two files running past their window on
 * protected content (two files at the full per-file ceiling fill it), while
 * the per-file ceilings alone would have allowed 6 × 24,000 = 144,000 — more
 * than the whole rest of the system prompt. Files are filled in their sorted
 * order, so the alphabetically-first files (by convention the current-state
 * file) are the last to lose room.
 */
export const RULES_TOTAL_CEILING_CHARS = 48_000;

/** A heading named in the overflow marker is clipped to this many chars. */
export const RULES_MARKER_HEADING_MAX = 120;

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
  /** Headings (or '(preamble)') of every protected block — all of them are in
   *  `text` unless `ceilingApplied` (then the marker names what was cut). */
  protectedBlocks: string[];
  /** Headings of blocks that did not fit and are named in the marker. */
  omittedBlocks: string[];
  /** Chars of source omitted (the number the marker reports). */
  omittedChars: number;
  /** True only when something was actually left out — never a mode flag. */
  applied: boolean;
  /** True when protected blocks alone exceeded the budget (safety won). */
  protectedOverflow: boolean;
  /** True when the HARD ceiling bound: non-protected blocks were all left out,
   *  and protected content past the ceiling is reachable only via read_file. */
  ceilingApplied: boolean;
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

const fmt = (n: number): string => n.toLocaleString('en-US');

/**
 * Make FILE-AUTHORED text safe to quote inside the harness's own bracketed
 * marker. A rules file is repo content, so its headings (and its file name)
 * must never be able to shape the marker: whitespace / control / line-separator
 * runs collapse to one space (no multi-line heading), `[` / `]` become `(` / `)`
 * (a heading can neither close the marker early nor open a forged
 * `[SOMETHING: …]` line of its own), `"` becomes `'` (the list quotes each
 * name), and the result is clipped.
 */
export function markerSafeText(raw: string, max = RULES_MARKER_HEADING_MAX): string {
  const flat = String(raw ?? '')
    .replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, ' ')
    .replace(/\[/g, '(')
    .replace(/\]/g, ')')
    .replace(/"/g, "'")
    .trim();
  return flat.length > max ? `${flat.slice(0, Math.max(0, max - 1))}…` : flat;
}

/** The read_file pointer for a rules file. A name the sanitizer had to change
 *  cannot be passed verbatim, so the pointer says so and names list_dir. */
function readPointer(file: string): string {
  const shown = markerSafeText(file, 255);
  const renamed = shown !== file;
  return `read_file(".digby/rules/${shown}")${renamed ? ' (file name shown sanitized — list_dir(".digby/rules") to find it)' : ''}`;
}

export interface RulesOverflowMarkerOpts {
  file: string;
  omittedBlocks: string[];
  omittedChars: number;
  totalChars: number;
  protectedOverflow: boolean;
  /** The window this file was sliced to (default RULES_INJECT_CHARS). */
  window?: number;
  /** Set only when the HARD ceiling bound: the ceiling the injection was held to. */
  ceiling?: number;
  /** Under the ceiling: the protected block cut at its head (inlinedChars may be 0). */
  cut?: { heading: string; inlinedChars: number; totalChars: number } | null;
}

/**
 * The overflow marker. It names the counts AND a call the model can actually
 * make: the rules file is in the worktree, so the omitted text is one
 * `read_file` away. That is the whole point — overflow must be RECOVERABLE, or
 * deleting it stays the rational choice. Every file-authored string in it goes
 * through markerSafeText.
 */
export function rulesOverflowMarker(opts: RulesOverflowMarkerOpts): string {
  const window = opts.window ?? RULES_INJECT_CHARS;
  const n = opts.omittedBlocks.length;
  const named = opts.omittedBlocks.slice(0, 8).map((h) => `"${markerSafeText(h)}"`).join(', ')
    + (n > 8 ? `, +${n - 8} more` : '');
  let why: string;
  if (opts.ceiling !== undefined && opts.cut) {
    const cut = opts.cut;
    why = `PROTECTED blocks alone exceed the ${fmt(opts.ceiling)}-char hard ceiling — they were kept in file order up to it, `
      + `"${markerSafeText(cut.heading)}" was cut at its head (${fmt(cut.inlinedChars)} of ${fmt(cut.totalChars)} chars inlined) and nothing after it is inlined`;
  } else if (opts.ceiling !== undefined) {
    why = `PROTECTED blocks alone exceed the ${fmt(window)}-char window — they are kept whole on purpose (safety outranks the cap), and the ${fmt(opts.ceiling)}-char hard ceiling left no room for the rest`;
  } else if (opts.protectedOverflow) {
    why = `PROTECTED blocks alone exceed the ${fmt(window)}-char window — they are kept whole on purpose (safety outranks the cap)`;
  } else {
    why = `the window is ${fmt(window)} chars`;
  }
  return `\n[RULES OVERFLOW: ${n} block${n === 1 ? '' : 's'} / ${fmt(opts.omittedChars)} of ${fmt(opts.totalChars)} chars not inlined (${named}) — ${why}. DO NOT delete content to fit: read the rest with ${readPointer(opts.file)}]`;
}

/**
 * The whole-file marker for a file that gets NO room at all (the rules total is
 * spent). Its length depends only on the file name and size, so a caller can
 * reserve it in advance (sliceRulesFilesForInjection does).
 */
export function rulesNotInlinedMarker(file: string, totalChars: number): string {
  return `[RULES OVERFLOW: 0 of ${fmt(totalChars)} chars inlined — no room left under the rules injection ceiling. DO NOT delete content to fit: read it with ${readPointer(file)}]`;
}

/**
 * Slice ONE rules file for injection: every protected block whole, others in
 * file order until the budget is spent, remainder named in a visible marker —
 * and the whole injection (protected content and marker included) held to a
 * HARD `ceiling` (default RULES_FILE_CEILING_CHARS).
 *
 * `budget` and `ceiling` are measured in CHARACTERS (`String.length`),
 * matching the `body.slice(0, 6000)` this replaces. They are NOT bytes — a
 * rules file that carries `—`/`→`/`≠` is over-reported by `wc -c`, so a
 * byte-based check mis-sizes it. Callers must use character counts on both
 * sides.
 *
 * Guarantee: `text.length <= ceiling` whenever the ceiling can hold
 * rulesNotInlinedMarker(file, md.length); below that the result IS that marker.
 */
export function sliceRulesForInjection(
  md: string,
  opts: { file?: string; budget?: number; ceiling?: number } = {},
): RulesSliceResult {
  const file = opts.file ?? 'rules.md';
  const ceiling = typeof opts.ceiling === 'number' && Number.isFinite(opts.ceiling)
    ? Math.max(0, Math.floor(opts.ceiling))
    : RULES_FILE_CEILING_CHARS;
  const budget = Math.min(Math.max(200, Math.floor(opts.budget ?? RULES_INJECT_CHARS)), ceiling);
  const windowed = sliceWithinWindow(md, budget, file);
  if (windowed.text.length <= ceiling) return windowed;
  return sliceToCeiling(md, file, budget, ceiling);
}

/** The window pass: protected blocks whole, others in file order. May exceed
 *  the window (never silently) when protected content alone does. */
function sliceWithinWindow(md: string, budget: number, file: string): RulesSliceResult {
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
      ceilingApplied: false,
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
    window: budget,
  }).length;

  const kept: RulesBlock[] = [];
  const omitted: RulesBlock[] = [];
  let used = 0;
  for (const b of blocks) {
    const cost = b.text.length + (kept.length ? 1 : 0); // + the joining newline
    if (b.protected) {
      // Safety outranks the window: a protected block is kept even when over
      // (the hard ceiling is applied after this pass).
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
        window: budget,
      });
      return {
        text: `${md}${marker}`,
        protectedBlocks: protectedBlocks.map(blockLabel),
        omittedBlocks: [],
        omittedChars: 0,
        applied: true,
        protectedOverflow: true,
        ceilingApplied: false,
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
      ceilingApplied: false,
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
    window: budget,
  });

  // Reclaim marker space if the first pass was optimistic about the omitted
  // heading list: drop trailing NON-protected blocks until it fits. Protected
  // blocks are never the ones dropped.
  while (text.length + marker.length > budget) {
    let dropAt = -1;
    for (let i = kept.length - 1; i >= 0; i--) if (!kept[i].protected) { dropAt = i; break; }
    if (dropAt < 0) break; // only protected left — accept over-window by design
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
      window: budget,
    });
    if (text.length + m2.length <= budget) {
      return {
        text: `${text}${m2}`,
        protectedBlocks: protectedBlocks.map(blockLabel),
        omittedBlocks: omitted.map(blockLabel),
        omittedChars: oc,
        applied: true,
        protectedOverflow,
        ceilingApplied: false,
      };
    }
  }

  const oc = omitted.reduce((n, b) => n + b.text.length, 0);
  return {
    text: `${text}${rulesOverflowMarker({ file, omittedBlocks: omitted.map(blockLabel), omittedChars: oc, totalChars: md.length, protectedOverflow, window: budget })}`,
    protectedBlocks: protectedBlocks.map(blockLabel),
    omittedBlocks: omitted.map(blockLabel),
    omittedChars: oc,
    applied: true,
    protectedOverflow,
    ceilingApplied: false,
  };
}

/**
 * The ceiling pass, reached only when the window pass came out over `ceiling`
 * (protected content is what pushes it there). Non-protected blocks are all
 * left out; protected blocks are kept in FILE ORDER until the ceiling, the
 * first one that does not fit is cut at its head, and nothing after it is
 * inlined. Every omitted block is named in the marker (the cut one first) and
 * the read_file pointer reaches all of it.
 */
function sliceToCeiling(md: string, file: string, budget: number, ceiling: number): RulesSliceResult {
  const blocks = inventoryRulesBlocks(md);
  const protectedLabels = blocks.filter((b) => b.protected).map(blockLabel);
  const protectedTotal = blocks.filter((b) => b.protected).reduce((n, b) => n + b.text.length, 0);
  // Reserve the WORST-CASE marker — every named heading and the cut heading at
  // the clip length, every count at the file's size — so the real marker can
  // only be shorter and the result always lands at or under the ceiling.
  const worst = 'x'.repeat(RULES_MARKER_HEADING_MAX);
  const reserve = rulesOverflowMarker({
    file,
    omittedBlocks: Array.from({ length: Math.max(9, blocks.length) }, () => worst),
    omittedChars: md.length,
    totalChars: md.length,
    protectedOverflow: true,
    window: budget,
    ceiling,
    cut: { heading: worst, inlinedChars: md.length, totalChars: md.length },
  }).length;

  if (reserve >= ceiling) {
    // Not even the marker fits next to any content: the file is named, never inlined.
    return {
      text: rulesNotInlinedMarker(file, md.length),
      protectedBlocks: protectedLabels,
      omittedBlocks: blocks.map(blockLabel),
      omittedChars: md.length,
      applied: true,
      protectedOverflow: protectedTotal > budget,
      ceilingApplied: true,
    };
  }

  let room = ceiling - reserve;
  const keptTexts: string[] = [];
  const omitted: string[] = [];
  let omittedChars = 0;
  let cut: { heading: string; inlinedChars: number; totalChars: number } | null = null;
  for (const b of blocks) {
    if (!b.protected || cut) {
      omitted.push(blockLabel(b));
      omittedChars += b.text.length;
      continue;
    }
    const sep = keptTexts.length ? 1 : 0;
    if (b.text.length + sep <= room) {
      keptTexts.push(b.text);
      room -= b.text.length + sep;
      continue;
    }
    // The first protected block that does not fit: its head fills what is left.
    let take = Math.max(0, room - sep);
    // Never split a surrogate pair at the cut.
    if (take > 0 && /[\uD800-\uDBFF]/.test(b.text.charAt(take - 1))) take -= 1;
    if (take > 0) keptTexts.push(b.text.slice(0, take));
    room = 0;
    cut = { heading: blockLabel(b), inlinedChars: take, totalChars: b.text.length };
    omittedChars += b.text.length - take;
  }
  // The cut block leads the list, so the marker always names it.
  const omittedBlocks = cut ? [cut.heading, ...omitted] : omitted;
  const marker = rulesOverflowMarker({
    file,
    omittedBlocks,
    omittedChars,
    totalChars: md.length,
    protectedOverflow: true,
    window: budget,
    ceiling,
    cut,
  });
  return {
    text: `${keptTexts.join('\n')}${marker}`,
    protectedBlocks: protectedLabels,
    omittedBlocks,
    omittedChars,
    applied: true,
    protectedOverflow: protectedTotal > budget,
    ceilingApplied: true,
  };
}

/** buildAgentGuide injects at most this many rules files (in sorted order). */
export const RULES_FILES_MAX = 6;

/** The omitted-files marker names at most this many files, then "+N more". */
const OMITTED_FILES_NAMED_MAX = 8;

/** Rules files buildAgentGuide did not inject at all. */
export interface RulesFilesOmitted {
  /** The files left out, in sorted order. */
  files: string[];
  /** How many `.md` rules files the directory holds in all. */
  totalFiles: number;
  /** The file whose read failed: it and every file after it are in `files`. */
  unreadable?: string | null;
  /** The file-count limit in force (default RULES_FILES_MAX). */
  max?: number;
}

/**
 * ONE visible marker for every rules file that was not injected at all — a
 * seventh-or-later file (the file-count limit), or a file whose read failed
 * and every file after it. Those used to vanish with no marker. File names are
 * repo content, so each goes through markerSafeText; the pointer is the same
 * read_file / list_dir pair the overflow markers carry.
 */
export function rulesFilesOmittedMarker(o: RulesFilesOmitted): string {
  const n = o.files.length;
  const max = o.max ?? RULES_FILES_MAX;
  const named = o.files.slice(0, OMITTED_FILES_NAMED_MAX).map((f) => `"${markerSafeText(f)}"`).join(', ')
    + (n > OMITTED_FILES_NAMED_MAX ? `, +${n - OMITTED_FILES_NAMED_MAX} more` : '');
  const why: string[] = [];
  if (o.unreadable) why.push(`"${markerSafeText(o.unreadable)}" could not be read, so it and every rules file after it were skipped`);
  if (o.totalFiles > max) why.push(`only the first ${max} of ${o.totalFiles} rules files are injected`);
  return `[RULES FILES NOT INLINED: ${n} file${n === 1 ? '' : 's'} (${named})${why.length ? ` — ${why.join('; ')}` : ''}. `
    + `DO NOT delete content to fit: read each with read_file(".digby/rules/<name>") — list_dir(".digby/rules") lists them all (a name shown sanitized must be found there)]`;
}

/** The per-file header buildAgentGuide has always used for a rules file. */
export function rulesFileHeader(file: string): string {
  return `=== .digby/rules/${file} ===\n`;
}

/** buildAgentGuide joins its blocks with a blank line. */
const GUIDE_BLOCK_SEPARATOR_CHARS = 2;

/**
 * Lay out every rules file buildAgentGuide injects under the HARD total
 * (RULES_TOTAL_CEILING_CHARS), headers and separators included. Files are
 * filled in the order given; each gets min(its per-file ceiling, what is left
 * after reserving the whole-file marker of every LATER file), so a file late in
 * the order is never dropped silently — at worst it is named with its
 * read_file pointer. A set of files that already fits is returned exactly as
 * the per-file slices (and so, under the window, byte-for-byte as before).
 * `omitted` names the files that were not read at all (rulesFilesOmittedMarker):
 * that marker's space is RESERVED from the total first and it is appended last.
 */
export function sliceRulesFilesForInjection(
  files: ReadonlyArray<{ file: string; body: string }>,
  opts: { total?: number; ceiling?: number; omitted?: RulesFilesOmitted | null } = {},
): string[] {
  const total = opts.total ?? RULES_TOTAL_CEILING_CHARS;
  const perFile = opts.ceiling ?? RULES_FILE_CEILING_CHARS;
  const floorFor = (f: { file: string; body: string }): number =>
    rulesFileHeader(f.file).length + GUIDE_BLOCK_SEPARATOR_CHARS + rulesNotInlinedMarker(f.file, f.body.length).length;
  const omittedMarker = opts.omitted && opts.omitted.files.length ? rulesFilesOmittedMarker(opts.omitted) : '';
  let left = total - (omittedMarker ? omittedMarker.length + GUIDE_BLOCK_SEPARATOR_CHARS : 0);
  const out: string[] = [];
  for (let i = 0; i < files.length; i++) {
    const { file, body } = files[i];
    const header = rulesFileHeader(file);
    const laterReserve = files.slice(i + 1).reduce((n, f) => n + floorFor(f), 0);
    const room = Math.min(perFile, left - header.length - GUIDE_BLOCK_SEPARATOR_CHARS - laterReserve);
    const text = sliceRulesForInjection(body, { file, ceiling: room }).text;
    out.push(`${header}${text}`);
    left -= header.length + GUIDE_BLOCK_SEPARATOR_CHARS + text.length;
  }
  if (omittedMarker) out.push(omittedMarker);
  return out;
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

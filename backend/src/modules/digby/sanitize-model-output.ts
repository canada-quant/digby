/**
 * Sanitize raw model output — strip leaked tool-call markup.
 *
 * Some open-source reasoning models (DeepSeek V4 Pro, Kimi K3) emit their
 * NATIVE tool-call special tokens as plain text when they decide to "call" a
 * tool on a code path that has no structured tool channel (e.g. the bare
 * streaming thinking endpoint). Those tokens use the fullwidth vertical bar
 * U+FF5C ("｜") as a delimiter and look like:
 *
 *   <<｜｜DSML｜｜tool_calls> <｜｜DSML｜｜invoke name="web_search">
 *     <｜｜DSML｜｜parameter name="query" string="true">...</｜｜DSML｜｜parameter>
 *   </｜｜DSML｜｜invoke> </｜｜DSML｜｜tool_calls>
 *
 * or the DeepSeek native form:
 *
 *   <｜tool▁calls▁begin｜>...<｜tool▁calls▁end｜>
 *
 * The streaming parsers only read delta.content, so this raw markup gets
 * appended to the response and shown to the user as the "answer". This module
 * is the defensive net that strips it. U+FF5C never appears in normal prose,
 * so detection on it is safe.
 */

const BAR = '｜'; // ｜ fullwidth vertical line (special-token delimiter)

// ── the ASCII-XML tool-call form (ticket 7345b333, 2026-11-02) ───────────────
/**
 * MEASURED DEFECT this closes: a model emitted its tool calls as plain-text
 * ASCII XML in the owner's chat transcript —
 *
 *   <tool_call><function=todo_update><parameter=todoId>0946fc49</parameter>
 *   <parameter=progressNote>Calendar-gated, NOT stalled: …</parameter></function></tool_call>
 *
 * — ~50 near-identical copies in one turn. Every detector in this file was
 * blind to it: it carries NO fullwidth bar, NO `invoke name=`, and NO
 * `tool_calls` (PLURAL — the block tag is `tool_call`, SINGULAR), so
 * containsToolCallLeak said false, looksLikeAttemptedToolCall said false (so
 * the coding loop's bounded leak-retry never fired and the run kept spending),
 * and stripToolCallMarkup removed only the TAGS while leaving the ARGUMENT
 * PAYLOAD behind as visible prose:
 *
 *   strip('<tool_call><function=todo_update><parameter=todoId>0946fc49…')
 *     → '0946fc49Calendar-gated, NOT stalled: close bar is …'
 *
 * i.e. the strip made the wall unreadable rather than removing it. The shape is
 * ASCII + structurally unambiguous (a `tool_call` element whose children are
 * `function=` / `parameter=` elements), which no honest prose produces outside
 * a fenced code block — the fenced case is exempted at the RETRY gate below.
 */
const XML_CALL_TAG = '<\\s*tool_call\\s*>';
const XML_CHILD_ATTR = '<\\s*(?:function|parameter)\\s*=';
/** A complete ASCII-XML tool-call element, payload included. */
const XML_CALL_BLOCK_RE = /<\s*tool_call\s*>[\s\S]*?<\s*\/\s*tool_call\s*>/gi;
/**
 * A SEVERED call — an opener carrying a real argument child, never closed.
 * `\s*<\s*(?:function|parameter)\s*=` is REQUIRED: a bare `<tool_call>` mention
 * in prose (`I saw <tool_call> in the log…`) is a mention, not a call, and must
 * never eat the rest of the answer. Applied by index (see cutDanglingCall) so
 * the tail is cut in ONE linear pass, not re-scanned per opener.
 */
const XML_CALL_DANGLING_HEAD_RE = /<\s*tool_call\s*>\s*<\s*(?:function|parameter)\s*=/i;
/** A <function=name>…</function> element, payload included (a block without its tool_call wrapper). */
const XML_FUNCTION_BLOCK_RE = /<\s*function\s*=[^<>]*>[\s\S]*?<\s*\/\s*function\s*>/gi;
/** A <parameter=key>value</parameter> element — the payload carrier. */
const XML_PARAM_BLOCK_RE = /<\s*parameter\s*=[^<>]*>[\s\S]*?<\s*\/\s*parameter\s*>/gi;
/** Leftover / partial ASCII-XML tool-call tags (stray openers, severed streams). */
const XML_CALL_STRAY_TAG_RE = /<\/?\s*(?:tool_call|function|parameter)\b[^<>]*>/gi;

// ── Namespaced / bare XML <function_calls><invoke name="…"> form ─────────────
// Some open-source models (e.g. Muse-Glimmer / Anthropic-dialect XML) emit
// `<atem:function_calls><atem:invoke name="tool"><atem:parameter name="k">v
// </atem:parameter></atem:invoke></atem:function_calls>` as plain text.
// Purely ASCII optional namespace prefix (`[a-z][a-z0-9_-]*:`) so DSML bar
// tokens stay owned by stripDsmlToolCalls.
const XML_NS = '(?:[a-z][a-z0-9_-]*:)?';
const XML_FN_CALLS_BLOCK_RE = new RegExp(`<\\s*${XML_NS}function_calls\\s*>[\\s\\S]*?<\\s*\\/\\s*${XML_NS}function_calls\\s*>`, 'gi');
const XML_INVOKE_BLOCK_RE = new RegExp(`<\\s*${XML_NS}invoke\\b[^<>]*\\bname\\s*=\\s*(?:"[^"<>]+"|'[^'<>]+'|[^\\s<>]+)[^<>]*>[\\s\\S]*?<\\s*\\/\\s*${XML_NS}invoke\\s*>`, 'gi');
const XML_INVOKE_OPEN_RE = new RegExp(`<\\s*${XML_NS}invoke\\b[^<>]*\\bname\\s*=\\s*(?:"([^"<>]+)"|'([^'<>]+)'|([^\\s<>]+))[^<>]*>`, 'i');
const XML_INVOKE_PARAM_BLOCK_RE = new RegExp(`<\\s*${XML_NS}parameter\\b[^<>]*\\bname\\s*=\\s*(?:"([^"<>]+)"|'([^'<>]+)'|([^\\s<>]+))[^<>]*>([\\s\\S]*?)<\\s*\\/\\s*${XML_NS}parameter\\s*>`, 'gi');
const XML_INVOKE_CLOSE_RE = new RegExp(`<\\s*\\/\\s*${XML_NS}invoke\\s*>`, 'i');
const XML_FN_CALLS_CLOSE_RE = new RegExp(`<\\s*\\/\\s*${XML_NS}function_calls\\s*>`, 'i');
/**
 * A SEVERED `<[ns:]function_calls><[ns:]invoke name="…">` or `<[ns:]invoke name="…"><[ns:]parameter …>`
 * opener whose closer never arrived. Requires an explicit `name=` attribute (and for bare invoke,
 * a `<[ns:]parameter` child or wrapping `<[ns:]function_calls>`) so prose merely mentioning `<invoke>`
 * never truncates the rest of the answer.
 */
const XML_INVOKE_DANGLING_HEAD_RE = new RegExp(
  `<\\s*${XML_NS}function_calls\\s*>\\s*<\\s*${XML_NS}invoke\\b[^<>]*\\bname\\s*=|<\\s*${XML_NS}invoke\\b[^<>]*\\bname\\s*=\\s*(?:"[^"<>]+"|'[^'<>]+'|[^\\s<>]+)[^<>]*>\\s*<\\s*${XML_NS}parameter\\b`,
  'i',
);
const XML_FN_CALLS_STRAY_TAG_RE = new RegExp(`<\\/?\\s*${XML_NS}function_calls\\b[^<>]*>`, 'gi');

/**
 * True when the text structurally carries an ASCII-XML tool-call form — either
 * `<tool_call>` with a `<function=`/`<parameter=` child, or a namespaced/bare
 * `<[ns:]invoke name="…">` call element, complete or severed mid-stream.
 * Fenced code blocks are MASKED first so an honest answer that ILLUSTRATES the
 * markup (this repo's own docs do) is never convicted; see
 * looksLikeAttemptedToolCall, which gates the leak retry.
 */
export function hasAsciiXmlToolCall(text: string): boolean {
  if (!text) return false;
  const bare = maskFencedBlocks(text);
  return (
    (new RegExp(XML_CALL_TAG, 'i').test(bare) && new RegExp(XML_CHILD_ATTR, 'i').test(bare)) ||
    XML_INVOKE_OPEN_RE.test(bare)
  );
}

/** Replace fenced code blocks with a placeholder so illustration is never convicted. */
function maskFencedBlocks(text: string): string {
  return text.replace(/```[\s\S]*?(?:```|$)/g, '````');
}

/**
 * Apply `fn` to the text OUTSIDE fenced code blocks only, re-emitting each
 * fence byte-identically. Segment-wise on purpose: a placeholder round-trip can
 * (a) let a block regex span a fence and delete it, and (b) paste fence A where
 * fence B was. Splitting has neither failure mode.
 */
function outsideFences(text: string, fn: (segment: string) => string): string {
  const fence = /```[\s\S]*?(?:```|$)/g;
  let out = '';
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = fence.exec(text))) {
    out += fn(text.slice(last, m.index)) + m[0];
    last = m.index + m[0].length;
    if (!m[0]) break; // defensive: never spin on a zero-width match
  }
  return out + fn(text.slice(last));
}

/**
 * How many ASCII-XML tool CALLS the text carries (ticket 7345b333) — complete
 * blocks plus severed openers that carry a real argument child. A bare
 * `<tool_call>` a prose answer merely MENTIONS is not a call and is not
 * counted: a docs answer discussing the tag must never reach the volume break.
 * Fenced illustrations are masked, so they count 0.
 */
export function countAsciiXmlToolCalls(text: string): number {
  if (!text) return 0;
  const bare = maskFencedBlocks(text);
  const blocks = (bare.match(new RegExp(XML_CALL_BLOCK_RE.source, 'gi')) ?? []).length;
  // Severed openers (child present, never closed) — the remainder after the
  // complete blocks have been lifted out.
  const remainder = bare.replace(XML_CALL_BLOCK_RE, '');
  const dangling = remainingDanglingOpeners(remainder);
  // Also count namespaced/bare <[ns:]invoke name="…"> tool calls (complete + severed).
  const invokeBlocks = (remainder.match(new RegExp(XML_INVOKE_BLOCK_RE.source, 'gi')) ?? []).length;
  const invokeRemainder = remainder.replace(XML_INVOKE_BLOCK_RE, '');
  const invokeDangling = remainingDanglingInvokes(invokeRemainder);
  return blocks + dangling + invokeBlocks + invokeDangling;
}

/** Count severed openers that carry an argument child and have no closer after them. */
function remainingDanglingOpeners(text: string): number {
  let count = 0;
  let from = 0;
  for (;;) {
    const head = XML_CALL_DANGLING_HEAD_RE.exec(text.slice(from));
    if (!head) break;
    const at = from + head.index;
    if (/<\s*\/\s*tool_call\s*>/i.test(text.slice(at))) break; // closed later — already counted as a block
    count += 1;
    from = at + head[0].length;
    if (count > 500) break; // bounded
  }
  return count;
}

/** Count severed `<[ns:]invoke name="…">` openers with no closing `</[ns:]invoke>` after them. */
function remainingDanglingInvokes(text: string): number {
  let count = 0;
  let from = 0;
  for (;;) {
    const head = XML_INVOKE_OPEN_RE.exec(text.slice(from));
    if (!head) break;
    const at = from + head.index;
    if (XML_INVOKE_CLOSE_RE.test(text.slice(at))) break;
    count += 1;
    from = at + head[0].length;
    if (count > 500) break; // bounded
  }
  return count;
}

/**
 * Extract normalised signatures of the ASCII-XML tool calls in `text`
 * (ticket 7345b333): `${tool}:${sorted key=value pairs}`, digits collapsed.
 * A decoder-locked model re-emits the SAME call with slightly reworded prose,
 * so the exact-signature repeat breaker (which counts structured tool calls)
 * never saw the loop. Fenced illustrations are masked, so docs answers yield [].
 */
export function asciiXmlToolCallSignatures(text: string): string[] {
  if (!text) return [];
  const bare = maskFencedBlocks(text);
  const out: string[] = [];
  const block = new RegExp(XML_CALL_BLOCK_RE.source, 'gi');
  let m: RegExpExecArray | null;
  while ((m = block.exec(bare))) {
    const body = m[0];
    const fn = /<\s*function\s*=\s*([^\s<>]+)/i.exec(body)?.[1] ?? 'unknown';
    const params: string[] = [];
    const param = new RegExp(XML_PARAM_BLOCK_RE.source, 'gi');
    let p: RegExpExecArray | null;
    while ((p = param.exec(body))) {
      const key = /<\s*parameter\s*=\s*([^\s<>]+)/i.exec(p[0])?.[1] ?? '';
      const value = p[0].replace(/^<\s*parameter\s*=[^<>]*>/i, '').replace(/<\s*\/\s*parameter\s*>$/i, '');
      params.push(`${key}=${value.replace(/\s+/g, ' ').trim()}`);
    }
    const norm = params.sort().join('|').replace(/\d+/g, '#');
    out.push(`${fn.toLowerCase()}:${norm}`);
    if (out.length > 200) break; // bounded — a pathological turn cannot spin here
  }
  const invokeBlock = new RegExp(XML_INVOKE_BLOCK_RE.source, 'gi');
  while ((m = invokeBlock.exec(bare))) {
    if (out.length > 200) break;
    const body = m[0];
    const open = XML_INVOKE_OPEN_RE.exec(body);
    const fn = (open?.[1] ?? open?.[2] ?? open?.[3] ?? 'unknown').trim();
    const params: string[] = [];
    const param = new RegExp(XML_INVOKE_PARAM_BLOCK_RE.source, 'gi');
    let p: RegExpExecArray | null;
    while ((p = param.exec(body))) {
      const key = (p[1] ?? p[2] ?? p[3] ?? '').trim();
      const value = (p[4] ?? '').replace(/\s+/g, ' ').trim();
      params.push(`${key}=${value}`);
    }
    const norm = params.sort().join('|').replace(/\d+/g, '#');
    out.push(`${fn.toLowerCase()}:${norm}`);
  }
  return out;
}

/**
 * Cut ONE severed call: an opener that carries a real argument child and is
 * never closed. Everything from that opener on is call payload, never prose —
 * measured on the incident: a stream severed mid-`<parameter=progressNote>`
 * stranded the half-written note as the visible answer.
 *
 * Linear on purpose (indexOf, not a per-opener `[\s\S]*$` rescan), and it
 * REQUIRES the `function=`/`parameter=` child, so a bare `<tool_call>` a prose
 * answer merely MENTIONS (`I saw <tool_call> in the log…`) is left alone.
 */
function cutDanglingCall(segment: string): string {
  let out = segment;
  const head = XML_CALL_DANGLING_HEAD_RE.exec(out);
  if (head) {
    // Only a SEVERED call is cut — if a closer exists later in this same
    // (fence-free) segment, XML_CALL_BLOCK_RE has already handled it.
    const rest = out.slice(head.index);
    if (!/<\s*\/\s*tool_call\s*>/i.test(rest)) out = out.slice(0, head.index);
  }
  const invHead = XML_INVOKE_DANGLING_HEAD_RE.exec(out);
  if (invHead) {
    const rest = out.slice(invHead.index);
    if (!XML_INVOKE_CLOSE_RE.test(rest) && !XML_FN_CALLS_CLOSE_RE.test(rest)) {
      out = out.slice(0, invHead.index);
    }
  }
  return out;
}

// ── the DSML tool-call form (ticket 0b69589e, 2026-11-17) ────────────────────
/**
 * MEASURED DEFECT this closes: a coding run emitted the DSML call every turn as
 * plain text, the tag-level pass below removed the TAGS only, and the ARGUMENT
 * PAYLOAD was stranded as bare prose — one file path, repeated verbatim on 6+
 * turns of one run:
 *
 *   <｜DSML｜parameter name="path" string="true">backend/src/…/input-budget.ts<｜DSML｜/parameter>
 *     strip → 'backend/src/modules/digby/coding/input-budget.ts'
 *
 * 68 chars ≥ REPEAT_LINE_MIN_CHARS (40), byte-identical every turn, so the
 * cross-turn repeated-line index (coding/agent.ts, ticket 03587322) keyed it and
 * the 6× break ended the run "on a repeated narration line" that was really a
 * decoded tool call. The same shape also escaped `looksLikeAttemptedToolCall`,
 * whose invoke leg required `invoke name=` with NO bar between `<` and the name,
 * so the coding loop's leak-retry and its leaked-call break never fired either.
 *
 * The tag blocks are DYNAMIC on purpose: a regex literal containing `｜DSML｜`
 * compiles differently under test transforms than it does in production, which
 * is how the earlier single-bar leg came to miss this shape.
 *
 * Cut by SPAN, not by one whole-block regex: a lazy `[\s\S]*?` body spans the
 * BAR-delimited tokens between an opener and its closer but cannot express
 * "the same element's closer", so nested invoke/parameter elements would leave
 * trailing closers behind. Spans pair openers with closers on a stack, an
 * unclosed opener runs to end-of-text (a stream cut mid-arguments is not prose),
 * and the pair that SPANS a region is dropped with it — payload included.
 * Fenced blocks are never touched (outsideFences), so an answer that ILLUSTRATES
 * the markup survives, and a bare token with no argument (`it emitted
 * <｜DSML｜invoke> again`) leaves the sentence intact. Idempotent.
 */
const DSML_CALL_TOKEN_SRC = `<+/??${BAR}DSML${BAR}[^<>]*?>`;

interface DsmlCallToken { i: number; e: number; close: boolean }

function dsmlCallTokens(text: string): DsmlCallToken[] {
  const out: DsmlCallToken[] = [];
  // Rebuilt per call (a shared global regex leaks lastIndex between calls), and
  // the match is read from the RESULT, never a capture group — capture-group
  // numbering shifted under the jest transform on the first attempt.
  const re = new RegExp(DSML_CALL_TOKEN_SRC, 'gi');
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m[0].length === 0) { re.lastIndex += 1; continue; } // never spin
    const body = m[0].replace(/^<+/, '');
    out.push({ i: m.index, e: re.lastIndex, close: body.includes('/') });
  }
  return out;
}

function cutDsmlCalls(segment: string): string {
  const tokens = dsmlCallTokens(segment);
  if (!tokens.length) return segment;
  // WHAT IS CUT — the CALL, not the tag. The measured wall (ticket 0b69589e)
  // was the ARGUMENT PAYLOAD left behind as bare prose once the tags went, so
  // each element's own content is removed with it; the prose BETWEEN elements
  // of one call is inside the call and goes too. Prose BEFORE the first element
  // and AFTER the final closer is not part of the call and always survives
  // (`stripToolCallMarkup › markup embedded in prose leaves the prose`).
  //
  // An element whose opener is never closed means the stream died inside it, so
  // that tail is cut to end-of-text (`cutDanglingCall`'s rule).
  const openers = tokens.filter((t) => !t.close);
  const closers = tokens.filter((t) => t.close);
  if (!openers.length) {
    // Closers with no opener — stray tags; the tag-level rules below clean up.
    return segment;
  }
  const start = tokens[0].i;
  const lastOpener = Math.max(...openers.map((t) => t.i));
  const lastCloser = closers.length ? Math.max(...closers.map((t) => t.e)) : -1;
  // A SEVERED tail is cut only when the unterminated element carries real
  // content: a bare token mention ("The log said <｜DSML｜invoke> twice.") has
  // nothing between its bars, so the sentence after it is prose, not payload.
  if (lastOpener > lastCloser) {
    // SEVERED: the stream died inside the last element. A token that carried
    // real content (an attribute or payload) drops the tail with it; a BARE
    // token mention (`I saw ｜DSML｜invoke in the log.`) has nothing between its
    // bars, so only the token goes and the sentence around it survives.
    const tailTokens = tokens.filter((t) => !t.close && t.i >= lastOpener);
    // CONTENT = what sits between the bars, element name stripped. A bare
    // `｜DSML｜invoke` mention has nothing left, so the sentence survives.
    const bars = new RegExp(BAR, 'g');
    const carriesContent = tailTokens.some((t) =>
      segment.slice(t.i, t.e)
        .replace(/^<+/, '')
        .replace(/>$/, '')
        .split(bars).join('')
        .replace(/^\s*\/?\s*[a-z_]+\s*$/i, '')
        .replace(/^\s*\/?\s*[a-z_]+/i, '')
        .trim() !== '');
    if (!carriesContent) {
      // Mention only: drop the token itself, keep the prose on both sides.
      const tokLen = tailTokens[0] ? tailTokens[0].e - tailTokens[0].i : 0;
      return segment.slice(0, start) + segment.slice(start + tokLen);
    }
    return segment.slice(0, start);
  }
  return segment.slice(0, start) + segment.slice(tokens[tokens.length - 1].e);
}

/** Remove every DSML tool-call span, argument payload included (ticket 0b69589e). */
export function stripDsmlToolCalls(text: string): string {
  if (!text) return text;
  return outsideFences(text, cutDsmlCalls);
}

/**
 * Remove the ASCII-XML tool-call form — the WHOLE element, argument payload
 * included (ticket 7345b333). Removing only the tags leaves the payload behind
 * as visible prose, which is the exact wall the owner reported.
 *
 * FENCE-AWARE BY CONSTRUCTION: the rules run only on text OUTSIDE fenced code
 * blocks, and each fence is re-emitted byte-identically. A placeholder round-
 * trip would not do — a block regex can span a placeholder and delete the fence
 * with it, and a positional restore can paste fence A where fence B was.
 *
 * Order matters: complete blocks first (their payload must not survive as loose
 * text), then a severed opener, then bare function/parameter elements, then
 * stray tags. Idempotent; '' when the output was nothing but calls.
 */
export function stripAsciiXmlToolCalls(text: string): string {
  if (!text) return text;
  return outsideFences(text, (seg) => cutDanglingCall(
    // Complete blocks FIRST, so `cutDanglingCall` only ever sees a genuinely
    // severed opener (and never mistakes a closed block for one)…
    seg
      .replace(XML_CALL_BLOCK_RE, '')
      .replace(XML_FN_CALLS_BLOCK_RE, '')
      .replace(XML_INVOKE_BLOCK_RE, ''),
  )
    // …then the tag-level rules clean up what the block pass left behind.
    .replace(XML_FUNCTION_BLOCK_RE, '')
    .replace(XML_PARAM_BLOCK_RE, '')
    .replace(XML_INVOKE_PARAM_BLOCK_RE, '')
    .replace(XML_CALL_STRAY_TAG_RE, '')
    .replace(XML_FN_CALLS_STRAY_TAG_RE, ''));
}

/**
 * True if the text contains leaked tool-call special-token markup.
 * Used to suppress live streaming deltas the moment a leak starts.
 */
export function containsToolCallLeak(text: string): boolean {
  if (!text) return false;
  return (
    text.indexOf(BAR) !== -1 ||                       // fullwidth bar = special token
    /<\/?[^<>]*(?:tool_calls|function_calls)>/i.test(text) || // <...tool_calls> / <...function_calls> tag
    /▁tool/i.test(text) ||                            // ▁tool (native sep marker)
    hasAsciiXmlToolCall(text)                         // <tool_call><function=…> / <[ns:]invoke name=…>
  );
}

/**
 * STRICTER than containsToolCallLeak: true only when the text structurally looks
 * like an ATTEMPTED tool call emitted as plain text — an `invoke name="…"` element
 * or a native `<｜…begin｜>` token block. containsToolCallLeak also fires on a bare
 * fullwidth bar or the lone word `tool_calls`, which an honest answer that
 * quotes/explains tool-call markup legitimately contains. Use THIS (not
 * containsToolCallLeak) to decide a no-tool-call turn was really a leaked call —
 * so a correct final answer that mentions the markup is never rejected/reworded.
 */
export function looksLikeAttemptedToolCall(text: string): boolean {
  if (!text) return false;
  return (
    /<[^<>]*\binvoke\b[^<>]*\bname\s*=/i.test(text) ||                  // <…invoke name="tool">
    // ticket 0b69589e (2026-11-17): the DSML / native token form carries its
    // element name AFTER a bar (`<｜DSML｜invoke name=…>`), so the leg above —
    // which requires `invoke` with no bar between `<` and the name — misses it
    // and the coding loop's leak-retry + leaked-call break never fire. Matched
    // structurally (an invoke/parameter element that carries an attribute or a
    // closer), so a bare `<｜DSML｜invoke>` mention in prose still passes.
    new RegExp(`<+[|${BAR}]DSML[|${BAR}]\\s*(?:\\/[a-z_]+|(?:invoke|parameter)[^<>]*?(?:=|>\\S))`, 'i').test(text) ||
    new RegExp(`<[|${BAR}][^<>]*\\b(?:tool[_▁]?calls?)\\b[^<>]*begin[|${BAR}]?>`, 'i').test(text) || // native begin-token block
    hasAsciiXmlToolCall(text)                                            // <tool_call><function=…> (ticket 7345b333)
  );
}

/**
 * Remove leaked tool-call markup from model output, returning clean prose.
 * If the entire output was markup, returns '' (callers treat empty content as
 * a graceful no-op so the other models still synthesize a final answer).
 */
export function stripToolCallMarkup(text: string): string {
  if (!text) return text;
  let out = text;
  // 0a) The ASCII-XML form FIRST, whole element (ticket 7345b333): its payload
  //     lives in element TEXT, so a later tag-only pass would strand it as prose.
  out = stripAsciiXmlToolCalls(out);
  // 0a') The DSML form (ticket 0b69589e): a BAR-delimited call element is
  //      removed WHOLE, argument payload included — the tag rules below would
  //      strand `backend/src/…/input-budget.ts` as bare prose, which the
  //      cross-turn repeated-line index then keys and the 6× break ends a run on.
  out = stripDsmlToolCalls(out);
  // 0) Native begin...end token blocks: <｜tool▁calls▁begin｜> ... <｜tool▁calls▁end｜>
  out = out.replace(new RegExp(`<?${BAR}[^<>]*?begin${BAR}>[\\s\\S]*?<?${BAR}[^<>]*?end${BAR}>`, 'gi'), '');
  // 1) Complete tool_calls / function_calls blocks (DSML-wrapped + plain), including a leading "<<"
  out = out.replace(/<+[^<>]*(?:tool_calls|function_calls)>[\s\S]*?<\/[^<>]*(?:tool_calls|function_calls)>/gi, '');
  // 2) Complete invoke blocks
  out = out.replace(/<+[^<>]*\binvoke\b[^<>]*>[\s\S]*?<\/[^<>]*\binvoke\b[^<>]*>/gi, '');
  // 3) Leftover structural tags (unclosed / partial streams)
  out = out.replace(/<+\/?[^<>]*\b(?:tool_calls|tool_call|function_calls|invoke|parameter)\b[^<>]*>/gi, '');
  // 4) Special-token sequences delimited by the fullwidth bar: <｜...｜>
  out = out.replace(new RegExp(`<?${BAR}+[^<>${BAR}]*${BAR}+>?`, 'g'), '');
  // 5) Any remaining isolated fullwidth-bar runs
  out = out.replace(new RegExp(`${BAR}+`, 'g'), '');
  return out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

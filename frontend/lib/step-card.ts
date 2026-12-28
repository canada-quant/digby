/**
 * Step card (ticket 9f94d009) — pure detection.
 *
 * When Digby answers with numbered instructions that send the user OUT of the
 * chat ("Account → Integrations", "open the browser", a link to click), the
 * user leaves, does step 1, comes back and has to find the message again and
 * remember where they were. `detectSteps` recognises that shape so the view can
 * pin a small checklist above the composer.
 *
 * Conservative on purpose: an ordinary numbered explanation ("here are three
 * ways to sauté an onion") must NOT become a card. A list qualifies only with a
 * leave-the-chat cue elsewhere in the text.
 *
 * The list is parsed WHOLE or not at all: a sub-bullet, an indented detail, or
 * a blank line between items never ends the list early (a silently shortened
 * checklist is worse than no card). Code (``` fences and `inline`) is ignored.
 *
 * Dependency-free so it is unit-testable in the node environment.
 */

export interface StepCardStep { text: string; done: boolean }
export interface StepCard { title: string; messageId: string; createdAt: number; steps: StepCardStep[] }

/** A top-level numbered-list item: `1. text` (up to 3 leading spaces, Markdown style). */
const ITEM_RE = /^ {0,3}(\d{1,3})\.\s+(.+?)\s*$/;

/** Leave-the-chat cues (all case-insensitive): an Account-style path (`Account → Integrations`), "open the settings…", or a bare URL. */
const CUE_RE = [
  /\b(account|settings|integrations|admin|preferences)\s*(→|->|>)\s*\S/i,
  /open\s+(the\s+)?[a-z ]*(settings|account|integrations|browser|terminal|app)\b/i,
  /https?:\/\//i,
];

/**
 * Diagnostic framing on the line introducing a list (ticket 9c9de74c): a
 * numbered list of CAUSES ("Most likely causes, in order: 1. the shortcut…
 * 2. the process… 3. a restart") is an explanation, not a checklist the user
 * is meant to tick off — even when an item names a settings path like
 * "System Settings → Keyboard". A list introduced as causes/reasons/
 * possibilities/explanations is vetoed.
 */
const DIAGNOSTIC_INTRO_RE = /\b(causes?|reasons?|possibilit(?:y|ies)|explanations?|suspects?|hypothes[ie]s|candidates?)\b/i;

/** Markdown link → its label; leading heading markers and bold/italic markers dropped; stray brackets trimmed. */
export function stripInlineMarkdown(text: string): string {
  return text
    .replace(/^ {0,3}#{1,6}[ \t]+/gm, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\[[^\]]*\]/g, '$1')
    .replace(/\*\*|__|`/g, '')
    .replace(/(^|\s)[*_]([^*_]+)[*_]/g, '$1$2')
    .trim();
}

/** The text without its code: ``` fences (with their info lines) and `inline code`. */
export function stripCode(markdown: string): string {
  return markdown
    .replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?^ {0,3}\1[^\n]*$|(^ {0,3}(?:`{3,}|~{3,})[^\n]*\n[\s\S]*)$/gm, '')
    .replace(/`[^`\n]*`/g, '');
}

/**
 * The steps of the FIRST qualifying numbered list in `markdown`, or null.
 *
 * Qualifying: the block starts at a top-level `1.`, the top-level numbers run
 * 1…n without a gap and it has ≥2 items. Indented lines under an item (a
 * sub-bullet, a detail, an indented `2.`) belong to that item and are skipped;
 * blank lines between items (a loose list) are allowed; the list ends at the
 * first top-level number out of sequence. Only the item's own line becomes the
 * step text. `1)` syntax is not recognised (returns null). The WHOLE text must
 * carry a leave-the-chat cue, outside code, and the line introducing the list
 * must not frame it as a diagnosis ("Most likely causes, in order:").
 */
export function detectSteps(markdown: string): StepCardStep[] | null {
  if (typeof markdown !== 'string' || !markdown.trim()) return null;
  const prose = stripCode(markdown);
  if (!CUE_RE.some((re) => re.test(prose))) return null;

  const lines = prose.split(/\r?\n/);
  const items: string[] = [];
  let expected = 1;
  let started = false;
  let listStart = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = ITEM_RE.exec(line);
    if (m) {
      const number = Number(m[1]);
      if (!started) {
        if (number !== 1) continue; // not the start of a list
        started = true;
        listStart = i;
      } else if (/^ {2,}/.test(line)) {
        continue; // an indented `2.` is a detail of the item above, not a top-level step
      } else if (number !== expected) {
        break; // a later list out of sequence: the block ended
      }
      items.push(m[2]);
      expected += 1;
      continue;
    }
    if (!started) continue;
    if (!line.trim()) {
      // A blank line inside a loose list: only the next expected item (or an
      // indented detail of the previous one) keeps the block open.
      let j = i + 1;
      while (j < lines.length && !lines[j].trim()) j++;
      if (j >= lines.length) break;
      const next = ITEM_RE.exec(lines[j]);
      if (next && Number(next[1]) === expected) { i = j - 1; continue; }
      if (/^\s{2,}/.test(lines[j]) || /^\t/.test(lines[j])) { i = j - 1; continue; }
      break;
    }
    if (/^(\s{2,}|\t)/.test(line)) continue; // a sub-bullet or detail of the item above
    if (/^\s{0,3}(>|#)/.test(line) || /^\s{0,3}(\d{1,3}\)|[-*+]\s)/.test(line)) break; // a quote, a heading, another list
    continue; // a lazy continuation paragraph of the item above: a detail
  }
  if (items.length < 2) return null;
  if (listStart > 0 && DIAGNOSTIC_INTRO_RE.test(introLine(lines, listStart))) return null;
  const steps = items.map((text) => ({ text: stripInlineMarkdown(text), done: false }));
  if (steps.some((s) => !s.text)) return null;
  return steps;
}

/** The last non-blank line before the list (its introducing sentence). */
function introLine(lines: string[], listStart: number): string {
  for (let i = listStart - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (line) return line;
  }
  return '';
}

/**
 * A short title for the card: the heading (`## X` or `**X**`) on the line
 * directly above the list, else the first sentence before the list; ≤60 chars.
 * 'Steps' when there is nothing to derive it from.
 */
export function stepCardTitle(text: string): string {
  const source = typeof text === 'string' ? text : '';
  const lines = source.split(/\r?\n/);
  const listAt = lines.findIndex((line) => ITEM_RE.test(line) && /^ {0,3}1\./.test(line));
  const before = listAt === -1 ? lines : lines.slice(0, listAt);

  // A heading or a bold-only line immediately above the list (ignoring blank lines).
  for (let i = before.length - 1; i >= 0; i--) {
    const line = before[i].trim();
    if (!line) continue;
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) return clampTitle(stripInlineMarkdown(heading[2]));
    if (/^\*\*[^*]+\*\*$/.test(line) || /^__[^_]+__$/.test(line)) return clampTitle(stripInlineMarkdown(line));
    break;
  }

  // Else the first sentence of the prose before the list. Strip markdown
  // line-by-line before collapsing whitespace so leading `## ` heading markers
  // on any preceding line are removed too.
  const prose = stripInlineMarkdown(before.join('\n')).replace(/\s+/g, ' ').trim();
  if (prose) {
    const sentence = /^[^.!?\n]*[.!?]?/.exec(prose)?.[0]?.trim() ?? '';
    if (sentence) return clampTitle(sentence);
  }
  return 'Steps';
}

/** A stored card title as a one-line label: no heading markers / emphasis / links, capped (ticket c87e9d37). */
export function stepCardDisplayTitle(title: string): string {
  return clampTitle(stripInlineMarkdown(typeof title === 'string' ? title : ''));
}

function clampTitle(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return 'Steps';
  return clean.length <= 60 ? clean : `${clean.slice(0, 59).trimEnd()}…`;
}

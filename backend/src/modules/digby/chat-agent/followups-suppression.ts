/**
 * Follow-up suggestion chips — deterministic suppression.
 *
 * Resolves whether follow-up chips are suppressed for a chat across four inputs
 * in precedence order:
 *   1. `chatEnabled` (per-chat explicit toggle: true wins over everything; false turns off)
 *   2. `inChatDirective` (most recent explicit chip directive in user turns: 'off' | 'on')
 *   3. `instructions` (explicit no-chips directive in the chat's standing instructions)
 *   4. `accountDefaultEnabled` (account preference, default true)
 */

const NEGATOR = String.raw`\b(?:no|never|not|don'?t|dont|do\s+not|stop|avoid|quit|refrain\s+from|disable(?:d)?|turn(?:ed)?\s+off|without|omit|remove|hide|suppress)\b`;

const CHIP_TERM = String.raw`(?:suggestion\s+chips?|follow[-\s]?up\s+(?:suggestions?|chips?|questions?|prompts?|buttons?|pills?)|suggest(?:ed|ing)?\s+(?:any\s+|all\s+|the\s+|those\s+|more\s+)?follow[-\s]?ups?|suggested\s+questions?|you\s+might\s+also\s+ask|follow[-\s]?ups?\s+after\s+(?:each\s+|every\s+|a\s+|the\s+)?repl(?:y|ies))`;

const NEGATED_CHIP_TERM = new RegExp(`(${NEGATOR})[^\\n.]{0,48}?(${CHIP_TERM})`, 'gi');
const CHIP_TERM_NEGATED = new RegExp(`(${CHIP_TERM})[^\\n.]{0,48}?(${NEGATOR})`, 'gi');
const CHIP_TERM_OFF = new RegExp(`${CHIP_TERM}[^\\n.]{0,24}?\\boff\\b\\s*(?:[.!;?]|$)`, 'i');
const BARE_NO_FOLLOWUPS = /(?:^|[.\n;!?])\s*(?:no|never|not|don'?t|dont|stop|avoid|quit)\s+follow[-\s]?ups?\s*(?:[.!;!?]|$)/i;

const EXTERNAL_QUOTE_MARK =
  /(?![\u0027\u2019])\p{Quotation_Mark}|[´′″‴⁗‵‶‷ʼʻʾʿʽ՚׳״ˋ｀～＇﹁﹂﹃﹄]|['’`](?!\w)|(?<!\w)['’`]|~{3,}/u;

const IMPERATIVE_VERB = /^(?:show|include|add|keep|leave|restore|enable|turn|put|switch|flip|bring(?:\s+back)?)\b/i;
const WRAP_VERBS = new Set(['turn', 'put', 'switch', 'flip']);

const POLITE_YOU_FRAME = /^(?:could|can|would|will)\s+you\b\s*/i;
const POLITE_I_FRAME = /^(?:could|can|may)\s+i\s+(?:have|get|see)\b\s*/i;
const DESIRE_FRAME = /^i(?:['’]d\s+(?:like|love)|\s+(?:want|wanted|would\s+like|would\s+love|like|liked|miss(?:ed)?|love[ds]?))\b\s*/i;
const LEAD_IN = /^(?:please|okay|yes|sure|go\s+ahead\s+and|actually|hey|hi)\b[,\s]+/i;

const GAP_ALLOW = new Set(['to', 'the', 'a', 'an', 'my', 'me', 'you', 'those', 'these', 'all', 'any', 'some', 'more', 'back', 'again', 'please', 'now', 'also', 'too', 'and', 'with', 'on', 'after', 'every', 'each', 'reply', 'replies', 'message', 'messages', 'response', 'responses', 'chat', 'showing']);
const GAP_TO_VERB = new Set(['see', 'have', 'get']);
const TAIL_ALLOW = new Set(['on', 'back', 'again', 'enabled', 'coming', 'please', 'now', 'too', 'also', 'thanks', 'after', 'every', 'each', 'reply', 'replies', 'message', 'messages', 'response', 'responses', 'chat', 'bring', 'them']);
const WRAP_TAIL_STATE = new Set(['on', 'back', 'again']);
const ADJACENT_STATE = /^\s*((?:on|back|again)\s+){1,2}/i;
const BARE_YES_FOLLOWUPS = /(?:^|[.\n;!?])\s*(?:yes|yeah|yep|sure|ok(?:ay)?|please)\b[,\s]*follow[-\s]?ups?\s*(?:[.!;!?]|$)/i;

const META_VERB_ONLY = /^(?:stop|quit|avoid|refrain(?:\s+from)?|omit|remove|hide|suppress|disable|disabled|turn(?:ed)?\s+off)$/i;
const INVERTER_BEFORE = /\b(?:don'?t|dont|do\s+not|never|not|no)\b[\s,:;-]*$/i;
const INVERTED_GAP = /^[\s,:;!-]*(?:that|forget|stop|quit|omit|hide|remove|suppress|mind|dislike|hate)\b/i;
const INVERTED_TAIL = /^\s*(?:stop|quit|omit|hide|remove|suppress|disable|turn(?:ing)?\s+off|mine|hers|his|theirs|yours|ours)\b/i;

export function followUpsForbiddenByInstructions(instructions: string | null | undefined): boolean {
  if (!instructions || !instructions.trim()) return false;
  for (const line of instructions.split(/\n+/)) {
    if (offMatchesInLine(line).length > 0) return true;
  }
  return false;
}

function isInverted(line: string, negStart: number, negator: string, tail: string, dir: 'lead' | 'trail'): boolean {
  if (META_VERB_ONLY.test(negator)) {
    const before = line.slice(Math.max(0, negStart - 18), negStart);
    if (INVERTER_BEFORE.test(before)) return true;
  }
  const isInverterWord = /^(?:don'?t|dont|do\s+not|never|not|no)$/i.test(negator);
  if (!isInverterWord) return false;
  if (dir === 'lead') return INVERTED_GAP.test(tail);
  return INVERTED_TAIL.test(tail);
}

interface LineChipMatch { dir: 'off' | 'on'; end: number }

function offMatchesInLine(line: string): LineChipMatch[] {
  const out: LineChipMatch[] = [];
  for (const m of line.matchAll(NEGATED_CHIP_TERM)) {
    const negator = (m[1] || '').trim();
    const rest = m[0].slice((m[1] || '').length);
    if (isInverted(line, m.index ?? 0, negator, rest, 'lead')) continue;
    out.push({ dir: 'off', end: (m.index ?? 0) + m[0].length });
  }
  for (const m of line.matchAll(CHIP_TERM_NEGATED)) {
    const negator = (m[2] || '').trim();
    const negStart = (m.index ?? 0) + m[0].length - (m[2] || '').length;
    const after = line.slice(negStart + (m[2] || '').length);
    if (isInverted(line, negStart, negator, after, 'trail')) continue;
    out.push({ dir: 'off', end: (m.index ?? 0) + m[0].length });
  }
  for (const re of [CHIP_TERM_OFF, BARE_NO_FOLLOWUPS] as const) {
    const m = re.exec(line);
    if (m) out.push({ dir: 'off', end: (m.index ?? 0) + m[0].length });
  }
  return out;
}

function onMatchesInLine(line: string): LineChipMatch[] {
  const out: LineChipMatch[] = [];
  const spans: Array<[number, number]> = [];
  let start = 0;
  for (let i = 0; i < line.length; i++) {
    if ('.!?;'.includes(line[i])) { spans.push([start, i + 1]); start = i + 1; }
  }
  if (start < line.length) spans.push([start, line.length]);
  for (const [s0, s1] of spans) {
    if (onMatchInSentence(line, s0, s1)) out.push({ dir: 'on', end: s1 });
  }
  const bare = BARE_YES_FOLLOWUPS.exec(line);
  if (bare) out.push({ dir: 'on', end: (bare.index ?? 0) + bare[0].length });
  return out;
}

function wordsOf(text: string): string[] {
  return text.split(/\s+/).map(w => w.toLowerCase().replace(/[^a-z']/g, '')).filter(Boolean);
}

function gapWordsAllowed(gap: string): boolean {
  let prevTo = false;
  for (const w of wordsOf(gap)) {
    if (GAP_TO_VERB.has(w)) {
      if (!prevTo) return false;
      prevTo = false;
      continue;
    }
    if (!GAP_ALLOW.has(w)) return false;
    prevTo = w === 'to';
  }
  return true;
}

function tailWordsAllowed(tail: string): { ok: boolean; sawState: boolean } {
  let sawState = false;
  for (const w of wordsOf(tail)) {
    if (WRAP_TAIL_STATE.has(w)) sawState = true;
    if (!TAIL_ALLOW.has(w)) return { ok: false, sawState };
  }
  return { ok: true, sawState };
}

const CHIP_TERM_PLAIN = new RegExp(CHIP_TERM, 'i');
const headOf = (verb: string) => verb.trim().split(/\s+/)[0]?.toLowerCase() ?? '';

function onMatchInSentence(line: string, s0: number, s1: number): boolean {
  const sentence = line.slice(s0, s1);
  const isQuestion = sentence.trim().endsWith('?');
  let rest = sentence.replace(/^\s+/, '');
  for (let k = 0; k < 3; k++) {
    const lead = LEAD_IN.exec(rest);
    if (!lead) break;
    rest = rest.slice(lead[0].length);
  }
  let frame: 'imperative' | 'polite' | 'desire' | 'telegraphic' | null = null;
  let wrapVerb = false;
  let sawState = false;
  const politeYou = POLITE_YOU_FRAME.exec(rest);
  const politeI = politeYou ? null : POLITE_I_FRAME.exec(rest);
  if (politeYou || politeI) {
    frame = 'polite';
    rest = rest.slice((politeYou || politeI)![0].length);
    const imp = IMPERATIVE_VERB.exec(rest);
    if (imp) {
      wrapVerb = WRAP_VERBS.has(headOf(imp[0]));
      rest = rest.slice(imp[0].length);
      const adj = ADJACENT_STATE.exec(rest);
      if (adj) { rest = rest.slice(adj[0].length); sawState = true; }
    } else if (!politeI) {
      return false;
    }
  } else {
    const desire = DESIRE_FRAME.exec(rest);
    if (desire) {
      frame = 'desire';
      rest = rest.slice(desire[0].length);
    } else {
      const imp = IMPERATIVE_VERB.exec(rest);
      if (imp) {
        frame = 'imperative';
        wrapVerb = WRAP_VERBS.has(headOf(imp[0]));
        rest = rest.slice(imp[0].length);
        const adj = ADJACENT_STATE.exec(rest);
        if (adj) { rest = rest.slice(adj[0].length); sawState = true; }
      }
    }
  }
  const term = CHIP_TERM_PLAIN.exec(rest);
  if (!term) return false;
  if (frame === null && term.index !== 0) return false;
  if (!gapWordsAllowed(rest.slice(0, term.index))) return false;
  const tailCheck = tailWordsAllowed(rest.slice(term.index + term[0].length));
  if (!tailCheck.ok) return false;
  if (isQuestion && frame !== 'polite') return false;
  if ((wrapVerb || frame === null) && !sawState && !tailCheck.sawState) return false;
  return true;
}

function chipDirectiveInText(text: string): 'off' | 'on' | null {
  if (!text || !text.trim()) return null;
  const quoted = EXTERNAL_QUOTE_MARK.test(text);
  let dir: 'off' | 'on' | null = null;
  let bestLine = -1;
  let bestEnd = -1;
  let li = 0;
  for (const lm of text.matchAll(/[^\n]+/g)) {
    const line = lm[0];
    const offs = offMatchesInLine(line);
    const candidates = offs.length || quoted ? offs : onMatchesInLine(line);
    for (const m of candidates) {
      const later = li > bestLine
        || (li === bestLine && (m.dir === 'off' ? m.end >= bestEnd : m.end > bestEnd));
      if (later) { dir = m.dir; bestLine = li; bestEnd = m.end; }
    }
    li++;
  }
  return dir;
}

export const FOLLOWUPS_IN_CHAT_SCAN_TURNS = 40;

export function followUpsDirectiveInConversation(
  newestFirstUserTexts: ReadonlyArray<string | null | undefined>,
): 'off' | 'on' | null {
  for (const text of newestFirstUserTexts) {
    const d = chipDirectiveInText(typeof text === 'string' ? text : '');
    if (d) return d;
  }
  return null;
}

const CHIP_SCAN_MACHINE_ORIGINS = new Set(['schedule', 'hook', 'machine', 'agent', 'webhook']);

export function followUpsDirectiveFromTranscript(
  chronologicalTurns: ReadonlyArray<{ role: string; content: string; origin?: unknown }>,
  opts?: { newestUserText?: string | null },
): 'off' | 'on' | null {
  const texts: string[] = [];
  for (let k = chronologicalTurns.length - 1; k >= 0 && texts.length < FOLLOWUPS_IN_CHAT_SCAN_TURNS; k--) {
    const t = chronologicalTurns[k];
    if (t.role !== 'user') continue;
    if (typeof t.origin === 'string' && CHIP_SCAN_MACHINE_ORIGINS.has(t.origin)) continue;
    texts.push(t.content);
  }
  const newest = typeof opts?.newestUserText === 'string' ? opts.newestUserText : null;
  return followUpsDirectiveInConversation(newest ? [newest, ...texts] : texts);
}

export function resolveFollowUpsSuppression(input: {
  instructions?: string | null;
  chatEnabled?: boolean | null;
  accountDefaultEnabled?: boolean | null;
  inChatDirective?: 'off' | 'on' | null;
}): boolean {
  if (input.chatEnabled === true) return false;
  if (input.inChatDirective === 'off') return true;
  if (input.chatEnabled === false) return true;
  if (input.inChatDirective === 'on') return false;
  if (followUpsForbiddenByInstructions(input.instructions)) return true;
  if (input.accountDefaultEnabled === false) return true;
  return false;
}

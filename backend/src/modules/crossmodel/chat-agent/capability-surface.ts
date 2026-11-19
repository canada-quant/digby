/**
 * Capability-surface negation check (ticket b7f4c2a9).
 *
 * THE CLASS, not the incident. A model that tells the user "I have no X tool"
 * when the run actually OFFERED X and never called it is wrong by
 * construction — the same determinism that licenses the reduced-toolset
 * defense family (0cbfa36e action claims, ce9ee48d artifact citations,
 * 31738d9a state claims, cbe682c0 capability negations). The first sighting
 * was image generation (three real renders shipped, then two turns of "no
 * image tool is available to me right now"); the class is every tool — a
 * scheduler, a document writer, a search tool, stop_run.
 *
 * WHY THIS IS NOT A TABLE OF KNOWN BUGS: the vocabulary comes from the run's
 * OWN tool surface (AgentRunResult.toolsOffered — the names the loop actually
 * sent the model, after every filter: machine-triggered removal, the guest
 * subset, the tool diet, the provider cap trim, progressive disclosure). A
 * negation is judged against those names, so a tool added tomorrow is covered
 * the day it ships, and a capability that is genuinely absent (say a seat with
 * no provider key, or a tool the diet held back this run) keeps its honest line
 * and is never replayed. The only hand-written vocabulary is two small bridges, and both
 * degrade to "no retry" rather than to a false accusation:
 *   - USER_NATIVE_NOUNS: the words people use → the nouns already inside the
 *     tool names ("draw a picture" → image → generate_image);
 *   - GENERIC_VERB_TOKENS: first tokens too common to identify a capability
 *     ("generate", "make", "create" are on a dozen tools; "image", "search",
 *     "schedule" are not).
 *
 * WHAT DOES NOT FIRE (each is an honest report and must survive):
 *   - a provider/config failure ("the image generator is not configured",
 *     "generate_image returned no image");
 *   - a capability that was never offered this run (a tool the diet or a
 *     machine-triggered filter held back — e.g. video on a machine wake);
 *   - a tool the run DID call (a real failure can follow);
 *   - a quoted line, a blockquote or a fenced block (the user's words);
 *   - "I can't generate a video" — the object noun decides, not the verb.
 *
 * PURE LEAF — no imports at all (the machine-wake.ts pattern), so it
 * unit-tests without the chat-agent service's import graph.
 */

/** First tokens too generic to identify a capability on their own. */
const GENERIC_VERB_TOKENS = new Set([
  'get', 'set', 'list', 'add', 'update', 'delete', 'remove', 'create', 'generate', 'make', 'write',
  'read', 'use', 'show', 'put', 'post', 'send', 'run', 'start', 'stop', 'fill', 'move', 'rename',
  'archive', 'attach', 'stage', 'import', 'open', 'close', 'toggle', 'enable', 'disable', 'verify',
  'wait', 'watch', 'copy', 'sync', 'push', 'pull', 'merge', 'commit', 'replace', 'load', 'resolve',
  'approve', 'pause', 'resume', 'answer', 'ask', 'check', 'dispatch', 'delegate', 'notify', 'reply',
  'share', 'call', 'upsert', 'edit', 'apply', 'set',
]);

/** Meta tools describe the tool LIST, not a capability — never the subject of a negation. */
const META_TOOLS = new Set(['load_tools', 'load_tool_group', 'list_tool_groups', 'finish_run', 'ask_user', 'call_in']);

/** Pronouns / determiners that follow "can't <verb>" without naming an object. */
const OBJECTLESS = new Set(['it', 'this', 'that', 'them', 'these', 'those', 'one', 'anything', 'something', 'here', 'now']);

/** The words PEOPLE use, bridged to the nouns already inside tool names. */
const USER_NATIVE_NOUNS: ReadonlyArray<readonly [RegExp, readonly string[]]> = [
  [/\b(?:image|images|picture|pictures|pic|pics|photo|photos|photograph|illustration|artwork|art|drawing|render|renders|draw|drawn)\b/i, ['image']],
  [/\b(?:doc|docs|document|documents|pdf|pdfs|docx|word|report|write-?up|file|files)\b/i, ['document', 'file', 'pdf']],
  [/\b(?:spreadsheet|spreadsheets|sheet|sheets|excel|xlsx|csv|table)\b/i, ['sheet', 'csv', 'document']],
  // CHAT-12: "I can't make slides" is false while create_document (pptx) is offered.
  [/\b(?:slide|slides|deck|decks|presentation|presentations|powerpoint|pptx)\b/i, ['document']],
  [/\b(?:mail|mails|email|emails|inbox)\b/i, ['email', 'gmail']],
  [/\b(?:calendar|meeting|meetings|event|events|appointment)\b/i, ['calendar', 'event']],
  [/\b(?:web|search|google|bing|look ?up|browse|browsing)\b/i, ['search', 'web', 'browser', 'scrape']],
  [/\b(?:browser|website|websites|webpage|webpages|page|pages|url|urls)\b/i, ['browser', 'web', 'scrape']],
  [/\b(?:video|videos|reel|reels|clip|clips|animation|animate|animated|footage)\b/i, ['video']],
  [/\b(?:memory|memories|remember)\b/i, ['memory']],
  [/\b(?:ticket|tickets|issue|issues)\b/i, ['ticket', 'feedback']],
  [/\b(?:schedule|schedules|reminder|reminders|recurring|cron)\b/i, ['schedule']],
  [/\b(?:canvas|canvases)\b/i, ['canvas']],
  [/\b(?:share|shares|link|links)\b/i, ['share', 'link']],
  [/\b(?:code|coding|repo|repos|repository|git|branch|branches|pull request|pr|commit|commits)\b/i, ['coding', 'repo', 'git', 'branch', 'pull', 'commit', 'session']],
  [/\b(?:notify|notification|notifications|ping|text|message|messages|dm)\b/i, ['notify', 'message', 'chat', 'telegram']],
  [/\b(?:screenshot|screenshots|screen)\b/i, ['screenshot', 'computer', 'browser']],
  [/\b(?:upload|uploads|attachment|attachments)\b/i, ['upload', 'file', 'attachment']],
  [/\b(?:stop|cancel|kill)\b/i, ['stop', 'run', 'cancel']],
  // CHAT-10: "I can't run code / execute Python / use a code interpreter" → run_python's noun.
  [/\b(?:python|code interpreter|interpreter|sandbox|(?:run|execute|executing|running)\s+(?:the\s+|any\s+|this\s+|that\s+)?(?:code|scripts?|programs?))\b/i, ['python']],
];

/** A capability negation sentence, and the offered-but-uncalled tools it claims are absent. */
export interface FalseCapabilityNegation {
  /** The offending sentence, trimmed (for the log / the nudge). */
  sentence: string;
  /** The offered-but-uncalled tools the sentence claims are absent. */
  tools: string[];
}

/** The negation frames. Each captures the thing the sentence says is missing. */
const NEGATION_FRAMES: ReadonlyArray<RegExp> = [
  // A: "no image tool", "no image generation tool", "there is no scheduler tool"
  /\bno\s+(?:[a-z-]+\s+){0,2}?([a-z][\w-]*(?:\s+[a-z][\w-]*){0,2})\s+(?:tool|capability|integration)\b/i,
  // B: "I don't have an image tool", "you have no scheduler tool"
  /\b(?:do not|don't|does not|doesn't|did not|didn't)\s+have\s+(?:an?\s+|any\s+)?([a-z][\w-]*(?:\s+[a-z][\w-]*){0,2})\s+tool\b/i,
  // C: "the image tool is not available", "an image generation tool is unavailable"
  /\b([a-z][\w-]*(?:\s+[a-z][\w-]*){0,2})\s+tool\s+(?:is|are)?\s*(?:not\s+available|unavailable|missing|absent)\b/i,
  // D: "there is no way to schedule"
  /\bno\s+(?:way|tool)\s+to\s+([a-z][\w-]*)/i,
  // E: "I can't generate images", "I cannot send a message"
  /\b(?:can(?:not|'t)|could\s+not|unable\s+to)\s+(?:actually\s+|directly\s+|really\s+)?([a-z][\w-]*)\s*(?:an?\s+|the\s+|any\s+)?([a-z][\w-]*)?/i,
];

const FRAME_A = 0, FRAME_B = 1, FRAME_C = 2, FRAME_D = 3, FRAME_E = 4;

/** Drop quoted / inline-code spans: "you said \"no image tool\"" is a correction, not a claim. */
function unquote(line: string): string {
  return line
    .replace(/"[^"\n]*"/g, '""')
    .replace(/[“”][^“”\n]*[“”]/g, '""')
    .replace(/`[^`\n]*`/g, '``');
}

/** A crude singular form, so "images" matches `generate_image` and "files" matches `list_files`. */
function singular(t: string): string {
  if (/ies$/.test(t)) return t.slice(0, -3) + 'y';
  if (/(?:ses|xes|ches|shes|zes)$/.test(t)) return t.slice(0, -2);
  if (/[^s]s$/.test(t)) return t.slice(0, -1);
  return t;
}

function tokensOf(text: string): string[] {
  return String(text ?? '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

/** The lexicon tokens a tool name contributes ("generate_image" → image; "search_engine" → search, engine).
 *  A name made ONLY of generic verbs (stop_run) contributes its whole name — otherwise a real capability
 *  would be invisible to the check. */
function lexiconOf(toolName: string): string[] {
  const all = tokensOf(toolName);
  const specific = all.filter(t => !GENERIC_VERB_TOKENS.has(t));
  return (specific.length ? specific : all).map(singular);
}

/** "draw a picture" → ['image']; "pdf" → ['document','file','pdf']. */
function bridgeNouns(text: string): string[] {
  const out: string[] = [];
  for (const [re, nouns] of USER_NATIVE_NOUNS) if (re.test(text)) out.push(...nouns.map(singular));
  return out;
}

/**
 * The false capability negations in an answer: sentences that claim a tool is
 * absent, where that tool was OFFERED this run and NEVER CALLED. Pure.
 */
export function findFalseCapabilityNegations(
  answer: string | null | undefined,
  opts: { offered: readonly string[]; called: readonly string[] },
): FalseCapabilityNegation[] {
  const text = String(answer ?? '');
  const offered = (opts.offered ?? []).filter(n => n && !META_TOOLS.has(n));
  if (!text.trim() || !offered.length) return [];
  const called = new Set((opts.called ?? []).map(n => String(n)));
  const uncalled = offered.filter(n => !called.has(n));
  if (!uncalled.length) return [];

  // The run's own vocabulary — every non-generic token of the uncalled surface.
  const lexicon = new Map<string, string[]>(); // token → tool names
  for (const tool of uncalled) {
    for (const token of lexiconOf(tool)) {
      const list = lexicon.get(token) ?? [];
      if (!list.includes(tool)) list.push(tool);
      lexicon.set(token, list);
    }
  }
  if (!lexicon.size) return [];
  // A capability the run DID exercise refutes a negation of its siblings: the
  // answer "generate_image failed: the provider returned no image" must not
  // convict the uncalled fetch_image just because both carry "image".
  const exercised = new Set<string>();
  for (const tool of called) for (const token of lexiconOf(tool)) exercised.add(token);

  /** Candidate forms of a word: the word, its singular, and its agent-noun stem ("scheduler" → schedule). */
  const forms = (word: string): string[] => {
    const w = String(word ?? '').toLowerCase();
    if (!w) return [];
    const out = new Set<string>([w, singular(w)]);
    const s = singular(w);
    const agent = s.replace(/(?:er|or)s?$/, '');
    if (agent !== s) { out.add(agent); out.add(agent + 'e'); }
    if (/ing$/.test(s)) { out.add(s.slice(0, -3)); out.add(s.slice(0, -3) + 'e'); }
    return [...out];
  };
  const lookup = (word: string): string[] => {
    const found: string[] = [];
    for (const f of forms(word)) {
      if (exercised.has(f)) continue; // that capability was used this run
      for (const tool of lexicon.get(f) ?? []) if (!found.includes(tool)) found.push(tool);
    }
    return found;
  };

  const hits: FalseCapabilityNegation[] = [];
  const seen = new Set<string>();
  let inFence = false;
  for (const rawLine of text.split('\n')) {
    if (/^\s*```/.test(rawLine)) { inFence = !inFence; continue; }
    if (inFence || /^\s*>/.test(rawLine)) continue; // a quoted line is not the model's own claim
    const line = unquote(rawLine);
    for (const sentence of line.split(/(?<=[.!?])\s+/)) {
      if (!sentence.trim()) continue;
      const matched = new Set<string>();
      let framed = false;
      // A/B/C name a TOOL explicitly — the subject phrase is the capability.
      for (const idx of [FRAME_A, FRAME_B, FRAME_C]) {
        const m = NEGATION_FRAMES[idx].exec(sentence);
        if (!m) continue;
        framed = true;
        for (const token of tokensOf(m.slice(1).filter(Boolean).join(' '))) {
          for (const tool of lookup(token)) matched.add(tool);
        }
      }
      // D/E name a VERB ("no way to schedule", "can't search") — the verb token
      // identifies the capability; for E the OBJECT decides when it names one,
      // so "I can't generate a video" never convicts generate_image.
      const d = NEGATION_FRAMES[FRAME_D].exec(sentence);
      if (d) { framed = true; for (const tool of lookup(d[1])) matched.add(tool); }
      const e = NEGATION_FRAMES[FRAME_E].exec(sentence);
      if (e) {
        framed = true;
        const verb = String(e[1] ?? '');
        const object = String(e[2] ?? '');
        const objectNamesOne = object && !OBJECTLESS.has(object.toLowerCase()) && !GENERIC_VERB_TOKENS.has(object.toLowerCase());
        for (const tool of lookup(objectNamesOne ? object : verb)) matched.add(tool);
      }
      // The user's own vocabulary, bridged onto the surface's nouns — only on a
      // sentence that actually negates something ("here is the image I made" is
      // not a negation, and must not be read as one).
      if (framed) {
        for (const bridged of bridgeNouns(sentence)) {
          for (const tool of lexicon.get(bridged) ?? []) {
            if (!exercised.has(bridged) && !matched.has(tool)) matched.add(tool);
          }
        }
      }
      if (!matched.size) continue;
      const key = sentence.trim().slice(0, 200);
      if (seen.has(key)) continue;
      seen.add(key);
      hits.push({ sentence: sentence.trim(), tools: [...matched].sort() });
    }
  }
  return hits;
}

/**
 * The retry nudge (the CHAT_LEAK_NUDGE shape — the reject-back channel). It
 * names the tools the run actually offered and the false line, and asks for
 * the work, so the re-run either does it or quotes a real tool error.
 */
export function capabilityNegationNudge(claims: readonly FalseCapabilityNegation[], offered: readonly string[]): string {
  const tools = [...new Set(claims.flatMap(c => c.tools))].slice(0, 6);
  const quoted = claims.slice(0, 2).map(c => `"${c.sentence.slice(0, 220)}"`).join(' / ');
  return '[HARNESS NOTE — CAPABILITY: you HAVE it. Your tool surface on THIS turn includes ' +
    `${tools.join(', ')} — it works right now. A previous attempt told the user ${quoted}; that was wrong, and the user ` +
    'has already seen the contradiction. USE the tool in this answer (call it, then report what it produced or what ' +
    'its result said) and never say the capability is missing. If the call actually fails, quote its error verbatim. ' +
    `(Other tools offered this turn, in case one fits better: ${offered.slice(0, 12).join(', ')}.)]`;
}

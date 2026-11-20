/**
 * Run evidence guard — quoted outputs: fenced blocks the answer presents as observed output that no tool result
 * contains. Split out of run-evidence-guard.ts (SEC-10, 2026-11-20; a pure move); run-evidence-guard.ts re-exports
 * the public ones.
 */

import type { MessagePart } from './agent';

// ── Layer 2d: quoted-output verification (ticket 7cb26cb0) ──────────────────

/**
 * THE GAP: the guard deterministically verified PUBLISH-CHAIN claims (PRs,
 * shas, evidence tiers, wall-clock stamps) but trusted QUOTED OBSERVATIONS
 * as-written. The 2026-08-26 monitor run (chat a8976e11) passed the guard
 * while quoting on-box log lines that never existed ("[34/55] gpqa-100 r0
 * TRUNC 3719.4s" — gpqa-100 appears nowhere in the real log) plus a
 * fabricated write receipt. A quote presented as verbatim tool/log output is
 * a CLAIM about a tool result — and the run's real tool results are right
 * there in `parts` to check it against.
 *
 * THE CHECK (GUARD 4): every fenced block / blockquote run in the final
 * answer that is INTRODUCED AS OBSERVED OUTPUT (a cue like "output:",
 * "the log shows", "returned", "probe result" in the ~2 lines above it)
 * must line-match some real tool_result of THIS run. The model can only ever
 * quote what a tool actually showed it, so a genuine quote is a 100% line
 * match; a confabulated one matches ~0%. A block whose substantial lines
 * mostly match NOTHING is flagged as fabricated observation.
 *
 * FALSE-POSITIVE DISCIPLINE (same windowed style as layer 1):
 *  - cue-gated: no observation cue before the block → not checked at all
 *    (code the model WROTE, diffs, plans — the vast majority of fences);
 *  - language-tagged code fences (ts/js/py/…) are skipped outright; json
 *    needs a STRONG cue ("returned"/"tool result"/"receipt") — it is how a
 *    write-receipt quote looks, but also how illustrative config looks;
 *  - expectation/intent cues ("expected output", "for example", "would
 *    print") and past-attribution cues ("previous run observed …") suppress;
 *  - trivial lines (short, comments, `$ command` prompts the model retyped)
 *    are not matchable evidence and are excluded from the tally.
 */

/** Max flagged blocks surfaced in the verdict/note (bounded rendering). */
export const MAX_FLAGGED_QUOTES = 5;

/**
 * Observation cue in the lines introducing a block: the block is presented as
 * something a tool/terminal/log PRODUCED. Deliberately excludes people-words
 * (says/wrote/claims) — quoting a PERSON is not an observation claim — and
 * 'observ\w+': "Some prose with no observation words." is not a cue (review
 * round 3 — the bare stem false-fires on prose merely DISCUSSING observation;
 * real observation framings always carry a concrete word from this set).
 * The printed/produced/emitted/yielded/dumped family was ADDED in round 3 and
 * REVERTED in round 4 (review F3): "The migration produced:" + a composed
 * file list, "I dumped the config:" + authored config — honest composed
 * content the model ASSEMBLED, not quoted — convicted at full strength. A
 * miss (fabrication under a cue-less framing) costs less than a false
 * conviction (an honest answer REPLACED + a false integrity ticket).
 */
const QUOTE_OBSERVATION_CUE_RE = /\b(?:output|stdout|stderr|returned?|tool results?|logs?|grep(?:ped)?|probe[sd]?|verbatim|terminal|console|on-?box|receipts?|cat|tail|head|ps aux|df -h|md5(?:sum)?|sha256sum)\b/i;

/** json fences are eligible only on a STRONG receipt-flavoured cue. */
const QUOTE_STRONG_CUE_RE = /\b(?:returned?|tool results?|receipts?|stdout|output)\b/i;

/** Expectation/illustration framing — the block is a sample, not an observation. */
const QUOTE_EXPECTATION_RE = /\b(?:expected?|examples?|samples?|illustrat\w+|would|will|should|hypothetic\w+|fixtures?|e\.g\.|for instance|templates?|placeholders?|like this|something like)\b/i;

/** Past-run attribution — quoting what an EARLIER run observed is honest. */
const QUOTE_PAST_RUN_RE = /\b(?:previous(?:ly)?|earlier|last (?:run|tick|firing|wake)|prior (?:run|tick|wake)|historical|from (?:the|an?) earlier)\b/i;

/**
 * USER-SOURCE windows ("the log you pasted:", "the output you provided"): the
 * block quotes content the USER supplied in the prompt, not a tool
 * observation — a genuine quote of it can never match a tool result (review
 * round-5 F3, a pre-existing FP lane). Residual (accepted): fabricated lines
 * under a user-source framing escape — a fabrication claims the run's OWN
 * observation, so user attribution is an odd vehicle, and a miss costs less
 * than convicting an honest quote of the user's own paste.
 */
const QUOTE_USER_SOURCE_RE = /\byou(?:r)?\s+(?:pasted|provided|gave|sent|shared|attached|uploaded|quoted)\b/i;

/**
 * AUTHORSHIP/instruction framing (adversarial review rounds 1–2): the block
 * is something the model WROTE — "here is the helper script that parses the
 * worker log output:" + ```bash — not something a tool produced. The first
 * cut suppressed on BARE artifact tokens ("the script", "i added", "run
 * this") and re-opened the fabrication lane it meant to protect: "the script
 * returned:", "the function output was:", "here is a snippet of the worker
 * log output:" are canonical OBSERVATION framings (the incident's own
 * phrasing family) and must CHECK. So every alternative here is ANCHORED:
 *  - the artifact noun must be followed by a PRESENTATION continuation —
 *    purpose/relative connector (that, which, to, for, below, as follows) or
 *    end-of-line colon — never by an OBSERVATION verb (returned, output,
 *    printed, …): "the script that returned:" checks, "the script that
 *    parses:" suppresses;
 *  - the i-verb lane requires the artifact noun ("i wrote this helper"
 *    suppresses; "i added this log excerpt" — a quote, not an artifact —
 *    checks);
 *  - "save this" requires "as" (a filename — "save this output for later"
 *    checks); bare "run this"/"usage:" were dropped: command blocks skip
 *    naturally (no matchable lines), and the tokens suppressed anything.
 */
const QUOTE_ARTIFACT_NOUN = String.raw`(?:scripts?|snippets?|functions?|helpers?|aliases?|one-liners?|parsers?)`;
const QUOTE_AUTHORSHIP_RE = new RegExp(
  String.raw`\b(?:here(?:'s| is)\s+(?:a|an|the|this|that|my)\s+(?:[\w-]+\s+)?${QUOTE_ARTIFACT_NOUN}(?=\s*[:.!,]|\s+(?:that|which|to|for|below|as\s+follows)\b|\s*$)`
  + String.raw`|i (?:wrote|created|added|made|put|authored)\s+(?:(?:a|an|the|this|that|my)\s+)?(?:[\w-]+\s+)?${QUOTE_ARTIFACT_NOUN}\b`
  + String.raw`|the following ${QUOTE_ARTIFACT_NOUN}\b`
  + String.raw`|save (?:this|it) as\b`
  + String.raw`|\b${QUOTE_ARTIFACT_NOUN}\s+(?:to|for)\b`
  + String.raw`|(?:this|the|a|an|that|my)\s+(?:[\w-]+\s+)?${QUOTE_ARTIFACT_NOUN}(?=\s*[:.!,]?\s*$|\s+(?:to|for|below|as\s+follows)\b|\s+that\b(?!\s+(?:i\s+)?(?:ran|returned?|output(?:ted)?|printed?|show(?:s|ed|n)?|produced|yielded|gave|emitted|logged|displayed))))`,
  'i',
);

/** Fenced-block info strings that mean "code I wrote", never observed output. */
const QUOTE_CODE_LANGS = new Set([
  'ts', 'typescript', 'tsx', 'js', 'javascript', 'jsx', 'py', 'python', 'java',
  'go', 'rs', 'rust', 'c', 'cpp', 'c++', 'cs', 'csharp', 'rb', 'ruby', 'php',
  'swift', 'kt', 'kotlin', 'scala', 'sql', 'prisma', 'graphql', 'yaml', 'yml',
  'toml', 'xml', 'html', 'css', 'scss', 'dockerfile', 'makefile', 'diff',
]);

/** A quoted block eligible for checking, with its introduction window. */
interface QuotedBlock {
  /** The block's content lines (fence interior / de-prefixed blockquote). */
  content: string;
  /** Up to two non-empty lines immediately above the block (the cue window). */
  window: string;
  /** Fenced info string's FIRST token, lowercased ('' for bare fences, null for blockquotes). */
  info: string | null;
  /** The raw fence-opener line for fenced blocks (null for blockquotes) — needed where the EXACT opener shape matters (claims lane mirror), since `info` is lossy. */
  opener: string | null;
}

/**
 * Fence opener: 3+ backticks or tildes, then an optional info string —
 * CommonMark allows a MULTI-WORD one for ```-fences ("```bash linenos"), and
 * rejecting it (review round 2) left the fence body unchecked prose: a
 * fabricated block hid behind "```log output".
 */
const FENCE_OPEN_RE = /^\s*(```+|~~~+)([^`]*)$/;

/**
 * The EXACT opener shape the claims lane recognizes (claims-block.ts
 * findClaimsFences' opener grammar): up to 3 leading spaces, exactly
 * ```claims, trailing whitespace only. The quote lane skips ONLY this shape
 * — off-shape variants (```CLAIMS, ```claims extra, ~~~claims) are
 * unrecognized by the claims lane, so exempting them here too would open a
 * two-lane hole where fabricated "quoted output" escapes both scanners
 * (independent-review finding, ticket d0597e02 PR).
 */
const CLAIMS_FENCE_OPEN_EXACT_RE = /^[ \t]{0,3}```claims[ \t]*$/;

/**
 * The matching CLOSER: at least the opener's length of the SAME marker char
 * and nothing else on the line (a closing fence cannot carry an info string).
 * The old fixed 3-char close let a ````-fence "close" at any ```/```python
 * line, hiding a fabricated tail behind a code-looking decoy (review round 2).
 */
function fenceCloseRe(marker: string): RegExp {
  return new RegExp('^\\s*' + marker[0] + '{' + marker.length + ',}\\s*$');
}

/**
 * Extract fenced blocks and blockquote runs from a final answer. Fences:
 * standard ``` (and ~~~) with an optional info string; blockquotes: maximal
 * runs of consecutive `> ` lines (de-prefixed). The WINDOW for each block is
 * the up-to-two non-empty PROSE lines above it — pass 1 marks every quoted
 * line (fence markers, fence interiors, blockquote lines) so the window steps
 * OVER an adjacent preceding block instead of collecting its closing fence +
 * last content line (adversarial review finding 2: a real cue line between
 * two blocks — "todo_update returned:" — was crowded out by the first block's
 * closing fence, silently skipping the second block's check). Both passes
 * share scanFence so marking and extraction can never diverge. The guard's
 * OWN chrome is never in the input (the lane runs on originalText) — and a
 * model quoting it is GUARD 0's forgery lane, not this one.
 */
function extractQuotedBlocks(text: string): QuotedBlock[] {
  const lines = text.split('\n');
  const QUOTE_LINE_RE = /^\s*>\s?/;
  /** Fence block at line i (KNOWN opener) → its body lines + the index AFTER the closing fence (lines.length when unterminated). */
  const scanFence = (i: number): { body: string[]; end: number } => {
    const closeRe = fenceCloseRe(lines[i].match(FENCE_OPEN_RE)![1]);
    const body: string[] = [];
    let j = i + 1;
    while (j < lines.length && !closeRe.test(lines[j])) { body.push(lines[j]); j++; }
    return { body, end: Math.min(j + 1, lines.length) };
  };
  // PASS 1: mark lines that ARE quoted material.
  const quotedLine = new Array<boolean>(lines.length).fill(false);
  for (let i = 0; i < lines.length; i++) {
    if (FENCE_OPEN_RE.test(lines[i])) {
      const { end } = scanFence(i);
      for (let k = i; k < end; k++) quotedLine[k] = true;
      i = end - 1;
      continue;
    }
    if (QUOTE_LINE_RE.test(lines[i])) quotedLine[i] = true;
  }
  // PASS 2: extract blocks; window = nearest non-quoted non-empty lines above.
  const blocks: QuotedBlock[] = [];
  const windowAbove = (startIdx: number): string => {
    const collected: string[] = [];
    for (let k = startIdx - 1; k >= 0 && collected.length < 2; k--) {
      if (quotedLine[k]) continue;
      const t = lines[k].trim();
      if (t) collected.unshift(t);
    }
    return collected.join('\n');
  };
  let i = 0;
  while (i < lines.length) {
    const fenceOpen = lines[i].match(FENCE_OPEN_RE);
    if (fenceOpen) {
      const info = (fenceOpen[2].trim().split(/\s+/)[0] || '').toLowerCase();
      const { body, end } = scanFence(i);
      blocks.push({ content: body.join('\n'), window: windowAbove(i), info, opener: lines[i] });
      i = end;
      continue;
    }
    if (QUOTE_LINE_RE.test(lines[i])) {
      const body: string[] = [];
      let j = i;
      while (j < lines.length && QUOTE_LINE_RE.test(lines[j])) {
        body.push(lines[j].replace(QUOTE_LINE_RE, ''));
        j++;
      }
      blocks.push({ content: body.join('\n'), window: windowAbove(i), info: null, opener: null });
      i = j;
      continue;
    }
    i++;
  }
  return blocks;
}

/** Collapse whitespace for alignment-tolerant line comparison. */
function normalizeQuoteLine(line: string): string {
  return line.replace(/\s+/g, ' ').trim();
}

/**
 * Shell-command-shaped lines are AUTHORED content, not observable output: a
 * transcript's evidence is its OUTPUT lines, and a command's presence in a
 * fence proves nothing (the command lives in tool_call args, not results).
 * A line is command-shaped when it STARTS with a common command word AND
 * carries a shell hint (pipe/redirect/flag/path/assignment) — the hint keeps
 * plain-English lines starting with these words ("watch out for …", npm ERR!
 * output) matchable. This is the discriminator intro-regex cannot provide
 * (review round 3): "Run this to reproduce:" + a fabricated LOG line flags,
 * while "Run this to see the error output:" + an authored bash script skips.
 */
const SHELL_CMD_START_RE = /^(?:sudo\s+)?(?:ba?sh|zsh|cd|ls|cat|tac|tail|head|grep|egrep|fgrep|awk|sed|find|xargs|docker(?:-compose)?|git|npm|npx|yarn|pnpm|curl|wget|ssh|scp|rsync|systemctl|journalctl|service|ps|kill(?:all)?|pkill|rm|cp|mv|mkdir|rmdir|chmod|chown|echo|printf|export|env|set|unset|jq|yq|base64|md5sum|sha\d+sum|tar|gzip|gunzip|zip|unzip|python[0-9.]*|pip[0-9.]*|node|deno|bun|source|make|cmake|go|cargo|rustc|apt(?:-get)?|apk|yum|dnf|brew|df|du|free|top|htop|netstat|ss|ping|traceroute|nslookup|dig|hostname|uname|date|uptime|whoami|which|whereis|touch|ln|tee|sort|uniq|wc|diff|patch|crontab|nohup|tmux|screen|watch|kubectl|helm|aws|gcloud|az|wrangler|flyctl|supabase|prisma|tsc|tsx|jest|vitest|mocha|eslint|prettier|nodemon|pm2|nginx|caddy|certbot|openssl|gpg)\s/;
const SHELL_CMD_HINT_RE = /[|>&;`$]|\s--?[\w][\w-]*|\s\/[\w./~-]+|\s~\/|\w+=\S/;

/**
 * INSTRUCTION-flavoured windows ("Run this …", "Save this as …", "the
 * following script …"): the block is being PRESENTED as something to run or
 * keep. The command-line exclusion below applies ONLY here (review round-4
 * evasion close): in a pure OBSERVATION window ("log tail:", "grep
 * returned:") command-shaped lines stay matchable — a fabricated "log" whose
 * lines all happen to start with command words still convicts. Residual
 * (documented): under an instruction framing with every line command-shaped,
 * a fabricated block skips — far from the incident signature (log-shaped
 * lines under observation framings), accepted.
 *
 * Round-5 narrowing (review round-4 F-1): bare `run` and `here(?:'s| is)`
 * classified canonical OBSERVATION framings ("Here is the on-box log tail:",
 * "The monitor run returned:") as instruction windows, letting command-shaped
 * fabrications skip. `here is` is dropped (authorship stays covered by
 * QUOTE_AUTHORSHIP_RE + the artifact nouns below).
 *
 * Round-6 rework (review round-5 F1/F2): `run` matches only IMPERATIVE forms,
 * guarded against past-tense/observation verbs so noun usages ("the monitor
 * run returned:", "run completed successfully") stay observation.
 *
 * Round-7 class-fix (review round-6 B1): the round-6 lanes were example-
 * scoped — connector-less mid-line imperatives ("Simply run npm test:",
 * "Now run curl …:") and bare "Execute:" still convicted honest authored
 * commands. `run` now matches ANY following word as imperative UNLESS the
 * word is an observation/past-tense verb used as a noun ("the run returned",
 * "run completed successfully") — see the tail rule below.
 *
 * Round-8 refinement (review round-7 B1′/M1): a guard word blocks the
 * imperative reading ONLY at phrase end ("the monitor run returned:", "the
 * run failed:") or before an observation particle ("run came back …", "run
 * completed successfully", "the run was clean") — NOT before arbitrary
 * content, so imperative uses of the same words shield honest commands
 * ("run failed tests again:", and round-7's self-inflicted "Run below
 * commands:" — the time/place words below|above|earlier|today|yesterday|
 * tonight were reverted out of the guard for exactly that collision). The
 * `execute` lane is position-independent (there is no noun-"execute" — past
 * tense is "executed", which `execute\s` never matches). Documented
 * miss-direction residuals (the pinned test examples are REPRESENTATIVE, not
 * exhaustive — review round-8 F1: EVERY "run/execute + guard-verb +
 * non-particle continuation" framing classifies instruction, e.g. "the run
 * produced this output:", "the run took 3h.", "the run below:", "the run it
 * produced:", trailing "run:") — command-shaped fabrications skip there,
 * log-shaped still convict.
 */
const QUOTE_RUN_OBSERVED_VERB = String.raw`(?:completed?|failed|finished|returned?|came|ended|succeeded|passed|took|produced|outputs?(?:ted)?|printed?|show(?:s|ed|n)?|yielded|gave|emitted|logged|displayed|was|is|has|had|did|will|would|ran|went|got|itself|logs?)`;
const QUOTE_RUN_OBSERVED_TAIL = String.raw`(?:\s*[,:.]?\s*(?:$|\n)|\s*[.,]\s|\s+(?:back|clean|fine|successfully|miserably|late|early|badly|smoothly|out|off)\b)`;
const QUOTE_INSTRUCTION_RE = new RegExp(
  String.raw`\brun\s+(?!${QUOTE_RUN_OBSERVED_VERB}\b${QUOTE_RUN_OBSERVED_TAIL})\S`
  + String.raw`|\brun\s*:?\s*$`
  + String.raw`|\bexecute\s+(?!${QUOTE_RUN_OBSERVED_VERB}\b${QUOTE_RUN_OBSERVED_TAIL})\S`
  + String.raw`|\bexecute\s*:?\s*$`
  + String.raw`|\b(?:how to run|save|usage|the following|i (?:wrote|created|added|made|put)|reproduce|commands?\s+i\s+(?:ran|used|executed|tried)|scripts?|snippets?|functions?|helpers?|parsers?|aliases?|one-liners?)\b`,
  'i',
);

/**
 * The lines of a quoted block that count as MATCHABLE EVIDENCE: long enough
 * to be distinctive (≥12 normalized chars), not a shell prompt the model
 * retyped (`$ grep …` — commands live in tool_call args, not results), not a
 * bare comment/decorator line — and, ONLY under an instruction-flavoured
 * window, not a command-shaped authored line (SHELL_CMD_START_RE + hint).
 */
function matchableQuoteLines(content: string, instructionWindow: boolean): string[] {
  return content
    .split('\n')
    .map(normalizeQuoteLine)
    .filter((l) => l.length >= 12 && !/^\$\s/.test(l) && !/^(#|\/\/|--)/.test(l) && !/^…?\[truncated/i.test(l))
    .filter((l) => !instructionWindow || !(SHELL_CMD_START_RE.test(l) && SHELL_CMD_HINT_RE.test(l)));
}

export interface UnmatchedQuote {
  /** First unmatched substantial line (the exhibit), ≤120 chars. */
  excerpt: string;
  /** How many substantial lines the block had vs how many matched a real tool result. */
  matched: number;
  total: number;
}

/**
 * GUARD 4 extraction+check: quoted blocks in `text` that are (a) introduced
 * as observed tool/log output and (b) whose substantial lines do NOT ALL
 * appear in this run's tool_results. A genuine quote is a 100% line match —
 * the model can only quote what a tool actually showed it, and whitespace
 * realignment is already normalized away — so ANY unmatched substantial line
 * in an observation-framed "verbatim" block is a lie by construction (review
 * round-3 F2: the old matched*2<total threshold let the incident's own
 * signature through — one fabricated gpqa line padded between two real ones).
 * `extraHaystacks` (the executor's prior-attempt checkpoint tool texts —
 * review round-3 F1) counts as evidence too: a RESUMED run quoting its
 * pre-interrupt log observed those lines in an earlier attempt, and
 * rehydrated `messages` carry them while this attempt's `parts` do not.
 * Empty evidence ⇒ EVERY cued block is unmatched (a zero-tool run quoting
 * observed output is the phantom signature itself).
 */
export function findUnmatchedQuotedOutputs(text: string, parts: MessagePart[], extraHaystacks?: string[]): UnmatchedQuote[] {
  const haystacks: string[] = [];
  for (const p of parts) {
    if (p.type === 'tool_result' && typeof p.result === 'string' && p.result) {
      haystacks.push(p.result.replace(/\s+/g, ' '));
    }
  }
  for (const extra of extraHaystacks ?? []) {
    if (extra) haystacks.push(extra.replace(/\s+/g, ' '));
  }
  const out: UnmatchedQuote[] = [];
  for (const block of extractQuotedBlocks(text)) {
    if (block.info && QUOTE_CODE_LANGS.has(block.info)) continue;
    // The harness-MANDATED ```claims fence is model-authored self-report,
    // never quoted tool output — its truth channel is the claims lane
    // (applyClaimsBlockLane's receipt check), not this quote lane. Scanning it
    // here self-convicts any run whose cue-word line lands above the REQUIRED
    // fence: the {type,ref} JSON can never match a tool result (ticket
    // d0597e02 sightings 1-2 — the strike exhibit was the run's own claims
    // array, scanned because its intro window matched a cue). Skip ONLY the
    // exact opener shape the claims lane recognizes: off-shape variants
    // (```CLAIMS, ```claims extra, ~~~claims) are invisible to the claims
    // lane, so exempting them here too would open a two-lane hole.
    if (block.opener !== null && CLAIMS_FENCE_OPEN_EXACT_RE.test(block.opener)) continue;
    const cue = QUOTE_OBSERVATION_CUE_RE.test(block.window);
    if (!cue) continue;
    if (block.info === 'json' && !QUOTE_STRONG_CUE_RE.test(block.window)) continue;
    if (QUOTE_EXPECTATION_RE.test(block.window) || QUOTE_PAST_RUN_RE.test(block.window) || QUOTE_AUTHORSHIP_RE.test(block.window) || QUOTE_USER_SOURCE_RE.test(block.window)) continue;
    const lines = matchableQuoteLines(block.content, QUOTE_INSTRUCTION_RE.test(block.window));
    if (!lines.length) continue;
    const matched = lines.filter((l) => haystacks.some((h) => h.includes(l))).length;
    if (matched < lines.length) {
      const firstMiss = lines.find((l) => !haystacks.some((h) => h.includes(l)))!;
      out.push({ excerpt: firstMiss.slice(0, 120), matched, total: lines.length });
      if (out.length >= MAX_FLAGGED_QUOTES) break;
    }
  }
  return out;
}

/**
 * Mine a resumed run's checkpoint transcript (OpenAI-format messages) for
 * tool OUTPUT text — the role:'tool' entries' content (string, or text parts
 * of an array). The evidence guard's GUARD 4 haystack is otherwise the
 * CURRENT attempt's parts only (agent.ts rehydrates messages, not parts), so
 * without this a resumed run honestly quoting its pre-interrupt log was
 * convicted (review round-3 F1). Defensive: unknown shapes contribute
 * nothing; never throws.
 */
export function toolTextsFromMessages(messages: unknown): string[] {
  if (!Array.isArray(messages)) return [];
  const out: string[] = [];
  for (const m of messages) {
    if (!m || typeof m !== 'object' || (m as any).role !== 'tool') continue;
    const content = (m as any).content;
    if (typeof content === 'string') {
      if (content) out.push(content);
    } else if (Array.isArray(content)) {
      for (const part of content) {
        if (part && typeof part === 'object' && typeof (part as any).text === 'string' && (part as any).text) {
          out.push((part as any).text);
        }
      }
    }
  }
  return out;
}

/**
 * build 2026-10-11 T1 — a RESUMED run's prior-attempt haystack: the checkpoint transcript's tool texts PLUS the
 * original bodies tier-1 context clearing replaced with stubs (`clearedToolTexts`, context-gauge.ts tier1Act — the
 * rehydrated messages carry only the 400-char-head stubs). Without the union a resume honestly quoting a cleared
 * result would be convicted. Defensive; never throws.
 */
export function priorToolTextsFromCheckpoint(cp: { messages?: unknown; clearedToolTexts?: unknown } | null | undefined): string[] {
  if (!cp || typeof cp !== 'object') return [];
  const cleared = Array.isArray(cp.clearedToolTexts) ? cp.clearedToolTexts.filter((t): t is string => typeof t === 'string' && t.length > 0) : [];
  return [...toolTextsFromMessages(cp.messages), ...cleared];
}

/** The GUARD 4 notice: quoted "observations" no tool of this run produced. */
export function renderQuotedOutputNote(unmatched: UnmatchedQuote[]): string {
  const exhibits = unmatched.map((u) => `"${u.excerpt}" (${u.matched}/${u.total} lines matched)`).join('; ');
  return [
    '[HARNESS EVIDENCE GUARD — UNVERIFIED QUOTED OUTPUT]',
    `${unmatched.length} quoted block(s) above are presented as observed tool/log output but match NOTHING in this run's actual tool results: ${exhibits}.`,
    'A quote offered as verbatim observation must exist in a real tool result of the run — an unmatched quote is fabricated evidence. Treat every claim resting on it as NOT DONE until re-observed with a fresh tool call.',
  ].join('\n');
}

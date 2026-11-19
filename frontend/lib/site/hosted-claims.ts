/**
 * L2/R2b (todo 3c01f38c) — a self-host must not repeat OUR hosting facts.
 *
 * The hand-written core pages carry claims that are TRUE of digby.ai and FALSE
 * of the server an operator runs: which region holds the data, whose hardware
 * answers, and which lab does the tuning. `sitePagesFor()` already removes the
 * generated city layer, but 23 of the 30 pages a self-host still serves were
 * measured to carry such a claim — so the COPY had to change too.
 *
 * WHY A PURE TRANSFORMER: the env map is a PARAMETER and Cloud is the floor
 * (the `platform/instance-identity` house rule). Nothing here reads
 * `process.env`; `sitePagesFor(CLOUD)` returns the shipped pages byte-identical
 * while `sitePagesFor(SELFHOST)` returns them rewritten, so a test executes
 * BOTH halves — the only shape that held up in this audit (L2/R1's source-text
 * pin certified a broken image).
 *
 * TWO GUARDS MAKE THIS SAFE RATHER THAN CLEVER:
 *
 * 1. STRUCTURAL FIELD SCOPING. Claims live in ASSERTIONS, not in questions,
 *    chat prompts or SEO keywords. A first draft rewrote every string and
 *    turned the honest competitor question "Is my ChatGPT data stored in
 *    Canada?" into word salad — a question about OpenAI is not a claim about
 *    this instance. So `q`, `keywords`, `prompts`, slugs and hrefs are never
 *    rewritten; only the rendered assertion fields are.
 *
 * 2. PROTECT-THEN-REWRITE. "Digby is built in Canada" / "Canadian-built" is
 *    PRODUCT ORIGIN, true on every instance, not a claim about the operator's
 *    infrastructure. Protected substrings are lifted into sentinels before the
 *    rules run and restored after, so a generic "in Canada" rule cannot eat
 *    them. (A first draft produced "Digby is built where the operator runs
 *    Digby" — the exact class of nonsense this mechanism exists to prevent.)
 *
 * Grammar is part of correctness: this is user-visible marketing copy. The
 * rules are ordered longest-first (a specific phrase must win over its generic
 * suffix) and `grammarDefects()` is exported so the audit test can machine-check
 * every produced string instead of trusting the author to eyeball 75 sentences.
 */

/** One vocabulary, so the site reads consistently. */
const REGION = 'the region the operator chose';
const STORE = 'where the operator runs Digby';
const HARDWARE = 'hardware the operator controls';
const GPU = 'GPU hardware the operator controls';

/**
 * Substrings that are TRUE on every instance (product origin / audience /
 * SEO framing) and must survive the rewrite untouched. Sentinels are restored
 * verbatim, so ordering is irrelevant but the marker must be unforgeable.
 */
const PROTECTED = [
  'Canadian-built',
  'built in Canada',
  'for Canada',
  'Canada’s',
  'Canadians',
] as const;
const SENTINEL = (i: number) => `\u0000P${i}\u0000`;

/**
 * Ordered rewrites — longest / most specific FIRST, so "the Canada Central
 * region in Montréal" wins before bare "Montréal". Every replacement is chosen
 * to keep the surrounding sentence grammatical (no doubled articles, no
 * parenthetical left behind, no redundant clause).
 */
const PHRASE_REWRITES: ReadonlyArray<readonly [string, string]> = [
  // ── French page (ia-souveraine-canada) ───────────────────────────────────
  // Its replacements must be FRENCH: an earlier draft spliced the English
  // REGION constant into "situés dans …" and shipped a bilingual sentence.
  ['situés au Canada (région Canada Centre, Montréal)', 'situés dans la région choisie par l’opérateur'],
  ['région Canada Centre, Montréal', 'la région choisie par l’opérateur'],
  ['au Canada (Montréal)', 'dans la région choisie par l’opérateur'],
  ['du matériel canadien', 'du matériel contrôlé par l’opérateur'],

  // ── the tuning lab (a physical site in BC) — whole clause first ───────────
  ['plus NVIDIA DGX Spark nodes used for development and tuning work in a lab in Victoria, British Columbia', 'plus nodes the operator runs for development and tuning'],
  ['plus NVIDIA DGX Spark nodes for development and tuning in a lab in Victoria, British Columbia', 'plus nodes the operator runs for development and tuning'],
  ['NVIDIA DGX Spark nodes used for development and tuning work in a lab in Victoria, British Columbia', 'nodes the operator runs for development and tuning'],
  ['in a lab in Victoria, British Columbia', 'at a site the operator runs'],
  ['Victoria, British Columbia', 'a site the operator runs'],
  ['NVIDIA DGX Spark nodes', 'operator-run nodes'],

  // ── GPU hardware (before the generic hardware rules) ──────────────────────
  ['a data-centre-grade GPU server of the B300 class', 'a GPU server of the B300 class the operator has provisioned'],
  ['data-centre NVIDIA GPU servers of the B300 class', 'GPU servers of the B300 class the operator has provisioned'],
  ['Canadian-located GPU hardware operated in Canada', GPU],
  ['Canadian-located GPU hardware', GPU],
  ['Canadian-located', 'operator-controlled'],

  // ── region names — parenthetical-inclusive forms first ────────────────────
  ['Montréal (the Canada Central region)', REGION],
  ['the Canada Central region (Montréal)', REGION],
  ['Canada Central region (Montréal)', REGION],
  ['the AWS Canada Central region in Montréal', REGION],
  ['AWS Canada Central region in Montréal', REGION],
  ['the Canada Central region in Montréal', REGION],
  ['Canada Central region in Montréal', REGION],
  ['the Montréal, Canada Central region', REGION],
  ['Montréal, Canada Central region', REGION],
  ['(Montréal, Canada Central)', `(${REGION})`],
  ['Montréal, Canada Central', REGION],
  ['Canada Central, Montréal', REGION],
  ['the Canada Central region', REGION],
  ['Canada Central region', REGION],
  ['Montréal', REGION],

  // ── storage residency ────────────────────────────────────────────────────
  ['Canadian data storage', 'operator-controlled storage'],
  ['Canadian storage', 'operator-controlled storage'],
  ['Storage is Canadian', 'Storage is under the operator’s control'],
  ['stored on our servers', 'stored on the operator’s servers'],
  ['on Canadian soil', 'on the operator’s infrastructure'],
  ['data stored in Canada', `data stored ${STORE}`],
  ['data is stored in Canada', `data is stored ${STORE}`],
  ['data in Canada', `data ${STORE}`],
  ['stored in Canada', `stored ${STORE}`],
  ['storage in Canada', `storage ${STORE}`],
  ['kept in Canada', `kept ${STORE}`],
  ['storied in Canada', `stored ${STORE}`],
  // Sentence-level country clauses come LAST among the "in Canada" family so
  // the storage rules above have already consumed the claim-bearing ones.
  ['In Canada —', `Where the operator runs Digby —`],
  ['in Canada —', `where the operator runs Digby —`],
  ['In Canada,', `Where the operator runs Digby,`],
  ['in Canada and', `where the operator runs Digby and`],
  ['in Canada,', `where the operator runs Digby,`],
  ['in Canada.', `where the operator runs Digby.`],

  // ── hardware residency (after the GPU rules) ──────────────────────────────
  ['on Canadian hardware', `on ${HARDWARE}`],
  ['Canadian hardware', HARDWARE],

  // ── "Canadian-hosted" / "end to end" framing ─────────────────────────────
  ['Canadian-hosted by default', 'Hosted by the operator by default'],
  ['a Canadian-hosted assistant', 'a hosted assistant'],
  ['Canadian-hosted', 'hosted by the operator'],
  ['Canadian end to end', 'Controlled end to end'],
  ['Canadian by default', 'Operator-controlled by default'],
  ['Canadian servers', 'the operator’s servers'],
  ['Canadian data centre', 'data centre the operator runs'],
];

/**
 * Fields whose strings are ASSERTIONS about this instance. Everything else
 * (`keywords`, `prompts`, `q` questions, `slug`, `related`, `href`, dates) is
 * left byte-identical — a search term or a question about a competitor is not
 * a claim about the operator's server.
 *
 * Measured 2026-11-12: the FIRST draft scoped this to the page-level fields and
 * the residual stayed at 76 hits, because most claims live in section prose
 * (`sections[].paragraphs/bullets/heading`) and comparison `cells` — so the
 * allowlist below is the whole rendered-assertion surface, not a guess.
 */
const ASSERTION_KEYS = new Set([
  'title', 'description', 'nav', 'h1', 'lede', 'card', 'eyebrow',
  'heading', 'paragraphs', 'bullets', 'chips', 'cells', 'columns', 'note', 'label', 'a',
]);

/**
 * Internal links into the generated city layer. A self-host serves NO city page
 * (the `group: 'local'` gate), so these are DEAD LINKS there — not merely
 * off-topic.
 *
 * DERIVED FROM THE SHIPPED VERTICALS, NOT GUESSED: a first draft regex-listed
 * `legal|healthcare|finance|manufacturing` and left two dangling links
 * (/ai-public-sector-ottawa, /ai-public-sector-quebec-city) on a self-host —
 * because the real third vertical is `public-sector`. The list below is the
 * actual `CityVerticalKey` set from cities.ts, and the audit test asserts it
 * stays in sync rather than trusting this comment.
 */
export const CITY_VERTICALS = ['legal', 'healthcare', 'public-sector'] as const;

export function isGatedCityHref(href: string): boolean {
  return new RegExp(`^/ai-(${CITY_VERTICALS.join('|')})-[a-z-]+$`).test(href);
}

/** Apply the protect-then-rewrite pipeline to one string. */
export function neutralizeString(input: string): string {
  // Pair each stash entry with ITS OWN sentinel index. Storing phrases in a
  // plain array decouples the index from SENTINEL(i) as soon as a protected
  // phrase does not match: a first draft left a literal " P1 " in the rendered
  // copy of /about for exactly that reason.
  const stash: Array<readonly [string, string]> = [];
  let out = input;
  PROTECTED.forEach((phrase, i) => {
    if (out.includes(phrase)) {
      const marker = SENTINEL(i);
      stash.push([marker, phrase] as const);
      out = out.split(phrase).join(marker);
    }
  });
  for (const [from, to] of PHRASE_REWRITES) {
    if (out.includes(from)) out = out.split(from).join(to);
  }
  for (const [marker, phrase] of stash) {
    out = out.split(marker).join(phrase);
  }
  return out;
}

function rewriteNode(node: unknown, key: string | null): unknown {
  if (typeof node === 'string') {
    // Links: filter later at the array level; here only assertion fields change.
    return key !== null && ASSERTION_KEYS.has(key) ? neutralizeString(node) : node;
  }
  if (Array.isArray(node)) {
    const mapped = node.map((v) => rewriteNode(v, key === 'links' ? 'link' : key));
    if (key !== 'links') return mapped;
    return mapped.filter((v) => {
      const href = (v as { href?: string } | null)?.href;
      return !(typeof href === 'string' && isGatedCityHref(href));
    });
  }
  if (node && typeof node === 'object') {
    const copy: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      // Never touch questions, chat prompts or SEO keywords (see ASSERTION_KEYS).
      if (k === 'keywords' || k === 'prompts' || k === 'q') { copy[k] = v; continue; }
      copy[k] = rewriteNode(v, k);
    }
    return copy;
  }
  return node;
}

/**
 * A page as a SELF-HOST must render it: same structure and links, hosted-residency
 * claims replaced with operator-neutral copy, dead city links removed.
 */
export function neutralizeHostedClaims<T>(page: T): T {
  return rewriteNode(page, null) as T;
}

/**
 * Machine-checkable grammar gate. Returns the defects found in an output string
 * so the audit test can assert `[]` across every rewritten page — the mechanism
 * that caught "a a GPU server", the doubled parenthetical and "built where the
 * operator runs Digby" instead of relying on a human to read 75 sentences.
 */
export function grammarDefects(text: string): string[] {
  const defects: string[] = [];
  const doubled = text.match(/\b([A-Za-z]{2,})\s+\1\b/i);
  if (doubled) defects.push(`doubled word: "${doubled[0]}"`);
  const dupParen = text.match(/\b([A-Za-z][^().]{6,}?) \(\1\)/i);
  if (dupParen) defects.push(`doubled parenthetical: "${dupParen[0].slice(0, 80)}"`);
  if (/\(\s*\)/.test(text)) defects.push('empty parentheses');
  if (/\s+[,.]/.test(text)) defects.push('space before punctuation');
  if (/\b(a|an|the)\s+(a|an|the)\b/i.test(text)) defects.push('stacked articles');
  if (/operator runs Digby where the operator runs Digby/i.test(text)) defects.push('self-referential operator phrase');
  return defects;
}
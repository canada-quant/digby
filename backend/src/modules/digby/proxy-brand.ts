/**
 * Proxy brand presentation (ticket a0b9bc03; owner 2026-12-10: "we dont want
 * to ever show or say <vendor> Proxy … just Digby Proxy").
 *
 * Digby's web-proxy / web-unlock tier is NAMED "Digby Proxy" everywhere Digby
 * AUTHORS a string a person or the model can read — browser result headers,
 * tool descriptions, prompts, setup and settings copy, admin labels — for
 * EVERY viewer, admins included.
 *
 * The vendor's own name survives in exactly three places, and nowhere else:
 *
 *   1. server-side logs and telemetry (logger tags, log-line prefixes);
 *   2. machine identifiers — env-var names, import paths, file names, upstream
 *      API URLs, host-matching regexes, upstream tool names, DOM data
 *      attributes. These cannot be renamed without breaking operator configs
 *      and are never read as product copy;
 *   3. operator procurement documentation (the self-host operator guide),
 *      where an operator must know which account supplies the key.
 *
 * Part A of the a0b9bc03 split (this file): the display name, and the BOOLEAN
 * detectors a presentation site uses to keep a whole line back. A string
 * Digby authors names the tier with PROXY_DISPLAY_NAME at the source. A text
 * Digby did NOT author (a sub-agent's route reason) is never rewritten: when it
 * spells the vendor, the line that would carry it is omitted whole.
 *
 * How UPSTREAM proxy FAILURE text is presented (the fixed per-class failure
 * table and the structural classifier) is Part B of the split and is not here.
 *
 * Pure leaf — no imports, no I/O.
 */

/** The one name a reader ever sees for Digby's web-proxy / web-unlock tier. */
export const PROXY_DISPLAY_NAME = 'Digby Proxy';

// Vendor spellings: "Bright Data", "BrightData", "bright_data", "bright-data",
// with an optional possessive. A brand glued into a machine token
// (BRIGHTDATA_API_TOKEN, ask_brightdata_assistant, brightdata-mcp) is an
// identifier, not brand copy: the lookarounds keep those untouched.
const BRAND_SRC = String.raw`(?<![\w.-])bright[ _-]?data(['’]s)?(?![\w-])`;
// Vendor hosts and URLs (api.brightdata.com, docs.brightdata.com/…): a host
// shows the brand as surely as the name does.
const HOST_SRC = String.raw`(?<![\w.-])(?:[a-z0-9-]+\.)*bright[ _-]?data(?:\.[a-z]+)+\b`;
const URL_SRC = String.raw`\bhttps?:\/\/(?:[a-z0-9-]+\.)*bright[ _-]?data(?:\.[a-z]+)+(?::\d+)?(?:\/[^\s"'<>)\]]*)?`;

const brandRe = (): RegExp => new RegExp(BRAND_SRC, 'giu');
const hostRe = (): RegExp => new RegExp(HOST_SRC, 'giu');
const urlRe = (): RegExp => new RegExp(URL_SRC, 'giu');

/** True when `text` spells the proxy vendor's brand, host or URL. A BOOLEAN
 *  classifier only: nothing a reader sees is ever built from a match. */
export function mentionsProxyVendor(text: unknown): boolean {
  if (typeof text !== 'string' || !text) return false;
  return urlRe().test(text) || hostRe().test(text) || brandRe().test(text);
}

/**
 * True when `text` spells the vendor brand in ANY separator variant — "Bright
 * Data", "Bright_Data", "bright-data", "Bright\u00a0Data", "B r i g h t D a t a",
 * a zero-width joiner between the two words: the test runs on a skeleton of
 * the text with every non-alphanumeric character removed. Used only as a
 * gate that keeps back a WHOLE line (never to rewrite part of a text).
 */
export function spellsProxyVendor(text: unknown): boolean {
  if (typeof text !== 'string' || text.length === 0) return false;
  const skeleton = text.normalize('NFKC').toLowerCase().replace(/[^a-z0-9]+/g, '');
  return skeleton.includes('brightdata');
}

/**
 * True when a text a reader could see must NOT be carried as written because
 * it spells the proxy vendor — in any spelling, with or without separators.
 * A presentation site uses this to keep back the WHOLE line that would carry
 * such a text; it never rewrites the text.
 */
export function namesProxyVendor(text: unknown): boolean {
  return mentionsProxyVendor(text) || spellsProxyVendor(text);
}

/**
 * Local computer driver + availability gate.
 *
 * Executes the computer-use action vocabulary on the user's paired Mac via the
 * agentBroker (the same Redis-backed long-poll channel as iMessage and the
 * local browser). The Mac agent must be online AND new enough (v0.3.0 ships the
 * computer_* methods) — the status line mirrors the browser-agent's
 * localBrowserStatus so the caller can always answer "why didn't computer use
 * engage?" (feedback 2027d98d pattern).
 *
 * After every successful input action (click/type/key/scroll/open) the driver
 * auto-dispatches a fresh screenshot and merges it into the observation, so the
 * loop's model ALWAYS sees the result of its last action — one observation, one
 * round-trip pair.
 */

import logger from "../../../utils/logger";
import { agentBroker } from "../imessage/agent-link";
import { listAgents, agentDisplayName, IMessageAgentRow } from "../imessage/imessage.service";
import { agentPlatform } from "../imessage/agent-capabilities";
import { preloginInputFor, PreloginInputCapability } from "../imessage/prelogin-capability";
import { unattendedReadyFor } from "../imessage/unattended-verdict";
import { remoteAccessReadyFor, RemoteAccessVerdict } from "../imessage/remote-access-verdict";
import { ComputerAction, ComputerDriver, ComputerObservation } from "./types";
import {
  computerAgentStatus,
  computerUseAvailable,
  type DesktopPlatformHint,
  MIN_COMPUTER_VERSION,
  UIA_DISPATCH_MIN_AGENT_VERSION,
  PASTE_DISPATCH_MIN_AGENT_VERSION,
  AX_ACTION_DISPATCH_MIN_AGENT_VERSION,
} from "./availability";
import {
  DesktopLivePresence,
  dispatchDesktopLiveCommand,
  listDesktopLiveDevices,
} from "./desktop-live-relay";

// The availability gate + status line moved to ./availability.ts (2026-09-09)
// so the browser router and the /status endpoint share the exact same gate —
// re-exported here for the existing importers.
export { computerAgentStatus, computerUseAvailable, MIN_COMPUTER_VERSION };
// W3: the UIA dispatch gate ALSO lives in the pure leaf (the loop's tool-offer
// gate needs the same constant without importing this redis/prisma-adjacent
// module) — re-exported here for the driver's own callers.
export { UIA_DISPATCH_MIN_AGENT_VERSION };
// Ticket 8f173260: same split for the paste gate — the loop's offer gate and
// this module's dispatch gate must share ONE floor.
export { PASTE_DISPATCH_MIN_AGENT_VERSION };

/** Minimum agent version allowed to CLAIM computer_* commands off the queue.
 *  0.3.2 = the macOS-26 JXA AppKit-bridging fix; older agents crash on the
 *  unbridged CG C-function symbols. */
const COMPUTER_DISPATCH_MIN_AGENT_VERSION = "0.3.2";

/** Server-side bounds for uia_tree params (the agent clamps too, but the
 *  backend never trusts the model with an unbounded tree walk — a 500-deep /
 *  million-node request would hang the agent's UIA thread past the 45s
 *  broker TTL). */
const UIA_MAX_DEPTH_DEFAULT = 6;
const UIA_MAX_DEPTH_MIN = 1;
const UIA_MAX_DEPTH_MAX = 12;
const UIA_MAX_NODES_DEFAULT = 300;
const UIA_MAX_NODES_MIN = 1;
const UIA_MAX_NODES_MAX = 1000;

/** Clamp an integer with a default for missing/non-numeric input. */
function clampInt(
  raw: unknown,
  def: number,
  min: number,
  max: number,
): number {
  const n = typeof raw === "number" && Number.isFinite(raw) ? Math.round(raw) : def;
  return Math.min(max, Math.max(min, n));
}

/** Computer ops are screen-bound (screencapture + downscale, JXA spawns) —
 *  comfortably inside the broker's 120s queue TTL at 45s. */
const COMPUTER_OP_TIMEOUT_MS = 45000;

// ── Settle delay before the post-action auto-screenshot (cu-diag 2026-09-25
// fix #9) ─────────────────────────────────────────────────────────────────────
// The auto-screenshot used to fire the instant the action returned — before
// Spotlight had rendered, before a launched app had a window — so healthy
// actions scored isolated "no visible change (1)" advisories that later frames
// proved wrong. Default 600 ms; 1500 ms after `open` and after Return pressed
// while Spotlight is armed (Cmd+Space was the previous key). COMPUTER_SETTLE_MS=0
// disables (kill switch); COMPUTER_SETTLE_LONG_MS tunes the long case.
export const COMPUTER_SETTLE_MS_DEFAULT = 600;
export const COMPUTER_SETTLE_LONG_MS_DEFAULT = 1500;

function envMs(name: string, def: number): number {
  const raw = process.env[name];
  if (raw === undefined || String(raw).trim() === "") return def;
  const n = Number(String(raw).trim());
  return Number.isFinite(n) && n >= 0 ? Math.min(n, 10_000) : def;
}

/** Pure: how long to wait before the auto-screenshot for this action.
 *  `spotlightArmed` = the previous action was Cmd+Space (Spotlight open). */
export function settleDelayMs(
  action: Pick<ComputerAction, "name" | "key" | "modifiers">,
  spotlightArmed: boolean,
  env: { settleMs?: number; longMs?: number } = {},
): number {
  const base = env.settleMs ?? envMs("COMPUTER_SETTLE_MS", COMPUTER_SETTLE_MS_DEFAULT);
  if (base <= 0) return 0; // kill switch: no delay at all
  const long = env.longMs ?? envMs("COMPUTER_SETTLE_LONG_MS", COMPUTER_SETTLE_LONG_MS_DEFAULT);
  if (action.name === "open") return Math.max(base, long);
  if (action.name === "key") {
    const key = String(action.key || "").trim().toLowerCase();
    if (spotlightArmed && (key === "return" || key === "enter")) return Math.max(base, long);
  }
  return base;
}

/** Pure: does this action open Spotlight (Cmd+Space)? */
export function isSpotlightKey(action: Pick<ComputerAction, "name" | "key" | "modifiers">): boolean {
  if (action.name !== "key") return false;
  const key = String(action.key || "").trim().toLowerCase();
  const mods = (action.modifiers || []).map((m) => String(m).toLowerCase());
  return key === "space" && mods.some((m) => m === "cmd" || m === "command");
}

// ── Device-name matching (cu-diag 2026-09-25 fix #6) ─────────────────────────
// Exact, case-sensitive matching refused "MacBook Pro" against a device
// labelled "Pauls-MBP" and left a single-Mac user with no driver at all.
// Now: case-insensitive, punctuation/whitespace-insensitive SUBSTRING match
// across label / deviceName / id / deviceId (exact normalized matches win;
// several substring hits = ambiguous, refused with the list); and when
// exactly ONE device is paired an unmatched hint is ignored with a note (the
// hint could only have meant that device). COMPUTER_DEVICE_MATCH_STRICT=1
// restores exact matching (kill switch).
//
// Review 2026-09-25 (non-blocking #4): substring alone never made "MacBook
// Pro" reach "Pauls-MBP" — normalized 'macbookpro' vs 'paulsmbp' share no
// substring, so with a SECOND paired Mac the hint was still refused. The
// common Apple abbreviations are expanded on BOTH sides (deviceNameVariants:
// macbookpro⇄mbp, macbookair⇄mba, macmini⇄mini, macstudio⇄studio,
// macpro⇄mp) before the substring pass; the same kill switch covers it.
export function normalizeDeviceName(s: string | null | undefined): string {
  return String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}

const DEVICE_NAME_ALIASES: Array<[string, string]> = [
  ["macbookpro", "mbp"],
  ["macbookair", "mba"],
  ["macmini", "mini"],
  ["macstudio", "studio"],
  ["macpro", "mp"],
];

/** Every normalized spelling a device name / hint may go by (the name itself
 *  plus each alias substitution, both directions). Pure. */
export function deviceNameVariants(normalized: string): string[] {
  const out = new Set<string>();
  if (!normalized) return [];
  out.add(normalized);
  for (const [long, short] of DEVICE_NAME_ALIASES) {
    if (normalized.includes(long)) out.add(normalized.split(long).join(short));
    if (normalized.includes(short)) out.add(normalized.split(short).join(long));
  }
  return [...out];
}

export type DeviceMatch<T> =
  | { kind: "match"; device: T; note?: string }
  | { kind: "ambiguous"; candidates: T[] }
  | { kind: "none" };

// ── Task-text device detection (ticket d427c381, 2026-10-27) ─────────────────
// A caller may name the target device ONLY in the task prose ("check the menu
// bar on example-lab-node-mbp1") while omitting the `device` param — the natural
// shape. Before this fix selectComputerDriver silently fell back to the
// owner's default Mac and the result header named it, so a lane could report
// "capture is healthy" from the WRONG machine (the live incident: the
// peruse lane nearly cleared a capture-dead diagnosis off a healthy capture
// of example-tailnet-peer). detectNamedDevices is the PURE half of the guard:
// find every paired device whose label / deviceName / id / deviceId appears
// verbatim in the task text (exact or word-boundary, NOT substring —
// 'mini' must not match inside 'minimal'), via the same normalize/alias
// machinery matchDeviceTarget already trusts.
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Boundary that ends / starts a WHOLE identifier (zero-width, so one match
 *  never consumes a boundary another occurrence needs — review F2). A label
 *  that is a separator-delimited PREFIX of a longer label is NOT a mention of
 *  the short one (review R3: with 'MacBook' and 'MacBook-Pro' paired, the text
 *  'check MacBook-Pro now' names only MacBook-Pro), so a separator run that
 *  runs straight into more identifier characters continues the identifier.
 *  A '.' counts as identifier punctuation only when NO whitespace follows
 *  it (review R5, conductor round 3): a label that ends a sentence ('Check
 *  Mac OS. Take a screenshot now.') is still a mention. */
const ID_END = "(?![a-z0-9]|[-_]\\s*[a-z0-9]|\\.[a-z0-9])";
const ID_START = "(?<![a-z0-9])(?<![a-z0-9]\\s*[-_])(?<![a-z0-9]\\.)";

/** Whole-identifier regex source (ticket 7033a285), case-insensitive:
 *  (a) the field VERBATIM — a label's own punctuation is part of its name
 *      (review R1: 'foo(bar)', 'foo+bar', "Paul's Mac" written in a sentence
 *      are exact mentions), and
 *  (b) ONLY for a field made of alphanumeric tokens and the plain separators
 *      '-', '_', '.', whitespace: the same tokens in order separated by any
 *      run of those separators or whitespace ('HOME_OWNER_MBP_3' names
 *      'example-lab-node-mbp-3'). A field with other punctuation gets no token
 *      form, so the label 'C++' never matches a bare 'C' (review R1) and
 *      sentence punctuation is never a separator (review F1: 'Mac? OS' is
 *      not the paired label 'Mac OS'), and
 *  (c) ONLY for a plain multi-token field: the COMPACT spelling — the same
 *      tokens with every separator dropped ('examplelabnodembp1' names
 *      'example-lab-node-mbp-1') — as one WHOLE word. It is part of this same
 *      pattern on purpose: Pass 1's match and Pass 2's mask can then never
 *      disagree (review R4: a compact match only Pass 1 saw survived the
 *      mask and fanned its tokens out to siblings in Pass 2). The compact
 *      form is matched on the RAW text, so sentence punctuation inside a
 *      word is never stripped to manufacture a match (review R6: 'Mac?OS'
 *      does not name 'Mac OS').
 * Both the token form and the end boundary treat a '.' followed by
 * whitespace as sentence punctuation, not as part of an identifier (R5).
 *
 * ADDRESS-AWARE (conductor rounds 4 + 5, the main-line change): the patterns run on
 * maskAddresses() output — the text with every ADDRESS blanked to spaces —
 * so an identifier never matches inside one: a URL (scheme or 'www.', any
 * segment), a bare query string ('?next=…'), a percent-encoded path
 * ('…%2F…'), a slash-less host name ('example-tailnet-peer.example.test')
 * or a Windows / UNC path. Before this both auto-bound the named machine
 * and could run the task on the wrong computer. Every form (verbatim, token,
 * compact) is barred because the mask is applied before Pass 1's match AND
 * before Pass 2's mask. A slash with no address marker is ordinary prose
 * punctuation: the VISIBLE text of a Markdown link ('[example-tailnet-peer]
 * (https://x.test)') and 'example-tailnet-peer/Office Box' still name their
 * devices.
 *
 * WHITESPACE BOUNDARY (conductor round 5): a label that contains spaces must
 * not match beside a LONGER paired label. With 'Office Box' and 'Office Box
 * 2' paired, 'Check Office Box 2 now' names only Office Box 2 (before: both,
 * and a pin on Office Box 2 raised a false mismatch); with 'Box' and 'Office
 * Box' paired, 'Check Office Box' names only Office Box. For each field the
 * caller passes the whitespace continuations and prefixes taken from the
 * OTHER devices' labels, which become a zero-width lookahead / lookbehind.
 */
function deviceIdentifierPattern(
  field: string,
  beside: { tails: string[]; prefixes: string[]; tokenTails?: string[][]; tokenPrefixes?: string[][] } = { tails: [], prefixes: [] },
): string {
  const tokens = field.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (tokens.length === 0) return "";
  const sep = "(?:[-_]+|\\.(?!\\s)|\\s+)";
  const alts = [escapeRegExp(field)];
  if (/^[a-z0-9 _.-]+$/i.test(field)) {
    if (tokens.length > 1) {
      alts.push(tokens.map(escapeRegExp).join(sep));
      alts.push(`${tokens.join("")}(?![a-z0-9])`);
    }
  }
  const notLongerStart = beside.prefixes.map((p) => `(?<!${escapeRegExp(p)}\\s+)`).join("")
    + (beside.tokenPrefixes ?? []).map((toks) => `(?<!${toks.map(escapeRegExp).join(sep)}${sep})`).join("");
  const notLongerEnd = beside.tails.map((t) => `(?!\\s+${escapeRegExp(t)}(?![a-z0-9]))`).join("")
    + (beside.tokenTails ?? []).map((toks) => `(?!${sep}${toks.map(escapeRegExp).join(sep)}(?![a-z0-9]))`).join("");
  return `${notLongerStart}${ID_START}(?:${alts.join("|")})${ID_END}${notLongerEnd}`;
}

/** Generic hardware/default nouns that must NEVER count as naming a specific
 *  paired device in either Pass 1 (exact) or Pass 2 (word-as-hint) — e.g.
 *  ordinary prose "Take a screenshot on the Mac" / "Check the primary display"
 *  when a device happens to be labeled "Mac" or "Primary" (ticket f5e44851). */
const COMMON_NOUNS = new Set(["mac", "computer", "desktop", "laptop", "pc", "machine", "device", "primary"]);

/** True when two paired agent rows represent the SAME physical machine
 *  (same row id, same non-empty deviceId, or — only when at least one side
 *  lacks a deviceId and the normalized name is not a generic hardware noun —
 *  same normalized deviceName ignoring a trailing `.local` suffix, e.g. a
 *  stale legacy re-paired row). Two devices with DIFFERENT non-empty
 *  deviceIds are NEVER collapsed even if both carry the same default OS
 *  hostname such as `MacBook-Pro.local`. */
export function isSamePhysicalDevice(
  a: { id: string; deviceName?: string | null; deviceId?: string | null },
  b: { id: string; deviceName?: string | null; deviceId?: string | null },
): boolean {
  if (a.id === b.id) return true;
  const aDevId = String(a.deviceId || "").trim().toLowerCase();
  const bDevId = String(b.deviceId || "").trim().toLowerCase();
  if (aDevId && bDevId) return aDevId === bDevId;
  const aDevName = normalizeDeviceName(String(a.deviceName || "").replace(/\.local$/i, ""));
  const bDevName = normalizeDeviceName(String(b.deviceName || "").replace(/\.local$/i, ""));
  if (aDevName && bDevName && !COMMON_NOUNS.has(aDevName) && aDevName === bDevName) return true;
  return false;
}

/** Zero-width guards for `field` against every OTHER device's label /
 *  deviceName that is this field plus a continuation ('Office Box' + ' 2')
 *  or prefix ('Office ' + 'Box'), including separator-variant forms such as
 *  'example-lab-node-mbp-3' vs 'mbp-3' written as 'example lab node mbp 3' (ticket f5e44851). */
function whitespaceNeighbors(
  all: Array<{ id: string; label: string; deviceName?: string | null }>,
  d: { id: string },
  field: string,
): { tails: string[]; prefixes: string[]; tokenTails: string[][]; tokenPrefixes: string[][] } {
  const f = field.trim().toLowerCase();
  const fPlain = /^[a-z0-9 _.-]+$/i.test(f);
  const fTokens = fPlain ? f.split(/[^a-z0-9]+/).filter(Boolean) : [];
  const tails = new Set<string>();
  const prefixes = new Set<string>();
  const tokenTailsMap = new Map<string, string[]>();
  const tokenPrefixesMap = new Map<string, string[]>();
  for (const other of all) {
    if (other.id === d.id) continue;
    for (const g of [other.label, other.deviceName]) {
      const o = String(g || "").trim().toLowerCase();
      if (o.length > f.length + 1 && o.startsWith(f)) {
        const rest = o.slice(f.length);
        if (/^\s+\S/.test(rest)) tails.add(rest.trim());
      }
      if (o.length > f.length + 1 && o.endsWith(f)) {
        const head = o.slice(0, o.length - f.length);
        if (/\S\s+$/.test(head)) prefixes.add(head.trim());
      }
      if (fTokens.length > 0 && /^[a-z0-9 _.-]+$/i.test(o)) {
        const oTokens = o.split(/[^a-z0-9]+/).filter(Boolean);
        if (oTokens.length > fTokens.length) {
          if (fTokens.every((t, i) => oTokens[i] === t)) {
            const tail = oTokens.slice(fTokens.length);
            tokenTailsMap.set(tail.join(" "), tail);
          }
          const offset = oTokens.length - fTokens.length;
          if (fTokens.every((t, i) => oTokens[offset + i] === t)) {
            const pref = oTokens.slice(0, offset);
            tokenPrefixesMap.set(pref.join(" "), pref);
          }
        }
      }
    }
  }
  return {
    tails: [...tails],
    prefixes: [...prefixes],
    tokenTails: [...tokenTailsMap.values()],
    tokenPrefixes: [...tokenPrefixesMap.values()],
  };
}

/** ADDRESS-AWARE mask (conductor rounds 4 + 6): return `text` with every
 *  address replaced by same-length spaces, so offsets and word boundaries are
 *  preserved and nothing that is an address can name a device. An address is
 *  • a Markdown link TARGET — everything from '](' to its closing ')', quoted
 *    title included; the visible text before it stays;
 *  • a token with a URL scheme ('https://…'), a 'www.' prefix, a
 *    percent-escape, a backslash (Windows / UNC path), a query / fragment /
 *    mention marker ('?', '#', '@') wherever it sits, or a dot-separated host
 *    name with two or more dots;
 *  • a token with two or more slashes, or ONE slash that is not prose. A
 *    single slash is decided from the text on each side of the actual slash:
 *      – a whole device identifier on BOTH sides is prose
 *        ('example-tailnet-peer/Office Box' and the reverse order);
 *      – a whole identifier on the left with a bare number on the right is a
 *        rating ('example-tailnet-peer/10', '…,8/10');
 *      – otherwise a whole identifier directly after the slash is a path
 *        segment ('foo/example-tailnet-peer', 'example-tailnet-peer/status');
 *      – with no identifier on either side it stays prose only when every
 *        comma / slash segment is a plain word or number ('and/or', 'km/h').
 *    A dotted spelling of a paired label / deviceName ('office.box.local') is
 *    that device's name, never an address.
 */
function maskAddresses<T extends { id?: string | null; label: string; deviceName?: string | null; deviceId?: string | null }>(text: string, all: T[]): string {
  const blank = (s: string) => " ".repeat(s.length);
  // Markdown link targets (with their quoted title) and backticked inline
  // code/command spans (e.g. `ssh example-lab-node-mbp-1`, `cd ~/home-owner-mbp`)
  // go first, across tokens, preserving offsets and word boundaries (f5e44851).
  const noLinks = text
    .replace(/\]\([^()]*?(?:"[^"]*"|'[^']*')?\s*\)/g, blank)
    .replace(/```[\s\S]*?```/g, blank)
    .replace(/`[^`\r\n]+`/g, blank);
  const fields = all.flatMap((d) => [d.label, d.deviceName]);
  // Every identifier Pass 1 accepts can be a path segment.
  const idFields = all.flatMap((d) => [d.label, d.deviceName, d.id, d.deviceId]);
  const isLabel = (s: string) => s.length > 0 && idFields.some((g) => normalizeDeviceName(String(g || "")) === normalizeDeviceName(s));
  const hasId = all.length > 0 && idFields.some((g) => String(g || "").trim());
  const isNum = (s: string) => /^\d+(?:\.\d+)?%?$/.test(s);
  const strip = (w: string) => w.replace(/^[^a-z0-9]+|[^a-z0-9]+$/gi, "");
  // How many adjacent words (-1 = none, at most eight) joined to the word run `atom` make a
  // whole device identifier?
  const labelEndingAt = (end: number, atom: string) => {
    const before = noLinks.slice(Math.max(0, end - atom.length - 200), end - atom.length).split(/\s+/).map(strip).filter(Boolean);
    for (let k = 0; k <= 8 && k <= before.length; k++) {
      if (isLabel([...(k ? before.slice(-k) : []), atom].join(" "))) return k;
    }
    return -1;
  };
  const labelStartsAt = (start: number, atom: string) => {
    const after = noLinks.slice(start + atom.length, start + atom.length + 200).split(/\s+/).map(strip).filter(Boolean);
    for (let k = 0; k <= 8 && k <= after.length; k++) {
      if (isLabel([atom, ...after.slice(0, k)].join(" "))) return k;
    }
    return -1;
  };
  // Slash tokens are blanked in their own pass, because a whole identifier
  // that reaches over the slash's neighbouring words takes those words too.
  let noPaths = "";
  const slashTok = /\S*\/\S*/g;
  let from = 0;
  for (let m = slashTok.exec(noLinks); m; m = slashTok.exec(noLinks)) {
    const tok = m[0];
    const off = m.index;
    if (!hasId) continue;
    const lead = tok.length - tok.replace(/^[\s()[\]<>"'`,;:]+/, "").length;
    const core = tok.replace(/^[\s()[\]<>"'`,;:]+/, "").replace(/[\s()[\]<>"'`,;:.!?]+$/, "");
    if (!core.includes("/")) continue;
    const double = core.split("/").length - 1 >= 2;
    const p = off + lead + core.indexOf("/");
    // The run immediately left of the slash; with a comma list the identifier
    // is the piece before the last ('example-tailnet-peer,8/10', '…,mini.local/10').
    const leftAtom = (noLinks.slice(0, p).match(/[^\s;:()[\]<>"'`]+$/)?.[0]) || "";
    const pieces = leftAtom.split(",");
    const lAtom = pieces.length > 1 ? pieces[pieces.length - 2] : leftAtom;
    const lEnd = p - (leftAtom.length - lAtom.length);
    const leftK = lAtom.length > 0 ? labelEndingAt(lEnd, lAtom) : -1;
    const rightRaw = /^[([\]<>"'`]*([^\s,;:()[\]<>"'`]*)/.exec(core.slice(core.indexOf("/") + 1));
    const rightAtom = rightRaw?.[1] || "";
    const rightK = rightAtom.length > 0 ? labelStartsAt(p + 1 + (rightRaw?.[0].length || 0) - rightAtom.length, rightAtom) : -1;
    const bothLabels = leftK >= 0 && rightK >= 0;
    const rating = leftK >= 0 && isNum(rightAtom);
    const plain = core
      .split("/")
      .flatMap((s) => s.split(","))
      .filter(Boolean)
      .every((s) => /^[a-z]+(?:-[a-z]+)*$/i.test(s) || isNum(s));
    const bareSlash = leftAtom.length === 0 && rightAtom.length === 0;
    const trailingPath = rightAtom.length === 0 && leftAtom.length > 0;
    if (!double && !trailingPath && (bareSlash || bothLabels || rating || (leftK < 0 && rightK < 0 && plain))) continue;
    // Blank the token plus the words that completed a label on either side.
    let start = off;
    for (let i = 0; i < (double ? 0 : leftK); i++) start -= noLinks.slice(0, start).length - noLinks.slice(0, start).replace(/\s*\S+\s*$/, "").length;
    let endOff = off + tok.length;
    for (let i = 0; i < (double ? 0 : rightK); i++) {
      const rest = noLinks.slice(endOff);
      endOff += rest.length - rest.replace(/^\s*\S+\s*/, "").length;
    }
    noPaths += noLinks.slice(from, start) + blank(noLinks.slice(start, endOff));
    from = endOff;
  }
  noPaths += noLinks.slice(from);
  return noPaths.replace(/\S+/g, (tok) => {
    const core = tok.replace(/^[\s()[\]<>"'`,;:]+/, "").replace(/[\s()[\]<>"'`,;:.!?]+$/, "");
    // Only a token with no address marker can be a label: '?label' and
    // '@label' normalize to the same string as the paired label but are a
    // query / mention, not a device name.
    const namesPairedDevice =
      core.length > 0 && /^[^?&#@]*$/.test(core) &&
      (fields.some((g) => String(g || "").trim().toLowerCase() === core.toLowerCase()) ||
        (core.includes(".") && fields.some((g) => normalizeDeviceName(String(g || "")) === normalizeDeviceName(core))));
    const isAddress =
      /^[a-z][a-z0-9+.-]*:/i.test(core) || /^www\./i.test(core) ||
      /[?#@]/.test(core) ||
      /%[0-9a-f]{2}/i.test(core) ||
      core.includes("\\") ||
      /^[a-z0-9-]+(\.[a-z0-9-]+){2,}$/i.test(core) ||
      /^[a-z0-9-]+\.(?:local|lan|home|internal|corp|arpa|test|localhost)$/i.test(core);
    if (isAddress && !namesPairedDevice) return blank(tok);
    return tok.replace(
      /(?:[a-z][a-z0-9+.-]*:\/\/|www\.)[^\]\s<>"'()[]*|[a-z][a-z0-9+.-]*:[^\]\s<>"'()[]@]*@[^\]\s<>"'()[]*/gi,
      blank,
    );
  });
}

/**
 * Pure: which paired devices does this task text NAME by an EXACT whole
 * identifier (label / deviceName / id / deviceId — every token in order on a
 * word boundary, raw or separator-variant or fully normalized; never a bare
 * substring)? This is Pass 1 of the guard, exported on its own because the
 * MISMATCH disclosure (ticket 7033a285) must fire ONLY on exact full-label
 * mentions of a device other than the driven one — a fuzzy hint word alone
 * never cries mismatch.
 * Returns at most one entry per device, in fleet order.
 */
export function detectExactNamedDevices<T extends { id: string; label: string; deviceName?: string | null; deviceId?: string | null }>(
  taskText: string | null | undefined,
  all: T[],
): T[] {
  const text = maskAddresses(String(taskText || ""), all);
  if (!text.trim() || all.length === 0) return [];
  const named = new Set<string>();
  const hit = (needle: string, beside: { tails: string[]; prefixes: string[]; tokenTails?: string[][]; tokenPrefixes?: string[][] }) => {
    const n = normalizeDeviceName(needle);
    if (!n) return false;
    // Ticket f5e44851: generic hardware/default nouns ("Mac", "Primary",
    // "Desktop", "Laptop", "Computer", "PC", "Machine", "Device") never count
    // as an exact paired-device mention in prose ("Take a screenshot on the Mac").
    if (COMMON_NOUNS.has(needle.trim().toLowerCase()) || COMMON_NOUNS.has(n)) return false;
    // Whole identifier on the RAW text (case-insensitive): every token in
    // order, separated only by a label-plausible separator (a run of
    // -/_/. or whitespace — review F1: sentence punctuation like 'Mac? OS'
    // is NOT a label mention). 'example-lab-node-mbp-3', 'example lab node mbp 3' and
    // 'HOME_OWNER_MBP_3' all name the same machine; 'mbp' or 'example lab node mbp'
    // alone do not.
    const pat = deviceIdentifierPattern(needle, beside);
    return !!pat && new RegExp(pat, "i").test(text);
  };
  for (const d of all) {
    for (const field of [d.label, d.deviceName, d.id, d.deviceId]) {
      const f = String(field || "").trim();
      if (f && hit(f, whitespaceNeighbors(all, d, f))) {
        named.add(d.id);
        break;
      }
    }
  }
  return all.filter((d) => named.has(d.id));
}

/** Mask every whole-identifier span belonging to `target` (and any duplicate
 *  rows sharing its physical device) out of `text`, preserving offsets so
 *  remaining prose can be checked for other paired devices without sibling
 *  substring or separator-variant collisions (ticket f5e44851). */
function maskDeviceOwnSpans<T extends { id: string; label: string; deviceName?: string | null; deviceId?: string | null }>(
  text: string,
  target: T,
  all: T[],
): string {
  const blank = (s: string) => " ".repeat(s.length);
  let out = text;
  const sameRows = all.filter((d) => isSamePhysicalDevice(d, target));
  for (const d of sameRows) {
    for (const field of [d.label, d.deviceName, d.id, d.deviceId]) {
      const f = String(field || "").trim();
      if (!f || COMMON_NOUNS.has(f.toLowerCase()) || COMMON_NOUNS.has(normalizeDeviceName(f))) continue;
      const pat = deviceIdentifierPattern(f, whitespaceNeighbors(all, d, f));
      if (pat) out = out.replace(new RegExp(pat, "gi"), blank);
    }
  }
  return out;
}

/**
 * Pure: which paired devices does this task text NAME? Two passes, both built
 * on the normalize/alias machinery matchDeviceTarget already trusts:
 *  1. FIELD-IN-TEXT — a device identifier (label / deviceName / id /
 *     deviceId) appears in the text as a whole word (raw or normalized).
 *     Whole-word, never a bare substring: 'mini' must not fire inside
 *     'minimal'.
 *  2. WORD-AS-HINT — every text word (≥3 chars) resolves against the paired
 *     devices exactly like an explicit `device: '<word>'` param would
 *     (normalized contains + Apple-abbreviation variants), so prose "is the
 *     mbp online?" names the same machine the param 'mbp' would.
 * Ticket 7033a285 (2026-12-11): the tokens CONSUMED by an exact Pass-1
 * mention are masked out of the text before Pass 2 — otherwise the named
 * label's own tokens ('home', 'owner', 'mbp' inside 'example-lab-node-mbp-3')
 * substring-match every near-identical sibling, and naming ONE device read
 * as naming the whole family (the live DEVICE MISMATCH false positive).
 * Returns at most one entry per device, in fleet order.
 */
export function detectNamedDevices<T extends { id: string; label: string; deviceName?: string | null; deviceId?: string | null }>(
  taskText: string | null | undefined,
  all: T[],
): T[] {
  const raw = String(taskText || "");
  if (!raw.trim() || all.length === 0) return [];
  // ADDRESS-AWARE (conductor rounds 4 + 5): both passes run on the text with
  // every address blanked (URL, query, percent-encoded path, host name,
  // Windows path) — see maskAddresses. A device identifier typed inside one
  // names NO device.
  const text = maskAddresses(raw, all);
  const exact = detectExactNamedDevices(text, all);
  const named = new Set<string>(exact.map((d) => d.id));
  // Mask every whole-identifier occurrence (same separator-restricted,
  // zero-width-boundary pattern Pass 1 matches, so ADJACENT repetitions like
  // 'example-lab-node-mbp-3 example-lab-node-mbp-3' are each masked — review F2) of EVERY
  // identifier field of each exactly-named device — not just the field that
  // hit: a text may spell the same machine twice ('example-lab-node-mbp-3
  // (mbp-3.local)'), and none of those tokens is a hint about a DIFFERENT
  // machine. Replacement keeps the boundary characters so adjacent words
  // stay separate tokens.
  let residual = text;
  for (const d of exact) {
    for (const field of [d.label, d.deviceName, d.id, d.deviceId]) {
      const f = String(field || "").trim();
      if (!f) continue;
      const pat = deviceIdentifierPattern(f, whitespaceNeighbors(all, d, f));
      if (pat) residual = residual.replace(new RegExp(pat, "gi"), " ");
    }
  }
  // Pass 2: each remaining text word resolves like an explicit device hint
  // would — against the DISTINGUISHABLE fields only (label + deviceName, with
  // the mDNS '.local' suffix stripped: a prose word like 'local' or the common
  // noun 'device' must never name a machine through an id/suffix collision;
  // verbatim id mentions are Pass 1's job). Generic hardware nouns
  // (module-level COMMON_NOUNS) are stoplisted: prose "run this on my mac"
  // names NO device — without the stoplist, 'mac' contains-matches every
  // Mac-labeled row and would spuriously refuse a multi-Mac owner's ordinary phrasing.
  // 9b5d318e: a URL / file path is not prose. Its path segments are NOT device
  // hints — "…/home/projects/…" in an Apps Script URL read as the words
  // home + projects + … and contains-matched a Mac labelled
  // 'home-owner-mbp', raising a false DEVICE MISMATCH banner. Drop every
  // whitespace-delimited token that carries a slash (URLs, paths) before the
  // word split — a backstop behind maskAddresses, which has already blanked
  // every address (conductor rounds 4 + 5), so a label typed verbatim,
  // compact or dotted inside a URL / path names NO device in either pass.
  // 7033a285: applied to the MASKED text (exact mentions already removed),
  // so both filters compose.
  const prose = residual
    .split(/\s+/)
    .filter((tok) => !tok.includes("/") && !tok.includes("\\"))
    .join(" ");
  const words = prose.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !COMMON_NOUNS.has(w));
  if (words.length > 0) {
    const fields = all
      .filter((d) => !named.has(d.id))
      .map((d) => ({
        d,
        norms: [d.label, d.deviceName]
          .map((f) => normalizeDeviceName(String(f || "").replace(/\.local$/i, "")))
          .filter(Boolean),
      }));
    for (const w of words) {
      for (const variant of deviceNameVariants(w)) {
        for (const f of fields) {
          if (named.has(f.d.id)) continue;
          if (f.norms.some((n) => n.includes(variant))) named.add(f.d.id);
        }
      }
    }
  }
  return all.filter((d) => named.has(d.id));
}

export function matchDeviceTarget<T extends { id: string; label: string; deviceName?: string | null; deviceId?: string | null }>(
  all: T[],
  target: string,
  opts: { strict?: boolean } = {},
): DeviceMatch<T> {
  const t = String(target).trim().toLowerCase();
  const exact = all.find((a) =>
    a.label.toLowerCase() === t ||
    (a.deviceName || "").toLowerCase() === t ||
    a.id.toLowerCase() === t ||
    (a.deviceId || "").toLowerCase() === t,
  );
  if (exact) return { kind: "match", device: exact };
  const strict = opts.strict ?? String(process.env.COMPUTER_DEVICE_MATCH_STRICT ?? "").trim() === "1";
  if (strict) return { kind: "none" };
  const nt = normalizeDeviceName(t);
  if (!nt) return { kind: "none" };
  const fields = (a: T) => [a.label, a.deviceName, a.id, a.deviceId].map(normalizeDeviceName).filter(Boolean);
  const normExact = all.filter((a) => fields(a).some((f) => f === nt));
  if (normExact.length === 1) return { kind: "match", device: normExact[0] };
  if (normExact.length > 1) return { kind: "ambiguous", candidates: normExact };
  const hintVariants = deviceNameVariants(nt);
  const sub = all.filter((a) =>
    fields(a).some((f) => {
      const fv = deviceNameVariants(f);
      return hintVariants.some((h) => fv.some((v) => v.includes(h) || h.includes(v)));
    }),
  );
  if (sub.length === 1) return { kind: "match", device: sub[0] };
  if (sub.length > 1) return { kind: "ambiguous", candidates: sub };
  if (all.length === 1) {
    return {
      kind: "match",
      device: all[0],
      note: `hint '${String(target).trim()}' matched no device name; using the only paired device '${all[0].label || all[0].deviceName || all[0].id}'`,
    };
  }
  return { kind: "none" };
}

export interface ComputerDriverSelection {
  driver: ComputerDriver | null;
  agentId: string | null;
  status: string;
  /** Multi-Mac (2026-09-24): which device was selected, for result headers. */
  device: string | null;
  /** W0 (2026-09-25): the selected device's platform ('macos' | 'windows') —
   *  the loop picks per-platform model instructions; null when no driver. */
  platform: 'macos' | 'windows' | null;
  /** W3 (2026-09-25): the selected device's agentVersion (raw string) — the
   *  loop gates the UIA tools on it (a Windows agent older than 0.9.0 must
   *  never be OFFERED uia_*: the dispatch gate would requeue every call and
   *  burn the full 45s broker timeout with a misleading error). */
  agentVersion: string | null;
  /** Ticket d427c381 (2026-10-27): true when the device was chosen because the
   *  TASK TEXT named it (the `device` param was omitted) — the tool-result
   *  header renders the device line loudly so a caller can never mistake
   *  another Mac's healthy capture for the named machine's. */
  deviceAutoBound?: boolean;
  /** Ticket d427c381: device names the task text mentioned (resolved to paired
   *  rows) — a multi-name refusal carries the list; a success carries the
   *  bound name(s). */
  taskTextNamedDevices?: string[];
  /** Ticket d427c381: the task text named a DIFFERENT paired device than the
   *  explicit `device` param drives — the header warns about the mismatch.
   *  Ticket 7033a285: EXACT whole-identifier mentions only (never fuzzy hint
   *  words or a named label's shared tokens). */
  taskTextNamesOtherThanParam?: string[];
  /** Ticket c468f922 (2026-10-28): the PRE-LOGIN INPUT capability of the
   *  selected device — can it be typed into while no user session exists, and
   *  is it sitting at a lock/login screen RIGHT NOW. Present on every path
   *  that selects a device; absent when no device was selected at all.
   *  `blockedNow: true` means a dispatch must fail fast (see
   *  imessage/prelogin-capability.ts) instead of burning the run. */
  prelogin?: PreloginInputCapability;
  /** Ticket 9b5d318e: true when the selected device's stored advert measures
   *  `unattendedReady: ready` (preset on, no blocker). A solid-black first
   *  capture on such a Mac is most often the display asleep, so the loop must
   *  not relay the agent's Screen Recording-permission verdict as the remedy. */
  unattendedReady?: boolean;
  /** Ticket c468f922 (owner ruling 2026-10-29): BROKERED REMOTE ACCESS for the
   *  selected device — the OS's own remote channel (macOS Screen Sharing /
   *  Windows RDP), hardened tunnel-only. Deliberately a SEPARATE fact from
   *  `prelogin`: they answer different questions ("can computer_task type at a
   *  login window?" = NO — versus "is there a hardened operator channel that
   *  reaches the login window?" = maybe). Merging them would let a lane act on
   *  a half-truth, which is the exact bug c468f922 exists to end. */
  remoteAccess?: RemoteAccessVerdict;
}

/** Resolve a computer-use driver from the user's paired Macs, or explain why not.
 *
 *  Task-text guard (ticket d427c381, 2026-10-27): the task prose may name a
 *  paired device while the `device` param is omitted. When the text names
 *  exactly ONE paired device that is NOT the param-less default pick, it is
 *  auto-bound (deviceAutoBound) — never silently drive a machine the task did
 *  not name. When the text names SEVERAL paired devices, selection REFUSES
 *  with the list (an implicit pick could be the wrong one — the live incident
 *  nearly cleared a capture-dead diagnosis off a healthy capture of a
 *  different Mac). The refusal carries `taskTextNamedDevices` for the header. */
export async function selectComputerDriver(
  userId: string,
  target?: string | null,
  taskText?: string | null,
  opts?: { chatId?: string | null; platformHint?: DesktopPlatformHint },
): Promise<ComputerDriverSelection> {
  try {
    // Multi-Mac: reason over ALL paired Macs. An explicit target names one; the
    // default Mac is preferred otherwise; a too-old/offline Mac excludes only
    // itself — another capable Mac keeps computer use available.
    const all: IMessageAgentRow[] = await listAgents(userId);
    const liveMacs: DesktopLivePresence[] = await listDesktopLiveDevices(userId).catch(() => []);

    const matchLiveForRow = (row: IMessageAgentRow): DesktopLivePresence | null => {
      if (agentPlatform(row) !== 'macos' || liveMacs.length === 0) return null;
      const rowNorms = [row.label, row.deviceName, row.id, row.deviceId]
        .map((s) => normalizeDeviceName(String(s || '').replace(/\.local$/i, '')))
        .filter(Boolean);
      const exactHit = liveMacs.find((m) => {
        const mn = normalizeDeviceName(m.deviceName.replace(/\.local$/i, ''));
        if (!mn) return false;
        const mVars = deviceNameVariants(mn);
        return rowNorms.some((rn) => {
          const rVars = deviceNameVariants(rn);
          return mVars.some((mv) => rVars.some((rv) => mv === rv));
        });
      });
      if (exactHit) return exactHit;
      if (all.length === 1 && liveMacs.length === 1) return liveMacs[0];
      return null;
    };

    if (all.length === 0) {
      if (liveMacs.length > 0) {
        if (target !== undefined && target !== null && String(target).trim() === '') {
          return {
            driver: null, agentId: null,
            status: `the device parameter was set but empty — pass a device name (connected Macs: ${liveMacs.map((m) => `'${m.deviceName}'`).join(', ')}) or omit it to use the default.`,
            device: null, platform: null, agentVersion: null,
          };
        }
        let chosenLive: DesktopLivePresence | null = liveMacs[0];
        if (target && String(target).trim()) {
          const mapped = liveMacs.map((m) => ({ id: m.deviceId, label: m.deviceName, deviceName: m.deviceName, deviceId: m.deviceId, raw: m }));
          const hit = matchDeviceTarget(mapped, String(target));
          if (hit.kind === 'match') {
            chosenLive = hit.device.raw;
          } else {
            return {
              driver: null, agentId: null,
              status: hit.kind === 'ambiguous'
                ? `'${target}' matches several connected Macs (${hit.candidates.map((c) => `'${c.label}'`).join(', ')}) — name one exactly.`
                : `no connected Mac matches '${target}'. Connected Macs: ${liveMacs.map((m) => `'${m.deviceName}'`).join(', ')}.`,
              device: null, platform: null, agentVersion: null,
            };
          }
        }
        return {
          driver: new NativeMacComputerDriver(userId, chosenLive.deviceId),
          agentId: chosenLive.deviceId,
          status: `native Digby.app v${chosenLive.version} connected via live WebSocket (${chosenLive.deviceName})`,
          device: chosenLive.deviceName,
          platform: 'macos',
          agentVersion: chosenLive.version,
        };
      }
      return { driver: null, agentId: null, status: computerAgentStatus(null, opts?.platformHint), device: null, platform: null, agentVersion: null };
    }
    const nameOf = (a: IMessageAgentRow) => agentDisplayName(a);
    const capable = all.filter((a) => computerUseAvailable(a));

    // ── Task-text device guard (ticket d427c381) ─────────────────────────────
    // Prose may name the device ("… on example-lab-node-mbp1") while the `device`
    // param is omitted. Resolve the param-less default pick FIRST, then:
    //  • the text names exactly one paired device ≠ the default pick → auto-bind
    //    it (deviceAutoBound: the header renders the device line LOUD, so a
    //    caller can never again mistake another Mac's healthy capture for the
    //    named machine's);
    //  • the text names several paired devices → REFUSE with the list (an
    //    implicit pick could be the wrong machine — the mishap's exact shape);
    //  • the text names only the default pick, or nothing resolvable → the
    //    historical behavior byte-for-byte.
    // An explicit `target` param always wins over prose; the mismatch flag
    // (taskTextNamesOtherThanParam) still rides the selection so the header can
    // warn that the named machine was NOT the one driven.
    const rawNamed = taskText ? detectNamedDevices(String(taskText), all) : [];
    // Ticket f5e44851: deduplicate re-paired/stale rows sharing the same
    // physical deviceName/deviceId (preferring a capable row over a stale one)
    // so duplicate rows for one physical machine never read as several devices.
    const named: IMessageAgentRow[] = [];
    for (const row of rawNamed) {
      const idx = named.findIndex((existing) => isSamePhysicalDevice(existing, row));
      if (idx === -1) named.push(row);
      else if (!computerUseAvailable(named[idx]) && computerUseAvailable(row)) named[idx] = row;
    }
    // Ticket 7033a285 (2026-12-11): the MISMATCH disclosure is EXACT-mention
    // only — the task text must contain a paired device's full identifier
    // (word-boundary) that is not the driven one. A fuzzy hint word alone
    // ('is the mini online?') never cries mismatch; it still feeds `named`
    // for auto-bind / multi-name refusal above.
    const exactNamed = taskText ? detectExactNamedDevices(String(taskText), all) : [];
    let defaultPick: IMessageAgentRow | null = null;
    if (capable.length > 0) defaultPick = capable.find((a) => a.isDefault) ?? capable[0];

    if (!target && named.length > 1) {
      const names = named.map((a) => `'${nameOf(a)}'`).join(', ');
      return {
        driver: null, agentId: null,
        status: `the task names several paired devices (${names}) but no device parameter was set — name one exactly (device: '…').`,
        device: null, platform: null, agentVersion: null,
        taskTextNamedDevices: named.map(nameOf),
      };
    }

    if (!target && named.length === 1 && (!defaultPick || defaultPick.id !== named[0].id)) {
      const match = named[0];
      if (!computerUseAvailable(match)) {
        return {
          driver: null, agentId: match.id,
          status: `'${nameOf(match)}' (named in the task) cannot run computer use — ${computerAgentStatus(match)}`,
          device: nameOf(match), platform: agentPlatform(match), agentVersion: match.agentVersion || null,
          taskTextNamedDevices: [nameOf(match)],
        };
      }
      const live = matchLiveForRow(match);
      const sel: ComputerDriverSelection = {
        driver: new LocalComputerDriver(match.id),
        agentId: match.id,
        status: `${computerAgentStatus(match)}${live ? ' [native Digby.app WS]' : ''} [device auto-bound from the task text — pass device: '${nameOf(match)}' explicitly next time]`,
        device: nameOf(match),
        platform: agentPlatform(match),
        agentVersion: match.agentVersion || null,
        deviceAutoBound: true,
        taskTextNamedDevices: [nameOf(match)],
        prelogin: preloginInputFor(match),
        unattendedReady: unattendedReadyFor(match).state === 'ready',
        remoteAccess: remoteAccessReadyFor(match),
      };
      if (live) sel.driver = new NativeMacComputerDriver(userId, live.deviceId);
      return sel;
    }

    // Ticket 2d461d80 (2026-11-06): a device pin that is PRESENT but blank
    // ("", "   ") must REFUSE, never fall through to the default pick below.
    // The old guard `if (target && String(target).trim())` treated a
    // whitespace-only pin as "no pin at all", so the run drove the DEFAULT
    // device while the caller believed it had pinned one — and because no
    // target was resolved, neither deviceAutoBound nor the task-text MISMATCH
    // flag fired: a silent substitution with no disclosure anywhere in the
    // header. A caller that pinned a device and got another machine's frames
    // reads that as "the pin was ignored"; it must be a loud refusal instead.
    if (target !== undefined && target !== null && String(target).trim() === '') {
      return {
        driver: null, agentId: null,
        status: `the device parameter was set but empty — pass a device name (the paired devices are: ${all.map((a) => `'${nameOf(a)}'`).join(', ')}) or omit it to use the default.`,
        device: null, platform: null, agentVersion: null,
      };
    }

    if (target && String(target).trim()) {
      // cu-diag fix #6: fuzzy (normalized substring) matching + the
      // single-device carve-out; exact matches behave exactly as before.
      const m = matchDeviceTarget(all, String(target));
      if (m.kind === "ambiguous") {
        const names = m.candidates.map((a) => `'${nameOf(a)}'`).join(', ');
        return {
          driver: null, agentId: null,
          status: `'${target}' matches several paired devices (${names}) — name one exactly.`,
          device: null, platform: null, agentVersion: null,
        };
      }
      if (m.kind === "none") {
        const available = all.map((a) => `'${nameOf(a)}'`).join(', ');
        return {
          driver: null, agentId: null,
          status: `no paired device matches '${target}'. Paired devices: ${available}.`,
          device: null, platform: null, agentVersion: null,
        };
      }
      const match = m.device;
      const noteSuffix = m.note ? ` [${m.note}]` : '';
      // d427c381 mismatch disclosure: the task prose named a DIFFERENT paired
      // device than the explicit param drives — the header must say so, or a
      // caller skimming for the named machine's result reads the wrong one.
      // 7033a285: computed from EXACT whole-identifier mentions only, so a
      // label's shared tokens never drag its siblings into the warning.
      // f5e44851: (1) if `match` itself (or a duplicate physical row for it) IS
      // explicitly named in `exactNamed` (e.g. "on example-lab-node-mbp-3, SSH to
      // example-lab-node-mbp-1"), the caller intentionally named the driven machine
      // alongside a secondary host — no mismatch; (2) otherwise mask `match`'s
      // own matched spans (incl. separator variants) before checking other rows
      // and exclude duplicate physical rows sharing match.deviceName/deviceId.
      const matchExplicitlyNamed = exactNamed.some((d) => isSamePhysicalDevice(d, match));
      const otherNamed = matchExplicitlyNamed || !taskText
        ? []
        : (() => {
            const residual = maskDeviceOwnSpans(maskAddresses(String(taskText), all), match, all);
            const otherRows = all.filter((d) => !isSamePhysicalDevice(d, match));
            const seen = new Set<string>();
            const out: string[] = [];
            for (const d of detectExactNamedDevices(residual, otherRows)) {
              const name = nameOf(d);
              if (!seen.has(name)) {
                seen.add(name);
                out.push(name);
              }
            }
            return out;
          })();
      if (!computerUseAvailable(match)) {
        return {
          driver: null, agentId: match.id,
          status: `'${nameOf(match)}' cannot run computer use — ${computerAgentStatus(match)}${noteSuffix}`,
          device: nameOf(match), platform: agentPlatform(match), agentVersion: match.agentVersion || null,
          ...(otherNamed.length > 0 ? { taskTextNamesOtherThanParam: otherNamed } : {}),
        };
      }
      const live = matchLiveForRow(match);
      const sel: ComputerDriverSelection = {
        driver: new LocalComputerDriver(match.id),
        agentId: match.id,
        status: computerAgentStatus(match) + (live ? ' [native Digby.app WS]' : '') + noteSuffix,
        device: nameOf(match),
        platform: agentPlatform(match),
        agentVersion: match.agentVersion || null,
        ...(otherNamed.length > 0 ? { taskTextNamesOtherThanParam: otherNamed } : {}),
        prelogin: preloginInputFor(match),
        unattendedReady: unattendedReadyFor(match).state === 'ready',
        remoteAccess: remoteAccessReadyFor(match),
      };
      if (live) sel.driver = new NativeMacComputerDriver(userId, live.deviceId);
      return sel;
    }

    if (capable.length > 0) {
      let chosen: IMessageAgentRow | null = null;
      let chosenViaActive = false;
      if (capable.length > 1 && named.length === 0) {
        try {
          // Optional module (ships with desktop-sidebar browser parity) — load dynamically so
          // TypeScript and runtime degrade cleanly when desktop-sidebar-relay is not yet installed.
          const relayModPath = '../browser-agent/' + 'desktop-sidebar-relay';
          const relayMod = (await import(relayModPath)) as {
            getActiveClientContext?: (u: string, c?: string | null) => Promise<{ surface?: string; deviceName?: string } | null>;
          };
          const activeCtx = await relayMod.getActiveClientContext?.(userId, opts?.chatId ?? undefined);
          if (activeCtx?.surface === 'mac_app' && activeCtx.deviceName) {
            const m = matchDeviceTarget(capable, activeCtx.deviceName);
            if (m.kind === 'match' && !m.note) {
              chosen = m.device;
              chosenViaActive = true;
            }
          }
        } catch { /* best-effort active-device hint */ }
      }
      if (!chosen) chosen = capable.find((a) => a.isDefault) ?? capable[0];
      const suffix = all.length > 1
        ? (chosenViaActive ? ` [active device: '${nameOf(chosen)}']` : ` [device: '${nameOf(chosen)}']`)
        : '';
      const live = matchLiveForRow(chosen);
      const sel: ComputerDriverSelection = {
        driver: new LocalComputerDriver(chosen.id),
        agentId: chosen.id,
        status: computerAgentStatus(chosen) + (live ? ' [native Digby.app WS]' : '') + suffix,
        device: nameOf(chosen),
        platform: agentPlatform(chosen),
        agentVersion: chosen.agentVersion || null,
        prelogin: preloginInputFor(chosen),
        unattendedReady: unattendedReadyFor(chosen).state === 'ready',
        remoteAccess: remoteAccessReadyFor(chosen),
      };
      if (live) sel.driver = new NativeMacComputerDriver(userId, live.deviceId);
      return sel;
    }

    // None capable — per-device reasons, "too old" never hides another device.
    const perDevice = all.map((a) => `'${nameOf(a)}' ${computerAgentStatus(a)}`).join('; ');
    return { driver: null, agentId: null, status: `no capable device — ${perDevice}`, device: null, platform: null, agentVersion: null };
  } catch (e: any) {
    logger.warn(`computer driver: agent lookup failed: ${e?.message || e}`);
    return {
      driver: null,
      agentId: null,
      status: "unknown — could not check your paired devices (the lookup failed)",
      device: null,
      platform: null,
      agentVersion: null,
    };
  }
}

export class LocalComputerDriver implements ComputerDriver {
  constructor(private readonly agentId: string) {}

  /** 6e72d4f4 (2026-12-01): per-task capture-target override, set ONCE by the
   *  loop at session start (ComputerAgentInput.captureDisplay) and threaded
   *  into EVERY computer_screenshot dispatch. Mac agents ≥ 0.9.31 honor it
   *  (keyword / 1-based index / app-or-window name); older agents ignore
   *  unknown params, so the loop warns the model when it was set but the
   *  agent is too old. Never set on the Windows path (display-less). */
  captureDisplay?: string | number;

  /** cu-diag fix #9: Spotlight-armed state for the settle delay — set by
   *  Cmd+Space, consumed by the next Return, cleared by a click/open. */
  private spotlightArmed = false;

  /** Sleep before the post-action auto-screenshot (cu-diag fix #9). Pure
   *  timing — never touches the device. */
  private async settle(action: ComputerAction): Promise<void> {
    const ms = settleDelayMs(action, this.spotlightArmed);
    if (action.name === "key") {
      if (isSpotlightKey(action)) this.spotlightArmed = true;
      else if (/^(return|enter)$/i.test(String(action.key || "").trim())) this.spotlightArmed = false;
    } else if (
      action.name === "click" || action.name === "open" || action.name === "uia_invoke" || action.name === "paste" ||
      action.name === "click_element" || action.name === "press" || action.name === "set_value"
    ) {
      this.spotlightArmed = false;
    }
    if (ms > 0) await new Promise((r) => setTimeout(r, ms));
  }

  private async dispatch(
    method: string,
    params: Record<string, unknown>,
  ): Promise<any> {
    // minAgentVersion: computer_* commands must never be claimed by an agent
    // older than 0.3.2 (the macOS-26 JXA AppKit-bridging fix). Multi-device
    // fleets share one agentId — without the gate an old clone wins the Redis
    // LPOP race and crashes on unbridged CG symbols (seen live 2026-08-31).
    // capability (W1, 2026-09-25): broker-side claiming gate — a poller that
    // advertises a capability set WITHOUT 'computer' (none today, but the
    // handshake allows it) requeues instead of claiming; a legacy Mac (no
    // advertisement) claims everything as before.
    return agentBroker.dispatch(
      this.agentId,
      method,
      params,
      COMPUTER_OP_TIMEOUT_MS,
      {
        minAgentVersion: COMPUTER_DISPATCH_MIN_AGENT_VERSION,
        capability: "computer",
      },
    );
  }

  /** W3: UIA commands ride the stricter 0.9.0 gate — the macOS agent (0.5.x)
   *  must never claim them. Same capability field: the Windows agent
   *  advertises ['browser','computer']. */
  private async dispatchUia(
    method: string,
    params: Record<string, unknown>,
  ): Promise<any> {
    return agentBroker.dispatch(
      this.agentId,
      method,
      params,
      COMPUTER_OP_TIMEOUT_MS,
      {
        minAgentVersion: UIA_DISPATCH_MIN_AGENT_VERSION,
        capability: "computer",
      },
    );
  }

  /** Ticket 8f173260: `computer_paste` rides its own floor (Windows agent
   *  0.9.2, the build that ships the clipboard writer).
   *
   *  NOTE ON THE PLATFORM: the broker gate below is VERSION-only, and the
   *  macOS agent's version (0.9.x) clears a 0.9.2 floor — so this dispatch is
   *  NOT a macOS guard. The platform invariant lives one level up: the tool is
   *  offered to Windows only, and computer-loop.ts refuses an off-list `paste`
   *  before it ever reaches here (review finding, 2026-11-08). Do not restate
   *  that guarantee in this comment unless it is enforced in this file. */
  private async dispatchPaste(
    params: Record<string, unknown>,
  ): Promise<any> {
    return agentBroker.dispatch(
      this.agentId,
      "computer_paste",
      params,
      COMPUTER_OP_TIMEOUT_MS,
      {
        minAgentVersion: PASTE_DISPATCH_MIN_AGENT_VERSION,
        capability: "computer",
      },
    );
  }

  /** AGT-6: `computer_ax_action` rides its own floor — the first Mac agent
   *  that ships the digby-ax helper (availability.ts). An older clone on a
   *  multi-Mac account requeues it instead of failing on an unknown method;
   *  the loop never offers element actions to an older agent in the first
   *  place, so this is the belt to that braces. */
  private async dispatchAx(
    params: Record<string, unknown>,
  ): Promise<any> {
    return agentBroker.dispatch(
      this.agentId,
      "computer_ax_action",
      params,
      COMPUTER_OP_TIMEOUT_MS,
      {
        minAgentVersion: AX_ACTION_DISPATCH_MIN_AGENT_VERSION,
        capability: "computer",
      },
    );
  }

  private async takeScreenshot(
    action: ComputerAction["name"],
  ): Promise<ComputerObservation> {
    // 6e72d4f4: forward the per-task capture target on every screenshot —
    // unset (the historical path) sends no params, byte-identical.
    const r = await this.dispatch(
      "computer_screenshot",
      this.captureDisplay === undefined ? {} : { captureDisplay: this.captureDisplay },
    );
    return { ...r, action };
  }

  async execute(action: ComputerAction): Promise<ComputerObservation> {
    try {
      switch (action.name) {
        case "screenshot":
          return this.takeScreenshot("screenshot");
        case "click":
        case "type":
        case "key":
        case "scroll":
        case "open": {
          const params: Record<string, unknown> = {};
          if (action.name === "click") {
            if (typeof action.x !== "number" || typeof action.y !== "number") {
              return {
                ok: false,
                action: action.name,
                error:
                  "click requires x and y (image pixels of the last screenshot)",
              };
            }
            params.x = Math.round(action.x);
            params.y = Math.round(action.y);
            params.button = action.button === "right" ? "right" : "left";
            params.clicks = action.clicks === 2 ? 2 : 1;
          } else if (action.name === "type") {
            params.text = String(action.text || "");
          } else if (action.name === "key") {
            params.key = String(action.key || "");
            params.modifiers = Array.isArray(action.modifiers)
              ? action.modifiers
              : [];
          } else if (action.name === "scroll") {
            params.direction = action.direction === "up" ? "up" : "down";
            params.amount =
              typeof action.amount === "number" && action.amount > 0
                ? Math.round(action.amount)
                : 10;
            // v0.4.3 (ticket 4e4d56ff): optional target — the agent moves and
            // verifies the pointer at this image-pixel point before the wheel,
            // so the scroll hits the content the model aimed at.
            if (typeof action.x === "number" && typeof action.y === "number") {
              params.x = Math.round(action.x);
              params.y = Math.round(action.y);
            }
          } else {
            params.target = String(action.target || "");
          }
          const method = `computer_${action.name}`;
          const r: any = await this.dispatch(method, params);
          if (r && r.ok === false) {
            return { ...r, action: action.name };
          }
          // Input succeeded — auto-screenshot so the model sees the result,
          // after a short settle so the screen has rendered it (fix #9).
          try {
            await this.settle(action);
            return await this.takeScreenshot(action.name);
          } catch (shotErr: any) {
            // The action ran but the camera didn't — report the action's own
            // success and let the model decide whether to retry a screenshot.
            return {
              ok: true,
              action: action.name,
              error: `action succeeded but the follow-up screenshot failed: ${shotErr?.message || shotErr}`,
            };
          }
        }
        case "paste": {
          // Ticket 8f173260: long strings go over the CLIPBOARD, never the
          // keyboard. Typing a ~1500-char script corrupted one character and
          // the whole thing became a silent no-op (dispatch ct_bbdbd81c…);
          // a paste is one atomic insertion the console cannot autocomplete
          // into. Rides its own dispatch floor (Windows agent 0.9.2) — the
          // macOS agent has no clipboard action.
          const text = String(action.text ?? "");
          if (!text) {
            return {
              ok: false,
              action: action.name,
              error: "paste requires text",
            };
          }
          const r: any = await this.dispatchPaste({ text });
          if (r && r.ok === false) {
            return { ...r, action: action.name };
          }
          // Same contract as the other input actions: settle, then return a
          // fresh frame so the model SEES whether the paste landed.
          try {
            await this.settle(action);
            return await this.takeScreenshot(action.name);
          } catch (shotErr: any) {
            return {
              ok: true,
              action: action.name,
              error: `action succeeded but the follow-up screenshot failed: ${shotErr?.message || shotErr}`,
            };
          }
        }
        case "uia_tree": {
          // W3 (Windows 0.9.0): read the accessibility tree — a TEXT
          // observation, not a screenshot. Only the params are shaped here;
          // the result carries { ok, tree, text, node_count } straight from
          // the agent (the tree object is for future use; the loop feeds the
          // compact text linearization to the model). NO follow-up screenshot:
          // the agent does not send one, and the tree IS the observation —
          // appending a frame here would double the round-trip for nothing.
          const params: Record<string, unknown> = {
            root: action.root === "desktop" ? "desktop" : "foreground",
            max_depth: clampInt(action.max_depth, UIA_MAX_DEPTH_DEFAULT, UIA_MAX_DEPTH_MIN, UIA_MAX_DEPTH_MAX),
            max_nodes: clampInt(action.max_nodes, UIA_MAX_NODES_DEFAULT, UIA_MAX_NODES_MIN, UIA_MAX_NODES_MAX),
          };
          const r: any = await this.dispatchUia("computer_uia_tree", params);
          if (r && r.ok === false) {
            return { ...r, action: action.name };
          }
          // Normalize the success shape: keep tree/text/node_count as sent
          // (the agent's text is the contract), defaulting missing text so
          // the loop's model always gets something readable.
          // The SHIPPED Windows agent (windows-agent/src/commands.ts) names
          // these fields uiaText / uiaTreeData / uiaNodeCount — accept both
          // spellings, or a real agent's tree reaches the model as an empty
          // string. Backend-side on purpose: agents already installed in the
          // field must work without an update. (Public 2bc1ee4 / #111.)
          const uiaText =
            typeof r?.text === "string" ? r.text
              : typeof r?.uiaText === "string" ? r.uiaText
              : "";
          const uiaNodeCount =
            typeof r?.node_count === "number" ? r.node_count
              : typeof r?.uiaNodeCount === "number" ? r.uiaNodeCount
              : 0;
          const uiaTreeData = r?.tree ?? r?.uiaTreeData;
          return {
            ok: true,
            action: action.name,
            text: uiaText,
            node_count: uiaNodeCount,
            ...(uiaTreeData ? { tree: uiaTreeData } : {}),
            // Only if the agent (contrary to contract) sent a frame along —
            // never dispatch one ourselves for a read.
            ...(typeof r?.screenshotBase64 === "string"
              ? { screenshotBase64: r.screenshotBase64 }
              : {}),
          };
        }
        case "uia_invoke": {
          // W3 (Windows 0.9.0): activate a UIA element by runtime_id — the
          // reliable alternative to coordinate clicks in elevated-sibling
          // apps (UIPI eats synthetic clicks but UIA patterns go through).
          // Validation BEFORE dispatch (no agent round-trip for garbage).
          if (
            !Array.isArray(action.runtime_id) ||
            action.runtime_id.length === 0 ||
            !action.runtime_id.every((n) => typeof n === "number" && Number.isFinite(n))
          ) {
            return {
              ok: false,
              action: action.name,
              error:
                "uia_invoke requires runtime_id: a non-empty array of numbers (from a uia_tree observation)",
            };
          }
          const pattern =
            action.pattern === "toggle" ||
            action.pattern === "expand" ||
            action.pattern === "select" ||
            action.pattern === "focus" ||
            action.pattern === "set_value"
              ? action.pattern
              : "invoke";
          if (pattern === "set_value" && typeof action.text !== "string") {
            return {
              ok: false,
              action: action.name,
              error:
                "uia_invoke with pattern 'set_value' requires text (the value to set)",
            };
          }
          const params: Record<string, unknown> = {
            runtime_id: action.runtime_id.map((n) => Math.round(n as number)),
            pattern,
            ...(pattern === "set_value" ? { value: action.text } : {}),
          };
          const r: any = await this.dispatchUia("computer_uia_invoke", params);
          if (r && r.ok === false) {
            return { ...r, action: action.name };
          }
          // Input succeeded — the SAME auto-screenshot path as click/type/key/
          // scroll/open: the model must see the effect of its action.
          try {
            await this.settle(action);
            return await this.takeScreenshot(action.name);
          } catch (shotErr: any) {
            return {
              ok: true,
              action: action.name,
              error: `action succeeded but the follow-up screenshot failed: ${shotErr?.message || shotErr}`,
            };
          }
        }
        case "click_element":
        case "press":
        case "set_value":
          return await this.executeElementAction(action);
        default:
          return {
            ok: false,
            action: action.name,
            error: `action '${action.name}' is not dispatchable`,
          };
      }
    } catch (e: any) {
      return { ok: false, action: action.name, error: e?.message || String(e) };
    }
  }

  /**
   * AGT-6: act on a LABELLED element. The loop has already resolved the
   * model's id into `action.element` (elements.ts planElementAction).
   *
   *   macOS  → computer_ax_action {ref, action, expect, value?} — the agent
   *            re-resolves the element in the accessibility tree, checks it is
   *            still the same element, and performs AXPress / sets AXValue /
   *            focuses it / clicks its FRESH centre.
   *   Windows → computer_uia_invoke {runtime_id, pattern, value?} — the
   *            existing W3 UIA wire (same 0.9.0 floor).
   *
   * Coordinate fallback (only when the plan allows it and the element was on
   * the frame): a computer_click at the element's box centre in the image
   * pixels the model saw — the same click a coordinate action would have sent
   * — used when the element action is unsupported, the element moved, or an
   * older agent does not know computer_ax_action. set_value's fallback also
   * selects all and types, so the field ends up holding exactly the value.
   *
   * Like every input action: settle, then a fresh screenshot.
   */
  private async executeElementAction(action: ComputerAction): Promise<ComputerObservation> {
    const el = action.element;
    if (!el) {
      return {
        ok: false,
        action: action.name,
        error: `${action.name} could not be resolved to a labelled element — use an id from the latest list, or act by coordinates`,
      };
    }
    const value = action.name === "set_value" ? String(action.text ?? "") : undefined;
    let performed = false;
    let failure = "";
    let note: string | undefined;
    try {
      if (el.source === "ax" && el.ref && el.axAction) {
        const params: Record<string, unknown> = {
          ref: el.ref,
          action: el.axAction,
          expect: { role: el.role, ...(el.subrole ? { subrole: el.subrole } : {}), ...(el.name ? { title: el.name } : {}) },
          ...(value !== undefined ? { value } : {}),
          ...(el.axAction === "click" ? { button: el.button ?? "left", clicks: el.clicks ?? 1 } : {}),
        };
        const r: any = await this.dispatchAx(params);
        if (r && r.ok === false) failure = String(r.error || "the element action failed");
        else {
          performed = true;
          if (typeof r?.note === "string" && r.note) note = r.note;
        }
      } else if (el.source === "uia" && el.runtimeId && el.uiaPattern) {
        const r: any = await this.dispatchUia("computer_uia_invoke", {
          runtime_id: el.runtimeId,
          pattern: el.uiaPattern,
          ...(el.uiaPattern === "set_value" ? { value: value ?? "" } : {}),
        });
        if (r && r.ok === false) failure = String(r.error || "the UI Automation action failed");
        else performed = true;
      }
    } catch (e: any) {
      failure = e?.message || String(e);
    }

    if (!performed) {
      const pureCoordinatePlan = !el.axAction && !el.uiaPattern;
      if (!(el.centre && (el.coordinateFallback || pureCoordinatePlan))) {
        // Agent refusals ('AX_STALE: …', 'UIA_E_NOT_FOUND: …') reach the model verbatim.
        return { ok: false, action: action.name, error: failure || `${action.name} [${el.id}] could not be performed` };
      }
      const c = el.centre;
      const click: any = await this.dispatch("computer_click", {
        x: c.x,
        y: c.y,
        button: el.button === "right" ? "right" : "left",
        clicks: el.clicks === 2 ? 2 : 1,
      });
      if (click && click.ok === false) {
        return {
          ...click,
          action: action.name,
          error: `${failure ? `element action failed (${failure}); ` : ""}the click at element [${el.id}]'s centre (${c.x},${c.y}) failed too: ${click.error || "unknown error"}`,
        };
      }
      if (value !== undefined) {
        // Replace, don't append: select all in the now-focused field, then type.
        const selectAll: any = await this.dispatch("computer_key", { key: "a", modifiers: [el.source === "uia" ? "ctrl" : "cmd"] });
        const typed: any = selectAll && selectAll.ok === false ? selectAll : await this.dispatch("computer_type", { text: value });
        if (typed && typed.ok === false) {
          return { ...typed, action: action.name, error: `clicked element [${el.id}] but typing the value failed: ${typed.error || "unknown error"}` };
        }
      }
      note = pureCoordinatePlan
        ? `clicked element [${el.id}] at its centre (${c.x},${c.y})`
        : `${failure ? `element action unavailable (${failure.slice(0, 200)}) — ` : ""}clicked element [${el.id}] at its centre (${c.x},${c.y}) instead${value !== undefined ? " and typed the value" : ""}`;
    }

    try {
      await this.settle(action);
      const shot = await this.takeScreenshot(action.name);
      return note ? { ...shot, actionNote: note } : shot;
    } catch (shotErr: any) {
      return {
        ok: true,
        action: action.name,
        ...(note ? { actionNote: note } : {}),
        error: `action succeeded but the follow-up screenshot failed: ${shotErr?.message || shotErr}`,
      };
    }
  }
}

/**
 * Native macOS Digby.app Computer Driver (Digby Live Phase 1).
 *
 * Dispatches actions over Redis Pub/Sub straight down Digby.app's live
 * persistent WebSocket (`wss://<host>/api/digby/desktop-live/ws`).
 * Each input action executes in-process in Swift (`ScreenCaptureKit` +
 * `SecureFieldMask` + `AccessibilityEngine` + `DesktopActuator`) and returns
 * the action outcome + visually settled redacted JPEG + AX elements in ONE
 * single round-trip.
 */
export class NativeMacComputerDriver implements ComputerDriver {
  constructor(
    private readonly userId: string,
    private readonly deviceId: string,
  ) {}

  captureDisplay?: string | number;

  async execute(action: ComputerAction): Promise<ComputerObservation> {
    try {
      const payload: Record<string, unknown> = {
        name: action.name,
        ...(this.captureDisplay !== undefined ? { captureDisplay: this.captureDisplay } : {}),
        ...(action.mode ? { mode: action.mode } : {}),
      };

      switch (action.name) {
        case "screenshot":
          break;
        case "click":
          if (typeof action.x !== "number" || typeof action.y !== "number") {
            return { ok: false, action: action.name, error: "click requires x and y (image pixels)" };
          }
          payload.x = Math.round(action.x);
          payload.y = Math.round(action.y);
          payload.button = action.button === "right" ? "right" : "left";
          payload.clicks = action.clicks === 2 ? 2 : 1;
          break;
        case "hover":
          if (typeof action.x !== "number" || typeof action.y !== "number") {
            return { ok: false, action: action.name, error: "hover requires x and y (image pixels)" };
          }
          payload.x = Math.round(action.x);
          payload.y = Math.round(action.y);
          break;
        case "drag":
          if (
            typeof action.x !== "number" ||
            typeof action.y !== "number" ||
            typeof action.toX !== "number" ||
            typeof action.toY !== "number"
          ) {
            return { ok: false, action: action.name, error: "drag requires x, y, toX, and toY" };
          }
          payload.x = Math.round(action.x);
          payload.y = Math.round(action.y);
          payload.toX = Math.round(action.toX);
          payload.toY = Math.round(action.toY);
          break;
        case "path":
          if (!Array.isArray(action.points) || action.points.length < 2) {
            return { ok: false, action: action.name, error: "path requires at least 2 points" };
          }
          payload.points = action.points.map((p) => ({ x: Math.round(p.x), y: Math.round(p.y) }));
          break;
        case "type":
          payload.text = String(action.text || "");
          break;
        case "key":
          payload.key = String(action.key || "");
          payload.modifiers = Array.isArray(action.modifiers) ? action.modifiers : [];
          break;
        case "hold":
          payload.key = String(action.key || "");
          payload.seconds = typeof action.seconds === "number" ? action.seconds : 0.5;
          payload.modifiers = Array.isArray(action.modifiers) ? action.modifiers : [];
          break;
        case "scroll":
          payload.direction = action.direction === "up" ? "up" : "down";
          payload.amount = typeof action.amount === "number" && action.amount > 0 ? Math.round(action.amount) : 10;
          if (typeof action.x === "number" && typeof action.y === "number") {
            payload.x = Math.round(action.x);
            payload.y = Math.round(action.y);
          }
          break;
        case "open":
          payload.target = String(action.target || "");
          break;
        case "window":
          if (
            typeof action.x !== "number" ||
            typeof action.y !== "number" ||
            typeof action.width !== "number" ||
            typeof action.height !== "number"
          ) {
            return { ok: false, action: action.name, error: "window requires x, y, width, and height" };
          }
          payload.x = Math.round(action.x);
          payload.y = Math.round(action.y);
          payload.width = Math.round(action.width);
          payload.height = Math.round(action.height);
          if (action.app) payload.app = String(action.app);
          break;
        case "annotate":
          if (action.op) payload.op = String(action.op);
          if (action.annotationId) payload.id = String(action.annotationId);
          if (typeof action.x === "number") payload.x = Math.round(action.x);
          if (typeof action.y === "number") payload.y = Math.round(action.y);
          if (typeof action.width === "number") payload.width = Math.round(action.width);
          if (typeof action.height === "number") payload.height = Math.round(action.height);
          if (typeof action.toX === "number") payload.toX = Math.round(action.toX);
          if (typeof action.toY === "number") payload.toY = Math.round(action.toY);
          if (typeof action.text === "string") payload.text = action.text;
          if (Array.isArray(action.items)) payload.items = action.items;
          if (typeof action.stepNumber === "number") payload.stepNumber = action.stepNumber;
          if (typeof action.ttlSeconds === "number") payload.ttlSeconds = action.ttlSeconds;
          break;
        case "show_numbers":
          if (typeof action.ttlSeconds === "number") payload.ttlSeconds = action.ttlSeconds;
          break;
        case "inspect":
          if (typeof action.x !== "number" || typeof action.y !== "number") {
            return { ok: false, action: action.name, error: "inspect requires x and y (image pixels)" };
          }
          payload.x = Math.round(action.x);
          payload.y = Math.round(action.y);
          if (typeof action.width === "number") payload.width = Math.round(action.width);
          if (typeof action.height === "number") payload.height = Math.round(action.height);
          if (typeof action.zoom === "number") payload.zoom = action.zoom;
          break;
        case "click_element":
        case "press":
        case "set_value": {
          const el = action.element;
          if (!el) {
            return { ok: false, action: action.name, error: `${action.name} requires a resolved element` };
          }
          if (el.source === "ax" && el.ref && el.axAction) {
            payload.name = "ax_action";
            payload.ref = el.ref;
            payload.axAction = el.axAction;
            payload.expect = {
              role: el.role,
              ...(el.subrole ? { subrole: el.subrole } : {}),
              ...(el.name ? { title: el.name } : {}),
            };
            if (action.name === "set_value") {
              payload.value = String(action.text ?? "");
            }
          } else if (el.centre) {
            payload.name = "click";
            payload.x = el.centre.x;
            payload.y = el.centre.y;
            payload.button = el.button === "right" ? "right" : "left";
            payload.clicks = el.clicks === 2 ? 2 : 1;
          } else {
            return { ok: false, action: action.name, error: `element [${el.id}] has neither AX ref nor coordinates` };
          }
          break;
        }
        default:
          return { ok: false, action: action.name, error: `action '${action.name}' is not dispatchable on macos-native` };
      }

      const res = await dispatchDesktopLiveCommand(this.userId, this.deviceId, payload, COMPUTER_OP_TIMEOUT_MS);
      return {
        ...(res as unknown as ComputerObservation),
        ok: Boolean(res?.ok),
        action: action.name,
      };
    } catch (e: any) {
      return { ok: false, action: action.name, error: e?.message || String(e) };
    }
  }

  /** Speculative cursor pre-glide: glides only Digby's non-mutating visual
   *  pointer overlay and self-dodges the floating pill toward `(x, y)` while
   *  Tier 2 confirmation or verification finishes. Never throws. */
  async sendTargetPreview(x: number, y: number): Promise<void> {
    try {
      await dispatchDesktopLiveCommand(
        this.userId,
        this.deviceId,
        { name: "target_preview", x: Math.round(x), y: Math.round(y), includeScreenshot: false },
        3_000,
      );
    } catch {
      // Best-effort speculative visual cue only
    }
  }

  /** Pop Digby.app's isolated non-focusable 320×180 cropped visual ApprovalCard
   *  (`⌘⇧↵` Allow once / Deny) for Tier 2 sensitive actions. Fails closed to
   *  `approved: false` on timeout, disconnect, or malformed response. */
  async requestApproval(opts: {
    title: string;
    detail: string;
    targetLabel?: string;
    x?: number;
    y?: number;
    timeoutSeconds?: number;
  }): Promise<{ approved: boolean; error?: string }> {
    const timeoutSeconds = Math.max(6, Math.min(60, opts.timeoutSeconds ?? 24));
    try {
      const res = await dispatchDesktopLiveCommand(
        this.userId,
        this.deviceId,
        {
          name: "approval_card",
          title: opts.title,
          detail: opts.detail,
          ...(opts.targetLabel ? { targetLabel: opts.targetLabel } : {}),
          ...(typeof opts.x === "number" ? { x: Math.round(opts.x) } : {}),
          ...(typeof opts.y === "number" ? { y: Math.round(opts.y) } : {}),
          timeoutSeconds,
          includeScreenshot: false,
        },
        (timeoutSeconds + 6) * 1000,
      );
      return { approved: Boolean(res?.ok && (res as Record<string, unknown>).approved === true) };
    } catch (e: any) {
      return { approved: false, error: e?.message || String(e) };
    }
  }
}

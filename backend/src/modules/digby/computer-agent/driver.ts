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
import { remoteAccessReadyFor, RemoteAccessVerdict } from "../imessage/remote-access-verdict";
import { ComputerAction, ComputerDriver, ComputerObservation } from "./types";
import {
  computerAgentStatus,
  computerUseAvailable,
  MIN_COMPUTER_VERSION,
  UIA_DISPATCH_MIN_AGENT_VERSION,
  PASTE_DISPATCH_MIN_AGENT_VERSION,
  type DesktopPlatformHint,
} from "./availability";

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
// bar on examplelabtenant-mbp1") while omitting the `device` param — the natural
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

const ID_END = "(?![a-z0-9]|[-_]\\s*[a-z0-9]|\\.[a-z0-9])";
const ID_START = "(?<![a-z0-9])(?<![a-z0-9]\\s*[-_])(?<![a-z0-9]\\.)";

/** Whole-identifier regex source (case-insensitive) supporting verbatim,
 *  separator-variant, and compact spellings while guarding against longer
 *  sibling device labels. */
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

/** True when two paired agent rows represent the SAME physical machine:
 *  same row id, same non-empty deviceId, or (only when at least one row lacks
 *  a deviceId) same normalized non-generic deviceName ignoring `.local`. Two
 *  distinct physical machines with DIFFERENT non-empty deviceIds are never
 *  collapsed just for sharing a default hostname like "MacBook Pro". */
function isSamePhysicalDevice(
  a: { id: string; deviceName?: string | null; deviceId?: string | null },
  b: { id: string; deviceName?: string | null; deviceId?: string | null },
): boolean {
  if (a.id === b.id) return true;
  const aDevId = String(a.deviceId || "").trim().toLowerCase();
  const bDevId = String(b.deviceId || "").trim().toLowerCase();
  if (aDevId && bDevId) return aDevId === bDevId;
  const aDevName = normalizeDeviceName(String(a.deviceName || "").replace(/\.local$/i, ""));
  const bDevName = normalizeDeviceName(String(b.deviceName || "").replace(/\.local$/i, ""));
  if ((!aDevId || !bDevId) && aDevName && bDevName && aDevName === bDevName && !COMMON_NOUNS.has(aDevName)) {
    return true;
  }
  return false;
}

/** Zero-width guards for `field` against every OTHER device's label /
 *  deviceName that is this field plus a continuation ('Office Box' + ' 2')
 *  or prefix ('Office ' + 'Box'), including separator-variant forms such as
 *  'office-lab-mbp-3' vs 'mbp-3' written as 'office lab mbp 3' (ticket f5e44851). */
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

/** Address-aware mask: blank URLs, paths, backticked code/commands, and local
 *  hostnames to same-length spaces before device-name detection. */
function maskAddresses<T extends { id?: string | null; label: string; deviceName?: string | null; deviceId?: string | null }>(text: string, all: T[]): string {
  const blank = (s: string) => " ".repeat(s.length);
  const noLinks = text
    .replace(/\]\([^()]*?(?:"[^"]*"|'[^']*')?\s*\)/g, blank)
    .replace(/```[\s\S]*?```/g, blank)
    .replace(/`[^`\r\n]+`/g, blank);
  const fields = all.flatMap((d) => [d.label, d.deviceName]);
  const idFields = all.flatMap((d) => [d.label, d.deviceName, d.id, d.deviceId]);
  const isLabel = (s: string) => s.length > 0 && idFields.some((g) => normalizeDeviceName(String(g || "")) === normalizeDeviceName(s));
  const hasId = all.length > 0 && idFields.some((g) => String(g || "").trim());
  const isNum = (s: string) => /^\d+(?:\.\d+)?%?$/.test(s);
  const strip = (w: string) => w.replace(/^[^a-z0-9]+|[^a-z0-9]+$/gi, "");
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
 * word boundary, raw or separator-variant or compact; never a bare substring)?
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
    if (COMMON_NOUNS.has(needle.trim().toLowerCase()) || COMMON_NOUNS.has(n)) return false;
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
 *  1. FIELD-IN-TEXT — exact whole identifier (Pass 1, via detectExactNamedDevices).
 *  2. WORD-AS-HINT — remaining non-address prose words (≥3 chars) resolved
 *     against distinguishable fields (label + deviceName sans '.local').
 * Returns at most one entry per device, in fleet order.
 */
export function detectNamedDevices<T extends { id: string; label: string; deviceName?: string | null; deviceId?: string | null }>(
  taskText: string | null | undefined,
  all: T[],
): T[] {
  const raw = String(taskText || "");
  if (!raw.trim() || all.length === 0) return [];
  const text = maskAddresses(raw, all);
  const exact = detectExactNamedDevices(text, all);
  const named = new Set<string>(exact.map((d) => d.id));
  let residual = text;
  for (const d of exact) {
    for (const field of [d.label, d.deviceName, d.id, d.deviceId]) {
      const f = String(field || "").trim();
      if (!f) continue;
      const pat = deviceIdentifierPattern(f, whitespaceNeighbors(all, d, f));
      if (pat) residual = residual.replace(new RegExp(pat, "gi"), " ");
    }
  }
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
   *  explicit `device` param drives — the header warns about the mismatch. */
  taskTextNamesOtherThanParam?: string[];
  /** Ticket c468f922 (2026-10-28): the PRE-LOGIN INPUT capability of the
   *  selected device — can it be typed into while no user session exists, and
   *  is it sitting at a lock/login screen RIGHT NOW. Present on every path
   *  that selects a device; absent when no device was selected at all.
   *  `blockedNow: true` means a dispatch must fail fast (see
   *  imessage/prelogin-capability.ts) instead of burning the run. */
  prelogin?: PreloginInputCapability;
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
    if (all.length === 0) {
      return { driver: null, agentId: null, status: computerAgentStatus(null, opts?.platformHint), device: null, platform: null, agentVersion: null };
    }
    const nameOf = (a: IMessageAgentRow) => agentDisplayName(a);
    const capable = all.filter((a) => computerUseAvailable(a));

    // ── Task-text device guard (ticket d427c381) ─────────────────────────────
    // Prose may name the device ("… on examplelabtenant-mbp1") while the `device`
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
      return {
        driver: new LocalComputerDriver(match.id),
        agentId: match.id,
        status: `${computerAgentStatus(match)} [device auto-bound from the task text — pass device: '${nameOf(match)}' explicitly next time]`,
        device: nameOf(match),
        platform: agentPlatform(match),
        agentVersion: match.agentVersion || null,
        deviceAutoBound: true,
        taskTextNamedDevices: [nameOf(match)],
        prelogin: preloginInputFor(match),
        remoteAccess: remoteAccessReadyFor(match),
      };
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
      // f5e44851: (1) if `match` itself (or a duplicate physical row for it) IS
      // explicitly named in `exactNamed` (e.g. "on office-lab-mbp-3, SSH to
      // office-lab-mbp-1"), the caller intentionally named the driven machine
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
      return {
        driver: new LocalComputerDriver(match.id),
        agentId: match.id,
        status: computerAgentStatus(match) + noteSuffix,
        device: nameOf(match),
        platform: agentPlatform(match),
        agentVersion: match.agentVersion || null,
        ...(otherNamed.length > 0 ? { taskTextNamesOtherThanParam: otherNamed } : {}),
        prelogin: preloginInputFor(match),
        remoteAccess: remoteAccessReadyFor(match),
      };
    }

    if (capable.length > 0) {
      const chosen = capable.find((a) => a.isDefault) ?? capable[0];
      const suffix = all.length > 1 ? ` [device: '${nameOf(chosen)}']` : '';
      return {
        driver: new LocalComputerDriver(chosen.id),
        agentId: chosen.id,
        status: computerAgentStatus(chosen) + suffix,
        device: nameOf(chosen),
        platform: agentPlatform(chosen),
        agentVersion: chosen.agentVersion || null,
        prelogin: preloginInputFor(chosen),
        remoteAccess: remoteAccessReadyFor(chosen),
      };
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

  private async takeScreenshot(
    action: ComputerAction["name"],
  ): Promise<ComputerObservation> {
    const r = await this.dispatch("computer_screenshot", {});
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
          // AGT-6: the shipped Windows agent (commands.ts) names these fields
          // uiaText / uiaTreeData / uiaNodeCount — accept both spellings, or a
          // real agent's tree reaches the model as an empty string.
          const uiaText = typeof r?.text === "string" ? r.text : typeof r?.uiaText === "string" ? r.uiaText : "";
          const uiaCount = typeof r?.node_count === "number" ? r.node_count : typeof r?.uiaNodeCount === "number" ? r.uiaNodeCount : 0;
          const uiaTreeData = r?.tree ?? r?.uiaTreeData;
          return {
            ok: true,
            action: action.name,
            text: uiaText,
            node_count: uiaCount,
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
        const r: any = await this.dispatch("computer_ax_action", params);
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

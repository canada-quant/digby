/**
 * statcard-spec — the ONE schema for an inline stat card in a chat answer
 * (feedback ticket 36d1f586: the owner's in-chat RPG combat — per-combatant
 * name/role/level, an HP bar, labelled resource bars with an over-cap alert
 * state, stat tiles, secondary numbers, a whose-turn line, and tappable
 * action buttons that post their label as the user's next message).
 *
 * WHAT THE MODEL EMITS (a fenced ```statcard block containing JSON):
 *
 *   ```statcard
 *   {
 *     "title": "Round 4 — the breached gate",
 *     "turn": "Ruby Rose",
 *     "combatants": [
 *       {
 *         "name": "Ruby Rose",
 *         "role": "Huntress",
 *         "level": 7,
 *         "hp": { "value": 58, "max": 100 },
 *         "resources": [ { "label": "Fullness", "value": 124, "max": 100 } ],
 *         "stats": [ { "label": "Def", "value": 14 },
 *                    { "label": "Spd", "value": 22 },
 *                    { "label": "Dmg", "value": 31 } ],
 *         "numbers": [ { "label": "Weight", "value": "62 kg" } ],
 *         "actions": [ { "label": "Crescent slash" } ]
 *       }
 *     ],
 *     "actions": [ { "label": "Strike the alpha" }, { "label": "Reload and retreat" } ]
 *   }
 *   ```
 *
 * Lenient aliases on purpose (models drift; the same rationale as
 * chart-spec.ts: a strict-only parser turns a small deviation into "the card
 * didn't render" — the exact complaint that produced this ticket). We accept
 * `units` / `characters` / `fighters` / `party` for `combatants`, `health`
 * for `hp`, `bars` / `meters` for `resources`, `tiles` for `stats`,
 * `secondary` / `details` for `numbers`, `buttons` / `options` for `actions`,
 * `whoseTurn` / `active` for `turn`, `[value, max]` arrays or bare numbers
 * for bars, shorthand `{ "Def": 14 }` objects for `stats` / `numbers`, and
 * both plain strings and `{ "label": "…" }` objects for actions. A root that
 * is a single combatant (`{ "name": … }` with no combatants array) parses as
 * a one-combatant card.
 *
 * FAIL-SAFE CONTRACT (mirrors chart-spec/mermaid-fence): parseStatCardSpec
 * NEVER throws. Anything it cannot render returns ok:false plus a one-line
 * reason; the renderer then shows the reason AND the raw source in the
 * ordinary code block (the mermaid error phase), so a bad spec can never
 * break the bubble or hide the model's intent. One invalid combatant fails
 * the whole card — never render a partial roster (the "never render a lie"
 * rule).
 *
 * SECURITY: this module only ever produces strings and finite numbers. There
 * is no HTML, no SVG source, and no script from the model — the renderer
 * builds every element itself and React escapes every string. Action labels
 * are extra sensitive (they are posted as the USER's next message), so
 * sanitizeStatCardAction strips control characters and caps their length.
 */

export interface StatCardBar {
  label: string;
  /** Current value, kept verbatim (a negative HP stays negative — honest). */
  value: number;
  max: number;
}

export interface StatCardTile {
  label: string;
  /** Tiles carry display values (numbers already stringified). */
  value: string;
}

export interface StatCardCombatant {
  name: string;
  role?: string;
  level?: number;
  hp?: StatCardBar;
  resources: StatCardBar[];
  stats: StatCardTile[];
  numbers: StatCardTile[];
  /** Per-combatant actions render inside this combatant's block. */
  actions: string[];
}

export interface StatCardSpec {
  title?: string;
  /** Whose turn it is — also highlights the matching combatant block. */
  turn?: string;
  combatants: StatCardCombatant[];
  /** Card-level actions render in the card footer. */
  actions: string[];
}

export type StatCardParseResult =
  | { ok: true; spec: StatCardSpec }
  | { ok: false; reason: string };

/** Hard cap on the fenced block we are willing to parse (a truncated stream). */
export const MAX_SPEC_CHARS = 20_000;
/** Combatants per card — a combat scene is a handful of parties, not a roster. */
export const MAX_COMBATANTS = 12;
/** Labelled resource bars per combatant, beyond HP (Fullness, MP, Stamina…). */
export const MAX_BARS = 4;
/** Stat tiles per combatant (Def / Spd / Dmg …). */
export const MAX_TILES = 6;
/** Secondary numbers per combatant (Weight, Fat gained …). */
export const MAX_NUMBERS = 8;
/** Action buttons per site (card footer and each combatant block). */
export const MAX_ACTIONS = 8;
/** An action label becomes the USER's next message — keep it short. */
export const MAX_ACTION_CHARS = 160;

/** Root keys a combatants array hides behind (checked in this order). */
const COMBATANT_KEYS: readonly string[] = ['combatants', 'units', 'characters', 'fighters', 'party'];

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Trim + length-cap a model-provided label. Never returns markup-bearing data. */
function text(v: unknown, max: number): string | undefined {
  if (typeof v === 'string') {
    const s = v.trim();
    if (!s) return undefined;
    if (s.length > max) {
      let cut = s.slice(0, max - 1);
      // Never end on a split surrogate pair — a lone high surrogate renders
      // as U+FFFD (review NIT-3).
      const last = cut.charCodeAt(cut.length - 1);
      if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
      return `${cut}…`;
    }
    return s;
  }
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return undefined;
}

/** Numeric coercion — accepts numbers and numeric strings, rejects everything else. */
function num(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') {
    const s = v.trim().replace(/,/g, '');
    if (!s) return null;
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * An action button's label is POSTED AS THE USER'S NEXT MESSAGE, so it gets
 * the strictest sanitation in this module: control characters (C0, DEL and
 * the C1 range — newlines and NEL included) stripped to spaces, whitespace
 * collapsed, trimmed, length-capped. null when nothing usable remains — the
 * button is dropped, never rendered empty, and never allowed to smuggle a
 * multi-line payload into the composer.
 */
export function sanitizeStatCardAction(label: unknown): string | null {
  if (typeof label !== 'string') return null;
  const cleaned = label
    .replace(/[\u0000-\u001f\u007f\u0080-\u009f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  if (cleaned.length > MAX_ACTION_CHARS) {
    let cut = cleaned.slice(0, MAX_ACTION_CHARS - 1);
    // Never end on a split surrogate pair — this string is POSTED as the
    // user's message, so a lone high surrogate would reach the server as
    // U+FFFD (same guard as text(); cross-review NIT).
    const last = cut.charCodeAt(cut.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
    return `${cut}…`;
  }
  return cleaned;
}

/** A bar's fill percent for the renderer, clamped to 0..100. Rounded to a
 *  whole number: (58/100)*100 lands on 57.99999999999999 in IEEE 754, and a
 *  width like that is a geometry tell no bar should carry. */
export function barPercent(bar: StatCardBar): number {
  if (!(bar.max > 0)) return bar.value > 0 ? 100 : 0;
  const pct = (bar.value / bar.max) * 100;
  return Math.round(Math.max(0, Math.min(100, pct)));
}

/** True when a bar is past its cap — the renderer's alert (over-cap) state. */
export function isBarOverCap(bar: StatCardBar): boolean {
  return bar.value > bar.max;
}

/** True at a quarter-fill or below (a dying HP pool renders in the alert tone). */
export function isBarLow(bar: StatCardBar): boolean {
  if (!(bar.max > 0)) return false;
  return bar.value / bar.max <= 0.25;
}

/** Compact numeric text: integers plain, decimals trimmed to ≤2 places. */
function trimZeros(n: number): string {
  if (Number.isInteger(n)) return String(n);
  return String(Math.round(n * 100) / 100);
}

/** The bar's numeric readout, e.g. `58/100` — never a computed lie. */
export function formatBarNumbers(bar: StatCardBar): string {
  return `${trimZeros(bar.value)}/${trimZeros(bar.max)}`;
}

/** The level chip's text, e.g. `Lv 7`. */
export function formatLevel(level: number): string {
  return `Lv ${trimZeros(level)}`;
}

/**
 * One bar from any accepted shape: `{value, max}` (aliases `cur` / `current`,
 * `cap`), `[value, max]`, or a bare number (max defaults to 100 — an HP
 * stated without a pool size means a percentage pool). The value stays
 * verbatim (negatives included); only the visual fill is clamped by
 * barPercent. Returns null when the value or max is unusable.
 */
function parseBar(raw: unknown, fallbackLabel: string): StatCardBar | null {
  if (isPlainObject(raw)) {
    const value = num(raw.value ?? raw.current ?? raw.cur);
    if (value === null) return null;
    const max = num(raw.max ?? raw.cap);
    if (max === null || max <= 0) return null;
    return { label: text(raw.label, 40) ?? fallbackLabel, value, max };
  }
  if (Array.isArray(raw)) {
    if (raw.length < 2) return null;
    const value = num(raw[0]);
    const max = num(raw[1]);
    if (value === null || max === null || max <= 0) return null;
    return { label: fallbackLabel, value, max };
  }
  const value = num(raw);
  if (value === null) return null;
  return { label: fallbackLabel, value, max: 100 };
}

/** Labelled tiles from arrays of `{label, value}` / `[label, value]` or a shorthand object. */
function parseTiles(raw: unknown, maxCount: number, maxLabel: number, maxValue: number): StatCardTile[] {
  const out: StatCardTile[] = [];
  const push = (label: unknown, value: unknown) => {
    if (out.length >= maxCount) return;
    const l = text(label, maxLabel);
    if (!l) return;
    const v = text(value, maxValue);
    if (v === undefined) return;
    out.push({ label: l, value: v });
  };
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (Array.isArray(item)) {
        if (item.length >= 2) push(item[0], item[1]);
      } else if (isPlainObject(item)) {
        push(item.label ?? item.name, item.value);
      }
    }
  } else if (isPlainObject(raw)) {
    for (const [k, v] of Object.entries(raw)) push(k, v);
  }
  return out;
}

/** Action labels: strings or `{label}` objects, sanitized + deduped + capped. */
function parseActions(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const label = sanitizeStatCardAction(
      typeof item === 'string' ? item : isPlainObject(item) ? (item.label ?? item.text) : null,
    );
    if (!label) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (out.length < MAX_ACTIONS) out.push(label);
  }
  return out;
}

function pick(root: Record<string, unknown>, keys: readonly string[]): unknown {
  for (const key of keys) {
    const v = root[key];
    if (v !== undefined && v !== null) return v;
  }
  return undefined;
}

/** One combatant. Name is required; everything else is optional. */
function parseCombatant(raw: unknown): StatCardCombatant | null {
  if (!isPlainObject(raw)) {
    return null;
  }
  const name = text(raw.name, 80);
  if (!name) return null;
  const role = text(pick(raw, ['role', 'class', 'archetype']), 60);
  const levelNum = num(pick(raw, ['level', 'lvl']));
  const level = levelNum === null ? undefined : levelNum;
  const hpRaw = pick(raw, ['hp', 'health']);
  const hp = hpRaw === undefined ? null : parseBar(hpRaw, 'HP');
  const barsRaw = pick(raw, ['resources', 'bars', 'meters']);
  const resources: StatCardBar[] = [];
  if (Array.isArray(barsRaw)) {
    for (const barRaw of barsRaw) {
      if (resources.length >= MAX_BARS) break;
      const bar = parseBar(barRaw, '');
      if (!bar || !bar.label) continue; // a resource bar without a label is unusable
      resources.push(bar);
    }
  }
  const stats = parseTiles(pick(raw, ['stats', 'tiles']), MAX_TILES, 40, 24);
  const numbers = parseTiles(pick(raw, ['numbers', 'secondary', 'details']), MAX_NUMBERS, 40, 60);
  const actions = parseActions(pick(raw, ['actions', 'buttons', 'options']));
  return { name, role, level, hp: hp ?? undefined, resources, stats, numbers, actions };
}

/** The JSON parse error as one short line for the fallback note (never a stack). */
function shortJsonError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? '');
  const first = raw.split('\n').map((l) => l.trim()).find(Boolean) || 'the block is not valid JSON';
  return first.length > 200 ? `${first.slice(0, 197)}…` : first;
}

/**
 * Parse a ```statcard fence body. NEVER THROWS — every failure is
 * `{ ok:false, reason }` and the renderer degrades to the ordinary code
 * block with the reason (the mermaid error-phase contract).
 */
export function parseStatCardSpec(source: string): StatCardParseResult {
  let root: unknown;
  try {
    const trimmed = (source || '').trim();
    if (!trimmed) return { ok: false, reason: 'the stat card block is empty' };
    if (trimmed.length > MAX_SPEC_CHARS) {
      return { ok: false, reason: `the stat card block is longer than ${MAX_SPEC_CHARS} characters` };
    }
    root = JSON.parse(trimmed);
  } catch (err) {
    return { ok: false, reason: shortJsonError(err) };
  }
  if (!isPlainObject(root)) {
    return { ok: false, reason: 'a stat card must be a JSON object' };
  }

  // A single combatant at the root (no combatants array) is a one-combatant card.
  const combatantsRaw = pick(root, COMBATANT_KEYS);
  const single = combatantsRaw === undefined && root.name !== undefined;
  const listRaw = single ? [root] : combatantsRaw;

  if (!Array.isArray(listRaw) || listRaw.length === 0) {
    return { ok: false, reason: 'the stat card has no combatants' };
  }
  if (listRaw.length > MAX_COMBATANTS) {
    return { ok: false, reason: `more than ${MAX_COMBATANTS} combatants (the cap is ${MAX_COMBATANTS})` };
  }

  const combatants: StatCardCombatant[] = [];
  for (let i = 0; i < listRaw.length; i++) {
    const combatant = parseCombatant(listRaw[i]);
    if (!combatant) {
      return { ok: false, reason: `combatant #${i + 1} is unusable (a name is required)` };
    }
    combatants.push(combatant);
  }
  // A card with names but zero content anywhere is a lie of a different kind.
  const hasContent = combatants.some(
    (c) => c.hp || c.resources.length > 0 || c.stats.length > 0 || c.numbers.length > 0 || c.actions.length > 0,
  );
  if (!hasContent && !single && listRaw.length > 0) {
    return { ok: false, reason: 'the stat card has no bars, stats, numbers, or actions' };
  }

  const title = text(root.title, 120);
  const turn = text(pick(root, ['turn', 'whoseTurn', 'active']), 80);
  const actions = parseActions(pick(root, ['actions', 'buttons', 'options']));

  return { ok: true, spec: { title, turn, combatants, actions } };
}

/**
 * statcard-spec — pure parser for inline ```statcard JSON blocks (ticket 36d1f586).
 * Exact parity with frontend/lib/statcard-spec.ts (including C1 sanitization,
 * surrogate-safe truncation, lenient aliases, and fail-safe contract).
 */

export interface StatCardBar {
  label: string;
  value: number;
  max: number;
}

export interface StatCardTile {
  label: string;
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
  actions: string[];
}

export interface StatCardSpec {
  title?: string;
  turn?: string;
  combatants: StatCardCombatant[];
  actions: string[];
}

export type StatCardParseResult =
  | { ok: true; spec: StatCardSpec }
  | { ok: false; reason: string };

export const MAX_STATCARD_CHARS = 20_000;
export const MAX_COMBATANTS = 12;
export const MAX_BARS = 4;
export const MAX_TILES = 6;
export const MAX_NUMBERS = 8;
export const MAX_ACTIONS = 8;
export const MAX_ACTION_CHARS = 160;

const COMBATANT_KEYS: readonly string[] = ['combatants', 'units', 'characters', 'fighters', 'party'];

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function truncateSafe(s: string, max: number): string {
  if (s.length <= max) return s;
  let cut = s.slice(0, max - 1);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return `${cut}…`;
}

function text(v: unknown, max: number): string | undefined {
  if (typeof v === 'string') {
    const s = v.trim();
    if (!s) return undefined;
    return truncateSafe(s, max);
  }
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return undefined;
}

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

export function sanitizeStatCardAction(label: unknown): string | null {
  if (typeof label !== 'string') return null;
  const cleaned = label
    .replace(/[\u0000-\u001f\u007f\u0080-\u009f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  return truncateSafe(cleaned, MAX_ACTION_CHARS);
}

export function barPercent(bar: StatCardBar): number {
  if (!(bar.max > 0)) return bar.value > 0 ? 100 : 0;
  const pct = (bar.value / bar.max) * 100;
  return Math.round(Math.max(0, Math.min(100, pct)));
}

export function isBarOverCap(bar: StatCardBar): boolean {
  return bar.value > bar.max;
}

export function isBarLow(bar: StatCardBar): boolean {
  if (!(bar.max > 0)) return false;
  return bar.value / bar.max <= 0.25;
}

function trimZeros(n: number): string {
  if (Number.isInteger(n)) return String(n);
  return String(Math.round(n * 100) / 100);
}

export function formatBarNumbers(bar: StatCardBar): string {
  return `${trimZeros(bar.value)}/${trimZeros(bar.max)}`;
}

export function formatLevel(level: number): string {
  return `Lv ${trimZeros(level)}`;
}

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

function parseActions(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const label = sanitizeStatCardAction(
      typeof item === 'string' ? item : isPlainObject(item) ? (item.label ?? item.text) : null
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

function parseCombatant(raw: unknown): StatCardCombatant | null {
  if (!isPlainObject(raw)) return null;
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
      if (!bar || !bar.label) continue;
      resources.push(bar);
    }
  }
  const stats = parseTiles(pick(raw, ['stats', 'tiles']), MAX_TILES, 40, 24);
  const numbers = parseTiles(pick(raw, ['numbers', 'secondary', 'details']), MAX_NUMBERS, 40, 60);
  const actions = parseActions(pick(raw, ['actions', 'buttons', 'options']));
  return { name, role, level, hp: hp ?? undefined, resources, stats, numbers, actions };
}

function shortJsonError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? '');
  const first = raw.split('\n').map((l) => l.trim()).find(Boolean) || 'the block is not valid JSON';
  return first.length > 200 ? `${first.slice(0, 197)}…` : first;
}

export function parseStatCardSpec(source: string): StatCardParseResult {
  let root: unknown;
  try {
    const trimmed = (source || '').trim();
    if (!trimmed) return { ok: false, reason: 'the stat card block is empty' };
    if (trimmed.length > MAX_STATCARD_CHARS) {
      return { ok: false, reason: `the stat card block is longer than ${MAX_STATCARD_CHARS} characters` };
    }
    root = JSON.parse(trimmed);
  } catch (err) {
    return { ok: false, reason: shortJsonError(err) };
  }
  if (!isPlainObject(root)) {
    return { ok: false, reason: 'a stat card must be a JSON object' };
  }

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
  const hasContent = combatants.some(
    (c) => c.hp || c.resources.length > 0 || c.stats.length > 0 || c.numbers.length > 0 || c.actions.length > 0
  );
  if (!hasContent && !single && listRaw.length > 0) {
    return { ok: false, reason: 'the stat card has no bars, stats, numbers, or actions' };
  }

  const title = text(root.title, 120);
  const turn = text(pick(root, ['turn', 'whoseTurn', 'active']), 80);
  const actions = parseActions(pick(root, ['actions', 'buttons', 'options']));

  return { ok: true, spec: { title, turn, combatants, actions } };
}

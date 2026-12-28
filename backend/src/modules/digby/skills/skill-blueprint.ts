/**
 * Declarative Skill Blueprints (pure parser + validator + renderer).
 *
 * Lets self-hosters share portable `SKILL.md` workflow blueprints carrying
 * optional bounded scheduling metadata (`schedule: every 6h` / `schedule_cron` /
 * `schedule_prompt` / `schedule_timezone`) and structured `inputs`, `tags`,
 * `category`, and `version` frontmatter without altering `skill-md.ts`'s strict
 * runtime parser or granting any autonomous permissions.
 *
 * Safety invariants:
 *   - Minimum recurring schedule interval is 5 minutes (300 s) so a shared
 *     blueprint can never suggest a tight runaway loop.
 *   - Cron syntax is validated strictly (5 fields, standard ranges/steps).
 *   - Blueprint parsing never executes code, never arms a schedule silently,
 *     and rejects NUL bytes or oversized payloads (> 64 KB).
 */

import { parseSkillMd, SKILL_LIMITS, utf8Bytes } from './skill-md';

export const BLUEPRINT_MIN_INTERVAL_SEC = 300; // 5 minutes
export const BLUEPRINT_MAX_INTERVAL_SEC = 30 * 24 * 3600; // 30 days
export const BLUEPRINT_MAX_INPUTS = 16;
export const BLUEPRINT_MAX_TAGS = 16;

export interface SkillBlueprintSchedule {
  kind: 'interval' | 'cron';
  /** Normalized interval in seconds when `kind === 'interval'`. */
  intervalSec?: number;
  /** Human-readable interval string (e.g. `"6h"`, `"30m"`, `"1d"`). */
  every?: string;
  /** Standard 5-field cron expression when `kind === 'cron'`. */
  cron?: string;
  /** Optional prompt sent on each scheduled run. */
  prompt?: string;
  /** Optional IANA timezone string (e.g. `"America/Vancouver"`). */
  timezone?: string;
}

export interface SkillBlueprintInput {
  name: string;
  required: boolean;
  description?: string;
}

export interface ParsedSkillBlueprint {
  name: string;
  description: string;
  whenToUse?: string;
  body: string;
  category?: string;
  version?: string;
  tags: string[];
  inputs: SkillBlueprintInput[];
  schedule?: SkillBlueprintSchedule;
  warnings: string[];
}

export type SkillBlueprintResult =
  | { ok: true; blueprint: ParsedSkillBlueprint }
  | { ok: false; error: string };

const EVERY_RE = /^(?:every\s+)?(\d+)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)$/i;
const CRON_TOKEN_RE = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/;
const TZ_RE = /^[A-Za-z_][A-Za-z0-9_+-]{0,30}(?:\/[A-Za-z0-9_+-]{1,32}){0,2}$/;
const INPUT_NAME_RE = /^[a-z][a-z0-9_-]{0,47}$/;

/** Parse a human interval like `30m`, `6h`, `every 6h`, or `2d` into bounded seconds. */
export function parseBlueprintIntervalSec(raw: string): { seconds: number; normalized: string } | { error: string } {
  const m = EVERY_RE.exec(raw.trim());
  if (!m) return { error: `Invalid interval "${raw}" — expected formats like "15m", "6h", "every 6h", or "1d".` };
  const amount = Number(m[1]);
  const unit = m[2].toLowerCase();
  if (!Number.isFinite(amount) || amount <= 0) {
    return { error: `Interval amount must be positive (got "${raw}").` };
  }
  const mult = unit.startsWith('d') ? 86400 : unit.startsWith('h') ? 3600 : 60;
  const suffix = unit.startsWith('d') ? 'd' : unit.startsWith('h') ? 'h' : 'm';
  const seconds = amount * mult;
  if (seconds < BLUEPRINT_MIN_INTERVAL_SEC) {
    return { error: `Interval "${raw}" is below the 5-minute safety floor (minimum 300s).` };
  }
  if (seconds > BLUEPRINT_MAX_INTERVAL_SEC) {
    return { error: `Interval "${raw}" exceeds the 30-day maximum.` };
  }
  return { seconds, normalized: `${amount}${suffix}` };
}

function expandCronField(
  field: string,
  min: number,
  max: number,
  fieldLabel: string,
  normalizeDow = false,
): Set<number> | { error: string } {
  if (!field) return { error: `Empty cron ${fieldLabel} field.` };
  const parts = field.split(',');
  const out = new Set<number>();
  for (const part of parts) {
    const m = CRON_TOKEN_RE.exec(part);
    if (!m) {
      return { error: `Unsupported cron ${fieldLabel} token "${part}".` };
    }
    const base = m[1];
    const stepRaw = m[2];
    const step = stepRaw !== undefined ? Number(stepRaw) : 1;
    if (!Number.isInteger(step) || step <= 0) {
      return { error: `Cron ${fieldLabel} step must be a positive integer (got "${part}").` };
    }
    let start: number;
    let end: number;
    if (base === '*') {
      start = min;
      end = max;
    } else if (base.includes('-')) {
      const [aStr, bStr] = base.split('-');
      start = Number(aStr);
      end = Number(bStr);
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < min || end > max || start > end) {
        return { error: `Cron ${fieldLabel} range "${base}" is out of bounds (${min}–${max}).` };
      }
    } else {
      start = Number(base);
      if (!Number.isInteger(start) || start < min || start > max) {
        return { error: `Cron ${fieldLabel} value "${base}" is out of bounds (${min}–${max}).` };
      }
      end = stepRaw !== undefined ? max : start;
    }
    for (let v = start; v <= end; v += step) {
      out.add(normalizeDow && v === 7 ? 0 : v);
    }
  }
  if (out.size === 0) {
    return { error: `Cron ${fieldLabel} field "${field}" matches no values.` };
  }
  return out;
}

/**
 * Validate a standard 5-field cron expression with strict per-field range
 * bounds and expand the minute field to enforce the 5-minute safety floor
 * across all syntax forms (`*`, ranges, numeric-start steps, comma lists, and
 * hour-boundary wrap-around).
 */
export function validateBlueprintCron(expr: string): { ok: true; cron: string } | { ok: false; error: string } {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) {
    return { ok: false, error: 'Cron schedule must have exactly 5 whitespace-separated fields (min hour dom mon dow).' };
  }
  const specs: Array<[number, number, string, boolean]> = [
    [0, 59, 'minute', false],
    [0, 23, 'hour', false],
    [1, 31, 'day-of-month', false],
    [1, 12, 'month', false],
    [0, 7, 'day-of-week', true],
  ];
  let minutesSet: Set<number> | null = null;
  for (let i = 0; i < 5; i += 1) {
    const [min, max, label, normDow] = specs[i];
    const expanded = expandCronField(parts[i], min, max, label, normDow);
    if ('error' in expanded) {
      return { ok: false, error: expanded.error };
    }
    if (i === 0) minutesSet = expanded;
  }

  const minutes = [...minutesSet!].sort((a, b) => a - b);
  if (minutes.length > 12) {
    return { ok: false, error: `Cron minute field "${parts[0]}" fires ${minutes.length} times/hour, below the 5-minute safety floor.` };
  }
  if (minutes.length > 1) {
    for (let i = 0; i < minutes.length - 1; i += 1) {
      if (minutes[i + 1] - minutes[i] < 5) {
        return { ok: false, error: `Cron minute field "${parts[0]}" has a gap under 5 minutes (${minutes[i]}→${minutes[i + 1]}), below the 5-minute safety floor.` };
      }
    }
    const wrapGap = 60 - minutes[minutes.length - 1] + minutes[0];
    if (wrapGap < 5) {
      return { ok: false, error: `Cron minute field "${parts[0]}" wraps across the hour in ${wrapGap} minute(s), below the 5-minute safety floor.` };
    }
  }
  return { ok: true, cron: parts.join(' ') };
}

const FORBIDDEN_FM_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Extract top-level key/values + one-level nested blocks (e.g. `schedule:`) from raw frontmatter lines. */
function extractExtendedFrontmatter(raw: string):
  | {
      ok: true;
      scalars: Record<string, string>;
      lists: Record<string, string[]>;
      nested: Record<string, Record<string, string>>;
    }
  | { ok: false; error: string } {
  const scalars: Record<string, string> = Object.create(null);
  const lists: Record<string, string[]> = Object.create(null);
  const nested: Record<string, Record<string, string>> = Object.create(null);

  const src = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = src.split('\n');
  if (!/^---[ \t]*$/.test(lines[0] ?? '')) return { ok: true, scalars, lists, nested };
  let close = -1;
  for (let i = 1; i < lines.length; i++) {
    if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[i])) {
      close = i;
      break;
    }
  }
  if (close < 0) return { ok: true, scalars, lists, nested };

  const unquote = (v: string): string => {
    const t = v.trim();
    if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
      return t.slice(1, -1);
    }
    return t;
  };

  let curBlock: string | null = null;
  for (let i = 1; i < close; i++) {
    const line = lines[i];
    if (!line.trim() || /^\s*#/.test(line)) continue;
    if (/^[ \t]+/.test(line) && curBlock) {
      const trimmed = line.trim();
      if (trimmed.startsWith('- ')) {
        if (!lists[curBlock]) lists[curBlock] = [];
        lists[curBlock].push(unquote(trimmed.slice(2)));
      } else {
        const m = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(trimmed);
        if (m) {
          const nestedKey = m[1].toLowerCase();
          if (FORBIDDEN_FM_KEYS.has(nestedKey)) {
            return { ok: false, error: `Forbidden frontmatter key "${nestedKey}".` };
          }
          if (!nested[curBlock]) nested[curBlock] = Object.create(null);
          nested[curBlock][nestedKey] = unquote(m[2]);
        }
      }
      continue;
    }
    curBlock = null;
    const top = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(line);
    if (!top) continue;
    const key = top[1].toLowerCase();
    if (FORBIDDEN_FM_KEYS.has(key)) {
      return { ok: false, error: `Forbidden frontmatter key "${key}".` };
    }
    const rest = top[2].trim();
    if (!rest) {
      curBlock = key;
    } else if (rest.startsWith('[') && rest.endsWith(']')) {
      lists[key] = rest
        .slice(1, -1)
        .split(',')
        .map((s) => unquote(s))
        .filter(Boolean);
    } else {
      scalars[key] = unquote(rest);
    }
  }
  return { ok: true, scalars, lists, nested };
}

/** Parse and validate a portable SKILL.md blueprint with optional schedule & inputs metadata. */
export function parseSkillBlueprint(
  content: unknown,
  opts: { fallbackName?: string } = {},
): SkillBlueprintResult {
  if (typeof content !== 'string') return { ok: false, error: 'Blueprint content must be text.' };
  if (utf8Bytes(content) > SKILL_LIMITS.fileMaxBytes) {
    return { ok: false, error: 'Blueprint exceeds the 64 KB size limit.' };
  }
  const base = parseSkillMd(content, opts);
  if (!base.ok) return { ok: false, error: base.error };

  const ext = extractExtendedFrontmatter(content);
  if (!ext.ok) return { ok: false, error: ext.error };
  const warnings: string[] = [];

  const category = ext.scalars.category?.trim().slice(0, 64) || undefined;
  const version = ext.scalars.version?.trim().slice(0, 32) || undefined;

  const rawTags = ext.lists.tags ?? (ext.scalars.tags ? ext.scalars.tags.split(',').map((s) => s.trim()) : []);
  const tags = [...new Set(rawTags.map((t) => t.trim().toLowerCase()).filter(Boolean))].slice(0, BLUEPRINT_MAX_TAGS);

  // Inputs can be declared as `inputs: [repo, branch]` or indented `- repo: Target repo`
  const rawInputs = ext.lists.inputs ?? [];
  const inputs: SkillBlueprintInput[] = [];
  for (const item of rawInputs) {
    if (inputs.length >= BLUEPRINT_MAX_INPUTS) break;
    const colon = item.indexOf(':');
    const rawName = (colon >= 0 ? item.slice(0, colon) : item).trim();
    const desc = colon >= 0 ? item.slice(colon + 1).trim() : undefined;
    const optional = rawName.endsWith('?');
    const cleanName = (optional ? rawName.slice(0, -1) : rawName).toLowerCase();
    if (!INPUT_NAME_RE.test(cleanName)) {
      warnings.push(`Ignored invalid input name "${rawName}".`);
      continue;
    }
    inputs.push({ name: cleanName, required: !optional, ...(desc ? { description: desc.slice(0, 200) } : {}) });
  }

  // Schedule block (`schedule:` nested map or flat `schedule_every` / `schedule_cron`)
  let schedule: SkillBlueprintSchedule | undefined;
  const schedMap = ext.nested.schedule ?? {};
  const everyRaw = schedMap.every ?? ext.scalars.schedule_every;
  const cronRaw = schedMap.cron ?? ext.scalars.schedule_cron;
  const promptRaw = schedMap.prompt ?? ext.scalars.schedule_prompt;
  const tzRaw = schedMap.timezone ?? ext.scalars.schedule_timezone;

  if (everyRaw && cronRaw) {
    return { ok: false, error: 'Blueprint schedule cannot specify both "every" and "cron".' };
  }
  if (ext.scalars.schedule && (everyRaw || cronRaw)) {
    return { ok: false, error: 'Blueprint schedule cannot combine compact "schedule" with "schedule_every" or "schedule_cron".' };
  }
  if (tzRaw) {
    if (!TZ_RE.test(tzRaw)) {
      return { ok: false, error: `Invalid schedule timezone "${tzRaw}".` };
    }
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tzRaw });
    } catch {
      return { ok: false, error: `Invalid schedule timezone "${tzRaw}".` };
    }
  }
  if (everyRaw) {
    const parsed = parseBlueprintIntervalSec(everyRaw);
    if ('error' in parsed) return { ok: false, error: parsed.error };
    schedule = {
      kind: 'interval',
      intervalSec: parsed.seconds,
      every: parsed.normalized,
      ...(promptRaw ? { prompt: promptRaw.slice(0, 1000) } : {}),
      ...(tzRaw ? { timezone: tzRaw } : {}),
    };
  } else if (cronRaw) {
    const parsed = validateBlueprintCron(cronRaw);
    if (!parsed.ok) return { ok: false, error: parsed.error };
    schedule = {
      kind: 'cron',
      cron: parsed.cron,
      ...(promptRaw ? { prompt: promptRaw.slice(0, 1000) } : {}),
      ...(tzRaw ? { timezone: tzRaw } : {}),
    };
  } else if (ext.scalars.schedule) {
    // Support compact `schedule: "6h"` or `schedule: "0 9 * * 1-5"`
    const compact = ext.scalars.schedule.trim();
    if (compact.split(/\s+/).length === 5) {
      const parsed = validateBlueprintCron(compact);
      if (!parsed.ok) return { ok: false, error: parsed.error };
      schedule = {
        kind: 'cron',
        cron: parsed.cron,
        ...(promptRaw ? { prompt: promptRaw.slice(0, 1000) } : {}),
        ...(tzRaw ? { timezone: tzRaw } : {}),
      };
    } else {
      const parsed = parseBlueprintIntervalSec(compact);
      if ('error' in parsed) return { ok: false, error: parsed.error };
      schedule = {
        kind: 'interval',
        intervalSec: parsed.seconds,
        every: parsed.normalized,
        ...(promptRaw ? { prompt: promptRaw.slice(0, 1000) } : {}),
        ...(tzRaw ? { timezone: tzRaw } : {}),
      };
    }
  }

  return {
    ok: true,
    blueprint: {
      name: base.skill.name,
      description: base.skill.description,
      ...(base.skill.whenToUse ? { whenToUse: base.skill.whenToUse } : {}),
      body: base.skill.body,
      ...(category ? { category } : {}),
      ...(version ? { version } : {}),
      tags,
      inputs,
      ...(schedule ? { schedule } : {}),
      warnings,
    },
  };
}

/** Render a stored skill + optional schedule into a shareable SKILL.md blueprint string. */
export function renderSkillBlueprint(input: {
  name: string;
  description: string;
  body: string;
  category?: string;
  version?: string;
  tags?: string[];
  schedule?: SkillBlueprintSchedule;
}): string {
  const esc = (s: string) => JSON.stringify(s.replace(/\u0000/g, ''));
  const lines: string[] = ['---', `name: ${input.name}`, `description: ${esc(input.description)}`];
  if (input.category) lines.push(`category: ${esc(input.category)}`);
  if (input.version) lines.push(`version: ${esc(input.version)}`);
  if (input.tags && input.tags.length > 0) {
    lines.push(`tags: [${input.tags.map((t) => esc(t)).join(', ')}]`);
  }
  if (input.schedule) {
    lines.push('schedule:');
    if (input.schedule.kind === 'interval' && input.schedule.every) {
      lines.push(`  every: ${esc(input.schedule.every)}`);
    } else if (input.schedule.kind === 'cron' && input.schedule.cron) {
      lines.push(`  cron: ${esc(input.schedule.cron)}`);
    }
    if (input.schedule.prompt) lines.push(`  prompt: ${esc(input.schedule.prompt)}`);
    if (input.schedule.timezone) lines.push(`  timezone: ${esc(input.schedule.timezone)}`);
  }
  lines.push('---', '', input.body.trim(), '');
  return lines.join('\n');
}

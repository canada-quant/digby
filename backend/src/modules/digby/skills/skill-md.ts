/**
 * ENG-6 — the SKILL.md parser (a pure leaf).
 *
 * A skill is a folder with a SKILL.md: a YAML front-matter block (`name`,
 * `description`, optional `when_to_use` / `triggers`) followed by Markdown
 * instructions. The agent sees only the name and description up front and
 * loads the body on demand (skills/run-skills.ts), so this parser is the one
 * gate every skill passes — a repository file (skills/repo-skills.ts) and a
 * user import (skills/user-skills.service.ts) alike.
 *
 * WHY A MINIMAL PARSER. The backend has no YAML dependency of its own (js-yaml
 * is only a transitive one), and a skill needs four scalar keys. This parser
 * reads the subset SKILL.md files use — `key: value` (plain, 'single' or
 * "double" quoted, continued on indented lines), `key: |` / `key: >` block
 * scalars, `- item` and `[a, b]` lists — and REFUSES what it does not
 * understand at the top level (tags, anchors, aliases, tab indentation, a line
 * that is not `key: value`, a duplicate key) instead of guessing. Unknown keys
 * are skipped and reported in `ignoredKeys`; nothing in the front-matter is
 * ever executed or honoured as a permission — `allowed-tools` in particular is
 * ignored (a skill never changes what the agent may do).
 *
 * BOUNDS (SKILL_LIMITS): the file is at most 64 KB (UTF-8 bytes), the name
 * matches ^[a-z0-9][a-z0-9-]{0,63}$, the description is non-empty and at most
 * 1,024 characters once folded onto one line, the body is non-empty.
 */

export const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

export const SKILL_LIMITS = Object.freeze({
  /** A whole SKILL.md (front-matter + body), in UTF-8 bytes. */
  fileMaxBytes: 64 * 1024,
  /** Characters in a description once folded onto one line. */
  descriptionMax: 1024,
  /** Characters kept from when_to_use / triggers (longer is cut, not refused — it is optional). */
  whenToUseMax: 1024,
});

export interface ParsedSkill {
  name: string;
  description: string;
  /** when_to_use / when-to-use / whenToUse / triggers, folded onto one line. */
  whenToUse?: string;
  /** The Markdown instructions after the front-matter (leading blank lines dropped). */
  body: string;
  /** Front-matter keys present but not used (e.g. `allowed-tools`, `license`) — never honoured. */
  ignoredKeys: string[];
}

export type SkillParseResult = { ok: true; skill: ParsedSkill } | { ok: false; error: string };

type FmValue = string | string[] | { nested: true };

const KEY_LINE = /^([A-Za-z0-9_][A-Za-z0-9_.-]*)[ \t]*:(?:[ \t]+(.*)|[ \t]*)$/;
const WHEN_KEYS = ['when_to_use', 'when-to-use', 'whenToUse', 'triggers'] as const;
const USED_KEYS = new Set<string>(['name', 'description', ...WHEN_KEYS]);

/** UTF-8 byte length of a string. */
export function utf8Bytes(s: string): number {
  return Buffer.byteLength(s, 'utf8');
}

/** Collapse every run of whitespace (newlines included) to one space and trim. */
export function foldLine(s: string): string {
  return String(s ?? '').replace(/\s+/g, ' ').trim();
}

function indentOf(line: string): number {
  const m = /^[ ]*/.exec(line);
  return m ? m[0].length : 0;
}

/** A plain scalar: drop a trailing ` # comment`, refuse YAML features this parser does not implement. */
function plainScalar(raw: string, lineNo: number): string {
  let v = raw;
  const hash = v.search(/[ \t]#/);
  if (hash >= 0) v = v.slice(0, hash);
  v = v.trim();
  if (/^[!&*]/.test(v)) throw new Error(`front-matter line ${lineNo}: YAML tags, anchors and aliases are not supported`);
  if (/^[@`]/.test(v)) throw new Error(`front-matter line ${lineNo}: a value cannot start with "${v[0]}" — quote it`);
  return v;
}

const DQ_ESCAPES: Record<string, string> = { '\\': '\\', '"': '"', '/': '/', n: '\n', t: '\t', r: '\r', '0': '\0', ' ': ' ' };

/** Parse a quoted scalar starting at text[0] (a quote). Returns the value and what follows the closing quote. */
function quotedScalar(text: string, lineNo: number): { value: string; rest: string } | null {
  const q = text[0];
  let out = '';
  for (let i = 1; i < text.length; i++) {
    const c = text[i];
    if (q === "'") {
      if (c === "'") {
        if (text[i + 1] === "'") { out += "'"; i++; continue; }
        return { value: out, rest: text.slice(i + 1) };
      }
      out += c;
      continue;
    }
    if (c === '\\') {
      const e = text[i + 1];
      if (e === undefined) break;
      if (e === 'u' && /^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))) {
        out += String.fromCharCode(parseInt(text.slice(i + 2, i + 6), 16));
        i += 5;
        continue;
      }
      if (!(e in DQ_ESCAPES)) throw new Error(`front-matter line ${lineNo}: unsupported escape "\\${e}" in a double-quoted value`);
      out += DQ_ESCAPES[e];
      i++;
      continue;
    }
    if (c === '"') return { value: out, rest: text.slice(i + 1) };
    out += c;
  }
  return null; // not closed on this text
}

/** One list item / flow item: quoted or plain. */
function itemScalar(raw: string, lineNo: number): string {
  const t = raw.trim();
  if (t.startsWith('"') || t.startsWith("'")) {
    const q = quotedScalar(t, lineNo);
    if (!q || q.rest.replace(/[ \t]#.*$/, '').trim()) throw new Error(`front-matter line ${lineNo}: malformed quoted list item`);
    return q.value;
  }
  return plainScalar(t, lineNo);
}

/** Split a flow sequence body ("a, 'b, c', d") on top-level commas. */
function splitFlow(body: string, lineNo: number): string[] {
  const parts: string[] = [];
  let cur = '';
  let quote: string | null = null;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (quote) {
      cur += c;
      if (c === quote) {
        if (quote === "'" && body[i + 1] === "'") { cur += "'"; i++; continue; }
        quote = null;
      } else if (quote === '"' && c === '\\' && i + 1 < body.length) { cur += body[++i]; }
      continue;
    }
    if (c === '"' || c === "'") { quote = c; cur += c; continue; }
    if (c === '[' || c === '{') throw new Error(`front-matter line ${lineNo}: nested flow collections are not supported`);
    if (c === ',') { parts.push(cur); cur = ''; continue; }
    cur += c;
  }
  if (quote) throw new Error(`front-matter line ${lineNo}: unterminated quote in a [list]`);
  if (cur.trim()) parts.push(cur);
  return parts.map((p) => itemScalar(p, lineNo)).filter((p) => p !== '');
}

/**
 * Parse the front-matter lines (between the two `---` fences) into a flat map.
 * Throws an Error with a line-numbered message on anything malformed. Exported for tests.
 */
export function parseFrontMatter(lines: readonly string[], firstLineNo = 2): Record<string, FmValue> {
  const out: Record<string, FmValue> = {};
  let i = 0;
  const lineNo = (k: number) => firstLineNo + k;
  /** Indices of the indented (or blank) lines that belong to the key at line i. */
  const childrenFrom = (start: number): number => {
    let j = start;
    while (j < lines.length && (lines[j].trim() === '' || /^[ \t]/.test(lines[j]))) j++;
    return j;
  };
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === '' || /^[ \t]*#/.test(line)) { i++; continue; }
    if (/^\t/.test(line)) throw new Error(`front-matter line ${lineNo(i)}: tabs cannot indent YAML`);
    if (/^ /.test(line)) throw new Error(`front-matter line ${lineNo(i)}: unexpected indentation`);
    const m = KEY_LINE.exec(line);
    if (!m) throw new Error(`front-matter line ${lineNo(i)}: expected "key: value"`);
    const key = m[1];
    if (Object.prototype.hasOwnProperty.call(out, key)) throw new Error(`front-matter line ${lineNo(i)}: duplicate key "${key}"`);
    const rest = (m[2] ?? '').trim();
    const end = childrenFrom(i + 1);
    const children = lines.slice(i + 1, end);
    for (let k = 0; k < children.length; k++) {
      if (/^ *\t/.test(children[k]) && children[k].trim()) throw new Error(`front-matter line ${lineNo(i + 1 + k)}: tabs cannot indent YAML`);
    }
    let value: FmValue;
    if (rest === '' || rest.startsWith('#')) {
      const nonBlank = children.filter((c) => c.trim() !== '' && !/^\s*#/.test(c));
      if (!nonBlank.length) value = '';
      else if (nonBlank.every((c) => /^\s+-(?:\s|$)/.test(c))) value = nonBlank.map((c, k) => itemScalar(c.replace(/^\s+-/, ''), lineNo(i + 1 + k)));
      else value = { nested: true }; // a nested mapping — only ever an ignored key
    } else if (/^[|>][+-]?[1-9]?[+-]?(?:\s+#.*)?$/.test(rest)) {
      const folded = rest[0] === '>';
      const nonBlank = children.filter((c) => c.trim() !== '');
      const ind = nonBlank.length ? Math.min(...nonBlank.map(indentOf)) : 0;
      const body = children.map((c) => (c.trim() === '' ? '' : c.slice(ind)));
      while (body.length && body[body.length - 1] === '') body.pop();
      if (!folded) value = body.join('\n');
      else {
        const paras: string[] = [];
        let cur: string[] = [];
        for (const b of body) {
          if (b === '') { paras.push(cur.join(' ')); cur = []; } else cur.push(b);
        }
        paras.push(cur.join(' '));
        value = paras.join('\n');
      }
    } else if (rest.startsWith('"') || rest.startsWith("'")) {
      // A quoted value may continue on indented lines (folded with single spaces).
      let text = rest;
      let q = quotedScalar(text, lineNo(i));
      let k = 0;
      while (!q && k < children.length) { text += ' ' + children[k].trim(); k++; q = quotedScalar(text, lineNo(i)); }
      if (!q) throw new Error(`front-matter line ${lineNo(i)}: unterminated quoted value for "${key}"`);
      if (q.rest.replace(/^[ \t]*#.*$/, '').trim()) throw new Error(`front-matter line ${lineNo(i)}: unexpected text after the quoted value of "${key}"`);
      if (children.slice(k).some((c) => c.trim() !== '' && !/^\s*#/.test(c))) throw new Error(`front-matter line ${lineNo(i + 1 + k)}: unexpected indentation after "${key}"`);
      value = q.value;
    } else if (rest.startsWith('[')) {
      const close = rest.lastIndexOf(']');
      if (close < 0 || rest.slice(close + 1).replace(/^[ \t]*#.*$/, '').trim()) throw new Error(`front-matter line ${lineNo(i)}: a [list] must close on its own line`);
      value = splitFlow(rest.slice(1, close), lineNo(i));
      if (children.some((c) => c.trim() !== '' && !/^\s*#/.test(c))) throw new Error(`front-matter line ${lineNo(i + 1)}: unexpected indentation after "${key}"`);
    } else if (rest.startsWith('{')) {
      value = { nested: true }; // a flow mapping — only ever an ignored key
    } else {
      // Plain scalar, continued on indented lines (YAML folds them with single spaces).
      const parts = [plainScalar(rest, lineNo(i))];
      for (let k = 0; k < children.length; k++) {
        const c = children[k];
        if (c.trim() === '' || /^\s*#/.test(c)) continue;
        // An indented "key: value" is an indentation mistake, not prose (YAML refuses it too).
        if (KEY_LINE.test(c.trim())) throw new Error(`front-matter line ${lineNo(i + 1 + k)}: unexpected indentation before "${c.trim().split(':')[0]}:" — keys start at the beginning of the line`);
        parts.push(plainScalar(c, lineNo(i + 1 + k)));
      }
      value = parts.join(' ');
    }
    out[key] = value;
    i = end;
  }
  return out;
}

function asText(v: FmValue | undefined, key: string): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) {
    if (key === 'triggers' || WHEN_KEYS.includes(key as (typeof WHEN_KEYS)[number])) return v.join('; ');
    throw new Error(`front-matter "${key}" must be text, not a list`);
  }
  throw new Error(`front-matter "${key}" must be text, not a mapping`);
}

/**
 * Parse a SKILL.md. `fallbackName` (a repository skill's folder name) is used
 * only when the front-matter has no `name`. Never throws.
 */
export function parseSkillMd(text: unknown, opts: { fallbackName?: string } = {}): SkillParseResult {
  if (typeof text !== 'string') return { ok: false, error: 'SKILL.md must be text' };
  const bytes = utf8Bytes(text);
  if (bytes > SKILL_LIMITS.fileMaxBytes) {
    return { ok: false, error: `SKILL.md is ${bytes.toLocaleString('en-US')} bytes; the limit is ${SKILL_LIMITS.fileMaxBytes.toLocaleString('en-US')} (64 KB)` };
  }
  if (text.includes('\u0000')) return { ok: false, error: 'SKILL.md contains a NUL character' };
  const src = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  const lines = src.split('\n');
  if (!/^---[ \t]*$/.test(lines[0] ?? '')) {
    return { ok: false, error: 'SKILL.md must start with a YAML front-matter block: a "---" line, the name and description, then another "---" line' };
  }
  let close = -1;
  for (let k = 1; k < lines.length; k++) {
    if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[k])) { close = k; break; }
  }
  if (close < 0) return { ok: false, error: 'SKILL.md front-matter is not closed (no second "---" line)' };
  let fm: Record<string, FmValue>;
  try {
    fm = parseFrontMatter(lines.slice(1, close), 2);
  } catch (err: any) {
    return { ok: false, error: `SKILL.md ${err?.message || 'front-matter does not parse'}` };
  }
  let name: string | undefined;
  let description: string | undefined;
  let whenToUse: string | undefined;
  try {
    name = asText(fm.name, 'name');
    description = asText(fm.description, 'description');
    for (const k of WHEN_KEYS) {
      const w = asText(fm[k], k);
      if (w !== undefined && foldLine(w)) { whenToUse = foldLine(w); break; }
    }
  } catch (err: any) {
    return { ok: false, error: `SKILL.md ${err?.message || 'front-matter does not parse'}` };
  }
  const finalName = foldLine(name ?? '') || (opts.fallbackName ?? '');
  if (!finalName) return { ok: false, error: 'SKILL.md front-matter has no "name"' };
  if (!SKILL_NAME_RE.test(finalName)) {
    return { ok: false, error: `Skill name "${finalName.slice(0, 80)}" must be 1–64 characters of lowercase letters, digits and hyphens, starting with a letter or digit` };
  }
  const desc = foldLine(description ?? '');
  if (!desc) return { ok: false, error: `Skill "${finalName}" has no "description" in its front-matter` };
  if (desc.length > SKILL_LIMITS.descriptionMax) {
    return { ok: false, error: `Skill "${finalName}" description is ${desc.length.toLocaleString('en-US')} characters; the limit is ${SKILL_LIMITS.descriptionMax.toLocaleString('en-US')}` };
  }
  const body = lines.slice(close + 1).join('\n').replace(/^\n+/, '').replace(/\s+$/, '');
  if (!body.trim()) return { ok: false, error: `Skill "${finalName}" has no instructions after its front-matter` };
  const ignoredKeys = Object.keys(fm).filter((k) => !USED_KEYS.has(k));
  return {
    ok: true,
    skill: {
      name: finalName,
      description: desc,
      ...(whenToUse ? { whenToUse: whenToUse.length > SKILL_LIMITS.whenToUseMax ? `${whenToUse.slice(0, SKILL_LIMITS.whenToUseMax - 1)}…` : whenToUse } : {}),
      body,
      ignoredKeys,
    },
  };
}

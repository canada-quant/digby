/**
 * Read-path sanitization for the canonical User Facts blob.
 * Pure leaf module (only text-utils) so extraction, recall, and index sync paths
 * can strip Unicode smuggling/bidi/zero-width spoofs and prompt-breaking line
 * breaks without depending on heavy service modules.
 */

import { stripPgUnsafe } from './text-utils';

/** Line separators (CRLF, LF, CR, NEL, U+2028, U+2029) that would start a new prompt line. */
const FACT_LINE_BREAK_RE = /[\r\n\u0085\u2028\u2029]+/g;

/**
 * Zero-width / bidi format characters, soft hyphen U+00AD, and Unicode Tag
 * smuggling block (U+E0000..U+E007F). U+200D (ZWJ) is preserved in values for
 * emoji sequences and stripped only from keys.
 */
const FACT_ZERO_WIDTH_RE = /[\u00AD\u200B\u200C\u200E\u200F\u061C\u202A-\u202E\u2060-\u2069\uFEFF]/g;
const UNICODE_TAG_RE = /[\u{E0000}-\u{E007F}]/gu;

function safeText(v: unknown): string {
  try {
    return typeof v === 'string' ? v : String(v ?? '');
  } catch {
    return '';
  }
}

/**
 * Single-line sanitized form of an untrusted fact string: strips NULs, lone
 * surrogates, Unicode tags, bidi/zero-width spoofs, and flattens line breaks
 * so a value can never forge a second `- key: value` prompt line. Pure.
 */
export function sanitizeUserFactLine(text: string | null | undefined, opts: { stripZwj?: boolean } = {}): string {
  let s = stripPgUnsafe(safeText(text)).replace(UNICODE_TAG_RE, '');
  if (opts.stripZwj) s = s.replace(/\u200D/g, '');
  return s
    .replace(FACT_ZERO_WIDTH_RE, '')
    .replace(FACT_LINE_BREAK_RE, ' ')
    .replace(/[\t\u000B\u000C\u0008]+/g, ' ')
    .replace(/ {2,}/g, ' ')
    .trim();
}

/** Sanitized single-line form of a fact key (shared across read paths and index sync). Pure. */
export function sanitizeUserFactKey(key: string): string {
  return stripPgUnsafe(sanitizeUserFactLine(String(key ?? ''), { stripZwj: true }));
}

/**
 * Sanitize every visible entry in a User Facts blob on read.
 *
 * Internal (`__*`) keys are dropped BEFORE and AFTER cleaning (so a bidi or
 * zero-width char inside `_\u202E_rejections` cannot re-form `__rejections`).
 * When two raw keys normalize to the same key, an exact (unchanged) key wins
 * over a sanitized alias so a crafted alias never overwrites a genuine fact.
 * Pure; never throws.
 */
export function sanitizeUserFacts(facts: Record<string, unknown> | null | undefined): Record<string, string> {
  const exact: Record<string, string> = {};
  const aliases: Record<string, string> = {};
  for (const rawKey of Object.keys(facts ?? {})) {
    if (typeof rawKey !== 'string' || rawKey.startsWith('__')) continue;
    const key = sanitizeUserFactKey(rawKey);
    if (!key || key.startsWith('__')) continue;
    let rawValue: unknown;
    try {
      rawValue = (facts as Record<string, unknown>)[rawKey];
    } catch {
      continue;
    }
    let serialized = '';
    try {
      serialized = rawValue == null ? '' : typeof rawValue === 'string' ? rawValue : JSON.stringify(rawValue);
    } catch {
      serialized = '[unserializable]';
    }
    const value = stripPgUnsafe(sanitizeUserFactLine(serialized));
    if (rawKey === key) exact[key] = value;
    else if (!Object.prototype.hasOwnProperty.call(aliases, key)) aliases[key] = value;
  }
  return { ...aliases, ...exact };
}

/**
 * AGT-4 — the credential scrubber for browser-agent runs.
 *
 * A run that typed a user's sign-in details into a page (the private
 * credential form, or a saved login the user allowed) holds those values in
 * memory until it ends. Pages echo things back: a username in a "Signed in as"
 * banner, an input's value attribute in an html read, a field name in a
 * Playwright error. Every string the run sends onward after that point (the
 * model's tool results, SSE previews, log lines) goes through
 * `scrubCredentialText`, which does two passes:
 *
 *   1. EXACT VALUES: each value the run knows, longest first, is replaced with
 *      CREDENTIAL_MASK. Pattern scanners cannot recognise an arbitrary password
 *      such as "hunter2-test"; exact replacement can.
 *   2. SHAPES: the shared secret-shape scrubber (platform/secret-scan
 *      redactSecrets) catches credential-shaped strings the run never saw, such
 *      as an API key printed on an account page after sign-in.
 *
 * Runs that never handled a credential skip this module entirely (the loop
 * only calls it when its known-value set is non-empty), so a normal browse
 * reads pages byte-for-byte as before.
 *
 * LEAF: imports only the secret-scan leaf (no config/env, no prisma).
 */

import { redactSecrets } from '../../digby/platform/secret-scan';

/** What replaces a known credential value. */
export const CREDENTIAL_MASK = '[credential]';

/** Values shorter than this are not scrubbed by exact match: a 1-3 character
 *  value would carve every matching letter out of ordinary prose. One-time
 *  codes are 4+ digits; usernames and passwords this short are refused by the
 *  form. */
export const MIN_SCRUB_LENGTH = 4;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Replace every occurrence of every known value (longest first). Pure. */
export function scrubKnownValues(text: string, values: Iterable<string>): string {
  if (!text) return text;
  const list = [...new Set([...values].filter((v) => typeof v === 'string' && v.length >= MIN_SCRUB_LENGTH))]
    .sort((a, b) => b.length - a.length);
  let out = text;
  for (const v of list) {
    if (!out.includes(v)) continue;
    out = out.replace(new RegExp(escapeRegExp(v), 'g'), CREDENTIAL_MASK);
  }
  return out;
}

/** Exact values, then credential shapes. Pure. */
export function scrubCredentialText(text: string, values: Iterable<string>): string {
  if (typeof text !== 'string' || !text) return text;
  const exact = scrubKnownValues(text, values);
  try {
    return redactSecrets(exact).text;
  } catch {
    return exact;
  }
}

/**
 * Deep-scrub every string inside a JSON-like value (an SSE payload). Base64
 * screenshot fields are left alone (pixels, not text). Returns a copy; the
 * input is never mutated.
 */
export function scrubDeep<T>(value: T, values: Iterable<string>): T {
  const list = [...values];
  const walk = (v: unknown, key?: string): unknown => {
    if (typeof v === 'string') return key === 'screenshotBase64' ? v : scrubCredentialText(v, list);
    if (Array.isArray(v)) return v.map((x) => walk(x));
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = walk(x, k);
      return out;
    }
    return v;
  };
  return walk(value) as T;
}

/**
 * "j•••@e•••.com" / "j•••" — the masked identifier a confirm card shows.
 * Pure; never returns more than the first character of each part.
 */
export function maskUsername(username: string): string {
  const u = String(username || '');
  if (!u) return '•••';
  const at = u.indexOf('@');
  if (at > 0) {
    const domain = u.slice(at + 1);
    const dot = domain.lastIndexOf('.');
    const tld = dot > 0 ? domain.slice(dot) : '';
    return `${u[0]}•••@${domain ? `${domain[0]}•••${tld}` : '…'}`;
  }
  return `${u[0]}•••`;
}

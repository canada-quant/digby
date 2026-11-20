/**
 * SUP-7 telephony — phone numbers: E.164 normalisation, the numbers Digby
 * will NEVER dial or text, NANP, the country allowlist and masking.
 *
 * ALWAYS BLOCKED (outbound), whatever a rule or an admin says:
 *   emergency   911 and its dialled variants (9-1-1, 1-911, 9911 behind a dial-out
 *               prefix), 112, and the other common emergency codes (999, 000,
 *               110, 119) — an AI must never place an emergency call;
 *   N11         211, 311, 411, 511, 611, 711, 811 (information, relay and
 *               utility services), and any NANP number whose area code or
 *               exchange is N11 (never assignable);
 *   premium     the 1-900 and 1-976 toll prefixes, and 976 exchanges;
 *   short code  anything that is not a full number (3–6 digits: SMS short
 *               codes, service codes).
 *
 * DEFAULT REACH is NANP (+1: Canada, the US and the Caribbean NANP members);
 * other country codes only when an admin lists them.
 *
 * MASKING: logs carry `+1•••••••34` (last two digits); the admin log and the
 * UI show the last four.
 *
 * Pure leaf.
 */

export type BlockedReason = 'emergency' | 'n11' | 'premium' | 'short_code' | 'invalid';

/** Strip everything but digits and a leading '+'. */
function compact(raw: string): string {
  const s = String(raw ?? '').trim();
  const plus = s.startsWith('+');
  const digits = s.replace(/\D/g, '');
  return plus ? `+${digits}` : digits;
}

/**
 * A number in E.164 (`+15145550123`), or null when it is not a callable full
 * number. 10 digits → +1 (NANP); 11 digits starting with 1 → +1; a leading 00
 * or 011 international prefix becomes '+'. Extensions and letters are refused.
 */
export function normalizeE164(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s || s.length > 40) return null;
  if (/[a-z]/i.test(s.replace(/^tel:/i, ''))) return null;
  if (/[;,#*]|ext/i.test(s)) return null;
  let c = compact(s.replace(/^tel:/i, ''));
  if (c.startsWith('+')) {
    // fine
  } else if (c.startsWith('011')) c = `+${c.slice(3)}`;
  else if (c.startsWith('00')) c = `+${c.slice(2)}`;
  else if (c.length === 10) c = `+1${c}`;
  else if (c.length === 11 && c.startsWith('1')) c = `+${c}`;
  else return null;
  if (!/^\+[1-9]\d{6,14}$/.test(c)) return null;
  if (c.startsWith('+1') && !isNanpNumber(c)) return null;
  return c;
}

/** +1 NPA NXX XXXX with N = 2-9, and neither NPA nor NXX an N11 code. */
export function isNanpNumber(e164: string): boolean {
  const m = /^\+1([2-9]\d{2})([2-9]\d{2})(\d{4})$/.exec(String(e164 ?? ''));
  if (!m) return false;
  const [, npa, nxx] = m;
  return !/^[2-9]11$/.test(npa) && !/^[2-9]11$/.test(nxx);
}

/** The NANP area code of a +1 number, else null. */
export function nanpAreaCode(e164: string): string | null {
  return isNanpNumber(e164) ? e164.slice(2, 5) : null;
}

const EMERGENCY = new Set(['911', '112', '999', '000', '110', '119', '933']);

/**
 * Why Digby must never dial / text this, judged on the RAW input (so a
 * short code is caught before normalisation drops it), or null. Pure.
 */
export function blockedReason(raw: unknown): BlockedReason | null {
  if (typeof raw !== 'string' || !raw.trim()) return 'invalid';
  const digits = raw.replace(/\D/g, '');
  if (!digits) return 'invalid';
  // Emergency, with the usual dialled prefixes: 1-911, 9-911 (dial-out), +1 911.
  const core = digits.replace(/^(?:1|9|91|011|00)(?=\d{3}$)/, '');
  if (EMERGENCY.has(digits) || EMERGENCY.has(core)) return 'emergency';
  if (/^[2-9]11$/.test(digits) || /^[2-9]11$/.test(core)) return 'n11';
  if (digits.length <= 6) return 'short_code';
  // The NANP national part, when the input reads as a +1 / 10-digit number.
  const s = raw.trim();
  const national = s.startsWith('+')
    ? (digits.startsWith('1') && digits.length === 11 ? digits.slice(1) : null)
    : digits.length === 10 ? digits : digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : null;
  if (national) {
    const npa = national.slice(0, 3);
    const nxx = national.slice(3, 6);
    // An N11 area code or exchange is never assignable — refuse as N11, not merely "invalid".
    if (/^[2-9]11$/.test(npa) || /^[2-9]11$/.test(nxx)) return 'n11';
    if (npa === '900' || npa === '976' || nxx === '976') return 'premium';
  }
  return normalizeE164(raw) ? null : 'invalid';
}

export const BLOCKED_REASON_TEXT: Record<BlockedReason, string> = {
  emergency: 'Digby never calls or texts emergency numbers. If this is an emergency, call 911 yourself.',
  n11: 'Digby never calls or texts N11 service numbers (211, 311, 411, 511, 611, 711, 811).',
  premium: 'Digby never calls or texts premium or toll numbers (1-900, 1-976).',
  short_code: 'Digby never texts or calls short codes or service codes — only full phone numbers.',
  invalid: 'That is not a full phone number. Give one number in international form, such as +1 514 555 0123.',
};

/** True for +1 numbers (NANP). */
export function isNanp(e164: string): boolean {
  return String(e164 ?? '').startsWith('+1');
}

/** Country calling codes are 1–3 digits; an allowlist entry like "44" or "+44". Normalised list, deduped. */
export function normalizeCountryAllowlist(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  const out = new Set<string>();
  for (const v of list) {
    const d = String(v ?? '').replace(/\D/g, '');
    if (/^[1-9]\d{0,2}$/.test(d) && d !== '1') out.add(d);
  }
  return [...out].slice(0, 30);
}

/** May outbound reach this number? NANP always; others only when their calling code is allowlisted. */
export function countryAllowed(e164: string, allowlist: readonly string[]): boolean {
  if (isNanp(e164)) return true;
  return allowlist.some((cc) => e164.startsWith(`+${cc}`));
}

/** Log form: `+1•••••••34`. Never the whole number. */
export function maskPhone(e164: unknown): string {
  const s = String(e164 ?? '');
  const d = s.replace(/\D/g, '');
  if (d.length < 4) return '•••';
  const cc = s.startsWith('+1') ? '+1' : '+';
  return `${cc}${'•'.repeat(Math.max(3, d.length - (cc === '+1' ? 3 : 2)))}${d.slice(-2)}`;
}

/** UI / admin form: `+1 •••-•••-1234` (last four). */
export function maskPhoneForDisplay(e164: unknown): string {
  const s = String(e164 ?? '');
  const d = s.replace(/\D/g, '');
  if (d.length < 6) return '•••';
  if (s.startsWith('+1') && d.length === 11) return `+1 •••-•••-${d.slice(-4)}`;
  return `+${d.slice(0, Math.min(3, d.length - 4)).replace(/\d/g, '•')}… ${d.slice(-4)}`;
}

/** `+1 514 555 0123` for a number the person owns (their own verified phone, their line). */
export function formatPhone(e164: unknown): string {
  const s = String(e164 ?? '');
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(s);
  return m ? `+1 ${m[1]} ${m[2]} ${m[3]}` : s;
}

/** A list of E.164 numbers from user input: normalised, deduped, capped. Returns the bad entries too. */
export function normalizeNumberList(list: unknown, max: number): { numbers: string[]; invalid: string[] } {
  const numbers: string[] = [];
  const invalid: string[] = [];
  if (!Array.isArray(list)) return { numbers, invalid };
  for (const raw of list) {
    const n = normalizeE164(String(raw ?? ''));
    if (!n) { invalid.push(String(raw ?? '').slice(0, 40)); continue; }
    if (!numbers.includes(n)) numbers.push(n);
  }
  return { numbers: numbers.slice(0, max), invalid };
}

/**
 * More than one recipient in one field ("+1514…, +1438…", "a and b", an
 * array)? Outbound is one recipient per action — no bulk sending.
 */
export function looksLikeSeveralRecipients(raw: unknown): boolean {
  if (Array.isArray(raw)) return raw.length !== 1;
  const s = String(raw ?? '');
  if (/[,;\n/]|\band\b|&/i.test(s)) return true;
  // Two separate runs of 7+ digits.
  return (s.match(/\+?\d[\d\s().-]{6,}\d/g) ?? []).length > 1;
}

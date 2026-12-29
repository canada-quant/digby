/**
 * Configurable PII / DLP Egress Scanner (SOTA Phase 2C).
 *
 * Complements `platform/secret-scan.ts` (API keys, tokens, passwords) with
 * regulated-enterprise PII & financial-data egress protection:
 *
 *   Built-in deterministic detectors (high-precision, mathematically verified):
 *     - `PAYMENT_CARD`: Visa / Mastercard / Amex / Discover PANs verified by
 *       exact card-network BIN prefix + Luhn checksum (never flags timestamps
 *       or arbitrary 16-digit IDs).
 *     - `US_SSN`:       US Social Security Number (`NNN-NN-NNNN`, rejecting
 *       invalid SSA area 000/666/9xx, group 00, serial 0000).
 *     - `CA_SIN`:       Canadian Social Insurance Number (9 digits starting
 *       with 1–7 or 9, passing Canada's Luhn checksum, requiring grouping or
 *       explicit SIN context cue).
 *     - `IBAN`:         International Bank Account Number (ISO 13616 country
 *       length + MOD-97 checksum = 1).
 *     - `EMAIL`:        Opt-in category (disabled by default to avoid disrupting
 *       ordinary business workflows).
 *     - `PHONE`:        Opt-in category (North American / E.164 phone numbers).
 *
 *   Custom rules:
 *     - Orgs can register up to 16 custom regex patterns (bounded length,
 *       nested-quantifier ReDoS rejected on save).
 *
 *   Modes:
 *     - `'off'`    — disabled (default when an org has no policy configured).
 *     - `'audit'`  — logs category counts only (NEVER raw values), lets text pass.
 *     - `'redact'` — replaces matched spans with `[REDACTED:<CATEGORY>]`.
 *     - `'block'`  — refuses egress (`action: 'blocked'`) with a safe message
 *                    naming only the triggered category.
 */

import { storeGet, storePut } from '../memory/context-store';
import prisma from '../../../config/database';

export type DlpMode = 'off' | 'audit' | 'redact' | 'block';

export type DlpBuiltinCategory =
  | 'PAYMENT_CARD'
  | 'US_SSN'
  | 'CA_SIN'
  | 'IBAN'
  | 'EMAIL'
  | 'PHONE';

export const DLP_BUILTIN_CATEGORIES: readonly DlpBuiltinCategory[] = [
  'PAYMENT_CARD',
  'US_SSN',
  'CA_SIN',
  'IBAN',
  'EMAIL',
  'PHONE',
];

export const DLP_DEFAULT_CATEGORIES: readonly DlpBuiltinCategory[] = [
  'PAYMENT_CARD',
  'US_SSN',
  'CA_SIN',
  'IBAN',
];

export interface DlpCustomRule {
  id: string;
  label: string;
  pattern: string;
  flags?: string;
}

export interface OrgDlpPolicy {
  mode: DlpMode;
  categories: DlpBuiltinCategory[];
  customRules: DlpCustomRule[];
  updatedAt?: string;
  updatedBy?: string | null;
}

export interface DlpHit {
  category: string;
  count: number;
}

export interface DlpScanResult {
  action: 'allow' | 'redacted' | 'blocked';
  text: string;
  hits: DlpHit[];
  reason?: string;
}

export const MAX_CUSTOM_DLP_RULES = 16;
export const MAX_CUSTOM_DLP_PATTERN_CHARS = 240;

/** Default org policy when none is configured (zero behavior change until an org opts in). */
export function defaultOrgDlpPolicy(): OrgDlpPolicy {
  return {
    mode: 'off',
    categories: [...DLP_DEFAULT_CATEGORIES],
    customRules: [],
  };
}

// ── Mathematical validators (near-zero false positives) ──────────────────────

/** Standard Luhn checksum (Payment Cards & Canadian SIN). */
export function passesLuhn(digits: string): boolean {
  if (!/^\d+$/.test(digits) || digits.length < 9) return false;
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

/** Verify major card network BIN prefix + length. */
export function isMajorCardBin(digits: string): boolean {
  const len = digits.length;
  // Visa: 13, 16, or 19 digits starting with 4
  if (digits.startsWith('4') && (len === 13 || len === 16 || len === 19)) return true;
  // Mastercard: 16 digits starting with 51-55 or 2221-2720
  if (len === 16) {
    const p2 = Number(digits.slice(0, 2));
    const p4 = Number(digits.slice(0, 4));
    if ((p2 >= 51 && p2 <= 55) || (p4 >= 2221 && p4 <= 2720)) return true;
  }
  // Amex: 15 digits starting with 34 or 37
  if (len === 15 && (digits.startsWith('34') || digits.startsWith('37'))) return true;
  // Discover: 16 digits starting with 6011 or 65
  if (len === 16 && (digits.startsWith('6011') || digits.startsWith('65'))) return true;
  return false;
}

const IBAN_LENGTHS: Readonly<Record<string, number>> = {
  AT: 20, BE: 16, CH: 21, DE: 22, DK: 18, ES: 24, FI: 18, FR: 27,
  GB: 22, IE: 22, IT: 27, LU: 20, NL: 18, NO: 15, PL: 28, PT: 25, SE: 24,
};

/** ISO 13616 IBAN MOD-97 verification. */
export function passesIbanMod97(raw: string): boolean {
  const clean = raw.replace(/\s+/g, '').toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(clean)) return false;
  const cc = clean.slice(0, 2);
  const expectedLen = IBAN_LENGTHS[cc];
  if (expectedLen && clean.length !== expectedLen) return false;
  const rearranged = clean.slice(4) + clean.slice(0, 4);
  let remainder = 0;
  for (let i = 0; i < rearranged.length; i++) {
    const code = rearranged.charCodeAt(i);
    if (code >= 48 && code <= 57) {
      remainder = (remainder * 10 + (code - 48)) % 97;
    } else if (code >= 65 && code <= 90) {
      const val = code - 55; // A=10..Z=35
      remainder = (remainder * 100 + val) % 97;
    } else {
      return false;
    }
  }
  return remainder === 1;
}

/** Reject obviously catastrophic nested quantifiers in user-supplied regexes. */
export function isSafeCustomRegex(pattern: string): boolean {
  if (!pattern || pattern.length > MAX_CUSTOM_DLP_PATTERN_CHARS) return false;
  // Block nested quantifiers like (a+)+, (.*)*, ([a-z]+){2,}
  if (/\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)[+*{]/.test(pattern)) return false;
  try {
    // eslint-disable-next-line no-new
    new RegExp(pattern, 'g');
    return true;
  } catch {
    return false;
  }
}

// ── Pattern scanners ─────────────────────────────────────────────────────────

const CARD_CANDIDATE_RE = /(?<![A-Za-z0-9])(?:\d[ -]?){13,19}(?![A-Za-z0-9])/g;
const US_SSN_RE = /\b(?!000|666|9\d\d)(\d{3})-(?!00)(\d{2})-(?!0000)(\d{4})\b/g;
const CA_SIN_GROUPED_RE = /\b([1-79]\d{2})[- ](\d{3})[- ](\d{3})\b/g;
const CA_SIN_CONTEXT_RE = /\b(?:sin|social\s+insurance(?:\s+number)?)\b[^0-9]{0,20}([1-79]\d{8})\b/gi;
const IBAN_CANDIDATE_RE = /\b([A-Z]{2}\d{2}(?:\s?[A-Z0-9]{4}){2,7}(?:\s?[A-Z0-9]{1,4})?)\b/g;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const PHONE_RE = /(?<!\w)(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]\d{3}[-.\s]\d{4}(?!\w)/g;

/**
 * Scan and optionally redact/block PII & DLP matches in a text string.
 * Pure & deterministic — NEVER returns raw matched PII in `hits`.
 */
export function applyDlpEgress(text: string, policy: OrgDlpPolicy | null | undefined): DlpScanResult {
  const input = String(text ?? '');
  if (!input || !policy || policy.mode === 'off') {
    return { action: 'allow', text: input, hits: [] };
  }

  const enabled = new Set<string>(policy.categories ?? []);
  const counts = new Map<string, number>();
  const bump = (cat: string) => counts.set(cat, (counts.get(cat) ?? 0) + 1);
  const shouldRedact = policy.mode === 'redact';

  let out = input;

  if (enabled.has('PAYMENT_CARD')) {
    out = out.replace(CARD_CANDIDATE_RE, (m) => {
      const digits = m.replace(/\D/g, '');
      if (!isMajorCardBin(digits) || !passesLuhn(digits)) return m;
      bump('PAYMENT_CARD');
      return shouldRedact ? '[REDACTED:PAYMENT_CARD]' : m;
    });
  }

  if (enabled.has('US_SSN')) {
    out = out.replace(US_SSN_RE, (m) => {
      bump('US_SSN');
      return shouldRedact ? '[REDACTED:US_SSN]' : m;
    });
  }

  if (enabled.has('CA_SIN')) {
    out = out.replace(CA_SIN_GROUPED_RE, (m, a, b, c) => {
      const digits = `${a}${b}${c}`;
      if (!passesLuhn(digits)) return m;
      bump('CA_SIN');
      return shouldRedact ? '[REDACTED:CA_SIN]' : m;
    });
    out = out.replace(CA_SIN_CONTEXT_RE, (m, digits: string) => {
      if (!passesLuhn(digits)) return m;
      bump('CA_SIN');
      return shouldRedact ? m.replace(digits, '[REDACTED:CA_SIN]') : m;
    });
  }

  if (enabled.has('IBAN')) {
    out = out.replace(IBAN_CANDIDATE_RE, (m) => {
      if (!passesIbanMod97(m)) return m;
      bump('IBAN');
      return shouldRedact ? '[REDACTED:IBAN]' : m;
    });
  }

  if (enabled.has('EMAIL')) {
    out = out.replace(EMAIL_RE, (m) => {
      bump('EMAIL');
      return shouldRedact ? '[REDACTED:EMAIL]' : m;
    });
  }

  if (enabled.has('PHONE')) {
    out = out.replace(PHONE_RE, (m) => {
      bump('PHONE');
      return shouldRedact ? '[REDACTED:PHONE]' : m;
    });
  }

  for (const rule of (policy.customRules ?? []).slice(0, MAX_CUSTOM_DLP_RULES)) {
    if (!isSafeCustomRegex(rule.pattern)) continue;
    const safeFlags = `${String(rule.flags ?? 'i').replace(/[^imsu]/g, '')}g`;
    try {
      const re = new RegExp(rule.pattern, safeFlags);
      const label = `CUSTOM:${rule.label || rule.id}`;
      out = out.replace(re, (m) => {
        if (!m) return m;
        bump(label);
        return shouldRedact ? `[REDACTED:${label}]` : m;
      });
    } catch { /* skip broken custom rule */ }
  }

  const hits: DlpHit[] = [...counts.entries()].map(([category, count]) => ({ category, count }));
  if (!hits.length) {
    return { action: 'allow', text: input, hits: [] };
  }
  if (policy.mode === 'block') {
    const cats = hits.map((h) => h.category).join(', ');
    return {
      action: 'blocked',
      text: input,
      hits,
      reason: `Blocked by organization DLP egress policy (${cats}). Remove sensitive data and retry.`,
    };
  }
  if (policy.mode === 'redact') {
    return { action: 'redacted', text: out, hits };
  }
  return { action: 'allow', text: input, hits };
}

/**
 * Apply an org DLP policy to an OpenAI-style `messages` array without mutating
 * the input array. Returns `{ blocked, reason, messages, hits }`.
 */
export function applyDlpToMessages<T extends { role?: string; content?: unknown }>(
  messages: readonly T[],
  policy: OrgDlpPolicy | null | undefined,
): { blocked: boolean; reason?: string; messages: T[]; hits: DlpHit[] } {
  if (!policy || policy.mode === 'off' || !messages.length) {
    return { blocked: false, messages: [...messages], hits: [] };
  }
  const agg = new Map<string, number>();
  const merge = (hits: DlpHit[]) => {
    for (const h of hits) agg.set(h.category, (agg.get(h.category) ?? 0) + h.count);
  };
  let blockedReason: string | undefined;

  const out: T[] = messages.map((msg) => {
    if (!msg || typeof msg !== 'object') return msg;
    if (typeof msg.content === 'string') {
      const r = applyDlpEgress(msg.content, policy);
      merge(r.hits);
      if (r.action === 'blocked' && !blockedReason) blockedReason = r.reason;
      return r.action === 'redacted' ? { ...msg, content: r.text } : msg;
    }
    if (Array.isArray(msg.content)) {
      let changed = false;
      const nextParts = msg.content.map((p: any) => {
        if (p && typeof p === 'object' && typeof p.text === 'string') {
          const r = applyDlpEgress(p.text, policy);
          merge(r.hits);
          if (r.action === 'blocked' && !blockedReason) blockedReason = r.reason;
          if (r.action === 'redacted') { changed = true; return { ...p, text: r.text }; }
        }
        return p;
      });
      return changed ? { ...msg, content: nextParts } : msg;
    }
    return msg;
  });

  const hits = [...agg.entries()].map(([category, count]) => ({ category, count }));
  return {
    blocked: Boolean(blockedReason),
    ...(blockedReason ? { reason: blockedReason } : {}),
    messages: out,
    hits,
  };
}

// ── Org policy persistence (ContextStoreEntry — zero schema migration) ────────

const DLP_NS_PREFIX = 'org-dlp-policy';
const DLP_CONFIG_KEY = 'config';
const ORG_DLP_USER_CACHE_TTL_MS = 30_000;
const ORG_DLP_USER_CACHE_MAX_ENTRIES = 2_048;

interface CachedUserOrgDlp {
  orgId: string | null;
  policy: OrgDlpPolicy;
  expiresAt: number;
}

const orgDlpUserCache = new Map<string, CachedUserOrgDlp>();

/** Test seam: clear the per-user org DLP TTL cache. */
export function __resetOrgDlpCacheForTests(): void {
  orgDlpUserCache.clear();
}

export function validateOrgDlpPolicyInput(raw: any): { ok: true; policy: OrgDlpPolicy } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'DLP policy body must be a JSON object.' };
  const mode = String(raw.mode ?? 'off').toLowerCase() as DlpMode;
  if (!['off', 'audit', 'redact', 'block'].includes(mode)) {
    return { ok: false, error: `Invalid DLP mode "${raw.mode}". Expected off, audit, redact, or block.` };
  }
  const allowedCats = new Set<string>(DLP_BUILTIN_CATEGORIES);
  const categories: DlpBuiltinCategory[] = Array.isArray(raw.categories)
    ? [...new Set(raw.categories.map((c: unknown) => String(c).toUpperCase()).filter((c: string) => allowedCats.has(c)))] as DlpBuiltinCategory[]
    : [...DLP_DEFAULT_CATEGORIES];

  const customRules: DlpCustomRule[] = [];
  if (Array.isArray(raw.customRules)) {
    if (raw.customRules.length > MAX_CUSTOM_DLP_RULES) {
      return { ok: false, error: `At most ${MAX_CUSTOM_DLP_RULES} custom DLP rules are allowed.` };
    }
    for (let i = 0; i < raw.customRules.length; i++) {
      const r = raw.customRules[i];
      if (!r || typeof r !== 'object') return { ok: false, error: `customRules[${i}] must be an object.` };
      const pattern = String(r.pattern ?? '').trim();
      if (!isSafeCustomRegex(pattern)) {
        return { ok: false, error: `customRules[${i}] pattern is invalid or unsafe (max ${MAX_CUSTOM_DLP_PATTERN_CHARS} chars, no nested quantifiers).` };
      }
      const id = String(r.id ?? `rule_${i + 1}`).trim().slice(0, 48).replace(/[^A-Za-z0-9_-]/g, '_') || `rule_${i + 1}`;
      const label = String(r.label ?? id).trim().slice(0, 64).replace(/[^A-Za-z0-9 _-]/g, '') || id;
      const flags = typeof r.flags === 'string' ? r.flags.replace(/[^imsu]/g, '') : 'i';
      customRules.push({ id, label, pattern, flags });
    }
  }
  return { ok: true, policy: { mode, categories, customRules } };
}

export async function getOrgDlpPolicy(orgId: string): Promise<OrgDlpPolicy> {
  if (!orgId) return defaultOrgDlpPolicy();
  // Propagate DB/store failures instead of silently downgrading to `mode: 'off'`
  // so fail-closed callers (OpenAI /v1, A2A, chat-agent, outbound channels) never
  // bypass a configured `block` or `redact` policy during a store outage.
  const stored = await storeGet<OrgDlpPolicy>([DLP_NS_PREFIX, orgId], DLP_CONFIG_KEY);
  if (!stored) return defaultOrgDlpPolicy();
  return {
    mode: stored.mode ?? 'off',
    categories: Array.isArray(stored.categories) ? stored.categories : [...DLP_DEFAULT_CATEGORIES],
    customRules: Array.isArray(stored.customRules) ? stored.customRules : [],
    ...(stored.updatedAt ? { updatedAt: stored.updatedAt } : {}),
    ...(stored.updatedBy !== undefined ? { updatedBy: stored.updatedBy } : {}),
  };
}

/**
 * Look up the active org DLP policy for a user (mock-safe for partial-Prisma unit tests,
 * fail-closed on real DB/store errors when `membership.findFirst` is wired).
 */
export async function resolveUserOrgDlpPolicy(
  userId: string | null | undefined,
): Promise<{ orgId: string | null; policy: OrgDlpPolicy }> {
  if (!userId) return { orgId: null, policy: defaultOrgDlpPolicy() };
  const findFirst = (prisma as any)?.membership?.findFirst;
  if (typeof findFirst !== 'function') {
    return { orgId: null, policy: defaultOrgDlpPolicy() };
  }
  const now = Date.now();
  const cached = orgDlpUserCache.get(userId);
  if (cached && cached.expiresAt > now) {
    return { orgId: cached.orgId, policy: cached.policy };
  }
  const membership = await prisma.membership.findFirst({
    where: { userId },
    select: { organizationId: true },
    orderBy: { createdAt: 'asc' },
  });
  const result = !membership?.organizationId
    ? { orgId: null, policy: defaultOrgDlpPolicy() }
    : { orgId: membership.organizationId, policy: await getOrgDlpPolicy(membership.organizationId) };
  if (orgDlpUserCache.size >= ORG_DLP_USER_CACHE_MAX_ENTRIES) {
    const oldestKey = orgDlpUserCache.keys().next().value;
    if (oldestKey !== undefined) orgDlpUserCache.delete(oldestKey);
  }
  orgDlpUserCache.set(userId, { ...result, expiresAt: now + ORG_DLP_USER_CACHE_TTL_MS });
  return result;
}

export async function saveOrgDlpPolicy(
  orgId: string,
  policy: OrgDlpPolicy,
  updatedBy?: string | null,
): Promise<OrgDlpPolicy> {
  const next: OrgDlpPolicy = {
    ...policy,
    updatedAt: new Date().toISOString(),
    updatedBy: updatedBy ?? null,
  };
  await storePut([DLP_NS_PREFIX, orgId], DLP_CONFIG_KEY, next as unknown as Record<string, unknown>);
  // Invalidate cached per-user org DLP entries so policy updates take effect immediately.
  orgDlpUserCache.clear();
  return next;
}

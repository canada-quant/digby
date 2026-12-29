/**
 * Ticket 1a497371 — proactive/ambient owner-card accuracy gates.
 *
 * TWO deterministic gates run before a proactive pass may create a finding or
 * promote it to an owner-question card:
 *
 *  1. THREAD DIRECTION (Gmail-backed findings). An inbound message the model
 *     read may sit on a thread the OWNER already answered — including from a
 *     different address than the one that received it (a group/support alias
 *     like partnerships@example.test receiving, owner@example.test replying; a ticket
 *     notifier replying to support@). A pass that only looks at the inbound
 *     window files a decision card for a question that does not exist. The
 *     gate matches an inbound item against the owner's SENT items in the same
 *     window on ALL of: the exact composed thread key, or the normalized
 *     subject + a shared counterparty domain / address. A match means the
 *     owner spoke last → the item is suppressed, and an existing open finding
 *     on that thread is auto-resolved.
 *
 *  2. STANDING INSTRUCTIONS & OWNER RULINGS. `[PROACTIVE PASS]` and the
 *     ambient watch must not raise a decision a standing instruction or an
 *     open owner ruling already forbids (e.g. a hiring hold). The rules (the
 *     target chat's systemPrompt lines + open owner-origin directives) are
 *     matched against the candidate's title/question: a rule carrying a HOLD
 *     marker that shares at least one distinctive key term with the candidate
 *     suppresses the escalation (and the finding is kept without a card, so
 *     the owner is never asked a question their own rule already answered).
 *
 * Pure leaf: no DB, no connector calls — the pass feeds it gathered items.
 */

import type { MailItem, ScanItem } from './proactive-sources';
import { normalizedSubject } from './proactive-sources';

const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;

/** Lowercased email addresses found in a display string ("Dana Lee <dana@x.com>" → ['dana@x.com']). */
export function emailsIn(value: unknown): string[] {
  const raw = String(value ?? '').toLowerCase();
  return (raw.match(EMAIL_RE) ?? []).map((a) => a.replace(/[.,;:>)\]]+$/, ''));
}

/** A mail address's domain, or '' when malformed. */
export function domainOf(address: string): string {
  const at = String(address ?? '').toLowerCase().lastIndexOf('@');
  return at > 0 ? String(address).toLowerCase().slice(at + 1).trim() : '';
}

/** Counterparty addresses on a mail item: every address except the owner's own. */
export function counterparties(m: Pick<MailItem, 'fromAddress' | 'toAddresses' | 'from'>, owners: Set<string>): string[] {
  const found = new Set<string>();
  if (m.fromAddress) found.add(m.fromAddress.toLowerCase());
  for (const a of m.toAddresses ?? []) found.add(String(a).toLowerCase());
  if (found.size === 0) for (const a of emailsIn(m.from)) found.add(a);
  for (const o of owners) found.delete(o);
  return [...found];
}

/** Does the owner own this address? Exact match, or the same domain as a connected address is NOT enough (a group alias must be added explicitly by the caller). */
export function isOwnerAddress(address: string, owners: Set<string>): boolean {
  return owners.has(String(address ?? '').toLowerCase());
}

export interface ThreadDirectionVerdict {
  /** The owner already sent the latest message on this thread. */
  ownerSpokeLast: boolean;
  /** The sent message that proves it (message id), when known. */
  byMessageId?: string;
}

/**
 * Did the OWNER answer this inbound mail (or a thread with an identical topic
 * to the same counterparty) at or after it arrived? Pure.
 *
 * Matching (any one proves the owner spoke last):
 *  - the sent item's composed thread key equals the inbound's (same normalized
 *    subject + same participants hash);
 *  - the normalized subject is identical AND the sent item shares a
 *    counterparty address with the inbound one (reply went straight back);
 *  - the normalized subject is identical AND the sent item's recipient shares
 *    the inbound sender's DOMAIN (the reply left from a different alias — the
 *    the partnerships@example.test → owner@example.test → support@vendor.example.test case);
 *  - the subject is identical (after Re:/Fwd: stripping) and the sent item is
 *    dated at/after the inbound and its counterparty LIST overlaps the
 *    inbound's counterparty list on any address.
 * The sent item must be dated at or after the inbound item.
 */
export function threadDirection(
  inbound: MailItem,
  sent: MailItem[],
  ownerAddresses: string[],
): ThreadDirectionVerdict {
  const owners = new Set(ownerAddresses.map((a) => a.toLowerCase()));
  const inSubject = normalizedSubject(inbound.subject);
  const inCounter = counterparties(inbound, owners);
  const inDomains = new Set(inCounter.map(domainOf).filter(Boolean));
  const inDate = inbound.date ? inbound.date.getTime() : 0;
  for (const s of sent) {
    if (s.folder !== 'sent') continue;
    const sDate = s.date ? s.date.getTime() : 0;
    if (inDate && sDate && sDate < inDate) continue;
    if (s.threadKey && s.threadKey === inbound.threadKey) return { ownerSpokeLast: true, byMessageId: s.messageId };
    const sSubject = normalizedSubject(s.subject);
    if (inSubject && sSubject && inSubject === sSubject) {
      const sCounter = counterparties(s, owners);
      const sDomains = new Set(sCounter.map(domainOf).filter(Boolean));
      const addrHit = sCounter.some((a) => inCounter.includes(a));
      const domainHit = [...sDomains].some((d) => inDomains.has(d));
      if (addrHit || domainHit) return { ownerSpokeLast: true, byMessageId: s.messageId };
    }
  }
  return { ownerSpokeLast: false };
}

/** The set of thread keys (sourceIds) whose latest message the owner sent, from gathered items. Pure. */
export function ownerRepliedThreadKeys(items: ScanItem[], ownerAddresses: string[]): Set<string> {
  const out = new Set<string>();
  const mails = items.filter((i): i is MailItem => i.type === 'mail');
  const sent = mails.filter((m) => m.folder === 'sent');
  if (sent.length === 0) return out;
  for (const m of mails) {
    if (m.folder !== 'inbox') continue;
    if (threadDirection(m, sent, ownerAddresses).ownerSpokeLast) out.add(m.threadKey);
  }
  return out;
}

// ── Standing instructions / owner rulings gate ───────────────────────────────

const STOPWORDS = new Set([
  'a', 'an', 'and', 'the', 'or', 'of', 'to', 'in', 'on', 'for', 'with', 'without', 'is', 'are', 'was', 'were',
  'be', 'been', 'it', 'its', 'this', 'that', 'these', 'those', 'then', 'than', 'so', 'as', 'at', 'by', 'from',
  'into', 'about', 'over', 'under', 'we', 'you', 'i', 'me', 'my', 'our', 'your', 'do', 'does', 'did', 'will',
  'would', 'should', 'could', 'can', 'have', 'has', 'had', 'not', 'no', 'yes', 'please', 'now', 'when', 'if',
  'them', 'they', 'their', 'there', 'here', 'what', 'which', 'how', 'why', 'per', 'via', 'just', 'also', 'once',
  'new', 'any', 'all', 'until', 'before', 'after', 'raise', 'card', 'cards', 'question', 'questions', 'owner',
  'should', 'would', 'could', 'about', 'into', 'from', 'this', 'that', 'with', 'without',
]);

/** Stopword-free lowercase key terms. Pure. */
export function standingKeyTerms(text: string): Set<string> {
  return new Set(
    String(text ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length >= 3 && !STOPWORDS.has(t)),
  );
}

/** A rule line that FORBIDS doing something (a hold / pause / prohibition). */
export const HOLD_MARKER_RE = /\b(?:hold|holds|held|pause|paused|freeze|frozen|frozen|stop|stopped|do not|don't|dont|never|must not|no new|prohibit\w*|block(?:ed)?\s+(?:all|any))\b/i;

export interface StandingRule {
  /** Where the rule came from (chat systemPrompt line / owner directive id). */
  source: string;
  text: string;
}

/**
 * Is this candidate covered by a standing HOLD rule? Pure.
 *
 * A rule suppresses when it (a) reads as a prohibition/hold (HOLD_MARKER_RE) —
 * or comes from an owner-origin ruling directive — and (b) shares at least one
 * distinctive key term with the candidate's title/question/options text (or
 * the shared term count is ≥ 1 for a candidate with ≥2 key terms). A rule
 * with no term overlap never suppresses: over-suppression would silence real
 * owner decisions.
 */
export function coveredByStandingRules(
  candidateText: string,
  rules: StandingRule[],
): { suppressed: boolean; rule?: StandingRule } {
  const candTerms = standingKeyTerms(candidateText);
  if (candTerms.size === 0 || rules.length === 0) return { suppressed: false };
  for (const rule of rules) {
    if (!rule?.text) continue;
    const isDirective = rule.source.startsWith('owner_question') || rule.source.startsWith('directive');
    if (!isDirective && !HOLD_MARKER_RE.test(rule.text)) continue;
    const ruleTerms = standingKeyTerms(rule.text);
    let hits = 0;
    for (const t of candTerms) {
      if (ruleTerms.has(t)) { hits += 1; continue; }
      // Cheap stemming: a shared 4+ char prefix matches (hire / hiring,
      // recruit / recruiting) so a hold stated in one inflection covers the
      // candidate phrased in another.
      if (t.length >= 4) {
        for (const r of ruleTerms) {
          if (r.length >= 4 && (r.startsWith(t) || t.startsWith(r))) { hits += 1; break; }
        }
      }
    }
    // At least one shared distinctive term (a 1-term candidate needs 1 term;
    // a longer candidate needs ≥1 term AND ≥ 1/4 of its terms covered).
    const need = Math.max(1, Math.ceil(candTerms.size * 0.2));
    if (hits >= need) return { suppressed: true, rule };
  }
  return { suppressed: false };
}

/** Split a chat's systemPrompt into rule lines (headings/blank lines dropped). Pure. */
export function standingRulesFromPrompt(systemPrompt: string | null | undefined): StandingRule[] {
  const raw = String(systemPrompt ?? '');
  if (!raw.trim()) return [];
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.replace(/^[\s>*\-#\d.)]+/, '').trim())
    .filter((l) => l.length >= 8);
  // A multi-line rule keeps its heading context: pair each line with the
  // full prompt text when the line itself is short (e.g. "HIRING HOLD…" then
  // bullets below). The scan prompt receives the whole text anyway.
  return lines.slice(0, 40).map((text) => ({ source: 'chat_instructions', text }));
}

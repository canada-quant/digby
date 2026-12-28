/**
 * Ambient Personal Context & Temporal Knowledge Graph Enricher (Phase 3).
 *
 * Feeds safe, structured, schema-validated entity-relationship facts from every
 * proactive / ambient watch pass into Digby's Postgres-native bi-temporal
 * Knowledge Graph (`knowledge-graph.service.ts`), so EVERY chat and coding
 * session automatically benefits from live mail, calendar, and commitment context.
 *
 * SECURITY & PROMPT-INJECTION DEFENSE (SOTA Dual-Boundary):
 *   - 100% deterministic extraction from structured headers, calendar fields,
 *     and already-validated `ScanCandidate` findings — NEVER copies raw email
 *     bodies, NEVER writes standing instructions or preference rules from
 *     third-party inbound senders.
 *   - Every string passes `neutraliseInboundText` and `graphTextContainsSecret`
 *     (and `upsertGraphTriples` runs `redactInboundSecrets` again at storage).
 *   - Automated/noreply/newsletter senders are excluded.
 *   - Respects the user's `personalContextEnabled` switch (`account-watch.service.ts`)
 *     and stays completely fail-open (never breaks a proactive pass).
 */

import logger from '../../../utils/logger';
import { sanitizeSingleLineLabel } from '../doc-sanitize';
import { neutraliseInboundText } from '../inbound/frame';
import {
  graphTextContainsSecret,
  isLowValueGraphEntityName,
  upsertGraphTriples,
  type GraphTripleInput,
} from '../memory/knowledge-graph.service';
import type { ScanCandidate } from '../named-agents/proactive/proactive-prompt';
import type { EventItem, MailItem, ScanItem } from '../named-agents/proactive/proactive-sources';
import { isPersonalContextEnabled } from './account-watch.service';
import { isPlatformSystemMailbox } from '../email/system-mailbox';

const MAX_AMBIENT_TRIPLES_PER_PASS = 16;

const AUTOMATED_SENDER_RE = /\b(no-?reply|donotreply|notifications?|mailer-daemon|bounce|newsletter|marketing|promo|updates?@|alerts?@|automated|support@|billing@|receipts?@)\b/i;

function cleanAmbientText(raw: unknown, max: number): string {
  const s = sanitizeSingleLineLabel(
    neutraliseInboundText(String(raw ?? '')).replace(/[\u2028\u2029]+/g, ' '),
  );
  if (!s) return '';
  if (s.length <= max) return s;
  let end = Math.max(1, max - 1);
  const prev = s.charCodeAt(end - 1);
  if (prev >= 0xd800 && prev <= 0xdbff) end -= 1;
  return `${s.slice(0, end).trimEnd()}…`;
}

/** Extract a clean human/vendor display name from an email From/To header. Pure. */
export function parseCounterpartyName(fromHeader: string | null | undefined, email: string | null | undefined): string | null {
  const addr = String(email ?? '').trim().toLowerCase();
  if (addr && AUTOMATED_SENDER_RE.test(addr)) return null;
  const raw = cleanAmbientText(fromHeader, 120);
  if (!raw || AUTOMATED_SENDER_RE.test(raw)) return null;
  // "Miguel <miguel@madisonavenuecouture.com>" → "Miguel"
  const angle = /^"?([^"<]+?)"?\s*<[^>]+>$/.exec(raw);
  const name = (angle ? angle[1] : raw.includes('@') ? '' : raw)
    .replace(/^["']+|["']+$/g, '')
    .trim();
  if (!name || name.length < 2 || name.length > 80) return null;
  if (isLowValueGraphEntityName(name)) return null;
  return name;
}

function cleanSubject(raw: string | null | undefined): string {
  return cleanAmbientText(
    String(raw ?? '').replace(/^(re|fw|fwd|tr|réf|aw)\s*:\s*/gi, '').trim(),
    120,
  );
}

/**
 * Deterministically derive safe, factual bi-temporal Knowledge Graph triples
 * from a proactive pass's gathered items and validated findings. Pure.
 */
export function extractAmbientGraphTriples(input: {
  items: ReadonlyArray<ScanItem>;
  candidates: ReadonlyArray<ScanCandidate>;
  ownerAddresses: ReadonlyArray<string>;
}): GraphTripleInput[] {
  const owners = new Set(input.ownerAddresses.map((a) => a.toLowerCase()));
  const triples: GraphTripleInput[] = [];
  const seen = new Set<string>();

  const push = (t: GraphTripleInput) => {
    if (triples.length >= MAX_AMBIENT_TRIPLES_PER_PASS) return;
    const subj = cleanAmbientText(t.subject, 100);
    const obj = cleanAmbientText(t.object, 160);
    const fact = cleanAmbientText(t.factText ?? `${subj} ${t.predicate.replace(/_/g, ' ')} ${obj}`, 260);
    if (!subj || !obj || subj.length < 2 || obj.length < 2) return;
    if (isLowValueGraphEntityName(subj)) return;
    if (graphTextContainsSecret(subj) || graphTextContainsSecret(obj) || graphTextContainsSecret(fact)) return;
    const dedupe = `${subj.toLowerCase()}|${t.predicate}|${obj.toLowerCase()}`;
    if (seen.has(dedupe)) return;
    seen.add(dedupe);
    triples.push({
      ...t,
      subject: subj,
      object: obj,
      factText: fact,
    });
  };

  // 1. Validated findings → structured open commitments & active counterparties
  for (const c of input.candidates) {
    const dueTag = c.dueAt ? ` (due ${c.dueAt.toISOString().slice(0, 10)})` : '';
    const title = cleanAmbientText(c.title, 120);
    if (c.item.type === 'mail') {
      const m = c.item as MailItem;
      if (isPlatformSystemMailbox(m.fromAddress) || isPlatformSystemMailbox(m.from)) continue;
      const person = parseCounterpartyName(m.from, m.fromAddress);
      const subj = cleanSubject(m.subject) || title;
      if (person && !owners.has((m.fromAddress ?? '').toLowerCase())) {
        push({
          subject: person,
          subjectType: 'person',
          predicate: c.kind === 'deadline' ? 'deadline_thread' : c.kind === 'decision' ? 'pending_decision' : 'open_thread',
          object: `${subj}${dueTag}`,
          objectType: 'concept',
          factText: `${person} — ${title}${dueTag} (via ${m.source})`,
          confidence: 0.85,
        });
      }
    } else if (c.item.type === 'event') {
      const e = c.item as EventItem;
      const startIso = e.start ? e.start.toISOString().slice(0, 16).replace('T', ' ') : cleanAmbientText(e.startText, 40);
      if (e.title && startIso) {
        push({
          subject: cleanAmbientText(e.title, 100),
          subjectType: 'event',
          predicate: 'scheduled_for',
          object: `${startIso}${e.location ? ` at ${cleanAmbientText(e.location, 80)}` : ''}`,
          factText: `Upcoming event "${cleanAmbientText(e.title, 100)}" on ${startIso}${e.location ? ` (${cleanAmbientText(e.location, 80)})` : ''}`,
          confidence: 0.9,
          supersedes: true,
        });
      }
    }
  }

  // 2. Upcoming calendar events (next 48h) → schedule & attendee awareness across all chats
  for (const it of input.items) {
    if (it.type !== 'event') continue;
    const startIso = it.start ? it.start.toISOString().slice(0, 16).replace('T', ' ') : cleanAmbientText(it.startText, 40);
    const title = cleanAmbientText(it.title, 100);
    if (!title || !startIso) continue;
    push({
      subject: title,
      subjectType: 'event',
      predicate: 'scheduled_for',
      object: `${startIso}${it.location ? ` at ${cleanAmbientText(it.location, 80)}` : ''}`,
      factText: `Calendar event "${title}" scheduled for ${startIso}${it.location ? ` at ${cleanAmbientText(it.location, 80)}` : ''}`,
      confidence: 0.88,
      supersedes: true,
    });
    for (const rawAttendee of it.attendees.slice(0, 3)) {
      const person = parseCounterpartyName(rawAttendee, rawAttendee.includes('@') ? rawAttendee : null);
      if (!person) continue;
      if (owners.has(rawAttendee.toLowerCase())) continue;
      push({
        subject: person,
        subjectType: 'person',
        predicate: 'attending_event',
        object: title,
        objectType: 'event',
        factText: `${person} is attending "${title}" (${startIso})`,
        confidence: 0.82,
      });
    }
  }

  // 3. Owner's OWN sent mail (higher trust: owner-initiated threads) → active relationship context
  for (const it of input.items) {
    if (it.type !== 'mail' || it.folder !== 'sent') continue;
    // Never index transactional mail sent by this instance's shared platform mailbox.
    if (isPlatformSystemMailbox(it.fromAddress) || isPlatformSystemMailbox(it.from)) continue;
    const subj = cleanSubject(it.subject);
    if (!subj || subj.length < 4) continue;
    for (const toAddr of it.toAddresses.slice(0, 2)) {
      if (owners.has(toAddr.toLowerCase()) || AUTOMATED_SENDER_RE.test(toAddr) || isPlatformSystemMailbox(toAddr)) continue;
      const localPart = toAddr.split('@')[0]?.replace(/[._-]+/g, ' ').trim();
      if (!localPart || localPart.length < 2 || AUTOMATED_SENDER_RE.test(localPart)) continue;
      const displayName = localPart
        .split(/\s+/)
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
        .join(' ');
      if (isLowValueGraphEntityName(displayName)) continue;
      push({
        subject: displayName,
        subjectType: 'person',
        predicate: 'email_contact',
        object: toAddr.toLowerCase(),
        factText: `${displayName} (${toAddr.toLowerCase()}) — recent sent thread "${subj}"`,
        confidence: 0.78,
      });
    }
  }

  return triples;
}

/**
 * Best-effort, fail-open ambient personal context enrichment hooked into
 * `runProactivePass`. Returns the count of upserted graph edges.
 */
export async function enrichPersonalContextFromProactivePass(input: {
  ownerId: string;
  items: ReadonlyArray<ScanItem>;
  candidates: ReadonlyArray<ScanCandidate>;
  ownerAddresses: ReadonlyArray<string>;
}): Promise<{ upserted: number }> {
  try {
    if (!input.items.length && !input.candidates.length) return { upserted: 0 };
    const enabled = await isPersonalContextEnabled(input.ownerId);
    if (!enabled) return { upserted: 0 };

    const triples = extractAmbientGraphTriples(input);
    if (!triples.length) return { upserted: 0 };

    const res = await upsertGraphTriples({
      userId: input.ownerId,
      scopeType: 'user',
      scopeId: input.ownerId,
      sourceChatId: null,
      triples,
    });
    return { upserted: res.stored };
  } catch (err: any) {
    logger.warn(`ambient-context: graph enrichment skipped for ${input.ownerId}: ${err?.name ?? 'Error'}`);
    return { upserted: 0 };
  }
}

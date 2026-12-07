/**
 * Phase 1D (G08) — Unified Commitment Closure & Overdue Open-Loop Surfacing
 * for proactive passes.
 *
 * Invoked during `proactive-pass.ts` with the items already fetched in the
 * pass (zero extra LLM calls, zero extra connector round-trips):
 *
 *   1. SILENT AUTO-CLOSURE: compares open `NamedAgentFinding` rows
 *      (`source: 'meeting'`, `kind: 'open_loop'`, `status: 'open'`) against
 *      recent outbound/sent emails (and matching updated documents) already
 *      gathered in the pass. Requires conservative multi-signal precision
 *      (temporal monotonicity, non-deferral check, plus exact staged-draft
 *      match OR external recipient + non-name topic tokens OR meeting title +
 *      action keywords) so unrelated emails never falsely close commitments.
 *      When confidently matched, marks `status: 'done'`, `resolvedAt: now`,
 *      and stores bounded closure evidence in `action.closedBy` silently
 *      (without nagging the owner).
 *
 *   2. OVERDUE / FRIDAY OPEN-LOOP CHECK: surfaces remaining open meeting
 *      commitments that are past `dueAt` or unclosed ≥ 3 days (and earlier-week
 *      or weekend-due items on Friday passes) into the proactive pass summary,
 *      strictly respecting `PROACTIVE_LIMITS` per-agent & per-owner daily caps,
 *      same-day deduplication, and quiet hours.
 */

import prisma from '../../../../config/database';
import logger from '../../../../utils/logger';
import { localDayStart, localParts, safeTimeZone } from './proactive-clock';
import { PROACTIVE_LIMITS } from './proactive-limits';
import { normalizedSubject, type DocItem, type MailItem, type ScanItem } from './proactive-sources';

export const MEETING_COMMITMENT_SOURCE = 'meeting';
export const STALE_COMMITMENT_DAYS = PROACTIVE_LIMITS.waitingThresholdDays; // 3 days
const MAX_OPEN_MEETING_COMMITMENTS = 50;
const DAY_MS = 86_400_000;
const CLOCK_SKEW_GRACE_MS = 5 * 60_000;

/** Common English + generic meeting/email boilerplate tokens excluded from topic overlap. */
const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'will', 'shall', 'should', 'would', 'could',
  'have', 'has', 'had', 'are', 'was', 'were', 'been', 'being', 'about', 'into', 'onto', 'over',
  'under', 'after', 'before', 'between', 'through', 'during', 'without', 'within', 'along', 'across',
  'your', 'our', 'their', 'they', 'them', 'him', 'her', 'his', 'she', 'you', 'all', 'any', 'some',
  'each', 'every', 'more', 'most', 'other', 'such', 'only', 'also', 'very', 'just', 'than', 'then',
  'now', 'here', 'there', 'when', 'where', 'why', 'how', 'what', 'which', 'who', 'whom', 'not', 'but',
  'can', 'may', 'might', 'must', 'need', 'needs', 'please', 'thanks', 'thank', 'hello', 'hey', 'dear',
  'regards', 'best', 'cheers', 'team', 'everyone', 'meeting', 'notes', 'follow', 'followup', 'action',
  'item', 'items', 'task', 'tasks', 'update', 'updates', 'email', 'mail', 'send', 'sent', 'share',
  'shared', 'check', 'confirm', 'review', 'discuss', 'call', 'sync', 'weekly', 'daily', 'quick',
  'status', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday', 'today',
  'tomorrow', 'week', 'next', 'due', 'asap', 'fyi', 'fwd', 'ref', 'owner', 'loop', 'open', 'close',
  'still', 'working', 'getting', 'back', 'make', 'sure', 'get', 'let', 'know', 'soon', 'later',
]);

/** Generic email local-part prefixes that must never be treated as a person's name. */
const GENERIC_MAILBOX_PREFIXES = new Set([
  'info', 'team', 'hello', 'admin', 'support', 'sales', 'contact', 'noreply', 'no-reply', 'mail',
  'billing', 'office', 'help', 'ops', 'hr', 'legal', 'finance', 'marketing', 'press', 'notifications',
]);

/** Sent emails expressing deferral / work-in-progress must NOT close a commitment. */
const DEFERRAL_RE = /\b(still working on|haven'?t (?:finished|completed|sent|had a chance)|not ready yet|will send (?:it |this |that )?(?:later|tomorrow|monday|tuesday|wednesday|thursday|friday|next week|soon)|running behind|delayed|pushed back|need more time|can'?t send yet)\b/i;

/** Action verbs/nouns indicating a document-creation/edit commitment eligible for doc-update closure. */
const DOC_COMMITMENT_RE = /\b(doc|document|deck|slide|slides|proposal|spec|sheet|spreadsheet|report|plan|roadmap|memo|brief|draft|update|revise|prepare|finalize|write)\b/i;

export interface OpenMeetingFindingRow {
  id: string;
  key: string;
  sourceId: string;
  title: string;
  summary: string;
  dueAt: Date | null;
  action: unknown;
  escalatedAt?: Date | null;
  createdAt: Date;
  lastSeenAt: Date;
}

export interface ClosureEvidence {
  kind: 'sent_email' | 'document_updated';
  source: string;
  refId: string;
  subject?: string;
  to?: string[];
  name?: string;
  matchedTokens: string[];
  confidence: 'high';
  closedAt: string;
}

export type OpenCommitmentReason = 'overdue' | 'stale' | 'friday_open_loop';

export interface SurfacedMeetingCommitment {
  id: string;
  title: string;
  owner: string | null;
  meetingTitle: string | null;
  dueAt: Date | null;
  daysOpen: number;
  reason: OpenCommitmentReason;
}

export interface ReconcileMeetingCommitmentsInput {
  agentId: string;
  ownerId: string;
  now: Date;
  tz: string;
  quiet: boolean;
  items: readonly ScanItem[];
  ownerAddresses: readonly string[];
}

export interface ReconcileMeetingCommitmentsResult {
  checked: number;
  closed: Array<{ id: string; title: string; evidence: ClosureEvidence }>;
  fridayCheck: boolean;
  surfaced: SurfacedMeetingCommitment[];
  heldForQuiet: number;
  heldForCap: number;
}

// ── Pure tokenization & matching helpers ─────────────────────────────────────

function stemWord(w: string): string {
  if (w.length <= 4) return w;
  const stripped = w.replace(/(ing|ed|es|s)$/, '');
  return stripped.length >= 3 ? stripped : w;
}

/** Extract meaningful normalized topic tokens from prose. Pure. */
export function extractMeaningfulTokens(text: unknown): string[] {
  const raw = String(text ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const w of raw) {
    if (STOP_WORDS.has(w)) continue;
    if (w.length < 3 && !/^q[1-4]$/.test(w)) continue;
    const stemmed = stemWord(w);
    if (STOP_WORDS.has(stemmed) || seen.has(stemmed)) continue;
    seen.add(stemmed);
    out.push(stemmed);
  }
  return out;
}

function actionObject(raw: unknown): Record<string, any> {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, any>) : {};
}

function extractMeetingTitle(finding: Pick<OpenMeetingFindingRow, 'summary' | 'action'>): string {
  const act = actionObject(finding.action);
  if (typeof act.meetingTitle === 'string' && act.meetingTitle.trim()) return act.meetingTitle.trim();
  const m = /Action item from "([^"]+)"/i.exec(String(finding.summary ?? ''));
  return m ? m[1].trim() : '';
}

function recipientLocalParts(emails: readonly string[]): Set<string> {
  const parts = new Set<string>();
  for (const email of emails) {
    const local = String(email ?? '').toLowerCase().split('@')[0] ?? '';
    for (const seg of local.split(/[._+-]+/)) {
      const clean = seg.replace(/\d+$/, '');
      if (clean.length >= 2 && !GENERIC_MAILBOX_PREFIXES.has(clean)) parts.add(clean);
    }
  }
  return parts;
}

function personNameTokens(name: unknown): string[] {
  return String(name ?? '')
    .toLowerCase()
    .replace(/[^\p{L}]+/gu, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2 && !STOP_WORDS.has(w));
}

function findingKnownRecipientEmails(finding: Pick<OpenMeetingFindingRow, 'action'>, ownerSet: ReadonlySet<string>): Set<string> {
  const act = actionObject(finding.action);
  const emails = new Set<string>();
  const addList = (arr: unknown) => {
    if (!Array.isArray(arr)) return;
    for (const v of arr) {
      const e = String(v ?? '').trim().toLowerCase();
      if (e.includes('@') && !ownerSet.has(e)) emails.add(e);
    }
  };
  addList(act.participantEmails);
  addList(act.draft?.to);
  return emails;
}

/**
 * Determine whether a sent email provides high-confidence closure evidence for
 * an open meeting commitment. Conservative by design to prevent false closures.
 * Pure.
 */
export function matchSentEmailClosure(
  finding: Pick<OpenMeetingFindingRow, 'title' | 'summary' | 'action' | 'createdAt'>,
  mail: MailItem,
  ownerAddresses: readonly string[],
  now: Date,
): ClosureEvidence | null {
  if (mail.folder !== 'sent' || !mail.date) return null;

  // Temporal monotonicity: an email sent before the meeting cannot close a commitment made in it.
  const createdMs = new Date(finding.createdAt).getTime();
  if (Number.isFinite(createdMs) && mail.date.getTime() < createdMs - CLOCK_SKEW_GRACE_MS) {
    return null;
  }

  const mailFullText = [mail.subject, mail.snippet, mail.body ?? ''].filter(Boolean).join(' ');
  if (DEFERRAL_RE.test(mailFullText)) return null;

  const ownerSet = new Set(ownerAddresses.map((a) => a.toLowerCase().trim()));
  const externalTo = mail.toAddresses.map((a) => a.toLowerCase().trim()).filter((a) => a.includes('@') && !ownerSet.has(a));
  const mailToSet = new Set(externalTo);
  const mailLocalParts = recipientLocalParts(externalTo);

  const act = actionObject(finding.action);
  const knownParticipantEmails = findingKnownRecipientEmails(finding, ownerSet);
  const ownerNameParts = personNameTokens(act.owner);

  // Also check if a capitalized proper name in the title matches an external recipient local-part.
  const titleNameMatches = (String(finding.title ?? '').match(/\b[A-Z][a-z]{2,}\b/g) ?? [])
    .map((w) => w.toLowerCase())
    .filter((w) => !STOP_WORDS.has(w));

  const emailDirectMatch = [...knownParticipantEmails].some((e) => mailToSet.has(e));
  const ownerRecipientMatch = ownerNameParts.some((p) => mailLocalParts.has(p));
  const titleNameRecipientMatch = titleNameMatches.some((p) => mailLocalParts.has(p));
  const recipientMatch = emailDirectMatch || ownerRecipientMatch || titleNameRecipientMatch;

  // Exclude matched person-name tokens from topic overlap so emailing "Dana" about "Lunch" never matches on "dana".
  const excludedPersonTokens = new Set<string>([...ownerNameParts, ...mailLocalParts]);
  const allActionTokens = extractMeaningfulTokens(finding.title);
  const topicActionTokens = allActionTokens.filter((t) => !excludedPersonTokens.has(t));
  const effectiveActionTokens = topicActionTokens.length ? topicActionTokens : allActionTokens;

  const mailSubjectTokens = new Set(extractMeaningfulTokens(mail.subject));
  const mailAllTokens = new Set(extractMeaningfulTokens(mailFullText));

  const matchedActionTokens = effectiveActionTokens.filter((t) => mailAllTokens.has(t));
  const matchedActionInSubject = effectiveActionTokens.filter((t) => mailSubjectTokens.has(t));
  const actionRatio = effectiveActionTokens.length ? matchedActionTokens.length / effectiveActionTokens.length : 0;

  const meetingTitle = extractMeetingTitle(finding);
  const meetingTokens = extractMeaningfulTokens(meetingTitle);
  const matchedMeetingTokens = meetingTokens.filter((t) => mailAllTokens.has(t));
  const matchedMeetingInSubject = meetingTokens.filter((t) => mailSubjectTokens.has(t));

  // Gate A: the staged follow-up draft subject itself was sent.
  const draftSubject = typeof act.draft?.subject === 'string' ? act.draft.subject.trim() : '';
  const exactDraftSubjectMatch = !!draftSubject && normalizedSubject(mail.subject) === normalizedSubject(draftSubject);
  if (exactDraftSubjectMatch && (recipientMatch || matchedActionTokens.length >= 1)) {
    return {
      kind: 'sent_email',
      source: mail.source,
      refId: mail.messageId,
      subject: mail.subject.slice(0, 160),
      to: externalTo.slice(0, 5),
      matchedTokens: [...new Set([...matchedActionTokens, ...matchedMeetingTokens])].slice(0, 10),
      confidence: 'high',
      closedAt: now.toISOString(),
    };
  }

  // Gate B: confirmed recipient + substantive non-name action topic overlap.
  const gateB =
    recipientMatch &&
    (matchedActionTokens.length >= 2 ||
      (effectiveActionTokens.length === 1 &&
        matchedActionTokens.length === 1 &&
        (matchedActionInSubject.length >= 1 || matchedMeetingTokens.length >= 1)));

  // Gate C: strong meeting title (in subject) + action keyword overlap, OR dense action overlap in subject+body.
  const strongMeetingInSubject =
    meetingTokens.length >= 1 &&
    matchedMeetingTokens.length >= Math.min(2, meetingTokens.length) &&
    matchedMeetingInSubject.length >= 1;
  const gateCMeeting = strongMeetingInSubject && matchedActionTokens.length >= 2 && actionRatio >= 0.5;
  const gateCAction = effectiveActionTokens.length >= 3 && matchedActionTokens.length >= 3 && actionRatio >= 0.6 && matchedActionInSubject.length >= 1;

  if (gateB || gateCMeeting || gateCAction) {
    return {
      kind: 'sent_email',
      source: mail.source,
      refId: mail.messageId,
      subject: mail.subject.slice(0, 160),
      to: externalTo.slice(0, 5),
      matchedTokens: [...new Set([...matchedActionTokens, ...matchedMeetingTokens])].slice(0, 10),
      confidence: 'high',
      closedAt: now.toISOString(),
    };
  }

  return null;
}

/**
 * Determine whether a recently modified document provides high-confidence
 * closure evidence for a document-oriented meeting commitment. Pure.
 */
export function matchDocumentClosure(
  finding: Pick<OpenMeetingFindingRow, 'title' | 'summary' | 'action' | 'createdAt'>,
  doc: DocItem,
  now: Date,
): ClosureEvidence | null {
  if (!doc.modified) return null;
  if (!DOC_COMMITMENT_RE.test(finding.title)) return null;

  const createdMs = new Date(finding.createdAt).getTime();
  if (Number.isFinite(createdMs) && doc.modified.getTime() < createdMs - CLOCK_SKEW_GRACE_MS) {
    return null;
  }

  const act = actionObject(finding.action);
  const ownerNameParts = new Set(personNameTokens(act.owner));
  const actionTokens = extractMeaningfulTokens(finding.title).filter((t) => !ownerNameParts.has(t));
  if (actionTokens.length < 2) return null;

  const docNameTokens = new Set(extractMeaningfulTokens(doc.name));
  const matchedInName = actionTokens.filter((t) => docNameTokens.has(t));
  const ratio = matchedInName.length / actionTokens.length;

  if (matchedInName.length >= 2 && ratio >= 0.5) {
    return {
      kind: 'document_updated',
      source: doc.source,
      refId: doc.fileId,
      name: doc.name.slice(0, 160),
      matchedTokens: matchedInName.slice(0, 10),
      confidence: 'high',
      closedAt: now.toISOString(),
    };
  }
  return null;
}

/** Find the strongest closure evidence among the pass's already-fetched items, or null. Pure. */
export function findClosureEvidence(
  finding: Pick<OpenMeetingFindingRow, 'title' | 'summary' | 'action' | 'createdAt'>,
  items: readonly ScanItem[],
  ownerAddresses: readonly string[],
  now: Date,
): ClosureEvidence | null {
  // Prefer sent-email evidence first (newest first, as gathered).
  for (const item of items) {
    if (item.type !== 'mail' || item.folder !== 'sent') continue;
    const hit = matchSentEmailClosure(finding, item, ownerAddresses, now);
    if (hit) return hit;
  }
  // Then check modified documents for doc-oriented commitments.
  for (const item of items) {
    if (item.type !== 'doc') continue;
    const hit = matchDocumentClosure(finding, item, now);
    if (hit) return hit;
  }
  return null;
}

// ── Overdue / Friday open-loop classification ────────────────────────────────

export function isFridayLocal(now: Date, tz: string): boolean {
  return localParts(now, safeTimeZone(tz)).weekday === 5;
}

/**
 * Classify whether an open meeting commitment should be surfaced for owner
 * follow-through:
 *   - 'overdue': past `dueAt`
 *   - 'stale': unclosed ≥ 3 days (`PROACTIVE_LIMITS.waitingThresholdDays`)
 *   - 'friday_open_loop': Friday pass and open ≥ 1 day or due within 48h
 * Pure.
 */
export function classifyOpenCommitment(
  finding: { dueAt: Date | null; createdAt: Date },
  now: Date,
  tz: string,
): OpenCommitmentReason | null {
  const nowMs = now.getTime();
  const dueMs = finding.dueAt ? new Date(finding.dueAt).getTime() : NaN;
  if (Number.isFinite(dueMs) && dueMs < nowMs) return 'overdue';

  const createdMs = new Date(finding.createdAt).getTime();
  const ageMs = Number.isFinite(createdMs) ? nowMs - createdMs : 0;
  if (ageMs >= STALE_COMMITMENT_DAYS * DAY_MS) return 'stale';

  if (isFridayLocal(now, tz)) {
    const dueSoon = Number.isFinite(dueMs) && dueMs <= nowMs + 48 * 3_600_000;
    if (ageMs >= DAY_MS || dueSoon) return 'friday_open_loop';
  }
  return null;
}

const REASON_PRIORITY: Record<OpenCommitmentReason, number> = {
  overdue: 0,
  stale: 1,
  friday_open_loop: 2,
};

function alreadyRemindedToday(finding: Pick<OpenMeetingFindingRow, 'escalatedAt' | 'action'>, dayStart: Date): boolean {
  const startMs = dayStart.getTime();
  if (finding.escalatedAt && new Date(finding.escalatedAt).getTime() >= startMs) return true;
  const act = actionObject(finding.action);
  const raw = typeof act.lastRemindedAt === 'string' ? Date.parse(act.lastRemindedAt) : NaN;
  return Number.isFinite(raw) && raw >= startMs;
}

// ── Main reconciliation orchestrator ─────────────────────────────────────────

/**
 * Reconcile open meeting commitments for an agent during a proactive pass:
 *  1. Silently close commitments corroborated by sent emails or updated docs.
 *  2. Surface overdue / stale (≥ 3 days) / Friday open-loop commitments within
 *     `PROACTIVE_LIMITS` daily caps and outside quiet hours.
 * Never throws.
 */
export async function reconcileOpenMeetingCommitments(
  input: ReconcileMeetingCommitmentsInput,
): Promise<ReconcileMeetingCommitmentsResult> {
  const fridayCheck = isFridayLocal(input.now, input.tz);
  const empty: ReconcileMeetingCommitmentsResult = {
    checked: 0,
    closed: [],
    fridayCheck,
    surfaced: [],
    heldForQuiet: 0,
    heldForCap: 0,
  };

  try {
    // Wave 1B (B6): passively calibrate writing style when the owner sent a
    // modified version of any previously staged draft (zero extra connector calls).
    const sentMailItems = input.items.filter(
      (i): i is MailItem => i.type === 'mail' && i.folder === 'sent' && !!(i.body || i.snippet),
    );
    const calibratedSubjectsPromise = sentMailItems.length
      ? import('../../memory/writing-style-calibration')
          .then((m) =>
            m.calibrateStyleFromSentMails({
              userId: input.ownerId,
              sentMails: sentMailItems,
              now: input.now,
            }),
          )
          .then((res) => res.matchedSubjects)
          .catch(() => new Set<string>())
      : Promise.resolve(new Set<string>());

    const openRows = (await prisma.namedAgentFinding.findMany({
      where: {
        agentId: input.agentId,
        ownerId: input.ownerId,
        source: MEETING_COMMITMENT_SOURCE,
        kind: 'open_loop',
        status: 'open',
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: MAX_OPEN_MEETING_COMMITMENTS,
      select: {
        id: true,
        key: true,
        sourceId: true,
        title: true,
        summary: true,
        dueAt: true,
        action: true,
        escalatedAt: true,
        createdAt: true,
        lastSeenAt: true,
      },
    })) as OpenMeetingFindingRow[];

    if (!openRows.length) return empty;

    // 1. Silent auto-closure against items already fetched in this pass.
    const closed: ReconcileMeetingCommitmentsResult['closed'] = [];
    const stillOpen: OpenMeetingFindingRow[] = [];
    const sentByMessageId = new Map<string, MailItem>(sentMailItems.map((m) => [m.messageId, m]));
    let alreadyCalibratedSubjects: Set<string> | null = null;

    for (const row of openRows) {
      const evidence = findClosureEvidence(row, input.items, input.ownerAddresses, input.now);
      if (evidence) {
        const prevAction = actionObject(row.action);
        const upd = await prisma.namedAgentFinding.updateMany({
          where: { id: row.id, agentId: input.agentId, ownerId: input.ownerId, status: 'open' },
          data: {
            status: 'done',
            resolvedAt: input.now,
            lastSeenAt: input.now,
            action: { ...prevAction, closedBy: evidence } as any,
          },
        });
        if (upd.count === 1) {
          closed.push({ id: row.id, title: row.title, evidence });
          // If this meeting finding carried a staged draft body that wasn't already
          // calibrated via the baseline store, compare it against the sent email body.
          if (evidence.kind === 'sent_email' && typeof prevAction.draft?.body === 'string' && prevAction.draft.body.trim()) {
            const matchedMail = sentByMessageId.get(evidence.refId);
            const sentText = String(matchedMail?.body || matchedMail?.snippet || '').trim();
            if (sentText.length >= 20) {
              if (!alreadyCalibratedSubjects) {
                alreadyCalibratedSubjects = await calibratedSubjectsPromise.catch(() => new Set<string>());
              }
              const subjKey = normalizedSubject(matchedMail?.subject ?? evidence.subject ?? '');
              if (!subjKey || !alreadyCalibratedSubjects.has(subjKey)) {
                if (subjKey) alreadyCalibratedSubjects.add(subjKey);
                void import('../../memory/writing-style-calibration')
                  .then((m) => m.recordDraftEditStyle(input.ownerId, String(prevAction.draft.body), sentText))
                  .catch(() => undefined);
              }
            }
          }
          continue;
        }
      }
      stillOpen.push(row);
    }

    // 2. Overdue / stale / Friday open-loop check over remaining open commitments.
    const dayStart = localDayStart(input.now, input.tz);
    const candidates: Array<{ row: OpenMeetingFindingRow; reason: OpenCommitmentReason; daysOpen: number }> = [];
    for (const row of stillOpen) {
      const reason = classifyOpenCommitment(row, input.now, input.tz);
      if (!reason) continue;
      if (alreadyRemindedToday(row, dayStart)) continue;
      const daysOpen = Math.max(0, Math.floor((input.now.getTime() - new Date(row.createdAt).getTime()) / DAY_MS));
      candidates.push({ row, reason, daysOpen });
    }

    if (!candidates.length) {
      return { checked: openRows.length, closed, fridayCheck, surfaced: [], heldForQuiet: 0, heldForCap: 0 };
    }

    if (input.quiet) {
      return {
        checked: openRows.length,
        closed,
        fridayCheck,
        surfaced: [],
        heldForQuiet: candidates.length,
        heldForCap: 0,
      };
    }

    const [usedByAgent, usedByOwner] = await Promise.all([
      prisma.namedAgentFinding.count({
        where: { agentId: input.agentId, ownerId: input.ownerId, escalatedAt: { gte: dayStart } },
      }),
      prisma.namedAgentFinding.count({
        where: { ownerId: input.ownerId, escalatedAt: { gte: dayStart } },
      }),
    ]);

    const room = Math.max(
      0,
      Math.min(
        PROACTIVE_LIMITS.escalationsPerDayMax - usedByAgent,
        PROACTIVE_LIMITS.escalationsPerOwnerDayMax - usedByOwner,
      ),
    );

    candidates.sort((a, b) => {
      if (REASON_PRIORITY[a.reason] !== REASON_PRIORITY[b.reason]) {
        return REASON_PRIORITY[a.reason] - REASON_PRIORITY[b.reason];
      }
      const ad = a.row.dueAt ? new Date(a.row.dueAt).getTime() : Infinity;
      const bd = b.row.dueAt ? new Date(b.row.dueAt).getTime() : Infinity;
      if (ad !== bd) return ad - bd;
      return new Date(a.row.createdAt).getTime() - new Date(b.row.createdAt).getTime();
    });

    const chosen = candidates.slice(0, room);
    const heldForCap = Math.max(0, candidates.length - chosen.length);
    const surfaced: SurfacedMeetingCommitment[] = [];

    for (const { row, reason, daysOpen } of chosen) {
      const prevAction = actionObject(row.action);
      const prevCount = typeof prevAction.reminderCount === 'number' ? prevAction.reminderCount : 0;
      const upd = await prisma.namedAgentFinding.updateMany({
        where: { id: row.id, agentId: input.agentId, ownerId: input.ownerId, status: 'open' },
        data: {
          escalatedAt: input.now,
          lastSeenAt: input.now,
          action: {
            ...prevAction,
            lastRemindedAt: input.now.toISOString(),
            reminderCount: prevCount + 1,
            reminderReason: reason,
          } as any,
        },
      });
      if (upd.count === 1) {
        surfaced.push({
          id: row.id,
          title: row.title,
          owner: typeof prevAction.owner === 'string' && prevAction.owner.trim() ? prevAction.owner.trim() : null,
          meetingTitle: extractMeetingTitle(row) || null,
          dueAt: row.dueAt ? new Date(row.dueAt) : null,
          daysOpen,
          reason,
        });
      }
    }

    return {
      checked: openRows.length,
      closed,
      fridayCheck,
      surfaced,
      heldForQuiet: 0,
      heldForCap,
    };
  } catch (err: any) {
    logger.warn(`proactive: commitment reconciliation failed for agent ${input.agentId.slice(0, 8)}: ${err?.name ?? 'error'}`);
    return empty;
  }
}

// ── Concise home-chat summary formatting ─────────────────────────────────────

function formatCommitmentBullet(c: SurfacedMeetingCommitment): string {
  const details: string[] = [];
  if (c.owner) details.push(c.owner);
  if (c.reason === 'overdue') {
    details.push(c.dueAt ? `overdue since ${c.dueAt.toISOString().slice(0, 10)}` : 'overdue');
  } else if (c.reason === 'stale') {
    details.push(`open ${c.daysOpen} day${c.daysOpen === 1 ? '' : 's'}`);
  } else {
    details.push(c.daysOpen >= 1 ? `open ${c.daysOpen} day${c.daysOpen === 1 ? '' : 's'}` : 'due soon');
  }
  return `- ${c.title}${details.length ? ` (${details.join(', ')})` : ''}`;
}

/** Format surfaced overdue / Friday meeting commitments for the proactive pass note. Pure. */
export function formatSurfacedCommitmentsSection(
  surfaced: readonly SurfacedMeetingCommitment[],
  opts: { fridayCheck: boolean },
): string {
  if (!surfaced.length) return '';
  const heading = opts.fridayCheck ? 'Friday open-loop check' : 'Overdue meeting commitments';
  const countLabel = `${surfaced.length} open meeting commitment${surfaced.length === 1 ? '' : 's'}`;
  return [
    `**${heading}** (${countLabel}):`,
    ...surfaced.map(formatCommitmentBullet),
  ].join('\n');
}

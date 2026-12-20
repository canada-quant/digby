/**
 * B7b — 10-Minute Pre-Call Relationship Dossier.
 *
 * Polled from `meetings.cron.ts` (every 60 s). When an upcoming calendar event
 * starts in [5, 20] minutes and has at least one non-owner attendee:
 *   1. Idempotently dedupes per `(userId, eventId)` via `context-store` AND
 *      `NamedAgentFinding(agentId, key)` so each meeting gets at most ONE brief.
 *   2. Pulls bounded context in parallel (all `.catch(() => [])`, fast):
 *        - Open `NamedAgentFinding` commitments/open loops mentioning attendees
 *        - Recent finalized `Meeting` summaries with those attendees
 *        - Active bi-temporal Knowledge Graph facts (`knowledge-graph.service.ts`)
 *   3. Zero-spam gate: emits NOTHING when no real context matches.
 *   4. Surfaces a crisp 30-second scannable `NamedAgentFinding` (`kind: 'meeting'`)
 *      with zero raw 36-char UUIDs and secrets redacted, and pushes via
 *      `run-finished-push.ts` when owner-subscribed and outside quiet hours.
 */

import { createHash } from 'crypto';
import { shouldPushRunFinished } from '../../digby/chat-agent/run-finished-push';
import { isQuietTime, safeTimeZone } from '../named-agents/proactive/proactive-clock';
import {
  DEFAULT_PROACTIVE_SETTINGS,
  normalizeProactiveSettings,
  PROACTIVE_LIMITS,
  type ProactiveSettings,
} from '../named-agents/proactive/proactive-limits';
import { redactOutboundSecrets } from '../../digby/platform/secret-scan';
import { notifyMobilePushLazy } from '../push/mobile-push';
import { notifyWebPushLazy } from '../push/web-push-notify';
import type { CalendarMeeting, CalendarRead } from './meeting-calendar';
import { meetingsDisabled } from './meeting-limits';

export const PRE_CALL_WINDOW_MIN_MINUTES = 5;
export const PRE_CALL_WINDOW_MAX_MINUTES = 20;

export const PRE_CALL_DOSSIER_LIMITS = Object.freeze({
  maxOwnersPerPass: 40,
  maxEventsPerOwner: 15,
  maxCommitments: 4,
  maxMeetings: 3,
  maxGraphFacts: 5,
  maxChecklistItems: 6,
  maxAttendeesStored: 10,
  queryTimeoutMs: 2_500,
});

const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const INTERNAL_ID_RE = /\b(?:cf|oq|br|cr|run|ent)_[0-9a-z-]{6,}\b/gi;
const HARNESS_PREFIX_RE = /^(?:\[(?:PROACTIVE PASS|SCHEDULED(?:\s+RUN)?|SYSTEM|HARNESS|WAKE|AUTO)[^\]]*\]\s*)+/i;

const GENERIC_EMAIL_DOMAINS = new Set([
  'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com',
  'yahoo.com', 'yahoo.ca', 'icloud.com', 'me.com', 'mac.com',
  'proton.me', 'protonmail.com', 'fastmail.com', 'aol.com', 'msn.com',
]);

const RESOURCE_DOMAIN_RE = /(?:^|\.)(?:resource\.calendar\.google\.com|group\.calendar\.google\.com)$/i;

// ── Public DTOs ──────────────────────────────────────────────────────────────

export interface AttendeeSearchTokens {
  emails: string[];
  displayNames: string[];
  nameTokens: string[];
  orgNames: string[];
  queryText: string;
}

export interface PreCallCommitment {
  id: string;
  title: string;
  summary?: string | null;
  dueAt?: Date | string | null;
  kind?: string;
}

export interface PreCallMeetingSummary {
  id: string;
  title: string;
  summary: string;
  endedAt?: Date | string | null;
}

export interface PreCallGraphFact {
  subject: string;
  predicate: string;
  object: string;
  factText: string;
}

export interface PreCallBrief {
  title: string;
  summary: string;
  prep: string;
  checklist: string[];
}

export interface PreCallEligibility {
  eligible: boolean;
  minutesUntilStart: number;
  nonOwnerAttendees: string[];
  hasExternal: boolean;
  reason?: 'cancelled' | 'declined' | 'all_day' | 'too_soon' | 'too_far' | 'solo';
}

export interface PreCallDossierDeps {
  hasEmitted?: (userId: string, eventId: string) => Promise<boolean>;
  markEmitted?: (userId: string, eventId: string, meta: { findingId: string; startsAt: string; emittedAt: string }) => Promise<void>;
  loadOpenCommitments?: (args: { ownerId: string; tokens: AttendeeSearchTokens }) => Promise<PreCallCommitment[]>;
  loadRecentMeetings?: (args: { ownerId: string; tokens: AttendeeSearchTokens }) => Promise<PreCallMeetingSummary[]>;
  loadGraphFacts?: (args: { ownerId: string; tokens: AttendeeSearchTokens }) => Promise<PreCallGraphFact[]>;
  upsertFinding?: (args: {
    ownerId: string;
    agentId: string;
    key: string;
    source: 'google_calendar' | 'outlook_calendar';
    sourceId: string;
    title: string;
    summary: string;
    dueAt: Date;
    action: Record<string, unknown>;
    now: Date;
  }) => Promise<{ id: string }>;
  sendPush?: (args: { ownerId: string; agentId: string; chatId: string | null; title: string; summary: string }) => Promise<void> | void;
}

export interface PreCallDossierInput {
  ownerId: string;
  agentId: string;
  homeChatId: string | null;
  ownerEmails: readonly string[];
  event: CalendarMeeting;
  ownerSubscribed: boolean;
  proactiveSettings?: ProactiveSettings;
  timeZone?: string;
  now?: Date;
}

export interface PreCallDossierOutcome {
  status: 'emitted' | 'skipped';
  reason?: PreCallEligibility['reason'] | 'already_emitted' | 'no_context';
  findingId?: string;
  pushed?: boolean;
  quietSuppressed?: boolean;
  counts?: { commitments: number; recentMeetings: number; graphFacts: number };
  brief?: PreCallBrief;
}

export interface PreCallAgentCandidate {
  ownerId: string;
  agentId: string;
  homeChatId: string | null;
  ownerSubscribed: boolean;
  proactiveSettings: ProactiveSettings;
  timeZone: string;
}

export interface PreCallCronDeps extends PreCallDossierDeps {
  loadCandidates?: () => Promise<PreCallAgentCandidate[]>;
  readCalendars?: (ownerId: string, from: Date, to: Date) => Promise<CalendarRead>;
}

// ── Pure helpers ─────────────────────────────────────────────────────────────

export function preCallDossierStoreNamespace(userId: string): string[] {
  return ['pre-call-dossier', 'user', userId];
}

export function preCallDossierStoreKey(eventId: string): string {
  return createHash('sha256').update(String(eventId ?? '').trim()).digest('hex').slice(0, 32);
}

export function preCallDossierFindingKey(ev: Pick<CalendarMeeting, 'provider' | 'eventId'>): string {
  return `pre_call_dossier:${ev.provider}:${String(ev.eventId ?? '').slice(0, 240)}`;
}

/**
 * Scrub raw 36-char UUIDs, internal IDs, harness prefixes, markdown chrome, and
 * outbound secrets from human-facing pre-call brief text. Pure.
 */
export function scrubPreCallText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  const withoutSecrets = redactOutboundSecrets(raw).text;
  const cleaned = withoutSecrets
    .replace(/\r?\n+/g, ' ')
    .replace(HARNESS_PREFIX_RE, '')
    .replace(UUID_RE, '')
    .replace(INTERNAL_ID_RE, '')
    .replace(/[`*_~#]+/g, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s·—–:,-]+|[\s·—–:,-]+$/g, '')
    .trim();
  if (!cleaned) return '';
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function titleCase(s: string): string {
  return s
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(' ');
}

/**
 * Derive searchable attendee emails, human display names, tokens, and external
 * org names from non-owner calendar attendee addresses. Pure.
 */
export function extractAttendeeSearchTokens(
  attendeeEmails: readonly string[],
  ownerEmails: readonly string[],
): AttendeeSearchTokens {
  const mine = new Set(ownerEmails.map((e) => String(e ?? '').toLowerCase().trim()).filter(Boolean));
  const ownerDomains = new Set<string>();
  for (const e of mine) {
    const dom = e.split('@')[1];
    if (dom) ownerDomains.add(dom);
  }

  const emails: string[] = [];
  const seenEmails = new Set<string>();
  const displayNames: string[] = [];
  const nameTokens = new Set<string>();
  const orgNames = new Set<string>();

  for (const raw of attendeeEmails) {
    const addr = String(raw ?? '').toLowerCase().trim();
    if (!addr || !addr.includes('@') || mine.has(addr) || seenEmails.has(addr)) continue;
    const [local, domain] = addr.split('@');
    if (!local || !domain || RESOURCE_DOMAIN_RE.test(domain)) continue;
    seenEmails.add(addr);
    emails.push(addr);

    const parts = local
      .replace(/\+.*$/, '')
      .split(/[._-]+/)
      .map((p) => p.replace(/[^a-z0-9]/g, ''))
      .filter((p) => p.length >= 2);

    if (parts.length >= 2) {
      const full = parts.join(' ');
      displayNames.push(titleCase(full));
      nameTokens.add(full);
      for (const p of parts) {
        if (p.length >= 3) nameTokens.add(p);
      }
    } else if (parts.length === 1) {
      displayNames.push(titleCase(parts[0]));
      if (parts[0].length >= 3) nameTokens.add(parts[0]);
    } else {
      displayNames.push(addr);
    }

    if (!ownerDomains.has(domain) && !GENERIC_EMAIL_DOMAINS.has(domain)) {
      const orgLabel = domain.split('.')[0]?.replace(/[^a-z0-9-]/g, '') ?? '';
      if (orgLabel.length >= 3) orgNames.add(orgLabel);
    }
  }

  const queryParts = [
    ...displayNames.slice(0, 6),
    ...Array.from(orgNames).slice(0, 4),
    ...emails.slice(0, 4),
  ];

  return {
    emails,
    displayNames,
    nameTokens: Array.from(nameTokens),
    orgNames: Array.from(orgNames),
    queryText: queryParts.join(' ').trim().slice(0, 300),
  };
}

/**
 * Determine whether an upcoming calendar event qualifies for a 10-minute
 * pre-call relationship dossier (starts in [5, 20] minutes, non-solo, active).
 * Pure.
 */
export function isEligibleForPreCallDossier(
  ev: CalendarMeeting,
  ctx: { now: Date; ownerEmails: readonly string[] },
): PreCallEligibility {
  const minutesUntilStart = (ev.start.getTime() - ctx.now.getTime()) / 60_000;
  const tokens = extractAttendeeSearchTokens(ev.attendeeEmails, ctx.ownerEmails);
  const ownerDomains = new Set(
    ctx.ownerEmails
      .map((e) => String(e ?? '').toLowerCase().trim().split('@')[1])
      .filter((d): d is string => Boolean(d)),
  );
  const external = tokens.emails.some((a) => {
    const dom = a.split('@')[1];
    return Boolean(dom) && !ownerDomains.has(dom);
  });

  const base = {
    minutesUntilStart,
    nonOwnerAttendees: tokens.emails,
    hasExternal: external,
  };

  if (ev.cancelled) return { ...base, eligible: false, reason: 'cancelled' };
  if (ev.declined) return { ...base, eligible: false, reason: 'declined' };
  if (ev.allDay) return { ...base, eligible: false, reason: 'all_day' };
  if (minutesUntilStart < PRE_CALL_WINDOW_MIN_MINUTES) return { ...base, eligible: false, reason: 'too_soon' };
  if (minutesUntilStart > PRE_CALL_WINDOW_MAX_MINUTES) return { ...base, eligible: false, reason: 'too_far' };
  if (tokens.emails.length === 0) return { ...base, eligible: false, reason: 'solo' };

  return { ...base, eligible: true };
}

function haystackMatchesTokens(haystack: string, tokens: AttendeeSearchTokens): boolean {
  const lower = haystack.toLowerCase();
  if (!lower) return false;
  for (const email of tokens.emails) {
    if (lower.includes(email)) return true;
  }
  for (const token of tokens.nameTokens) {
    if (token.length >= 3 && lower.includes(token)) return true;
  }
  for (const org of tokens.orgNames) {
    if (org.length >= 3 && lower.includes(org)) return true;
  }
  return false;
}

function extractSummaryTldr(markdown: string): string {
  const lines = String(markdown ?? '').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('**Meeting notes') || line.startsWith('_')) continue;
    const cleaned = scrubPreCallText(line.replace(/^[-*•]\s+/, ''), 180);
    if (cleaned.length >= 12) return cleaned;
  }
  return scrubPreCallText(markdown, 180);
}

/**
 * Build a crisp 30-second scannable pre-call relationship brief from merged
 * context. Strictly scrubs raw UUIDs and secrets. Pure.
 */
export function buildPreCallBrief(input: {
  event: CalendarMeeting;
  minutesUntilStart: number;
  attendees: AttendeeSearchTokens;
  commitments: readonly PreCallCommitment[];
  recentMeetings: readonly PreCallMeetingSummary[];
  graphFacts: readonly PreCallGraphFact[];
}): PreCallBrief {
  const cleanTitle = scrubPreCallText(input.event.title, 120) || 'Upcoming call';
  const title = scrubPreCallText(`Pre-call brief: ${cleanTitle}`, PROACTIVE_LIMITS.titleMax);

  const mins = Math.max(1, Math.round(input.minutesUntilStart));
  const whoList = input.attendees.displayNames.slice(0, 3).join(', ')
    + (input.attendees.displayNames.length > 3 ? ` +${input.attendees.displayNames.length - 3}` : '');

  const countsParts: string[] = [];
  if (input.commitments.length) {
    countsParts.push(`${input.commitments.length} open ${input.commitments.length === 1 ? 'loop' : 'loops'}`);
  }
  if (input.recentMeetings.length) {
    countsParts.push(`${input.recentMeetings.length} recent ${input.recentMeetings.length === 1 ? 'meeting' : 'meetings'}`);
  }
  if (input.graphFacts.length) {
    countsParts.push(`${input.graphFacts.length} key ${input.graphFacts.length === 1 ? 'fact' : 'facts'}`);
  }

  const topHighlight =
    (input.commitments[0] ? scrubPreCallText(input.commitments[0].title, 100) : '')
    || (input.graphFacts[0] ? scrubPreCallText(input.graphFacts[0].factText, 100) : '')
    || (input.recentMeetings[0] ? scrubPreCallText(input.recentMeetings[0].summary, 100) : '');

  const summaryRaw = [
    `Starts in ${mins} min${whoList ? ` with ${whoList}` : ''}.`,
    countsParts.length ? `${countsParts.join(' · ')}.` : '',
    topHighlight ? `Top note: ${topHighlight}` : '',
  ].filter(Boolean).join(' ');
  const summary = scrubPreCallText(summaryRaw, PROACTIVE_LIMITS.summaryMax);

  const sections: string[] = [];
  const checklist: string[] = [];

  if (input.commitments.length) {
    const bullets = input.commitments.slice(0, PRE_CALL_DOSSIER_LIMITS.maxCommitments).map((c) => {
      const t = scrubPreCallText(c.title, 140);
      const dueStr = c.dueAt ? new Date(c.dueAt).toISOString().slice(0, 10) : '';
      const dueSuffix = dueStr && !Number.isNaN(Date.parse(dueStr)) ? ` (due ${dueStr})` : '';
      if (t && checklist.length < PRE_CALL_DOSSIER_LIMITS.maxChecklistItems) {
        checklist.push(scrubPreCallText(`Open loop: ${t}${dueSuffix}`, PROACTIVE_LIMITS.listItemMax));
      }
      return `- ${t}${dueSuffix}`;
    });
    sections.push(`Open loops:\n${bullets.join('\n')}`);
  }

  if (input.recentMeetings.length) {
    const bullets = input.recentMeetings.slice(0, PRE_CALL_DOSSIER_LIMITS.maxMeetings).map((m) => {
      const mt = scrubPreCallText(m.title, 80) || 'Previous meeting';
      const note = extractSummaryTldr(m.summary);
      const line = note ? `${mt}: ${note}` : mt;
      if (checklist.length < PRE_CALL_DOSSIER_LIMITS.maxChecklistItems) {
        checklist.push(scrubPreCallText(`Last call — ${line}`, PROACTIVE_LIMITS.listItemMax));
      }
      return `- ${line}`;
    });
    sections.push(`Recent meetings:\n${bullets.join('\n')}`);
  }

  if (input.graphFacts.length) {
    const bullets = input.graphFacts.slice(0, PRE_CALL_DOSSIER_LIMITS.maxGraphFacts).map((f) => {
      const fact = scrubPreCallText(f.factText || `${f.subject} ${f.predicate} ${f.object}`, 160);
      if (fact && checklist.length < PRE_CALL_DOSSIER_LIMITS.maxChecklistItems) {
        checklist.push(scrubPreCallText(fact, PROACTIVE_LIMITS.listItemMax));
      }
      return `- ${fact}`;
    });
    sections.push(`Key context:\n${bullets.join('\n')}`);
  }

  const prep = redactOutboundSecrets(sections.join('\n\n'))
    .text
    .replace(UUID_RE, '')
    .replace(INTERNAL_ID_RE, '')
    .trim()
    .slice(0, 2_000);

  return { title, summary, prep, checklist };
}

// ── Default runtime dependencies ─────────────────────────────────────────────

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    (timer as any).unref?.();
    promise
      .then((val) => { clearTimeout(timer); resolve(val); })
      .catch(() => { clearTimeout(timer); resolve(fallback); });
  });
}

async function getPrisma() {
  return (await import('../../../config/database')).default;
}

async function warnLog(msg: string): Promise<void> {
  try {
    (await import('../../../utils/logger')).default.warn(msg);
  } catch { /* best-effort */ }
}

const defaultDossierDeps: Required<PreCallDossierDeps> = {
  async hasEmitted(userId, eventId) {
    try {
      const { storeGet } = await import('../memory/context-store');
      const row = await storeGet<Record<string, unknown>>(
        preCallDossierStoreNamespace(userId),
        preCallDossierStoreKey(eventId),
      );
      return Boolean(row && row.emitted === true);
    } catch {
      return false;
    }
  },
  async markEmitted(userId, eventId, meta) {
    try {
      const { storePut } = await import('../memory/context-store');
      await storePut(
        preCallDossierStoreNamespace(userId),
        preCallDossierStoreKey(eventId),
        { emitted: true, ...meta },
      );
    } catch { /* non-fatal; NamedAgentFinding unique key still prevents duplicates */ }
  },
  async loadOpenCommitments({ ownerId, tokens }) {
    try {
      const prisma = await getPrisma();
      const rows = await prisma.namedAgentFinding.findMany({
        where: {
          ownerId,
          status: 'open',
          kind: { in: ['open_loop', 'deadline', 'decision'] },
        },
        orderBy: [{ dueAt: 'asc' }, { updatedAt: 'desc' }],
        take: 40,
        select: { id: true, kind: true, title: true, summary: true, dueAt: true, action: true },
      });
      const matched: PreCallCommitment[] = [];
      for (const r of rows as any[]) {
        const actionStr = r.action ? JSON.stringify(r.action) : '';
        const hay = `${r.title ?? ''} ${r.summary ?? ''} ${actionStr}`;
        if (!haystackMatchesTokens(hay, tokens)) continue;
        matched.push({
          id: String(r.id),
          kind: typeof r.kind === 'string' ? r.kind : 'open_loop',
          title: String(r.title ?? ''),
          summary: typeof r.summary === 'string' ? r.summary : null,
          dueAt: r.dueAt ?? null,
        });
        if (matched.length >= PRE_CALL_DOSSIER_LIMITS.maxCommitments) break;
      }
      return matched;
    } catch {
      return [];
    }
  },
  async loadRecentMeetings({ ownerId, tokens }) {
    try {
      const prisma = await getPrisma();
      const rows = await prisma.meeting.findMany({
        where: {
          ownerId,
          state: 'ended',
          summary: { not: null },
        },
        orderBy: { endedAt: 'desc' },
        take: 25,
        select: { id: true, title: true, summary: true, participants: true, endedAt: true },
      });
      const matched: PreCallMeetingSummary[] = [];
      for (const r of rows as any[]) {
        const partStr = r.participants ? JSON.stringify(r.participants) : '';
        const hay = `${r.title ?? ''} ${partStr}`;
        if (!haystackMatchesTokens(hay, tokens)) continue;
        matched.push({
          id: String(r.id),
          title: String(r.title ?? ''),
          summary: String(r.summary ?? ''),
          endedAt: r.endedAt ?? null,
        });
        if (matched.length >= PRE_CALL_DOSSIER_LIMITS.maxMeetings) break;
      }
      return matched;
    } catch {
      return [];
    }
  },
  async loadGraphFacts({ ownerId, tokens }) {
    if (!tokens.queryText) return [];
    try {
      const { queryKnowledgeGraph } = await import('../memory/knowledge-graph.service');
      const res = await withTimeout(
        queryKnowledgeGraph({
          userId: ownerId,
          query: tokens.queryText,
          includeHistory: false,
          hops: 1,
          limit: PRE_CALL_DOSSIER_LIMITS.maxGraphFacts + 3,
        }),
        PRE_CALL_DOSSIER_LIMITS.queryTimeoutMs,
        { entities: [], edges: [] },
      );
      return res.edges
        .filter((e) => e.validTo === null && Boolean(e.factText || e.object))
        .slice(0, PRE_CALL_DOSSIER_LIMITS.maxGraphFacts)
        .map((e) => ({
          subject: e.subject,
          predicate: e.predicate,
          object: e.object,
          factText: e.factText,
        }));
    } catch {
      return [];
    }
  },
  async upsertFinding(args) {
    const prisma = await getPrisma();
    const row = await prisma.namedAgentFinding.upsert({
      where: { agentId_key: { agentId: args.agentId, key: args.key } },
      create: {
        agentId: args.agentId,
        ownerId: args.ownerId,
        key: args.key,
        kind: 'meeting',
        status: 'open',
        source: args.source,
        sourceId: args.sourceId,
        title: args.title,
        summary: args.summary,
        dueAt: args.dueAt,
        action: args.action as any,
        lastSeenAt: args.now,
      },
      update: {
        title: args.title,
        summary: args.summary,
        dueAt: args.dueAt,
        lastSeenAt: args.now,
        seenCount: { increment: 1 },
      },
      select: { id: true },
    });
    return { id: String(row.id) };
  },
  sendPush({ ownerId, agentId, chatId, title }) {
    notifyWebPushLazy(ownerId, { kind: 'run_finished', chatId });
    notifyMobilePushLazy(ownerId, {
      kind: 'finding',
      agentId,
      chatId,
      count: 1,
      preview: title,
    });
  },
};

// ── Core per-event orchestrator ──────────────────────────────────────────────

/**
 * Evaluate and (when relevant context exists) emit at most ONE 10-minute
 * pre-call relationship dossier for an upcoming calendar event. Never throws.
 */
export async function processPreCallDossierForEvent(
  input: PreCallDossierInput,
  deps: PreCallDossierDeps = {},
): Promise<PreCallDossierOutcome> {
  const now = input.now ?? new Date();
  const eligibility = isEligibleForPreCallDossier(input.event, { now, ownerEmails: input.ownerEmails });
  if (!eligibility.eligible) {
    return { status: 'skipped', reason: eligibility.reason };
  }

  const hasEmitted = deps.hasEmitted ?? defaultDossierDeps.hasEmitted;
  const markEmitted = deps.markEmitted ?? defaultDossierDeps.markEmitted;
  const loadOpenCommitments = deps.loadOpenCommitments ?? defaultDossierDeps.loadOpenCommitments;
  const loadRecentMeetings = deps.loadRecentMeetings ?? defaultDossierDeps.loadRecentMeetings;
  const loadGraphFacts = deps.loadGraphFacts ?? defaultDossierDeps.loadGraphFacts;
  const upsertFinding = deps.upsertFinding ?? defaultDossierDeps.upsertFinding;
  const sendPush = deps.sendPush ?? defaultDossierDeps.sendPush;

  if (await hasEmitted(input.ownerId, input.event.eventId).catch(() => false)) {
    return { status: 'skipped', reason: 'already_emitted' };
  }

  const tokens = extractAttendeeSearchTokens(input.event.attendeeEmails, input.ownerEmails);

  // Pull all 3 context sources in parallel, failure-isolated and bounded.
  const [commitments, recentMeetings, graphFacts] = await Promise.all([
    loadOpenCommitments({ ownerId: input.ownerId, tokens }).catch(() => [] as PreCallCommitment[]),
    loadRecentMeetings({ ownerId: input.ownerId, tokens }).catch(() => [] as PreCallMeetingSummary[]),
    loadGraphFacts({ ownerId: input.ownerId, tokens }).catch(() => [] as PreCallGraphFact[]),
  ]);

  const cappedCommitments = commitments.slice(0, PRE_CALL_DOSSIER_LIMITS.maxCommitments);
  const cappedMeetings = recentMeetings.slice(0, PRE_CALL_DOSSIER_LIMITS.maxMeetings);
  const cappedFacts = graphFacts.slice(0, PRE_CALL_DOSSIER_LIMITS.maxGraphFacts);

  // Zero-spam gate: never emit an empty dossier.
  if (!cappedCommitments.length && !cappedMeetings.length && !cappedFacts.length) {
    return { status: 'skipped', reason: 'no_context' };
  }

  const brief = buildPreCallBrief({
    event: input.event,
    minutesUntilStart: eligibility.minutesUntilStart,
    attendees: tokens,
    commitments: cappedCommitments,
    recentMeetings: cappedMeetings,
    graphFacts: cappedFacts,
  });

  const findingKey = preCallDossierFindingKey(input.event);
  const source: 'google_calendar' | 'outlook_calendar' =
    input.event.provider === 'microsoft' ? 'outlook_calendar' : 'google_calendar';

  const actionPayload: Record<string, unknown> = {
    ...(input.event.link?.url && /^https:\/\//.test(input.event.link.url) ? { link: input.event.link.url } : {}),
    prep: brief.prep,
    checklist: brief.checklist,
    attendees: tokens.emails.slice(0, PRE_CALL_DOSSIER_LIMITS.maxAttendeesStored),
    dossier: {
      eventTitle: scrubPreCallText(input.event.title, 140),
      startsAt: input.event.start.toISOString(),
      commitmentsCount: cappedCommitments.length,
      recentMeetingsCount: cappedMeetings.length,
      graphFactsCount: cappedFacts.length,
    },
  };

  const finding = await upsertFinding({
    ownerId: input.ownerId,
    agentId: input.agentId,
    key: findingKey,
    source,
    sourceId: String(input.event.eventId).slice(0, 300),
    title: brief.title,
    summary: brief.summary,
    dueAt: input.event.start,
    action: actionPayload,
    now,
  });

  await markEmitted(input.ownerId, input.event.eventId, {
    findingId: finding.id,
    startsAt: input.event.start.toISOString(),
    emittedAt: now.toISOString(),
  }).catch(() => undefined);

  // Honor quiet hours & run-finished-push owner-subscribed gating.
  const tz = safeTimeZone(input.timeZone ?? 'UTC');
  const settings = input.proactiveSettings ?? DEFAULT_PROACTIVE_SETTINGS;
  const quietSuppressed = isQuietTime(now, settings, tz);
  const pushAllowed =
    !quietSuppressed
    && shouldPushRunFinished({
      messageOrigin: 'schedule',
      continuation: false,
      continuationArmed: false,
      continuationStop: null,
      ownerSubscribed: input.ownerSubscribed,
      proactiveFinding: false,
      isSupervisorChat: false,
      finalText: brief.summary,
      modelErrored: false,
    });

  let pushed = false;
  if (pushAllowed) {
    try {
      await sendPush({
        ownerId: input.ownerId,
        agentId: input.agentId,
        chatId: input.homeChatId,
        title: brief.title,
        summary: brief.summary,
      });
      pushed = true;
    } catch (err: any) {
      await warnLog(`pre-call-dossier: push failed for ${input.ownerId.slice(0, 8)}: ${err?.name ?? 'error'}`);
    }
  }

  return {
    status: 'emitted',
    findingId: finding.id,
    pushed,
    quietSuppressed,
    counts: {
      commitments: cappedCommitments.length,
      recentMeetings: cappedMeetings.length,
      graphFacts: cappedFacts.length,
    },
    brief,
  };
}

// ── Periodic cron pass (hooked in meetings.cron.ts) ──────────────────────────

async function defaultLoadCandidates(): Promise<PreCallAgentCandidate[]> {
  try {
    const prisma = await getPrisma();
    const [proactiveRows, meetingRows] = await Promise.all([
      prisma.namedAgentProactive
        .findMany({
          where: { enabled: true },
          select: { agentId: true, ownerId: true, settings: true },
          take: PRE_CALL_DOSSIER_LIMITS.maxOwnersPerPass,
        })
        .catch(() => [] as any[]),
      prisma.namedAgentMeetingSettings
        .findMany({
          where: { autoJoin: true },
          select: { agentId: true, ownerId: true, autoJoin: true },
          take: PRE_CALL_DOSSIER_LIMITS.maxOwnersPerPass,
        })
        .catch(() => [] as any[]),
    ]);

    const byOwner = new Map<string, { agentId: string; ownerSubscribed: boolean; settings: ProactiveSettings }>();
    for (const r of proactiveRows as any[]) {
      if (!r?.ownerId || !r?.agentId || byOwner.has(r.ownerId)) continue;
      byOwner.set(r.ownerId, {
        agentId: r.agentId,
        ownerSubscribed: true,
        settings: normalizeProactiveSettings(r.settings),
      });
    }
    for (const r of meetingRows as any[]) {
      if (!r?.ownerId || !r?.agentId || byOwner.has(r.ownerId)) continue;
      byOwner.set(r.ownerId, {
        agentId: r.agentId,
        ownerSubscribed: r.autoJoin === true,
        settings: normalizeProactiveSettings(null),
      });
    }

    const candidates: PreCallAgentCandidate[] = [];
    for (const [ownerId, entry] of byOwner.entries()) {
      const agent = await prisma.namedAgent
        .findFirst({
          where: { id: entry.agentId, ownerId, archivedAt: null },
          select: {
            id: true,
            status: true,
            homeChatId: true,
            owner: { select: { isChild: true, isActive: true, deletedAt: true } },
          },
        })
        .catch(() => null) as {
          id: string;
          status: string;
          homeChatId: string | null;
          owner: { isChild: boolean; isActive: boolean; deletedAt: Date | null } | null;
        } | null;

      if (!agent || agent.status !== 'active' || !agent.owner || agent.owner.isChild || agent.owner.isActive === false || agent.owner.deletedAt) {
        continue;
      }

      let tz = 'UTC';
      try {
        const mem = await prisma.userMemory.findUnique({ where: { userId: ownerId }, select: { facts: true } }) as { facts: unknown } | null;
        const rawTz = mem?.facts && typeof mem.facts === 'object' ? (mem.facts as Record<string, unknown>).timezone : undefined;
        tz = safeTimeZone(rawTz);
      } catch { /* UTC fallback */ }

      candidates.push({
        ownerId,
        agentId: agent.id,
        homeChatId: agent.homeChatId,
        ownerSubscribed: entry.ownerSubscribed,
        proactiveSettings: entry.settings,
        timeZone: tz,
      });
      if (candidates.length >= PRE_CALL_DOSSIER_LIMITS.maxOwnersPerPass) break;
    }

    return candidates;
  } catch {
    return [];
  }
}

/**
 * One periodic pre-call dossier pass (called every 60 s from `meetings.cron.ts`).
 * Returns a ≤200-char status summary for cron_jobs.lastStatus. Never throws.
 */
export async function runPreCallDossiersOnce(
  now = new Date(),
  deps: PreCallCronDeps = {},
): Promise<string> {
  if (meetingsDisabled()) return 'pre-call: meetings disabled';
  let ownersChecked = 0;
  let eventsChecked = 0;
  let emitted = 0;

  try {
    const loadCandidates = deps.loadCandidates ?? defaultLoadCandidates;
    const readCalendars =
      deps.readCalendars
      ?? (async (ownerId: string, from: Date, to: Date) => {
        const { readOwnerCalendars } = await import('./meeting-calendar');
        return readOwnerCalendars(ownerId, from, to);
      });
    const candidates = await loadCandidates();

    const from = new Date(now.getTime() + (PRE_CALL_WINDOW_MIN_MINUTES - 1) * 60_000);
    const to = new Date(now.getTime() + (PRE_CALL_WINDOW_MAX_MINUTES + 2) * 60_000);

    for (const c of candidates.slice(0, PRE_CALL_DOSSIER_LIMITS.maxOwnersPerPass)) {
      ownersChecked += 1;
      const cal = await readCalendars(c.ownerId, from, to).catch(() => ({ events: [], ownerEmails: [], sources: [] }));
      for (const ev of cal.events.slice(0, PRE_CALL_DOSSIER_LIMITS.maxEventsPerOwner)) {
        eventsChecked += 1;
        const res = await processPreCallDossierForEvent(
          {
            ownerId: c.ownerId,
            agentId: c.agentId,
            homeChatId: c.homeChatId,
            ownerEmails: cal.ownerEmails,
            event: ev,
            ownerSubscribed: c.ownerSubscribed,
            proactiveSettings: c.proactiveSettings,
            timeZone: c.timeZone,
            now,
          },
          deps,
        ).catch(() => ({ status: 'skipped' as const }));
        if (res.status === 'emitted') emitted += 1;
      }
    }

    return `pre-call: ${ownersChecked} owner(s), ${eventsChecked} event(s), ${emitted} emitted`.slice(0, 200);
  } catch (err: any) {
    return `pre-call failed: ${String(err?.message ?? err)}`.slice(0, 200);
  }
}
